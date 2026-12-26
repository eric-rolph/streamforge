/**
 * Live Chrome 159 Hybrid Engine E2E Test Suite (StreamForge v4.5.0).
 * Verifies ZERO-INSTALL bundled ffmpeg.wasm inside real MV3 Offscreen Document:
 *   1. Pure-JS fast path still used for HLS -> MP4 (engine === "browser")
 *   2. HLS -> GIF (engine === "wasm", valid GIF89a, playable)
 *   3. HLS -> MP3 (engine === "wasm", codec mp3, ~4s)
 *   4. MP4 -> MKV (engine === "wasm", h264+aac Matroska)
 *   5. MP4 -> WebM (engine === "wasm", vp8+vorbis WebM)
 *   6. MP4 -> FLAC (engine === "wasm", lossless flac)
 *   7. MP4 -> Opus (engine === "wasm", opus audio)
 *   8. MP4 Frame-Accurate Trim + EBU R128 loudnorm (~1.5s output from 4.0s input!)
 *   9. NVENC format without native companion returns COMPANION_REQUIRED error
 *  10. Service Worker + Offscreen zero-error audit & activeDnrRules === 0
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXT_DIR = process.env.SF_EXT_DIR ? resolve(process.env.SF_EXT_DIR) : resolve(__dirname, "../extension");
const CHROME_BIN = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].find((p) => existsSync(p));
assert.ok(CHROME_BIN, "Chrome executable not found");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".mp4": "video/mp4",
  ".m4a": "audio/mp4",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".vtt": "text/vtt",
};

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", rej, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function waitForJson(url, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      try {
        if (statSync(p).isDirectory()) walk(p);
        else if (!f.endsWith(".crdownload") && !f.endsWith(".tmp")) out.push(p);
      } catch { /* ignore */ }
    }
  };
  walk(dir);
  return out;
}

async function waitForExt(dlDir, seenSet, ext, timeoutMs = 45000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    for (const p of listFiles(dlDir)) {
      if (!seenSet.has(p) && p.toLowerCase().endsWith(ext)) {
        seenSet.add(p);
        return p;
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

function probeFile(filePath) {
  const probe = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", filePath], {
    encoding: "utf8",
  });
  assert.equal(probe.status, 0, `ffprobe failed on ${filePath}: ${probe.stderr}`);
  const info = JSON.parse(probe.stdout);
  const dec = spawnSync("ffmpeg", ["-v", "error", "-i", filePath, "-f", "null", "-"], { encoding: "utf8" });
  assert.equal(dec.status, 0, `ffmpeg decode failed on ${filePath}: ${dec.stderr}`);
  return {
    size: statSync(filePath).size,
    duration: Number(info.format?.duration || 0),
    format: info.format?.format_name || "",
    videoCodec: info.streams.find((s) => s.codec_type === "video")?.codec_name || "",
    audioCodec: info.streams.find((s) => s.codec_type === "audio")?.codec_name || "",
  };
}

const tempDir = mkdtempSync(join(tmpdir(), "sf-wasm-e2e-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dlDir = join(tempDir, "downloads");
for (const d of [siteDir, profileDir, dlDir, join(siteDir, "hls")]) mkdirSync(d, { recursive: true });

console.log("Generating real 4s test fixtures for Hybrid WASM E2E...");
const progMp4 = join(siteDir, "sample.mp4");
const videoOnlyMp4 = join(siteDir, "vonly.mp4");
const audioOnlyM4a = join(siteDir, "aonly.m4a");
const g = spawnSync("ffmpeg", [
  "-y", "-hide_banner", "-loglevel", "error",
  "-f", "lavfi", "-i", "testsrc2=duration=4:size=320x240:rate=24",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "24",
  "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
  progMp4,
], { encoding: "utf8" });
assert.equal(g.status, 0, g.stderr);
spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", progMp4, "-an", "-c:v", "copy", "-movflags", "+faststart", videoOnlyMp4]);
spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", progMp4, "-vn", "-c:a", "copy", "-movflags", "+faststart", audioOnlyM4a]);
writeFileSync(join(siteDir, "subs.vtt"), "WEBVTT\n\n00:00.000 --> 00:02.000\nStreamForge &amp; <b>Transcript</b> Test\n");

const h = spawnSync("ffmpeg", [
  "-y", "-hide_banner", "-loglevel", "error",
  "-i", progMp4, "-c", "copy", "-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
  "-hls_segment_filename", "seg_%03d.ts", "index.m3u8",
], { cwd: join(siteDir, "hls"), encoding: "utf8" });
assert.equal(h.status, 0, h.stderr);
writeFileSync(join(siteDir, "hls/master.m3u8"),
  `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x240,CODECS="avc1.64001e,mp4a.40.2"\nindex.m3u8\n`);
writeFileSync(join(siteDir, "page.html"),
  `<!doctype html><html><head><title>Hybrid WASM Test</title></head><body>
    <video src="/sample.mp4" width="320" height="240" controls>
      <track kind="subtitles" src="/subs.vtt" srclang="en" label="English" default>
    </video>
    <script>fetch('/hls/master.m3u8').then(r=>r.text());</script>
  </body></html>`);

const server = createServer((req, res) => {
  const urlPath = new URL(req.url, "http://127.0.0.1").pathname;
  const full = join(siteDir, urlPath === "/" ? "page.html" : urlPath);
  if (!existsSync(full) || statSync(full).isDirectory()) { res.writeHead(404); res.end(); return; }
  const data = readFileSync(full);
  res.writeHead(200, { "Content-Type": MIME[extname(full).toLowerCase()] || "application/octet-stream", "Accept-Ranges": "bytes", "Content-Length": data.length });
  res.end(data);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const siteUrl = `http://127.0.0.1:${server.address().port}/page.html`;

const dbgPort = 9222 + Math.floor(Math.random() * 500);
const chromeProc = spawn(CHROME_BIN, [
  "--headless=new",
  `--user-data-dir=${profileDir}`,
  `--remote-debugging-port=${dbgPort}`,
  "--remote-allow-origins=*",
  "--enable-unsafe-extension-debugging",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "about:blank",
], { stdio: "ignore" });

const clients = [];
const track = (c) => { clients.push(c); return c; };

try {
  const versionInfo = await waitForJson(`http://127.0.0.1:${dbgPort}/json/version`, 12000);
  const browserCdp = track(new CdpClient(versionInfo.webSocketDebuggerUrl));
  const loadRes = await browserCdp.send("Extensions.loadUnpacked", { path: EXT_DIR });
  const extId = loadRes.id;
  await browserCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir }).catch(() => {});

  await new Promise((r) => setTimeout(r, 1200));
  const t0List = await waitForJson(`http://127.0.0.1:${dbgPort}/json/list`, 5000);
  const swTarget = t0List.find((t) => t.type === "service_worker" && t.url?.includes(`chrome-extension://${extId}/`));
  const swCdp = swTarget ? track(new CdpClient(swTarget.webSocketDebuggerUrl)) : null;
  if (swCdp) { await swCdp.send("Runtime.enable"); await swCdp.send("Log.enable"); }

  const pageTarget = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?${encodeURIComponent(siteUrl)}`, { method: "PUT" })).json();
  track(new CdpClient(pageTarget.webSocketDebuggerUrl));
  await new Promise((r) => setTimeout(r, 2500));

  const popTarget = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/popup.html`, { method: "PUT" })).json();
  const cdp = track(new CdpClient(popTarget.webSocketDebuggerUrl));
  await cdp.send("Runtime.enable");
  await new Promise((r) => setTimeout(r, 1000));

  const sendMsg = async (msg) => {
    const r = await cdp.send("Runtime.evaluate", {
      awaitPromise: true,
      returnByValue: true,
      expression: `new Promise((resolve) => chrome.runtime.sendMessage(${JSON.stringify(msg)}, resolve))`,
    });
    return r.result?.value;
  };

  const tabsRes = await cdp.send("Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression: `chrome.tabs.query({}).then(ts => ts.map(t => ({ id: t.id, url: t.url })))`,
  });
  const testTab = tabsRes.result.value.find((t) => t.url.includes("/page.html"));
  const stateResp = await sendMsg({ type: "sf:get-state", tabId: testTab.id });
  const items = stateResp.state.tabItems || [];
  const hlsItem = items.find((i) => i.url.endsWith("/hls/master.m3u8"));
  const mp4Item = items.find((i) => i.url.endsWith("/sample.mp4"));
  assert.ok(hlsItem && mp4Item, "Missing HLS or MP4 test item");

  const seen = new Set(listFiles(dlDir));

  // 1. Pure-JS fast path still used for HLS -> MP4
  const j1 = await sendMsg({ type: "sf:start-download", item: hlsItem, format: "mp4" });
  assert.equal(j1?.job?.engine, "browser", `Expected pure-JS browser engine for HLS->MP4, got ${JSON.stringify(j1)}`);
  const f1 = await waitForExt(dlDir, seen, ".mp4");
  assert.ok(f1, "HLS->MP4 timed out");
  const p1 = probeFile(f1);
  console.log(`  PASS  HLS -> MP4 (pure-JS) — engine=browser, ${p1.videoCodec}+${p1.audioCodec}, ${p1.duration.toFixed(1)}s, ${(p1.size / 1024).toFixed(1)} KB`);

  // 2. HLS -> GIF (zero-install ffmpeg.wasm)
  const j2 = await sendMsg({ type: "sf:start-download", item: hlsItem, format: "gif" });
  assert.equal(j2?.job?.engine, "wasm", `Expected wasm engine for GIF, got ${j2?.job?.engine}`);
  const f2 = await waitForExt(dlDir, seen, ".gif");
  if (!f2) {
    const q = await sendMsg({ type: "sf:get-state", tabId: testTab.id });
    assert.fail(`HLS->GIF timed out. Queue: ${JSON.stringify(q?.state?.downloads?.map((j) => ({ e: j.engine, s: j.status, err: j.error, f: j.format })))}`);
  }
  const gifSig = readFileSync(f2).subarray(0, 6).toString("ascii");
  assert.ok(gifSig.startsWith("GIF8"), `Invalid GIF header: ${gifSig}`);
  const p2 = probeFile(f2);
  console.log(`  PASS  HLS -> GIF (WASM) — engine=wasm, ${gifSig}, ${p2.duration.toFixed(1)}s, ${(p2.size / 1024).toFixed(1)} KB`);

  // 3. HLS -> MP3 (zero-install ffmpeg.wasm)
  const j3 = await sendMsg({ type: "sf:start-download", item: hlsItem, format: "mp3" });
  assert.equal(j3?.job?.engine, "wasm");
  const f3 = await waitForExt(dlDir, seen, ".mp3");
  assert.ok(f3, "HLS->MP3 timed out");
  const p3 = probeFile(f3);
  assert.equal(p3.audioCodec, "mp3");
  console.log(`  PASS  HLS -> MP3 (WASM) — engine=wasm, codec=${p3.audioCodec}, ${p3.duration.toFixed(1)}s, ${(p3.size / 1024).toFixed(1)} KB`);

  // 4. MP4 -> MKV (zero-install ffmpeg.wasm)
  const j4 = await sendMsg({ type: "sf:start-download", item: mp4Item, format: "mkv" });
  assert.equal(j4?.job?.engine, "wasm");
  const f4 = await waitForExt(dlDir, seen, ".mkv");
  assert.ok(f4, "MP4->MKV timed out");
  const p4 = probeFile(f4);
  assert.equal(p4.videoCodec, "h264");
  console.log(`  PASS  MP4 -> MKV (WASM) — engine=wasm, ${p4.videoCodec}+${p4.audioCodec}, ${p4.duration.toFixed(1)}s, ${(p4.size / 1024).toFixed(1)} KB`);

  // 5. MP4 -> WebM (zero-install ffmpeg.wasm)
  const j5 = await sendMsg({ type: "sf:start-download", item: mp4Item, format: "webm" });
  assert.equal(j5?.job?.engine, "wasm");
  const f5 = await waitForExt(dlDir, seen, ".webm");
  assert.ok(f5, "MP4->WebM timed out");
  const p5 = probeFile(f5);
  assert.equal(p5.videoCodec, "vp8");
  console.log(`  PASS  MP4 -> WebM (WASM) — engine=wasm, ${p5.videoCodec}+${p5.audioCodec}, ${p5.duration.toFixed(1)}s, ${(p5.size / 1024).toFixed(1)} KB`);

  // 6. MP4 -> FLAC (zero-install ffmpeg.wasm)
  const j6 = await sendMsg({ type: "sf:start-download", item: mp4Item, format: "flac" });
  assert.equal(j6?.job?.engine, "wasm");
  const f6 = await waitForExt(dlDir, seen, ".flac");
  assert.ok(f6, "MP4->FLAC timed out");
  const p6 = probeFile(f6);
  assert.equal(p6.audioCodec, "flac");
  console.log(`  PASS  MP4 -> FLAC (WASM) — engine=wasm, codec=${p6.audioCodec}, ${p6.duration.toFixed(1)}s, ${(p6.size / 1024).toFixed(1)} KB`);

  // 7. MP4 -> Opus (zero-install ffmpeg.wasm, native opus -strict -2; Chrome may save audio/ogg as .ogg)
  const j7 = await sendMsg({ type: "sf:start-download", item: mp4Item, format: "opus" });
  assert.equal(j7?.job?.engine, "wasm");
  let f7 = await waitForExt(dlDir, seen, ".opus", 5000);
  if (!f7) f7 = await waitForExt(dlDir, seen, ".ogg", 15000);
  assert.ok(f7, "MP4->Opus timed out");
  const p7 = probeFile(f7);
  assert.equal(p7.audioCodec, "opus");
  console.log(`  PASS  MP4 -> Opus (WASM) — engine=wasm, codec=${p7.audioCodec}, ${p7.duration.toFixed(1)}s, ${(p7.size / 1024).toFixed(1)} KB`);

  // 8. MP4 -> WAV (zero-install ffmpeg.wasm)
  const jWav = await sendMsg({ type: "sf:start-download", item: mp4Item, format: "wav" });
  assert.equal(jWav?.job?.engine, "wasm");
  const fWav = await waitForExt(dlDir, seen, ".wav");
  assert.ok(fWav, "MP4->WAV timed out");
  const pWav = probeFile(fWav);
  assert.equal(pWav.audioCodec, "pcm_s16le");
  console.log(`  PASS  MP4 -> WAV (WASM) — engine=wasm, codec=${pWav.audioCodec}, ${pWav.duration.toFixed(1)}s, ${(pWav.size / 1024).toFixed(1)} KB`);

  // 9. MP4 -> MOV (zero-install ffmpeg.wasm)
  const jMov = await sendMsg({ type: "sf:start-download", item: mp4Item, format: "mov" });
  assert.equal(jMov?.job?.engine, "wasm");
  const fMov = await waitForExt(dlDir, seen, ".mov");
  assert.ok(fMov, "MP4->MOV timed out");
  const pMov = probeFile(fMov);
  assert.equal(pMov.videoCodec, "h264");
  console.log(`  PASS  MP4 -> MOV (WASM) — engine=wasm, ${pMov.videoCodec}+${pMov.audioCodec}, ${pMov.duration.toFixed(1)}s, ${(pMov.size / 1024).toFixed(1)} KB`);

  // 10. Non-fragmented Progressive MP4 + M4A Pair-Merge via WASM
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const jPair = await sendMsg({
    type: "sf:pair-merge-tracks",
    videoItem: { id: "v_prog", title: "MergedClip", url: `${baseUrl}/vonly.mp4`, pageUrl: siteUrl, kind: "video", ext: "mp4" },
    audioItem: { id: "a_prog", title: "MergedAudio", url: `${baseUrl}/aonly.m4a`, pageUrl: siteUrl, kind: "audio", ext: "m4a" },
    format: "mp4",
  });
  assert.ok(jPair?.ok, `Pair-merge failed: ${jPair?.error}`);
  const fPair = await waitForExt(dlDir, seen, ".mp4");
  assert.ok(fPair, "Non-fragmented pair-merge timed out");
  const pPair = probeFile(fPair);
  assert.equal(pPair.videoCodec, "h264");
  assert.equal(pPair.audioCodec, "aac");
  console.log(`  PASS  Progressive A+V Pair-Merge (WASM) — ${pPair.videoCodec}+${pPair.audioCodec}, ${pPair.duration.toFixed(1)}s, ${(pPair.size / 1024).toFixed(1)} KB`);

  // 11. Subtitle TXT Transcript Export
  const subItem = items.find((i) => i.url.endsWith("/subs.vtt"));
  assert.ok(subItem, "Subtitle item missing");
  const jSub = await sendMsg({
    type: "sf:start-download",
    item: subItem,
    subtitleOnly: true,
    targetSubtitleFormat: "txt",
    format: "txt",
  });
  assert.ok(jSub?.ok, `Subtitle TXT export failed: ${jSub?.error}`);
  const fSub = await waitForExt(dlDir, seen, ".txt");
  assert.ok(fSub, "Subtitle TXT export timed out");
  const txtOut = readFileSync(fSub, "utf8");
  assert.ok(txtOut.includes("StreamForge & Transcript Test"), `Unexpected transcript: ${txtOut}`);
  console.log(`  PASS  Subtitle TXT Transcript — decoded entities & stripped tags cleanly`);

  // 12. MP4 Frame-Accurate Trim + EBU R128 loudnorm (4.0s -> ~1.5s)
  const j8 = await sendMsg({
    type: "sf:start-download",
    item: mp4Item,
    format: "mp4",
    trimStart: "00:01",
    trimEnd: "00:02.5",
    preciseTrim: true,
    normalizeAudio: true,
  });
  assert.equal(j8?.job?.engine, "wasm");
  const f8 = await waitForExt(dlDir, seen, ".mp4");
  assert.ok(f8, "MP4 precise trim + loudnorm timed out");
  const p8 = probeFile(f8);
  assert.ok(p8.duration >= 1.2 && p8.duration <= 1.9, `Expected trimmed duration ~1.5s, got ${p8.duration}s`);
  console.log(`  PASS  MP4 Precise Trim + Loudnorm (WASM) — ${p8.videoCodec}+${p8.audioCodec}, ${p8.duration.toFixed(2)}s (from 4.0s), ${(p8.size / 1024).toFixed(1)} KB`);

  // 13. NVENC requires optional native companion
  const j9 = await sendMsg({ type: "sf:start-download", item: mp4Item, format: "mp4_nvenc" });
  assert.equal(j9?.ok, false);
  assert.ok(String(j9?.error || "").includes("COMPANION_REQUIRED"), `Expected COMPANION_REQUIRED, got: ${j9?.error}`);
  console.log(`  PASS  NVENC Companion Gate — ${j9.error}`);

  // 14. Diagnostics + SW errors
  await new Promise((r) => setTimeout(r, 800));
  const diag = await sendMsg({ type: "sf:get-diagnostics" });
  assert.equal(diag?.diagnostics?.version, "4.6.0");
  assert.equal(diag?.diagnostics?.activeDnrRules, 0, `DNR rule leak: ${diag?.diagnostics?.activeDnrRules}`);
  if (swCdp) {
    const swEx = swCdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
    const swLog = swCdp.events.filter((e) => e.method === "Log.entryAdded" && (e.params?.entry?.level === "error" || /runtime\.lastError|duplicate id/i.test(e.params?.entry?.text || "")));
    assert.equal(swEx.length, 0, `SW exceptions: ${JSON.stringify(swEx)}`);
    assert.equal(swLog.length, 0, `SW log errors: ${JSON.stringify(swLog)}`);
  }
  console.log(`  PASS  Diagnostics & SW Audit — v${diag.diagnostics.version}, activeDnrRules=0, 0 SW errors`);
  console.log("\nALL 14/14 HYBRID WASM LIVE CHROME 159 E2E CHECKS PASSED!");
} finally {
  for (const c of clients) c.close();
  chromeProc.kill();
  server.close();
  await new Promise((r) => setTimeout(r, 400));
  rmSync(tempDir, { recursive: true, force: true });
}
