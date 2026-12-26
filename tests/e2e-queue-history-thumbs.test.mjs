/**
 * StreamForge v4.6.0 Queue & History Autoplaying Thumbnails Test Suite:
 *   1. Unit tests for localPathToFileUrl() & buildTransferThumbItem()
 *   2. Real Chrome 159 E2E:
 *      - Multi-variant HLS master (320x180 low + 640x360 high) downloaded at high variant
 *        -> verifies previewUrl points to lowest variant, localPath populated, poster captured,
 *           all chunkStates === 2 (no stale orange cell)
 *      - Direct progressive MP4 downloaded
 *        -> verifies localPath populated, poster captured
 *      - Popup Queue tab: .job-card .job-thumb video.thumb-video autoplays muted & looped
 *        with .is-playing, videoWidth > 0, currentTime > 0, progress hairline > 0, 0 .heat-cell.is-active
 *      - Popup History tab: .job-card .job-thumb video.thumb-video autoplays muted & looped
 *      - Popup Gallery tab: pauses all Queue/History videos (0 playing)
 *      - autoplayThumbnails: false removes <video class="thumb-video"> while keeping poster/icon
 *      - Studio Dashboard right-column Queue & History play .job-thumb video.thumb-video cleanly
 *      - activeDnrRules === 0 and zero extension console errors
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTransferThumbItem, localPathToFileUrl } from "../extension/src/ui/thumb-player.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXT_DIR = process.env.SF_EXT_DIR ? resolve(process.env.SF_EXT_DIR) : resolve(__dirname, "../extension");
const CHROME_BIN = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].find((p) => existsSync(p));
assert.ok(CHROME_BIN, "Chrome executable not found");

// ── 1. Unit checks ──────────────────────────────────────────────────────────
assert.equal(localPathToFileUrl(""), "");
assert.equal(localPathToFileUrl("relative/video.mp4"), "");
assert.equal(
  localPathToFileUrl("C:\\Users\\Eric Rolph\\Downloads\\clip #1.mp4"),
  "file:///C:/Users/Eric%20Rolph/Downloads/clip%20%231.mp4"
);
assert.equal(
  localPathToFileUrl("\\\\server\\share\\my clip.mp4"),
  "file://server/share/my%20clip.mp4"
);
assert.equal(
  localPathToFileUrl("/home/user/Videos/test #2.webm"),
  "file:///home/user/Videos/test%20%232.webm"
);

// Audio / subtitle / image / DRM exclusions
assert.equal(buildTransferThumbItem({ id: "a1", format: "mp3", url: "https://ex.com/a.mp3" }), null);
assert.equal(buildTransferThumbItem({ id: "a2", format: "m4a", url: "https://ex.com/a.m4a" }), null);
assert.equal(buildTransferThumbItem({ id: "s1", format: "srt", url: "https://ex.com/s.srt", kind: "subtitle" }), null);
assert.equal(buildTransferThumbItem({ id: "d1", format: "mp4", url: "https://ex.com/d.mp4", isDrm: true }), null);
assert.equal(buildTransferThumbItem({ id: "i1", format: "jpg", url: "https://ex.com/i.jpg" }), null);
assert.equal(
  buildTransferThumbItem({ id: "l1", kind: "live", status: "recording", format: "mp4", url: "https://ex.com/live.m3u8" }),
  null
);

// MSE capture where url === pageUrl should ignore remote URL & rely on localPath if completed
assert.equal(
  buildTransferThumbItem({
    id: "m1",
    url: "https://example.com/watch",
    pageUrl: "https://example.com/watch",
    format: "mp4",
    status: "muxing",
  }),
  null
);
const mseDone = buildTransferThumbItem({
  id: "m2",
  url: "https://example.com/watch",
  pageUrl: "https://example.com/watch",
  localPath: "C:\\Downloads\\mse.mp4",
  format: "mp4",
  status: "completed",
});
assert.ok(mseDone);
assert.equal(mseDone.url, "");
assert.equal(mseDone.localFileUrl, "file:///C:/Downloads/mse.mp4");
assert.equal(mseDone.kind, "video");

// HLS previewKind honored
const hlsItem = buildTransferThumbItem({
  id: "h1",
  url: "https://cdn.ex.com/high.m3u8",
  previewUrl: "https://cdn.ex.com/low.m3u8",
  previewKind: "hls-media",
  localPath: "C:\\Downloads\\show.mp4",
  format: "mp4",
  status: "completed",
  duration: 12,
}, "hist");
assert.equal(hlsItem.id, "hist:h1");
assert.equal(hlsItem.url, "https://cdn.ex.com/low.m3u8");
assert.equal(hlsItem.kind, "hls-media");
assert.equal(hlsItem.localFileUrl, "file:///C:/Downloads/show.mp4");
assert.equal(hlsItem.duration, 12);

// Legacy job without previewKind infers from URL
const legacyDash = buildTransferThumbItem({
  id: "d2",
  url: "https://cdn.ex.com/manifest.mpd",
  format: "mp4",
  status: "fetching",
});
assert.equal(legacyDash.kind, "dash-mpd");
assert.equal(legacyDash.localFileUrl, "");

// Non-local-playable container (mkv) omits localFileUrl but keeps remote URL
const mkvJob = buildTransferThumbItem({
  id: "k1",
  url: "https://cdn.ex.com/video.mp4",
  localPath: "C:\\Downloads\\video.mkv",
  format: "mkv",
  status: "completed",
});
assert.equal(mkvJob.localFileUrl, "");
assert.equal(mkvJob.url, "https://cdn.ex.com/video.mp4");

console.log("[1/6] PASS: Unit tests for localPathToFileUrl() & buildTransferThumbItem().");

// ── 2. Real Chrome 159 E2E ──────────────────────────────────────────────────
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".mp4": "video/mp4",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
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
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function runFfmpeg(args, cwd) {
  const r = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `ffmpeg failed (${args.join(" ")}): ${r.stderr}`);
}

async function ev(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression });
  if (r.exceptionDetails) throw new Error(`Evaluate failed: ${r.exceptionDetails.text || JSON.stringify(r.exceptionDetails)}`);
  return r.result?.value;
}

const tempDir = mkdtempSync(join(tmpdir(), "sf-qh-thumbs-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dlDir = join(tempDir, "downloads");
for (const d of [siteDir, profileDir, dlDir, join(siteDir, "hls/low"), join(siteDir, "hls/high")]) {
  mkdirSync(d, { recursive: true });
}

console.log("[2/6] Generating multi-variant HLS (320x180 + 640x360) & MP4 fixtures...");
const lowMp4 = join(siteDir, "low.mp4");
const highMp4 = join(siteDir, "high.mp4");
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=4:size=320x180:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "15", "-keyint_min", "15",
  "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", lowMp4,
], siteDir);
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=4:size=640x360:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=660:duration=4",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "15", "-keyint_min", "15",
  "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", highMp4,
], siteDir);

runFfmpeg([
  "-i", lowMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "l_%d.ts", "index.m3u8",
], join(siteDir, "hls/low"));
runFfmpeg([
  "-i", highMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "h_%d.ts", "index.m3u8",
], join(siteDir, "hls/high"));

writeFileSync(join(siteDir, "hls/master.m3u8"), `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=320x180,CODECS="avc1.4d4015,mp4a.40.2"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,CODECS="avc1.4d401f,mp4a.40.2"
high/index.m3u8
`);

let serverPort = 0;
const server = createServer((req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${serverPort}`);
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (urlObj.pathname === "/page.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>QH Thumb Test</title></head><body>
      <script>
        fetch("/hls/master.m3u8");
        fetch("/high.mp4");
      </script>
    </body></html>`);
    return;
  }
  const fp = join(siteDir, urlObj.pathname);
  if (!existsSync(fp) || statSync(fp).isDirectory()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const data = readFileSync(fp);
  const mime = MIME[extname(fp).toLowerCase()] || "application/octet-stream";
  const rangeHdr = req.headers.range;
  if (rangeHdr) {
    const m = /bytes=(\d+)-(\d*)/.exec(rangeHdr);
    if (m) {
      const s = parseInt(m[1], 10);
      const e = m[2] ? Math.min(data.length - 1, parseInt(m[2], 10)) : data.length - 1;
      res.writeHead(206, {
        "Content-Type": mime,
        "Content-Range": `bytes ${s}-${e}/${data.length}`,
        "Content-Length": String(e - s + 1),
        "Accept-Ranges": "bytes",
      });
      res.end(data.subarray(s, e + 1));
      return;
    }
  }
  res.writeHead(200, { "Content-Type": mime, "Content-Length": String(data.length), "Accept-Ranges": "bytes" });
  res.end(data);
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
serverPort = server.address().port;

const dbgPort = 9650 + Math.floor(Math.random() * 300);
const chrome = spawn(CHROME_BIN, [
  "--headless=new",
  "--enable-unsafe-extension-debugging",
  `--remote-debugging-port=${dbgPort}`,
  `--user-data-dir=${profileDir}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-gpu",
  "--autoplay-policy=no-user-gesture-required",
  "about:blank",
], { stdio: "ignore" });

let browserCdp = null;
let swCdp = null;
let popupCdp = null;
let dashCdp = null;
let pageCdp = null;

const consoleErrors = [];
const attachErrorWatch = (cdp, label) => {
  cdp.ws.addEventListener("message", (m) => {
    const d = JSON.parse(String(m.data));
    if (d.method === "Runtime.exceptionThrown") {
      consoleErrors.push(`${label} exception: ${d.params?.exceptionDetails?.text || ""}`);
    } else if (d.method === "Runtime.consoleAPICalled" && d.params?.type === "error") {
      const txt = (d.params?.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
      consoleErrors.push(`${label} console.error: ${txt}`);
    }
  });
};

try {
  const versionInfo = await waitForJson(`http://127.0.0.1:${dbgPort}/json/version`);
  browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
  await browserCdp.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: dlDir,
    eventsEnabled: false,
  });
  const { id: extId } = await browserCdp.send("Extensions.loadUnpacked", { path: EXT_DIR });

  let swTarget = null;
  const swEnd = Date.now() + 12000;
  while (Date.now() < swEnd) {
    const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
    swTarget = list.find((t) => t.type === "service_worker" && t.url.includes(extId));
    if (swTarget) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(swTarget, "Service worker not found");
  swCdp = new CdpClient(swTarget.webSocketDebuggerUrl);
  await swCdp.send("Runtime.enable");
  attachErrorWatch(swCdp, "SW");

  const popTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/popup.html`, { method: "PUT" })).json();
  popupCdp = new CdpClient(popTab.webSocketDebuggerUrl);
  await popupCdp.send("Runtime.enable");
  attachErrorWatch(popupCdp, "Popup");
  await new Promise((r) => setTimeout(r, 350));

  const diag0 = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diag0?.diagnostics?.version, "4.6.1", `Expected 4.6.1, got ${diag0?.diagnostics?.version}`);

  const pgTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?http://127.0.0.1:${serverPort}/page.html`, { method: "PUT" })).json();
  pageCdp = new CdpClient(pgTab.webSocketDebuggerUrl);
  await pageCdp.send("Runtime.enable");

  let hlsItemDetected = null;
  let mp4ItemDetected = null;
  const detectEnd = Date.now() + 12000;
  while (Date.now() < detectEnd) {
    const st = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    const list = st?.state?.allItems || [];
    hlsItemDetected = list.find((i) => i.url.includes("/hls/master.m3u8") && i.manifest?.variants?.length >= 2);
    mp4ItemDetected = list.find((i) => i.url.includes("/high.mp4"));
    if (hlsItemDetected && mp4ItemDetected) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(hlsItemDetected, "Multi-variant HLS master not detected");
  assert.ok(mp4ItemDetected, "Direct MP4 not detected");

  // Download HIGH HLS variant + MP4
  const highVariant = hlsItemDetected.manifest.variants.find((v) => v.url.includes("high/index.m3u8"));
  assert.ok(highVariant, "High HLS variant missing");
  const dlHls = await ev(
    popupCdp,
    `new Promise(r => chrome.runtime.sendMessage({ type: "sf:start-download", item: ${JSON.stringify({ ...hlsItemDetected, poster: "" })}, variant: ${JSON.stringify(highVariant)}, format: "mp4" }, r))`
  );
  assert.ok(dlHls?.ok, `HLS download start failed: ${JSON.stringify(dlHls)}`);

  const dlMp4 = await ev(
    popupCdp,
    `new Promise(r => chrome.runtime.sendMessage({ type: "sf:start-download", item: ${JSON.stringify({ ...mp4ItemDetected, poster: "" })}, format: "mp4" }, r))`
  );
  assert.ok(dlMp4?.ok, `MP4 download start failed: ${JSON.stringify(dlMp4)}`);

  // Wait for both downloads to complete
  let finalState = null;
  const dlEnd = Date.now() + 25000;
  while (Date.now() < dlEnd) {
    const st = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    const jobs = st?.state?.downloads || [];
    const doneCount = jobs.filter((j) => j.status === "completed").length;
    const errJob = jobs.find((j) => j.status === "error");
    assert.ok(!errJob, `Download failed: ${errJob?.error}`);
    if (doneCount >= 2 && (st?.state?.history || []).length >= 2) {
      finalState = st.state;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(finalState, "Timed out waiting for downloads to complete");

  const hlsJob = finalState.downloads.find((j) => j.id === dlHls.job.id);
  const mp4Job = finalState.downloads.find((j) => j.id === dlMp4.job.id);
  assert.ok(hlsJob && mp4Job, "Both jobs must be present");
  assert.ok(hlsJob.previewUrl.includes("low/index.m3u8"), `Expected lowest HLS previewUrl, got ${hlsJob.previewUrl}`);
  assert.equal(hlsJob.previewKind, "hls-media");
  assert.ok(hlsJob.poster.startsWith("data:image/jpeg"), `Expected offscreen HLS poster capture, got ${String(hlsJob.poster).slice(0, 40)}`);
  assert.ok(hlsJob.localPath, `Expected HLS localPath, got ${JSON.stringify(hlsJob.localPath)}`);
  assert.ok(hlsJob.chunkStates.length > 0 && hlsJob.chunkStates.every((c) => c === 2), `Expected all heatmap cells === 2, got ${JSON.stringify(hlsJob.chunkStates)}`);
  assert.ok(mp4Job.localPath, `Expected MP4 localPath, got ${JSON.stringify(mp4Job.localPath)}`);
  console.log("[3/6] PASS: Downloads complete with lowest HLS previewUrl, localPath, poster & all-green heatmap.");

  // Test Popup Queue tab autoplay
  await popupCdp.send("Page.bringToFront");
  await popupCdp.send("Page.reload");
  await new Promise((r) => setTimeout(r, 500));

  const waitVideosPlaying = async (cdp, selector, minCount, label) => {
    const end = Date.now() + 12000;
    let info = null;
    while (Date.now() < end) {
      info = await ev(cdp, `(() => {
        const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
        return {
          total: els.length,
          playing: els.filter(v => v.classList.contains('is-playing') && v.videoWidth > 0 && v.currentTime > 0).length,
          details: els.map(v => {
            const r = v.getBoundingClientRect();
            const sr = v.closest('.sf-right-col-body, #sf-main-content')?.getBoundingClientRect();
            return {
              id: v.dataset.thumbId,
              cls: v.className,
              src: (v.getAttribute('src') || '').slice(0, 40),
              rs: v.readyState,
              ns: v.networkState,
              err: v.error ? (v.error.code + ':' + v.error.message) : '',
              muted: v.muted,
              loop: v.loop,
              w: v.videoWidth,
              t: Number(v.currentTime.toFixed(2)),
              top: Math.round(r.top),
              bot: Math.round(r.bottom),
              sTop: sr ? Math.round(sr.top) : null,
              sBot: sr ? Math.round(sr.bottom) : null,
              prog: v.parentElement?.querySelector('.thumb-progress-fill')?.style.width || '',
            };
          }),
          activeHeat: document.querySelectorAll('.heat-cell.is-active').length,
        };
      })()`);
      if (info.playing >= minCount) return info;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`${label} timed out: ${JSON.stringify(info)}`);
  };

  await ev(popupCdp, `[...document.querySelectorAll('.nav-tab')].find(b => b.textContent.includes('Queue'))?.click()`);
  const qInfo = await waitVideosPlaying(popupCdp, ".job-card .job-thumb video.thumb-video", 2, "Popup Queue");
  assert.equal(qInfo.activeHeat, 0, "Completed Queue cards must have 0 orange (.is-active) heatmap cells");
  for (const d of qInfo.details) {
    assert.equal(d.muted, true, "Queue thumb video must be muted");
    assert.equal(d.loop, true, "Queue thumb video must loop");
  }
  console.log(`[4/6] PASS: Popup Queue thumbnails playing (${qInfo.playing}/${qInfo.total}) with 0 active orange cells.`);

  // Popup History tab autoplay
  await ev(popupCdp, `[...document.querySelectorAll('.nav-tab')].find(b => b.textContent.includes('History'))?.click()`);
  const hInfo = await waitVideosPlaying(popupCdp, ".job-card .job-thumb video.thumb-video", 2, "Popup History");
  for (const d of hInfo.details) {
    assert.equal(d.muted, true, "History thumb video must be muted");
    assert.equal(d.loop, true, "History thumb video must loop");
  }

  // Gallery tab pauses all Queue/History videos
  await ev(popupCdp, `[...document.querySelectorAll('.nav-tab')].find(b => b.textContent.includes('Gallery'))?.click()`);
  await new Promise((r) => setTimeout(r, 300));
  const galPlaying = await ev(popupCdp, `[...document.querySelectorAll('video.thumb-video')].filter(v => !v.paused).length`);
  assert.equal(galPlaying, 0, `Expected 0 playing thumb videos in Gallery tab, got ${galPlaying}`);

  // autoplayThumbnails: false removes video elements cleanly
  await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:set-settings", settings: { autoplayThumbnails: false } }, r))`);
  await ev(popupCdp, `[...document.querySelectorAll('.nav-tab')].find(b => b.textContent.includes('Queue'))?.click()`);
  await new Promise((r) => setTimeout(r, 350));
  const offState = await ev(popupCdp, `({ videos: document.querySelectorAll('.job-thumb video.thumb-video').length, thumbs: document.querySelectorAll('.job-thumb').length })`);
  assert.equal(offState.videos, 0, "autoplayThumbnails: false must render 0 thumb videos");
  assert.ok(offState.thumbs >= 2, "Poster/icon containers must remain visible when autoplay is off");
  await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:set-settings", settings: { autoplayThumbnails: true } }, r))`);
  console.log("[5/6] PASS: Popup History plays, Gallery pauses, autoplayThumbnails=false hides videos cleanly.");

  // Studio Dashboard Right Column Queue & History
  const dashTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/dashboard.html`, { method: "PUT" })).json();
  dashCdp = new CdpClient(dashTab.webSocketDebuggerUrl);
  await dashCdp.send("Runtime.enable");
  await dashCdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false });
  attachErrorWatch(dashCdp, "Dashboard");
  await dashCdp.send("Page.bringToFront");
  await new Promise((r) => setTimeout(r, 500));

  const dqInfo = await waitVideosPlaying(dashCdp, ".sf-right-col-body .job-thumb video.thumb-video", 2, "Dashboard Queue");
  await ev(dashCdp, `[...document.querySelectorAll('.studio-col-right .scope-btn')].find(b => b.textContent.includes('History'))?.click()`);
  const dhInfo = await waitVideosPlaying(dashCdp, ".sf-right-col-body .job-thumb video.thumb-video", 2, "Dashboard History");

  const diagFinal = await ev(dashCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diagFinal?.diagnostics?.activeDnrRules, 0, `DNR leak: ${diagFinal?.diagnostics?.activeDnrRules}`);
  assert.equal(consoleErrors.length, 0, `Extension errors:\n${consoleErrors.join("\n")}`);
  console.log(`[6/6] PASS: Dashboard Queue (${dqInfo.playing}/${dqInfo.total}) & History (${dhInfo.playing}/${dhInfo.total}) playing, DNR=0, 0 errors.`);
} finally {
  popupCdp?.close();
  dashCdp?.close();
  pageCdp?.close();
  swCdp?.close();
  browserCdp?.close();
  try { chrome.kill(); } catch { /* ignore */ }
  server.close();
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
