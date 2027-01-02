/**
 * StreamForge v4.5.0 Live Chrome 159 Autoplaying Mini-Thumbnail E2E Suite:
 *   1. Full-video autoplay across ALL 4 formats (Progressive MP4, HLS TS, HLS fMP4 + SSAI ad strip, DASH fMP4)
 *      + X/Twitter ?v=cfc and /pl/mp4a/ duplicate child collapse check
 *   2. Strict CPU / concurrency cap (<= 3 active simultaneously out of 6 items)
 *      + expanding .preview-deck pauses that item's mini-thumb
 *      + autoplayThumbnails: false cleanly disables active mini-thumbs
 *   3. Real-world live video.twimg.com mini-thumbnail autoplay (lowest-bitrate video-only fMP4)
 *   4. Strict hygiene: activeDnrRules === 0, 0 SW/UI errors, version === "4.6.0"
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
  ".m3u8": "application/vnd.apple.mpegurl",
  ".mpd": "application/dash+xml",
  ".ts": "video/mp2t",
  ".m4s": "video/iso.segment",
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

const tempDir = mkdtempSync(join(tmpdir(), "sf-thumb-auto-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dirs = [
  siteDir,
  profileDir,
  join(siteDir, "hls-ts"),
  join(siteDir, "hls-fmp4/ad"),
  join(siteDir, "hls-fmp4/main"),
  join(siteDir, "dash"),
  join(siteDir, "amplify_video/2136337948304154794/pl/avc1/320x240"),
  join(siteDir, "amplify_video/2136337948304154794/pl/mp4a/128000"),
];
for (const d of dirs) mkdirSync(d, { recursive: true });

console.log("[1/5] Generating multi-segment MP4, HLS TS, HLS fMP4 (SSAI) & DASH fixtures...");
const vid3s = join(siteDir, "prog.mp4");
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=3:size=320x240:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "15", "-keyint_min", "15",
  "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", vid3s,
], siteDir);
const vidAd = join(siteDir, "ad1s.mp4");
runFfmpeg([
  "-f", "lavfi", "-i", "color=c=0xd62828:duration=1:size=160x120:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=880:duration=1",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "15",
  "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", vidAd,
], siteDir);

// HLS MPEG-TS (3 x 1s)
runFfmpeg([
  "-i", vid3s, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "t_%d.ts", "stream.m3u8",
], join(siteDir, "hls-ts"));

// HLS fMP4 with SSAI ad (#EXT-X-CUE-OUT..#EXT-X-CUE-IN) + main 3s
runFfmpeg([
  "-i", vidAd, "-c", "copy", "-f", "hls", "-hls_segment_type", "fmp4",
  "-hls_fmp4_init_filename", "init_ad.mp4", "-hls_time", "1", "-hls_list_size", "0",
  "-hls_segment_filename", "ad_%d.m4s", "ad.m3u8",
], join(siteDir, "hls-fmp4/ad"));
runFfmpeg([
  "-i", vid3s, "-c", "copy", "-f", "hls", "-hls_segment_type", "fmp4",
  "-hls_fmp4_init_filename", "init_main.mp4", "-hls_time", "1", "-hls_list_size", "0",
  "-hls_segment_filename", "m_%d.m4s", "main.m3u8",
], join(siteDir, "hls-fmp4/main"));
const adSegs = readdirSync(join(siteDir, "hls-fmp4/ad")).filter((f) => f.endsWith(".m4s")).sort();
const mainSegs = readdirSync(join(siteDir, "hls-fmp4/main")).filter((f) => f.endsWith(".m4s")).sort();
writeFileSync(join(siteDir, "hls-fmp4/ssai.m3u8"), `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:2
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-CUE-OUT:1.0
#EXT-X-MAP:URI="ad/init_ad.mp4"
${adSegs.map((f) => `#EXTINF:1.0,\nad/${f}`).join("\n")}
#EXT-X-CUE-IN
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="main/init_main.mp4"
${mainSegs.map((f) => `#EXTINF:1.0,\nmain/${f}`).join("\n")}
#EXT-X-ENDLIST
`);

// X/Twitter duplicate child playlist simulation
const xPlDir = join(siteDir, "amplify_video/2136337948304154794/pl");
writeFileSync(join(xPlDir, "master.m3u8"), `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-128000",NAME="Audio",URI="mp4a/128000/audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=320x240,CODECS="avc1.4d4015,mp4a.40.2",AUDIO="audio-128000"
avc1/320x240/video.m3u8
`);
writeFileSync(join(xPlDir, "avc1/320x240/video.m3u8"), `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1.0,\n../../../../hls-ts/t_0.ts\n#EXT-X-ENDLIST\n`);
writeFileSync(join(xPlDir, "mp4a/128000/audio.m3u8"), `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1.0,\n../../../../hls-ts/t_0.ts\n#EXT-X-ENDLIST\n`);

// DASH fMP4 (3 x 1s)
runFfmpeg([
  "-i", vid3s, "-map", "0:v", "-map", "0:a", "-c", "copy",
  "-f", "dash", "-seg_duration", "1",
  "-init_seg_name", "init_$RepresentationID$.m4s",
  "-media_seg_name", "seg_$RepresentationID$_$Number$.m4s",
  "manifest.mpd",
], join(siteDir, "dash"));

// Extra progressive MP4 copies for concurrency cap check (total 6+ items)
writeFileSync(join(siteDir, "prog2.mp4"), readFileSync(vid3s));
writeFileSync(join(siteDir, "prog3.mp4"), readFileSync(vid3s));
writeFileSync(join(siteDir, "prog4.mp4"), readFileSync(vid3s));

let serverPort = 0;
const server = createServer((req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${serverPort}`);
  const pathname = urlObj.pathname;
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (pathname === "/page.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Autoplay Test</title></head><body>
      <script>
        fetch("/prog.mp4");
        fetch("/hls-ts/stream.m3u8");
        fetch("/hls-fmp4/ssai.m3u8");
        fetch("/dash/manifest.mpd");
        fetch("/prog2.mp4");
        fetch("/prog3.mp4");
        fetch("/prog4.mp4");
        fetch("/amplify_video/2136337948304154794/pl/master.m3u8?tag=29&v=cfc");
        fetch("/amplify_video/2136337948304154794/pl/avc1/320x240/video.m3u8?v=cfc");
        fetch("/amplify_video/2136337948304154794/pl/mp4a/128000/audio.m3u8?v=cfc");
      </script>
    </body></html>`);
    return;
  }
  const fp = join(siteDir, pathname);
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
      res.writeHead(206, { "Content-Type": mime, "Content-Range": `bytes ${s}-${e}/${data.length}`, "Content-Length": String(e - s + 1), "Accept-Ranges": "bytes" });
      res.end(data.subarray(s, e + 1));
      return;
    }
  }
  res.writeHead(200, { "Content-Type": mime, "Content-Length": String(data.length), "Accept-Ranges": "bytes" });
  res.end(data);
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
serverPort = server.address().port;

const dbgPort = 9600 + Math.floor(Math.random() * 350);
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
let pageCdp = null;

try {
  const versionInfo = await waitForJson(`http://127.0.0.1:${dbgPort}/json/version`);
  browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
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
  await swCdp.send("Log.enable");

  const popTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/popup.html`, { method: "PUT" })).json();
  popupCdp = new CdpClient(popTab.webSocketDebuggerUrl);
  await popupCdp.send("Runtime.enable");
  await popupCdp.send("Page.bringToFront");
  await new Promise((r) => setTimeout(r, 400));

  const diag0 = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diag0?.diagnostics?.version, "4.6.2", `Expected 4.6.2, got ${diag0?.diagnostics?.version}`);

  const pgTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?http://127.0.0.1:${serverPort}/page.html`, { method: "PUT" })).json();
  pageCdp = new CdpClient(pgTab.webSocketDebuggerUrl);
  await pageCdp.send("Runtime.enable");

  // Wait for manifests to enrich
  let allItems = [];
  const waitEnd = Date.now() + 10000;
  while (Date.now() < waitEnd) {
    const st = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    const list = st?.state?.allItems || [];
    const ready = ["/prog.mp4", "/hls-ts/stream.m3u8", "/hls-fmp4/ssai.m3u8", "/dash/manifest.mpd", "/amplify_video/2136337948304154794/pl/master.m3u8"].every(
      (u) => list.some((i) => i.url.includes(u) && (u.endsWith(".mp4") || i.manifest))
    );
    if (ready) { allItems = list; break; }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(allItems.length >= 6, `Expected >=6 items, got ${allItems.length}`);
  const xKids = allItems.filter((i) => i.url.includes("2136337948304154794/pl/avc1/") || i.url.includes("2136337948304154794/pl/mp4a/"));
  assert.equal(xKids.length, 0, `X child playlists leaked: ${xKids.map((i) => i.url).join(", ")}`);
  console.log("[2/5] PASS: X/Twitter ?v=cfc & /pl/mp4a/ /pl/avc1/ child playlists collapsed to 1 master.");

  // Helper to verify autoplay in popup for a filtered view
  await popupCdp.send("Page.bringToFront");
  await popupCdp.send("Page.reload");
  await new Promise((r) => setTimeout(r, 600));
  await ev(popupCdp, `document.querySelectorAll('.scope-btn')[1]?.click()`);
  await new Promise((r) => setTimeout(r, 400));

  const checkFormatAutoplay = async (filterText, label) => {
    await ev(popupCdp, `(() => { const inp = document.getElementById('sf-search-input'); inp.value = ${JSON.stringify(filterText)}; inp.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    let state = null;
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      state = await ev(popupCdp, `(() => {
        const v = document.querySelector('video.thumb-video');
        return v ? { paused: v.paused, rs: v.readyState, t: v.currentTime, playingCls: v.classList.contains('is-playing'), dur: Number.isFinite(v.duration) ? v.duration : 0 } : null;
      })()`);
      if (state && !state.paused && state.rs >= 2 && state.t > 1.25 && state.playingCls) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(state && !state.paused && state.rs >= 2 && state.playingCls && state.t > 1.25, `${label} failed full-video autoplay: ${JSON.stringify(state)}`);
    console.log(`   PASS: ${label} autoplaying in thumbnail (t=${state.t.toFixed(2)}s, dur=${state.dur.toFixed(2)}s, rs=${state.rs})`);
  };

  console.log("[3/5] Testing full-video autoplay across MP4, HLS TS, HLS fMP4 (SSAI) & DASH...");
  await checkFormatAutoplay("stream.m3u8", "HLS MPEG-TS");
  await checkFormatAutoplay("ssai.m3u8", "HLS fMP4 (SSAI)");
  await checkFormatAutoplay("manifest.mpd", "DASH fMP4");
  await checkFormatAutoplay("prog.mp4", "Progressive MP4");

  // Concurrency cap check (clear filter so all 6+ items mount)
  await ev(popupCdp, `(() => { const inp = document.getElementById('sf-search-input'); inp.value = ''; inp.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await new Promise((r) => setTimeout(r, 1200));
  const conc = await ev(popupCdp, `(() => {
    const slots = document.querySelectorAll('[data-thumb-id]:not(video)').length;
    const vids = [...document.querySelectorAll('video.thumb-video')];
    return { slots, total: vids.length, active: vids.filter(v => !v.paused).length };
  })()`);
  assert.ok(conc.slots >= 6, `Expected >=6 autoplay-ready thumb slots, got ${conc.slots}`);
  assert.ok(conc.total <= 3, `Lazy pool cap violated: ${conc.total} <video> elements mounted (max=3)`);
  assert.ok(conc.active <= 3, `CPU cap violated: ${conc.active} thumb videos playing simultaneously (max=3)`);

  // Expanding preview deck pauses that item's mini-thumb
  const pauseCheck = await ev(popupCdp, `(async () => {
    const card = [...document.querySelectorAll('.media-strip')].find(c => c.querySelector('video.thumb-video') && !c.querySelector('video.thumb-video').paused);
    if (!card) return { skipped: true };
    const id = card.querySelector('video.thumb-video').dataset.thumbId;
    card.querySelector('.thumb-wrap.is-clickable')?.click();
    await new Promise(r => setTimeout(r, 350));
    const mini = document.querySelector(\`video.thumb-video[data-thumb-id="\${id}"]\`);
    return { paused: mini ? mini.paused : true };
  })()`);
  assert.equal(pauseCheck.paused, true, `Mini-thumb did not pause when preview deck opened: ${JSON.stringify(pauseCheck)}`);

  // Toggle autoplayThumbnails: false cleanly removes autoplay videos
  await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:set-settings", settings: { autoplayThumbnails: false } }, r))`);
  await new Promise((r) => setTimeout(r, 450));
  const offCount = await ev(popupCdp, `document.querySelectorAll('video.thumb-video:not([paused])').length && [...document.querySelectorAll('video.thumb-video')].filter(v => !v.paused).length`);
  assert.equal(offCount, 0, `Autoplay remained active after setting autoplayThumbnails=false: ${offCount}`);
  await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:set-settings", settings: { autoplayThumbnails: true } }, r))`);
  console.log(`[4/5] PASS: Concurrency cap (${conc.active}/${conc.total} active ≤3), preview-deck pause & toggle OFF verified.`);

  // 3) Live real-world video.twimg.com autoplay
  console.log("[5/5] Testing live real-world video.twimg.com mini-thumbnail autoplay...");
  await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:clear-tab-media" }, r))`);
  const added = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:add-manual-url", rawText: "https://video.twimg.com/amplify_video/2136162912850866176/pl/StzeMtPDhUWnQBjD.m3u8?tag=29&v=cfc" }, r))`);
  assert.ok(added?.ok, added?.error);
  await ev(popupCdp, `(() => { const inp = document.getElementById('sf-search-input'); inp.value = 'StzeMtPDhUWnQBjD'; inp.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  let liveState = null;
  const liveEnd = Date.now() + 15000;
  while (Date.now() < liveEnd) {
    liveState = await ev(popupCdp, `(() => {
      const v = document.querySelector('video.thumb-video');
      return v ? { paused: v.paused, rs: v.readyState, t: v.currentTime, playingCls: v.classList.contains('is-playing') } : null;
    })()`);
    if (liveState && !liveState.paused && liveState.rs >= 2 && liveState.t > 0.5 && liveState.playingCls) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.ok(liveState && !liveState.paused && liveState.rs >= 2 && liveState.t > 0.5, `Live X thumb autoplay failed: ${JSON.stringify(liveState)}`);
  console.log(`   PASS: Live video.twimg.com autoplaying in thumbnail (t=${liveState.t.toFixed(2)}s, rs=${liveState.rs}).`);

  const diagEnd = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diagEnd?.diagnostics?.activeDnrRules, 0, `DNR leak: ${diagEnd?.diagnostics?.activeDnrRules}`);
  assert.equal(popupCdp.events.filter((e) => e.method === "Runtime.exceptionThrown").length, 0, "Popup exception");
  assert.equal(swCdp.events.filter((e) => e.method === "Runtime.exceptionThrown").length, 0, "SW exception");
  console.log("\nALL AUTOPLAY MINI-THUMBNAIL E2E CHECKS PASSED (v4.5.0, DNR=0, 0 SW/UI errors)!");
} finally {
  popupCdp?.close();
  pageCdp?.close();
  swCdp?.close();
  browserCdp?.close();
  try { chrome.kill(); } catch { /* ignore */ }
  server.close();
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
