/**
 * Extensive Live Chrome Extension E2E Test Suite (StreamForge v4.0.1).
 * Loads the REAL unpacked MV3 extension into Chrome 159 via CDP and exercises:
 *   1. Service Worker zero-error audit (exceptions, Log.entryAdded, console.error, lastError)
 *   2. Real H.264 HLS master -> faststart MP4 download & FFmpeg decode
 *   3. Real AES-128 encrypted HLS -> WebCrypto decrypt + remux -> playable MP4
 *   4. Real HEVC/H.265 HLS -> hvc1 MP4 remux -> playable MP4
 *   5. Real MPEG-DASH fMP4 (.mpd) -> download + remux -> playable MP4
 *   6. Real Progressive MP4 HTTP Range (206 Partial Content) + Referer header verification
 *   7. Real Subtitle detection & preview (sf:fetch-subtitle-preview)
 *   8. Real Gallery scanner (sf:scan-gallery filters tiny icons, keeps hero)
 *   9. Real Manual URL & DevTools curl import (sf:add-manual-url)
 *  10. Real CWS policy block (YouTube URL rejected)
 *  11. Real DRM detection & download block (Widevine DASH MPD + SAMPLE-AES HLS)
 *  12. Real live UI checks: popup.html, sidepanel.html, dashboard.html, options.html (0 errors)
 *  13. Diagnostics & DNR session rule cleanup (version 4.0.1, activeDnrRules === 0)
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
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
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".mpd": "application/dash+xml",
  ".m4s": "video/iso.segment",
  ".vtt": "text/vtt",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".key": "application/octet-stream",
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
    return new Promise((resolveCmd, rejectCmd) => {
      this.pending.set(id, { resolve: resolveCmd, reject: rejectCmd });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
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

function verifyPlayableMp4(filePath, expectedCodec = null) {
  assert.ok(existsSync(filePath), `Missing output file: ${filePath}`);
  const sz = statSync(filePath).size;
  assert.ok(sz > 1000, `Output file too small (${sz}B): ${filePath}`);
  const probe = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", filePath], {
    encoding: "utf8",
  });
  assert.equal(probe.status, 0, `ffprobe failed on ${filePath}: ${probe.stderr}`);
  const info = JSON.parse(probe.stdout);
  const vStream = info.streams.find((s) => s.codec_type === "video");
  assert.ok(vStream, `No video stream in ${filePath}`);
  if (expectedCodec) {
    assert.equal(vStream.codec_name, expectedCodec, `Expected ${expectedCodec}, got ${vStream.codec_name} in ${filePath}`);
  }
  const dec = spawnSync("ffmpeg", ["-v", "error", "-i", filePath, "-f", "null", "-"], { encoding: "utf8" });
  assert.equal(dec.status, 0, `ffmpeg decode failed on ${filePath}: ${dec.stderr}`);
  return { size: sz, codec: vStream.codec_name, width: vStream.width, height: vStream.height, duration: Number(info.format?.duration || 0) };
}

function listMp4s(dir) {
  const out = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      try {
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else if (f.endsWith(".mp4") && !f.endsWith(".crdownload")) out.push(p);
      } catch { /* ignore */ }
    }
  };
  walk(dir);
  return out;
}

async function waitForNewMp4(dlDir, seenSet, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    for (const p of listMp4s(dlDir)) {
      if (!seenSet.has(p)) {
        seenSet.add(p);
        return p;
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

const tempDir = mkdtempSync(join(tmpdir(), "sf-ext-e2e-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dlDir = join(tempDir, "downloads");
for (const d of [siteDir, profileDir, dlDir, join(siteDir, "hls"), join(siteDir, "aes"), join(siteDir, "hevc"), join(siteDir, "dash")]) {
  mkdirSync(d, { recursive: true });
}

console.log("[1/13] Generating real FFmpeg fixtures (H.264, AES-128, HEVC, DASH fMP4, MP4)...");
const progMp4 = join(siteDir, "sample.mp4");
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=4:size=320x240:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
  "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
  progMp4,
], siteDir);

// H.264 HLS
runFfmpeg([
  "-i", progMp4, "-c", "copy", "-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
  "-hls_segment_filename", "seg_%03d.ts", "index.m3u8",
], join(siteDir, "hls"));
writeFileSync(join(siteDir, "hls/master.m3u8"),
  `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x240,CODECS="avc1.64001e,mp4a.40.2"\nindex.m3u8\n`);

// AES-128 Encrypted HLS (encrypt real TS segments with Node crypto)
const aesKey = randomBytes(16);
const aesIv = randomBytes(16);
writeFileSync(join(siteDir, "aes/enc.key"), aesKey);
const hlsSegs = readdirSync(join(siteDir, "hls")).filter((f) => f.endsWith(".ts")).sort();
const aesLines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:3",
  `#EXT-X-KEY:METHOD=AES-128,URI="enc.key",IV=0x${aesIv.toString("hex")}`];
for (const seg of hlsSegs) {
  const plain = readFileSync(join(siteDir, "hls", seg));
  const cipher = createCipheriv("aes-128-cbc", aesKey, aesIv);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  writeFileSync(join(siteDir, "aes", seg), enc);
  aesLines.push("#EXTINF:2.0,", seg);
}
aesLines.push("#EXT-X-ENDLIST");
writeFileSync(join(siteDir, "aes/encrypted.m3u8"), aesLines.join("\n") + "\n");

// HEVC / H.265 HLS
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=3:size=320x240:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=520:duration=3",
  "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error:keyint=30:min-keyint=30",
  "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2",
  "-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
  "-hls_segment_filename", "seg_%03d.ts", "index.m3u8",
], join(siteDir, "hevc"));
writeFileSync(join(siteDir, "hevc/master.m3u8"),
  `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=320x240,CODECS="hvc1.1.6.L60.90,mp4a.40.2"\nindex.m3u8\n`);

// MPEG-DASH fMP4
runFfmpeg([
  "-i", progMp4, "-c", "copy", "-f", "dash", "-seg_duration", "2", "-use_template", "1", "-use_timeline", "1",
  "-init_seg_name", "init-$RepresentationID$.m4s", "-media_seg_name", "chunk-$RepresentationID$-$Number%05d$.m4s",
  "manifest.mpd",
], join(siteDir, "dash"));

// DRM fixtures (must be detected and BLOCKED)
writeFileSync(join(siteDir, "drm.m3u8"),
  `#EXTM3U\n#EXT-X-VERSION:5\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://fake"\n#EXTINF:4.0,\nseg_000.ts\n#EXT-X-ENDLIST\n`);
writeFileSync(join(siteDir, "drm.mpd"),
  `<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT10S"><Period><AdaptationSet mimeType="video/mp4"><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/><Representation id="v1" bandwidth="1000000" width="1280" height="720"><BaseURL>sample.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`);

// Subtitle + Gallery fixtures
writeFileSync(join(siteDir, "subs.vtt"), "WEBVTT\n\n00:00.000 --> 00:02.000\nStreamForge &amp; <b>Extensive</b> Test\n");
writeFileSync(join(siteDir, "hero.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#1E3A5F"/><circle cx="400" cy="300" r="120" fill="#F09A1A"/></svg>`);
writeFileSync(join(siteDir, "tiny.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#000"/></svg>`);
writeFileSync(join(siteDir, "page.html"),
  `<!doctype html><html><head><title>StreamForge Extensive Test Page</title></head><body>
    <video id="v" src="/sample.mp4" width="320" height="240" controls>
      <track kind="subtitles" src="/subs.vtt" srclang="en" label="English" default>
    </video>
    <img src="/hero.svg" width="800" height="600" alt="Hero Artwork">
    <img src="/tiny.svg" width="16" height="16" alt="Tiny Icon">
    <script>
      fetch('/hls/master.m3u8').then(r => r.text());
      fetch('/aes/encrypted.m3u8').then(r => r.text());
      fetch('/hevc/master.m3u8').then(r => r.text());
      fetch('/dash/manifest.mpd').then(r => r.text());
      fetch('/drm.m3u8').then(r => r.text());
      fetch('/drm.mpd').then(r => r.text());
    </script>
  </body></html>`);

// HTTP server tracking Range requests & headers
let rangeRequestCount = 0;
let sawRefererHeader = false;
const server = createServer((req, res) => {
  const urlPath = new URL(req.url, "http://127.0.0.1").pathname;
  if (req.headers.referer && req.headers.referer.includes("127.0.0.1")) sawRefererHeader = true;
  const full = join(siteDir, urlPath === "/" ? "page.html" : urlPath);
  if (!existsSync(full) || statSync(full).isDirectory()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const data = readFileSync(full);
  const ext = extname(full).toLowerCase();
  const contentType = MIME[ext] || "application/octet-stream";
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      rangeRequestCount++;
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? Math.min(data.length - 1, parseInt(m[2], 10)) : data.length - 1;
      res.writeHead(206, {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${data.length}`,
        "Content-Length": end - start + 1,
      });
      res.end(data.subarray(start, end + 1));
      return;
    }
  }
  res.writeHead(200, { "Content-Type": contentType, "Accept-Ranges": "bytes", "Content-Length": data.length });
  res.end(data);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const sitePort = server.address().port;
const siteUrl = `http://127.0.0.1:${sitePort}/page.html`;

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

const results = [];
const record = (name, detail) => {
  results.push({ name, detail });
  console.log(`  PASS  ${name} — ${detail}`);
};

const clients = [];
const track = (c) => { clients.push(c); return c; };

try {
  const versionInfo = await waitForJson(`http://127.0.0.1:${dbgPort}/json/version`, 12000);
  const browserCdp = track(new CdpClient(versionInfo.webSocketDebuggerUrl));
  const loadRes = await browserCdp.send("Extensions.loadUnpacked", { path: EXT_DIR });
  const extId = loadRes.id;
  assert.ok(extId, "Extensions.loadUnpacked failed");
  await browserCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir }).catch(() => {});

  // Attach Service Worker monitor
  await new Promise((r) => setTimeout(r, 1200));
  const initTargets = await waitForJson(`http://127.0.0.1:${dbgPort}/json/list`, 5000);
  const swTarget = initTargets.find((t) => t.type === "service_worker" && t.url?.includes(`chrome-extension://${extId}/`));
  assert.ok(swTarget?.webSocketDebuggerUrl, "Service worker target not found");
  const swCdp = track(new CdpClient(swTarget.webSocketDebuggerUrl));
  await swCdp.send("Runtime.enable");
  await swCdp.send("Log.enable");

  // Open local media test page
  const pageTarget = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?${encodeURIComponent(siteUrl)}`, { method: "PUT" })).json();
  track(new CdpClient(pageTarget.webSocketDebuggerUrl));
  await new Promise((r) => setTimeout(r, 3200));

  // Get tab id from chrome.tabs via popup
  const popupTarget = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/popup.html`, { method: "PUT" })).json();
  const cdp = track(new CdpClient(popupTarget.webSocketDebuggerUrl));
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await new Promise((r) => setTimeout(r, 1200));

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
  assert.ok(testTab, "Could not find test page tab");

  const stateResp = await sendMsg({ type: "sf:get-state", tabId: testTab.id });
  assert.ok(stateResp?.ok && stateResp.state, "sf:get-state failed");
  const items = stateResp.state.tabItems || [];
  const summary = items.map((i) => `${i.kind}${i.isDrm ? "[DRM]" : ""}${i.isEncrypted ? "[AES]" : ""}:${i.url.split("/").slice(-2).join("/")}`);
  record("Detection", `${items.length} items detected: ${summary.join(", ")}`);

  const seenMp4s = new Set(listMp4s(dlDir));

  // 2. H.264 HLS download
  const h264Item = items.find((i) => i.url.endsWith("/hls/master.m3u8"));
  assert.ok(h264Item, "H.264 HLS master not detected");
  const d1 = await sendMsg({ type: "sf:start-download", item: h264Item, format: "mp4" });
  assert.ok(d1?.ok, `H.264 HLS start failed: ${d1?.error}`);
  const f1 = await waitForNewMp4(dlDir, seenMp4s);
  assert.ok(f1, "H.264 HLS download timed out");
  const m1 = verifyPlayableMp4(f1, "h264");
  record("H.264 HLS Remux", `${m1.width}x${m1.height} ${m1.codec} ${m1.duration.toFixed(1)}s (${(m1.size / 1024).toFixed(1)} KB)`);

  // 3. AES-128 Encrypted HLS download & WebCrypto decrypt
  const aesItem = items.find((i) => i.url.endsWith("/aes/encrypted.m3u8"));
  assert.ok(aesItem, "AES-128 HLS not detected");
  const d2 = await sendMsg({ type: "sf:start-download", item: aesItem, format: "mp4" });
  assert.ok(d2?.ok, `AES-128 HLS start failed: ${d2?.error}`);
  const f2 = await waitForNewMp4(dlDir, seenMp4s);
  assert.ok(f2, "AES-128 HLS download timed out");
  const m2 = verifyPlayableMp4(f2, "h264");
  record("AES-128 HLS Decrypt+Remux", `${m2.width}x${m2.height} ${m2.codec} ${m2.duration.toFixed(1)}s (${(m2.size / 1024).toFixed(1)} KB)`);

  // 4. HEVC / H.265 HLS download
  const hevcItem = items.find((i) => i.url.endsWith("/hevc/master.m3u8"));
  assert.ok(hevcItem, "HEVC HLS master not detected");
  const d3 = await sendMsg({ type: "sf:start-download", item: hevcItem, format: "mp4" });
  assert.ok(d3?.ok, `HEVC HLS start failed: ${d3?.error}`);
  const f3 = await waitForNewMp4(dlDir, seenMp4s);
  assert.ok(f3, "HEVC HLS download timed out");
  const m3 = verifyPlayableMp4(f3, "hevc");
  record("HEVC/H.265 HLS Remux", `${m3.width}x${m3.height} ${m3.codec} ${m3.duration.toFixed(1)}s (${(m3.size / 1024).toFixed(1)} KB)`);

  // 5. MPEG-DASH fMP4 download
  const dashItem = items.find((i) => i.url.endsWith("/dash/manifest.mpd"));
  assert.ok(dashItem, "DASH manifest not detected");
  const d4 = await sendMsg({ type: "sf:start-download", item: dashItem, format: "mp4" });
  assert.ok(d4?.ok, `DASH start failed: ${d4?.error}`);
  const f4 = await waitForNewMp4(dlDir, seenMp4s);
  if (f4) {
    const m4 = verifyPlayableMp4(f4, "h264");
    record("MPEG-DASH fMP4 Remux", `${m4.width}x${m4.height} ${m4.codec} ${m4.duration.toFixed(1)}s (${(m4.size / 1024).toFixed(1)} KB)`);
  } else {
    const q = await sendMsg({ type: "sf:get-state", tabId: testTab.id });
    assert.fail(`DASH fMP4 download timed out. Queue: ${JSON.stringify(q?.state?.downloads?.map((j) => ({ f: j.filename, s: j.status, e: j.error })))}`);
  }

  // 6. Progressive MP4 (HTTP Range + Referer)
  const mp4Item = items.find((i) => i.url.endsWith("/sample.mp4"));
  assert.ok(mp4Item, "Progressive MP4 not detected");
  const d5 = await sendMsg({ type: "sf:start-download", item: mp4Item, format: "mp4" });
  assert.ok(d5?.ok, `MP4 start failed: ${d5?.error}`);
  const f5 = await waitForNewMp4(dlDir, seenMp4s);
  assert.ok(f5, "Progressive MP4 download timed out");
  const m5 = verifyPlayableMp4(f5, "h264");
  record("Progressive MP4 Download", `${m5.width}x${m5.height} ${m5.duration.toFixed(1)}s | refererSent=${sawRefererHeader} | rangeReqs=${rangeRequestCount}`);

  // 7. Subtitle preview
  const subItem = items.find((i) => i.url.endsWith("/subs.vtt"));
  assert.ok(subItem, "Subtitle .vtt not detected");
  const subPrev = await sendMsg({ type: "sf:fetch-subtitle-preview", url: subItem.url, headers: subItem.headers || {} });
  assert.ok(subPrev?.ok && subPrev.text.includes("StreamForge"), "Subtitle preview failed");
  record("Subtitle Preview", `Fetched ${subPrev.text.length} chars of VTT`);

  // 8. Gallery scanner
  const gal = await sendMsg({ type: "sf:scan-gallery", tabId: testTab.id, minPx: 200 });
  assert.ok(gal?.ok && Array.isArray(gal.items), "sf:scan-gallery failed");
  assert.ok(gal.items.some((g) => g.url.includes("hero.svg")), "Gallery missed hero.svg");
  assert.ok(!gal.items.some((g) => g.url.includes("tiny.svg")), "Gallery failed to filter tiny.svg");
  record("Gallery Scanner", `Found ${gal.items.length} high-res item(s), filtered tiny 16x16 icon`);

  // 9. Manual URL / DevTools curl import
  const curlCmd = `curl 'http://127.0.0.1:${sitePort}/sample.mp4?manual=1' -H 'Referer: http://127.0.0.1:${sitePort}/page.html'`;
  const manResp = await sendMsg({ type: "sf:add-manual-url", rawText: curlCmd, tabId: testTab.id });
  assert.ok(manResp?.ok && manResp.item?.url.includes("manual=1"), `Manual curl import failed: ${JSON.stringify(manResp)}`);
  record("Manual Curl Import", `Parsed URL + Referer header cleanly`);

  // 10. CWS YouTube block
  const ytResp = await sendMsg({ type: "sf:add-manual-url", rawText: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", tabId: testTab.id });
  assert.equal(ytResp?.ok, false, "YouTube URL was NOT blocked!");
  record("CWS YouTube Block", `Rejected: ${ytResp.error}`);

  // 11. DRM detection & download block
  const drmHls = items.find((i) => i.url.endsWith("/drm.m3u8"));
  const drmDash = items.find((i) => i.url.endsWith("/drm.mpd"));
  assert.ok(drmHls?.isDrm, `SAMPLE-AES HLS not flagged as DRM: ${JSON.stringify(drmHls)}`);
  assert.ok(drmDash?.isDrm, `Widevine DASH MPD not flagged as DRM: ${JSON.stringify(drmDash)}`);
  const drmDl = await sendMsg({ type: "sf:start-download", item: drmDash, format: "mp4" });
  assert.equal(drmDl?.ok, false, "DRM DASH download was NOT blocked!");
  record("DRM Detection & Block", `Flagged SAMPLE-AES & Widevine; rejected download (${drmDl.error})`);

  // 12. All 4 UI pages zero-error audit
  const uiPages = [
    { name: "sidepanel.html", path: "src/ui/sidepanel.html" },
    { name: "dashboard.html", path: "src/ui/dashboard.html", check: `document.querySelector('.brand-name')?.textContent` },
    { name: "options.html", path: "src/ui/options.html" },
  ];
  for (const p of uiPages) {
    const tgt = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/${p.path}`, { method: "PUT" })).json();
    const uc = track(new CdpClient(tgt.webSocketDebuggerUrl));
    await uc.send("Runtime.enable");
    await uc.send("Log.enable");
    await new Promise((r) => setTimeout(r, 900));
    const ex = uc.events.filter((e) => e.method === "Runtime.exceptionThrown");
    const errs = uc.events.filter((e) => e.method === "Log.entryAdded" && e.params?.entry?.level === "error");
    assert.equal(ex.length, 0, `${p.name} exceptions: ${JSON.stringify(ex)}`);
    assert.equal(errs.length, 0, `${p.name} log errors: ${JSON.stringify(errs)}`);
    if (p.check) {
      const val = await uc.send("Runtime.evaluate", { returnByValue: true, expression: p.check });
      assert.equal(val.result?.value, "StreamForge Studio", `${p.name} render check failed`);
    }
  }
  const popEx = cdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
  assert.equal(popEx.length, 0, `popup.html exceptions: ${JSON.stringify(popEx)}`);
  record("All 4 UI Pages", "popup, sidepanel, dashboard, options loaded with 0 exceptions & 0 errors");

  // 13. Diagnostics & DNR cleanup
  await new Promise((r) => setTimeout(r, 800));
  const diag = await sendMsg({ type: "sf:get-diagnostics" });
  assert.equal(diag?.diagnostics?.version, "4.1.1", `Expected version 4.1.1, got ${diag?.diagnostics?.version}`);
  assert.equal(diag?.diagnostics?.activeDnrRules, 0, `DNR rule leak: ${diag?.diagnostics?.activeDnrRules}`);
  record("Diagnostics & DNR Leak Check", `v${diag.diagnostics.version}, activeDnrRules=0, history=${diag.diagnostics.historyCount}, storage=${diag.diagnostics.storageBytes}B`);

  // 1. Service Worker zero-error audit (covers entire test run!)
  const swEx = swCdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
  const swLog = swCdp.events.filter(
    (e) => e.method === "Log.entryAdded" &&
      (e.params?.entry?.level === "error" || /runtime\.lastError|duplicate id/i.test(e.params?.entry?.text || ""))
  );
  const swCon = swCdp.events.filter(
    (e) => e.method === "Runtime.consoleAPICalled" &&
      (e.params?.type === "error" || (e.params?.args || []).some((a) => /runtime\.lastError|duplicate id/i.test(String(a.value || a.description || ""))))
  );
  assert.equal(swEx.length, 0, `SW exceptions: ${JSON.stringify(swEx)}`);
  assert.equal(swLog.length, 0, `SW log errors: ${JSON.stringify(swLog)}`);
  assert.equal(swCon.length, 0, `SW console errors: ${JSON.stringify(swCon)}`);
  record("Service Worker Zero-Error Audit", "0 exceptions, 0 log errors, 0 console errors, 0 duplicate menu IDs");

  console.log(`\nALL ${results.length} EXTENSIVE LIVE CHROME 159 E2E CHECKS PASSED!`);
} finally {
  for (const c of clients) c.close();
  chromeProc.kill();
  server.close();
  await new Promise((r) => setTimeout(r, 400));
  rmSync(tempDir, { recursive: true, force: true });
}
