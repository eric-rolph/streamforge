/**
 * Stress, Edge-Case & Interactive UI Live Chrome 159 E2E Suite (StreamForge v4.1.0).
 * Exercises:
 *   1. Live HLS DVR recording (no #EXT-X-ENDLIST -> stop & save playable MP4)
 *   2. Multi-discontinuity HLS (#EXT-X-DISCONTINUITY) + separate audio rendition
 *   3. Serialized concurrent WASM stress (MP3 + FLAC + MOV launched simultaneously)
 *   4. Pause -> Resume -> Complete on throttled multi-segment HLS
 *   5. Cancel + Retry (both HLS and startPairMerge) + DNR cleanup
 *   6. >256 MB WASM ceiling guard (returns COMPANION_REQUIRED)
 *   7. WASM self-healing recovery (corrupt MP4 errors cleanly, next MP3 succeeds)
 *   8. Interactive DOM/UI automation: popup, sidepanel, dashboard, options
 *   9. Final hygiene: activeDnrRules === 0, 0 SW exceptions, 0 log/console errors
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

function runFfmpeg(args, cwd) {
  const r = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `ffmpeg failed (${args.join(" ")}): ${r.stderr}`);
}

function probeAndDecode(filePath) {
  assert.ok(existsSync(filePath), `Missing file: ${filePath}`);
  const p = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", filePath], { encoding: "utf8" });
  assert.equal(p.status, 0, `ffprobe failed on ${filePath}: ${p.stderr}`);
  const info = JSON.parse(p.stdout);
  const d = spawnSync("ffmpeg", ["-v", "error", "-i", filePath, "-f", "null", "-"], { encoding: "utf8" });
  assert.equal(d.status, 0, `ffmpeg decode failed on ${filePath}: ${d.stderr}`);
  return {
    size: statSync(filePath).size,
    duration: Number(info.format?.duration || 0),
    videoCodec: info.streams.find((s) => s.codec_type === "video")?.codec_name || "",
    audioCodec: info.streams.find((s) => s.codec_type === "audio")?.codec_name || "",
  };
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

async function waitForExt(dlDir, seen, ext, timeoutMs = 45000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    for (const p of listFiles(dlDir)) {
      if (!seen.has(p) && p.toLowerCase().endsWith(ext)) {
        seen.add(p);
        return p;
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

const tempDir = mkdtempSync(join(tmpdir(), "sf-stress-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dlDir = join(tempDir, "downloads");
for (const d of [siteDir, profileDir, dlDir, join(siteDir, "live"), join(siteDir, "disc"), join(siteDir, "slow")]) {
  mkdirSync(d, { recursive: true });
}

console.log("Generating real FFmpeg stress fixtures...");
const progMp4 = join(siteDir, "sample.mp4");
const vonlyMp4 = join(siteDir, "vonly.mp4");
const aonlyM4a = join(siteDir, "aonly.m4a");
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=4:size=320x240:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
  "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
  progMp4,
], siteDir);
runFfmpeg(["-i", progMp4, "-an", "-c:v", "copy", "-movflags", "+faststart", vonlyMp4], siteDir);
runFfmpeg(["-i", progMp4, "-vn", "-c:a", "copy", "-movflags", "+faststart", aonlyM4a], siteDir);
writeFileSync(join(siteDir, "corrupt.mp4"), Buffer.from("NOT_A_VALID_MP4_FILE_CORRUPT_012"));

// Live HLS (no #EXT-X-ENDLIST)
runFfmpeg(["-i", progMp4, "-c", "copy", "-f", "hls", "-hls_time", "2", "-hls_list_size", "0", "-hls_segment_filename", "seg_%03d.ts", "index.m3u8"], join(siteDir, "live"));
writeFileSync(join(siteDir, "live/live.m3u8"),
  "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.0,\nseg_000.ts\n#EXTINF:2.0,\nseg_001.ts\n");

// Slow HLS (4 x 1s segments with server-side 450ms delay for pause/resume/cancel)
const longMp4 = join(siteDir, "long4s.mp4");
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=4:size=320x240:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
  "-c:a", "aac", "-ar", "48000", "-ac", "2", longMp4,
], siteDir);
runFfmpeg(["-i", longMp4, "-c", "copy", "-f", "hls", "-hls_time", "1", "-hls_list_size", "0", "-hls_segment_filename", "s_%03d.ts", "slow.m3u8"], join(siteDir, "slow"));

// Multi-discontinuity HLS + separate audio rendition
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=2:size=320x240:rate=30",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
  "-f", "mpegts", "v1.ts",
], join(siteDir, "disc"));
runFfmpeg([
  "-f", "lavfi", "-i", "smptebars=duration=2:size=320x240:rate=30",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
  "-f", "mpegts", "v2.ts",
], join(siteDir, "disc"));
runFfmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-f", "mpegts", "a1.ts"], join(siteDir, "disc"));
runFfmpeg(["-f", "lavfi", "-i", "sine=frequency=660:duration=2", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-f", "mpegts", "a2.ts"], join(siteDir, "disc"));
writeFileSync(join(siteDir, "disc/video.m3u8"),
  "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nv1.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2.0,\nv2.ts\n#EXT-X-ENDLIST\n");
writeFileSync(join(siteDir, "disc/audio.m3u8"),
  "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\na1.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2.0,\na2.ts\n#EXT-X-ENDLIST\n");
writeFileSync(join(siteDir, "disc/master.m3u8"),
  `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x240,CODECS="avc1.64001e,mp4a.40.2",AUDIO="aud"\nvideo.m3u8\n`);

writeFileSync(join(siteDir, "page.html"),
  `<!doctype html><html><head><title>StreamForge Stress Page</title></head><body>
    <video src="/sample.mp4" width="320" height="240" controls></video>
    <script>
      fetch('/disc/master.m3u8').then(r=>r.text());
    </script>
  </body></html>`);

const server = createServer((req, res) => {
  const urlPath = new URL(req.url, "http://127.0.0.1").pathname;
  const full = join(siteDir, urlPath === "/" ? "page.html" : urlPath);
  if (!existsSync(full) || statSync(full).isDirectory()) { res.writeHead(404); res.end(); return; }
  const send = () => {
    const data = readFileSync(full);
    res.writeHead(200, { "Content-Type": MIME[extname(full).toLowerCase()] || "application/octet-stream", "Accept-Ranges": "bytes", "Content-Length": data.length });
    res.end(data);
  };
  if (urlPath.startsWith("/slow/") && urlPath.endsWith(".ts")) setTimeout(send, 450);
  else send();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;
const siteUrl = `${baseUrl}/page.html`;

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

const assertNoPageErrors = (client, label) => {
  const ex = client.events.filter((e) => e.method === "Runtime.exceptionThrown");
  const logErr = client.events.filter((e) => e.method === "Log.entryAdded" && (e.params?.entry?.level === "error" || /runtime\.lastError|duplicate id/i.test(e.params?.entry?.text || "")));
  const conErr = client.events.filter((e) => e.method === "Runtime.consoleAPICalled" && (e.params?.type === "error" || (e.params?.args || []).some((a) => /runtime\.lastError|duplicate id/i.test(String(a.value || a.description || "")))));
  assert.equal(ex.length, 0, `${label} exceptions: ${JSON.stringify(ex)}`);
  assert.equal(logErr.length, 0, `${label} log errors: ${JSON.stringify(logErr)}`);
  assert.equal(conErr.length, 0, `${label} console errors: ${JSON.stringify(conErr)}`);
};

try {
  const versionInfo = await waitForJson(`http://127.0.0.1:${dbgPort}/json/version`, 12000);
  const browserCdp = track(new CdpClient(versionInfo.webSocketDebuggerUrl));
  const loadRes = await browserCdp.send("Extensions.loadUnpacked", { path: EXT_DIR });
  const extId = loadRes.id;
  await browserCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir }).catch(() => {});

  await new Promise((r) => setTimeout(r, 1200));
  const t0 = await waitForJson(`http://127.0.0.1:${dbgPort}/json/list`, 5000);
  const swTarget = t0.find((t) => t.type === "service_worker" && t.url?.includes(`chrome-extension://${extId}/`));
  const swCdp = track(new CdpClient(swTarget.webSocketDebuggerUrl));
  await swCdp.send("Runtime.enable");
  await swCdp.send("Log.enable");

  const pageTarget = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?${encodeURIComponent(siteUrl)}`, { method: "PUT" })).json();
  track(new CdpClient(pageTarget.webSocketDebuggerUrl));
  await new Promise((r) => setTimeout(r, 2500));

  const popTarget = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/popup.html`, { method: "PUT" })).json();
  const cdp = track(new CdpClient(popTarget.webSocketDebuggerUrl));
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await new Promise((r) => setTimeout(r, 1200));

  const ev = async (client, expr) => {
    const r = await client.send("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: expr });
    if (r.exceptionDetails) throw new Error(`Eval threw: ${JSON.stringify(r.exceptionDetails)}`);
    return r.result?.value;
  };
  const sendMsg = (msg) => ev(cdp, `new Promise((r) => chrome.runtime.sendMessage(${JSON.stringify(msg)}, r))`);

  const tabs = await ev(cdp, `chrome.tabs.query({}).then(ts => ts.map(t => ({ id: t.id, url: t.url })))`);
  const testTab = tabs.find((t) => t.url.includes("/page.html"));
  assert.ok(testTab, "Test page tab not found");

  const seen = new Set(listFiles(dlDir));

  // 1. Live HLS DVR Recording
  const liveResp = await sendMsg({
    type: "sf:start-download",
    item: { id: "live1", title: "LiveCam", url: `${baseUrl}/live/live.m3u8`, pageUrl: siteUrl, kind: "hls-media", isLive: true, ext: "mp4" },
    format: "mp4",
  });
  assert.ok(liveResp?.ok && liveResp.job?.id, `Live start failed: ${JSON.stringify(liveResp)}`);
  let recDone = 0;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const st = await sendMsg({ type: "sf:get-state", tabId: testTab.id });
    const j = (st?.state?.downloads || []).find((x) => x.id === liveResp.job.id);
    if (j?.segmentsDone >= 1) { recDone = j.segmentsDone; break; }
  }
  assert.ok(recDone >= 1, "Live DVR did not capture any segments");
  await sendMsg({ type: "sf:stop-live-recording", jobId: liveResp.job.id });
  const fLive = await waitForExt(dlDir, seen, ".mp4", 20000);
  assert.ok(fLive, "Live DVR MP4 timed out");
  const pLive = probeAndDecode(fLive);
  assert.equal(pLive.videoCodec, "h264");
  console.log(`  PASS  1. Live HLS DVR — captured ${recDone}+ segs, saved ${pLive.videoCodec}+${pLive.audioCodec} ${pLive.duration.toFixed(1)}s (${(pLive.size / 1024).toFixed(1)} KB)`);

  // 2. Multi-Discontinuity HLS + Separate Audio Rendition
  const stDisc = await sendMsg({ type: "sf:get-state", tabId: testTab.id });
  const discItem = (stDisc?.state?.tabItems || []).find((it) => it.url.endsWith("/disc/master.m3u8"));
  assert.ok(discItem, "disc/master.m3u8 not detected");
  const discAudio = discItem.manifest?.audioTracks?.[0];
  assert.ok(discAudio?.url?.endsWith("/disc/audio.m3u8"), `Separate audio track missing: ${JSON.stringify(discItem.manifest)}`);
  const discStart = await sendMsg({ type: "sf:start-download", item: discItem, audioTrack: discAudio, format: "mp4" });
  assert.ok(discStart?.ok, discStart?.error);
  const fDisc = await waitForExt(dlDir, seen, ".mp4", 20000);
  assert.ok(fDisc, "Discontinuity HLS MP4 timed out");
  const pDisc = probeAndDecode(fDisc);
  assert.equal(pDisc.videoCodec, "h264");
  assert.equal(pDisc.audioCodec, "aac");
  console.log(`  PASS  2. Multi-Discontinuity + Separate Audio — ${pDisc.videoCodec}+${pDisc.audioCodec} ${pDisc.duration.toFixed(1)}s (${(pDisc.size / 1024).toFixed(1)} KB)`);

  // 3. Serialized Concurrent WASM Stress (3 simultaneous WASM jobs!)
  const mp4Item = { id: "mp4_stress", title: "StressSrc", url: `${baseUrl}/sample.mp4`, pageUrl: siteUrl, kind: "video", ext: "mp4", sizeBytes: 0 };
  const [c1, c2, c3] = await Promise.all([
    sendMsg({ type: "sf:start-download", item: mp4Item, format: "mp3" }),
    sendMsg({ type: "sf:start-download", item: mp4Item, format: "flac" }),
    sendMsg({ type: "sf:start-download", item: mp4Item, format: "mov" }),
  ]);
  assert.ok(c1?.job?.engine === "wasm" && c2?.job?.engine === "wasm" && c3?.job?.engine === "wasm", "Expected 3 wasm jobs");
  const [fMp3, fFlac, fMov] = await Promise.all([
    waitForExt(dlDir, seen, ".mp3", 45000),
    waitForExt(dlDir, seen, ".flac", 45000),
    waitForExt(dlDir, seen, ".mov", 45000),
  ]);
  assert.ok(fMp3 && fFlac && fMov, `Concurrent WASM missed output: mp3=${!!fMp3} flac=${!!fFlac} mov=${!!fMov}`);
  assert.equal(probeAndDecode(fMp3).audioCodec, "mp3");
  assert.equal(probeAndDecode(fFlac).audioCodec, "flac");
  assert.equal(probeAndDecode(fMov).videoCodec, "h264");
  console.log("  PASS  3. Concurrent WASM Stress — MP3 + FLAC + MOV serialized & decoded cleanly");

  // 4. Pause -> Resume -> Complete on throttled HLS
  const slowItem = { id: "slow1", title: "SlowClip", url: `${baseUrl}/slow/slow.m3u8`, pageUrl: siteUrl, kind: "hls-media", ext: "mp4" };
  const sStart = await sendMsg({ type: "sf:start-download", item: slowItem, format: "mp4" });
  assert.ok(sStart?.ok);
  await new Promise((r) => setTimeout(r, 200));
  await sendMsg({ type: "sf:pause-download", jobId: sStart.job.id });
  const pausedState = await sendMsg({ type: "sf:get-state", tabId: testTab.id });
  assert.equal((pausedState?.state?.downloads || []).find((j) => j.id === sStart.job.id)?.status, "paused", "Job did not enter paused state");
  await new Promise((r) => setTimeout(r, 300));
  await sendMsg({ type: "sf:resume-download", jobId: sStart.job.id });
  const fSlow = await waitForExt(dlDir, seen, ".mp4", 25000);
  assert.ok(fSlow, "Paused/resumed HLS timed out");
  assert.equal(probeAndDecode(fSlow).videoCodec, "h264");
  console.log("  PASS  4. Pause -> Resume -> Complete — transitioned cleanly & decoded MP4");

  // 5. Cancel + Retry (both HLS and startPairMerge) + DNR cleanup
  const cStart = await sendMsg({ type: "sf:start-download", item: slowItem, format: "mp4" });
  await new Promise((r) => setTimeout(r, 150));
  await sendMsg({ type: "sf:cancel-download", jobId: cStart.job.id });
  const cState = await sendMsg({ type: "sf:get-state", tabId: testTab.id });
  assert.equal((cState?.state?.downloads || []).find((j) => j.id === cStart.job.id)?.status, "cancelled");
  const dAfterCancel = await sendMsg({ type: "sf:get-diagnostics" });
  assert.equal(dAfterCancel?.diagnostics?.activeDnrRules, 0, "DNR rule leaked after cancel");
  const rStart = await sendMsg({ type: "sf:retry-download", jobId: cStart.job.id });
  assert.ok(rStart?.ok, `HLS retry failed: ${rStart?.error}`);
  const fRetry = await waitForExt(dlDir, seen, ".mp4", 25000);
  assert.ok(fRetry, "Retried HLS timed out");
  assert.equal(probeAndDecode(fRetry).videoCodec, "h264");

  const pmStart = await sendMsg({
    type: "sf:pair-merge-tracks",
    videoItem: { id: "vp1", title: "PairV", url: `${baseUrl}/vonly.mp4`, pageUrl: siteUrl, kind: "video", ext: "mp4" },
    audioItem: { id: "ap1", title: "PairA", url: `${baseUrl}/aonly.m4a`, pageUrl: siteUrl, kind: "audio", ext: "m4a" },
    format: "mp4",
  });
  assert.ok(pmStart?.ok, `Pair-merge start failed: ${pmStart?.error}`);
  await sendMsg({ type: "sf:cancel-download", jobId: pmStart.job.id });
  const pmRetry = await sendMsg({ type: "sf:retry-download", jobId: pmStart.job.id });
  assert.ok(pmRetry?.ok, `Pair-merge retry failed: ${pmRetry?.error}`);
  const fPmRetry = await waitForExt(dlDir, seen, ".mp4", 35000);
  assert.ok(fPmRetry, "Retried pair-merge timed out");
  const pPm = probeAndDecode(fPmRetry);
  assert.equal(pPm.videoCodec, "h264");
  assert.equal(pPm.audioCodec, "aac");
  console.log("  PASS  5. Cancel + Retry (HLS & Pair-Merge) — cancelled cleanly, DNR=0, both retries playable");

  // 6. >256 MB WASM ceiling guard
  const bigRes = await sendMsg({
    type: "sf:start-download",
    item: { id: "big1", title: "HugeFile", url: `${baseUrl}/sample.mp4`, pageUrl: siteUrl, kind: "video", ext: "mp4", sizeBytes: 300 * 1024 * 1024 },
    format: "mp3",
  });
  assert.equal(bigRes?.ok, false, ">256 MB WASM job was NOT rejected!");
  assert.ok(String(bigRes?.error || "").includes("COMPANION_REQUIRED"), `Unexpected error: ${bigRes?.error}`);
  console.log("  PASS  6. >256 MB WASM Ceiling Guard — rejected with COMPANION_REQUIRED");

  // 7. WASM self-healing recovery (corrupt input -> clean error -> next valid MP3 succeeds)
  const badStart = await sendMsg({
    type: "sf:start-download",
    item: { id: "bad1", title: "Corrupt", url: `${baseUrl}/corrupt.mp4`, pageUrl: siteUrl, kind: "video", ext: "mp4" },
    format: "mkv",
  });
  assert.ok(badStart?.ok);
  let badJob = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 300));
    const st = await sendMsg({ type: "sf:get-state", tabId: testTab.id });
    badJob = (st?.state?.downloads || []).find((j) => j.id === badStart.job.id);
    if (badJob?.status === "error") break;
  }
  assert.equal(badJob?.status, "error", `Expected corrupt WASM job to error cleanly, got ${badJob?.status}`);
  const recov = await sendMsg({ type: "sf:start-download", item: mp4Item, format: "mp3" });
  assert.ok(recov?.ok);
  const fRecov = await waitForExt(dlDir, seen, ".mp3", 30000);
  assert.ok(fRecov, "Post-error recovery MP3 timed out");
  assert.equal(probeAndDecode(fRecov).audioCodec, "mp3");
  console.log("  PASS  7. WASM Error Recovery — corrupt MP4 errored cleanly; subsequent MP3 succeeded");

  // 8. Interactive DOM / UI Automation
  // 8a. Popup
  await ev(cdp, `document.querySelector('.engine-pill')?.click()`);
  await new Promise((r) => setTimeout(r, 200));
  const modalTxt = await ev(cdp, `document.querySelector('.sf-modal[role="dialog"]')?.textContent || ''`);
  assert.ok(modalTxt.includes("install-windows.ps1"), `Popup modal missing install cmd: ${modalTxt}`);
  await ev(cdp, `[...document.querySelectorAll('.sf-modal button')].find(b => b.textContent === 'Close')?.click()`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await ev(cdp, `Boolean(document.querySelector('.sf-modal'))`), false, "Popup modal did not close");
  const thBefore = await ev(cdp, `document.documentElement.getAttribute('data-theme') || 'dark'`);
  await ev(cdp, `document.querySelector('[aria-label*="theme" i], [title*="theme" i]')?.click()`);
  await new Promise((r) => setTimeout(r, 200));
  const thAfter = await ev(cdp, `document.documentElement.getAttribute('data-theme') || 'dark'`);
  assert.notEqual(thBefore, thAfter, `Popup theme did not toggle (${thBefore} -> ${thAfter})`);
  await ev(cdp, `[...document.querySelectorAll('.scope-btn')].find(b => b.textContent === 'All')?.click()`);
  await new Promise((r) => setTimeout(r, 250));
  const clickedTrim = await ev(cdp, `(() => { const b = document.querySelector('[aria-label="Trim clip"]'); if (b) { b.click(); return true; } return false; })()`);
  assert.equal(clickedTrim, true, "Popup Trim clip button not found in All scope");
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(await ev(cdp, `Boolean(document.querySelector('.trim-input'))`), "Popup trim input did not appear");
  for (const label of ["Queue", "Gallery", "History", "Media"]) {
    await ev(cdp, `[...document.querySelectorAll('.nav-tab')].find(b => b.textContent.includes('${label}'))?.click()`);
    await new Promise((r) => setTimeout(r, 120));
  }
  assertNoPageErrors(cdp, "popup.html");

  // 8b. Side Panel
  const spTarget = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/sidepanel.html`, { method: "PUT" })).json();
  const spCdp = track(new CdpClient(spTarget.webSocketDebuggerUrl));
  await spCdp.send("Runtime.enable");
  await spCdp.send("Log.enable");
  await new Promise((r) => setTimeout(r, 900));
  for (const label of ["Queue", "History", "Media"]) {
    await ev(spCdp, `[...document.querySelectorAll('.nav-tab')].find(b => b.textContent.includes('${label}'))?.click()`);
    await new Promise((r) => setTimeout(r, 120));
  }
  assertNoPageErrors(spCdp, "sidepanel.html");

  // 8c. Dashboard
  const dbTarget = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/dashboard.html`, { method: "PUT" })).json();
  const dbCdp = track(new CdpClient(dbTarget.webSocketDebuggerUrl));
  await dbCdp.send("Runtime.enable");
  await dbCdp.send("Log.enable");
  await new Promise((r) => setTimeout(r, 1100));
  await ev(dbCdp, `[...document.querySelectorAll('.studio-list-item')].find(el => el.textContent.toLowerCase().includes('sample'))?.click()`);
  await new Promise((r) => setTimeout(r, 250));
  const chips = await ev(dbCdp, `[...document.querySelectorAll('.preset-chip')].map(b => b.textContent)`);
  assert.deepEqual(chips, ["MP4", "MP3", "HQ GIF", "FLAC"], `Unexpected preset chips: ${JSON.stringify(chips)}`);
  assert.ok(await ev(dbCdp, `document.body.textContent.includes('Frame-accurate trim') && document.body.textContent.includes('EBU R128 loudness norm')`), "Trim/loudnorm checkboxes missing in Dashboard");
  assert.ok(await ev(dbCdp, `Boolean(document.querySelector('.kbd-bar'))`), "Keyboard shortcut bar missing in Dashboard");
  await ev(dbCdp, `[...document.querySelectorAll('.scope-btn')].find(b => b.textContent === 'PowerShell')?.click()`);
  await new Promise((r) => setTimeout(r, 120));
  await ev(dbCdp, `document.querySelector('.engine-pill')?.click()`);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(await ev(dbCdp, `Boolean(document.querySelector('.sf-modal'))`), "Dashboard modal did not open");
  await ev(dbCdp, `[...document.querySelectorAll('.sf-modal button')].find(b => b.textContent === 'Close')?.click()`);
  await new Promise((r) => setTimeout(r, 120));
  await ev(dbCdp, `document.dispatchEvent(new KeyboardEvent('keydown', { key: '?' }))`);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok((await ev(dbCdp, `document.getElementById('sf-toast')?.textContent || ''`)).includes("Shortcuts:"), "Shortcut toast did not appear");
  const prevGifCount = await ev(dbCdp, `new Promise(r => chrome.runtime.sendMessage({type:'sf:get-state'}, s => r((s.state.downloads||[]).filter(j=>j.format==='gif').length)))`);
  await ev(dbCdp, `[...document.querySelectorAll('.preset-chip')].find(b => b.textContent === 'HQ GIF')?.click()`);
  await new Promise((r) => setTimeout(r, 400));
  const afterGifCount = await ev(dbCdp, `new Promise(r => chrome.runtime.sendMessage({type:'sf:get-state'}, s => r((s.state.downloads||[]).filter(j=>j.format==='gif').length)))`);
  assert.ok(afterGifCount > prevGifCount, `HQ GIF preset chip did not queue a GIF job (${prevGifCount} -> ${afterGifCount})`);
  assertNoPageErrors(dbCdp, "dashboard.html");

  // 8d. Options
  const opTarget = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/options.html`, { method: "PUT" })).json();
  const opCdp = track(new CdpClient(opTarget.webSocketDebuggerUrl));
  await opCdp.send("Runtime.enable");
  await opCdp.send("Log.enable");
  await new Promise((r) => setTimeout(r, 900));
  assert.ok(await ev(opCdp, `document.body.textContent.includes('4.1.0')`), "Options diagnostics missing 4.1.0");
  assertNoPageErrors(opCdp, "options.html");
  console.log("  PASS  8. Interactive UI Automation — popup, sidepanel, dashboard & options all passed with 0 errors");

  // Wait for HQ GIF triggered by dashboard click to settle before final DNR check
  await waitForExt(dlDir, seen, ".gif", 35000);
  await new Promise((r) => setTimeout(r, 600));

  // 9. Final Hygiene
  const finalDiag = await sendMsg({ type: "sf:get-diagnostics" });
  assert.equal(finalDiag?.diagnostics?.activeDnrRules, 0, `Final DNR leak: ${finalDiag?.diagnostics?.activeDnrRules}`);
  assertNoPageErrors(swCdp, "service-worker");
  console.log(`  PASS  9. Final Hygiene — v${finalDiag.diagnostics.version}, activeDnrRules=0, 0 SW errors, 0 duplicate menu IDs`);
  console.log("\nALL 9/9 STRESS & INTERACTIVE UI E2E SUITES PASSED!");
} finally {
  for (const c of clients) c.close();
  chromeProc.kill();
  server.close();
  await new Promise((r) => setTimeout(r, 400));
  rmSync(tempDir, { recursive: true, force: true });
}
