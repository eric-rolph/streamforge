/**
 * StreamForge v4.5.0 Live Chrome 159 E2E Test Suite:
 *   1. Manifest Content-Length (~507 B) is NOT stored as video sizeBytes
 *   2. Wildcard-CORS CDN (rejecting Origin/Cookie with 403) auto-falls back cleanly
 *   3. X/Twitter-style blob: MSE <video> poster + tweetText + numeric video ID matching
 *      (exact 1-to-1 match, sorted #1 with domMatched=true, zero contamination onto other feed video)
 *   4. Automatic offscreen first-frame JPEG extraction (data:image/jpeg;base64,...) for:
 *      - Standalone HLS master + TS
 *      - Wildcard-CORS HLS
 *      - AES-128 encrypted HLS
 *      - MPEG-DASH fMP4
 *      - Progressive MP4 (via Range bytes=0-1572863)
 *   5. Live popup.html renders real <img> inside .thumb-wrap, clicking .thumb-wrap opens
 *      playable inline HLS .preview-deck video (blob: URL, readyState >= 1)
 *   6. Live dashboard.html renders .studio-list-thumb <img>
 *   7. Zero popup/dashboard exceptions, zero SW errors, activeDnrRules === 0, version === "4.1.1"
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  ".png": "image/png",
  ".jpg": "image/jpeg",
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

async function ev(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression,
  });
  if (r.exceptionDetails) {
    throw new Error(`Evaluate failed: ${r.exceptionDetails.text || JSON.stringify(r.exceptionDetails)}`);
  }
  return r.result?.value;
}

const tempDir = mkdtempSync(join(tmpdir(), "sf-thumb-e2e-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dirs = [
  siteDir,
  profileDir,
  join(siteDir, "hls"),
  join(siteDir, "cors"),
  join(siteDir, "aes"),
  join(siteDir, "dash"),
  join(siteDir, "amplify_video/2136163126097666232/pl"),
  join(siteDir, "amplify_video/9999999999999999999/pl"),
  join(siteDir, "amplify_video_thumb/2136163126097666232/img"),
];
for (const d of dirs) mkdirSync(d, { recursive: true });

console.log("[1/7] Generating real FFmpeg fixtures for thumbnail & X/Twitter matching E2E...");
const progMp4 = join(siteDir, "sample.mp4");
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=4:size=320x240:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
  "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart",
  progMp4,
], siteDir);

// Poster JPEG for X/Twitter test
runFfmpeg([
  "-f", "lavfi", "-i", "color=c=0x1e6091:size=320x180:d=1",
  "-frames:v", "1",
  join(siteDir, "amplify_video_thumb/2136163126097666232/img/thumb.jpg"),
], siteDir);

// Standard HLS master + variant
runFfmpeg([
  "-i", progMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "seg_%d.ts", "stream.m3u8",
], join(siteDir, "hls"));
const hlsMasterText = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=320x240,CODECS="avc1.4d4015,mp4a.40.2"
stream.m3u8
`;
writeFileSync(join(siteDir, "hls/master.m3u8"), hlsMasterText);

// Wildcard-CORS HLS (rejects Origin or Cookie)
runFfmpeg([
  "-i", progMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "cseg_%d.ts", "cstream.m3u8",
], join(siteDir, "cors"));
const corsMasterText = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=450000,RESOLUTION=320x240,CODECS="avc1.4d4015,mp4a.40.2"
cstream.m3u8
`;
writeFileSync(join(siteDir, "cors/cmaster.m3u8"), corsMasterText);

// X-style HLS playlists (2 distinct numeric IDs)
const xMatchDir = join(siteDir, "amplify_video/2136163126097666232/pl");
const xOtherDir = join(siteDir, "amplify_video/9999999999999999999/pl");
runFfmpeg([
  "-i", progMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "xseg_%d.ts", "xstream.m3u8",
], xMatchDir);
writeFileSync(join(xMatchDir, "g5J2Q_md_S5ON5dD.m3u8"), `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=520000,RESOLUTION=320x240,CODECS="avc1.4d4015,mp4a.40.2"
xstream.m3u8
`);
runFfmpeg([
  "-i", progMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "oseg_%d.ts", "ostream.m3u8",
], xOtherDir);
writeFileSync(join(xOtherDir, "LGYBHWCKklqYxrtk.m3u8"), `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=520000,RESOLUTION=320x240,CODECS="avc1.4d4015,mp4a.40.2"
ostream.m3u8
`);

// AES-128 HLS
const aesDir = join(siteDir, "aes");
const aesKey = randomBytes(16);
writeFileSync(join(aesDir, "enc.key"), aesKey);
runFfmpeg([
  "-i", progMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "plain_%d.ts", "plain.m3u8",
], aesDir);
const plainLines = readFileSync(join(aesDir, "plain.m3u8"), "utf8").split(/\r?\n/);
const encLines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:0",
  '#EXT-X-KEY:METHOD=AES-128,URI="enc.key",IV=0x00000000000000000000000000000001'];
const iv = Buffer.from("00000000000000000000000000000001", "hex");
let segIdx = 0;
for (const ln of plainLines) {
  if (ln.startsWith("#EXTINF:")) encLines.push(ln);
  else if (ln.endsWith(".ts")) {
    const plainBuf = readFileSync(join(aesDir, ln));
    const cipher = createCipheriv("aes-128-cbc", aesKey, iv);
    const encBuf = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const encName = `enc_${segIdx++}.ts`;
    writeFileSync(join(aesDir, encName), encBuf);
    encLines.push(encName);
  }
}
encLines.push("#EXT-X-ENDLIST");
writeFileSync(join(aesDir, "enc.m3u8"), encLines.join("\n"));

// DASH fMP4
runFfmpeg([
  "-i", progMp4, "-map", "0:v", "-map", "0:a", "-c", "copy",
  "-f", "dash", "-seg_duration", "1", "-use_template", "1", "-use_timeline", "1",
  "manifest.mpd",
], join(siteDir, "dash"));

// Verify manifest size we'll check against sizeBytes
const hlsMasterLen = Buffer.byteLength(hlsMasterText, "utf8");
const xMasterLen = Buffer.byteLength(readFileSync(join(xMatchDir, "g5J2Q_md_S5ON5dD.m3u8"), "utf8"), "utf8");

// Start HTTP server supporting Range + strict wildcard-CORS on /cors/*
let serverPort = 0;
const server = createServer((req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${serverPort}`);
  const pathname = urlObj.pathname;

  if (pathname.startsWith("/cors/")) {
    // Simulate wildcard-CORS CDN rejecting credentials or Origin header
    if (req.headers.cookie || (req.headers.origin && req.headers.origin.startsWith("chrome-extension://"))) {
      res.writeHead(403, { "Access-Control-Allow-Origin": "*" });
      res.end("Forbidden: credentials/Origin not allowed on wildcard CDN");
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else {
    res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }

  if (pathname === "/x-page.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Lumes on X</title></head><body>
      <article data-testid="tweet">
        <div data-testid="User-Name"><span>Lumes</span></div>
        <div data-testid="tweetText">First prompt vs final prompt winter street comparison</div>
        <video id="x-vid" muted playsinline width="320" height="180"
          poster="http://127.0.0.1:${serverPort}/amplify_video_thumb/2136163126097666232/img/thumb.jpg"></video>
      </article>
      <script>
        // Simulate X/Twitter blob: MSE src and preloaded feed HLS requests
        const blobUrl = URL.createObjectURL(new Blob(["mse"], { type: "video/mp4" }));
        document.getElementById("x-vid").src = blobUrl;
        fetch("/amplify_video/9999999999999999999/pl/LGYBHWCKklqYxrtk.m3u8?tag=16");
        setTimeout(() => {
          fetch("/amplify_video/2136163126097666232/pl/g5J2Q_md_S5ON5dD.m3u8?tag=16");
        }, 250);
      </script>
    </body></html>`);
    return;
  }

  if (pathname === "/thumb-page.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Stream Thumbnails Test</title></head><body>
      <script>
        fetch("/hls/master.m3u8");
        fetch("/cors/cmaster.m3u8");
        fetch("/aes/enc.m3u8");
        fetch("/dash/manifest.mpd");
        fetch("/sample.mp4");
      </script>
    </body></html>`);
    return;
  }

  const filePath = join(siteDir, pathname);
  if (!existsSync(filePath)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const data = readFileSync(filePath);
  const mime = MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
  const rangeHdr = req.headers.range;
  if (rangeHdr) {
    const m = /bytes=(\d+)-(\d*)/.exec(rangeHdr);
    if (m) {
      const start = parseInt(m[1], 10);
      const end = m[2] ? Math.min(data.length - 1, parseInt(m[2], 10)) : data.length - 1;
      if (start >= data.length) {
        res.writeHead(416, { "Content-Range": `bytes */${data.length}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        "Content-Type": mime,
        "Content-Range": `bytes ${start}-${end}/${data.length}`,
        "Content-Length": String(end - start + 1),
        "Accept-Ranges": "bytes",
      });
      res.end(data.subarray(start, end + 1));
      return;
    }
  }
  res.writeHead(200, {
    "Content-Type": mime,
    "Content-Length": String(data.length),
    "Accept-Ranges": "bytes",
  });
  res.end(data);
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
serverPort = server.address().port;

const dbgPort = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(
  CHROME_BIN,
  [
    "--headless=new",
    "--enable-unsafe-extension-debugging",
    `--remote-debugging-port=${dbgPort}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--autoplay-policy=no-user-gesture-required",
    "about:blank",
  ],
  { stdio: "ignore" }
);

let browserCdp = null;
let swCdp = null;
let pageCdp = null;
let popupCdp = null;
let dashCdp = null;

try {
  const versionInfo = await waitForJson(`http://127.0.0.1:${dbgPort}/json/version`);
  browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
  const { id: extId } = await browserCdp.send("Extensions.loadUnpacked", { path: EXT_DIR });
  console.log(`[2/7] Loaded unpacked extension ${extId} from ${EXT_DIR}`);

  const targetsEnd = Date.now() + 12000;
  let swTarget = null;
  while (Date.now() < targetsEnd) {
    const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
    swTarget = list.find((t) => t.type === "service_worker" && t.url.includes(extId));
    if (swTarget) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(swTarget, "Service worker target not found");
  swCdp = new CdpClient(swTarget.webSocketDebuggerUrl);
  await swCdp.send("Runtime.enable");
  await swCdp.send("Log.enable");

  // Open popup target to use chrome.runtime messaging cleanly
  const popTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/popup.html`, { method: "PUT" })).json();
  popupCdp = new CdpClient(popTab.webSocketDebuggerUrl);
  await popupCdp.send("Runtime.enable");
  await new Promise((r) => setTimeout(r, 500));

  // Verify version === 4.5.0
  const diag0 = await ev(popupCdp, `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diag0?.diagnostics?.version, "4.6.1", `Expected 4.6.1, got ${diag0?.diagnostics?.version}`);

  // 3) X/Twitter-style page test
  console.log("[3/7] Testing X/Twitter blob: MSE poster, tweetText & numeric ID matching...");
  const xTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?http://127.0.0.1:${serverPort}/x-page.html`, { method: "PUT" })).json();
  pageCdp = new CdpClient(xTab.webSocketDebuggerUrl);
  await pageCdp.send("Runtime.enable");

  let xItems = [];
  const xWaitEnd = Date.now() + 10000;
  while (Date.now() < xWaitEnd) {
    const res = await ev(popupCdp, `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    const all = res?.state?.allItems || [];
    const found = all.filter((i) => i.url.includes("amplify_video/"));
    if (found.length >= 2 && found.every((i) => i.manifest)) {
      xItems = found;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(xItems.length, 2, `Expected 2 X-style HLS items, got ${xItems.length}`);
  const matched = xItems.find((i) => i.url.includes("2136163126097666232"));
  const other = xItems.find((i) => i.url.includes("9999999999999999999"));
  assert.ok(matched, "Missing matched X video");
  assert.ok(other, "Missing unrelated feed video");
  assert.equal(matched.domMatched, true, "Matched X video must have domMatched=true");
  assert.ok(matched.poster.includes("amplify_video_thumb/2136163126097666232/img/thumb.jpg"), `Unexpected poster: ${matched.poster}`);
  assert.ok(matched.title.includes("First prompt vs final prompt"), `Unexpected X title: ${matched.title}`);
  assert.notEqual(matched.sizeBytes, xMasterLen, `Manifest Content-Length (${xMasterLen} B) leaked as sizeBytes!`);
  assert.equal(matched.resolution, "240p", `Expected enriched resolution 240p, got ${matched.resolution}`);
  // Ensure zero contamination onto unrelated feed video
  assert.equal(Boolean(other.domMatched), false, "Unrelated feed video must NOT be marked domMatched");
  assert.ok(
    !other.poster || (!other.poster.includes("2136163126097666232") && !other.poster.includes("amplify_video_thumb")),
    `Unrelated feed video got contaminated poster: ${other.poster.slice(0, 120)}`
  );
  assert.ok(!other.title.includes("First prompt"), `Unrelated feed video got contaminated title: ${other.title}`);
  // Ensure matched video is sorted #1 in tab snapshot
  const snapX = await ev(popupCdp, `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
  const firstOnTab = (snapX?.state?.allItems || []).filter((i) => i.url.includes("amplify_video/"))[0];
  assert.ok(firstOnTab.url.includes("2136163126097666232"), "Matched X video should be sorted #1!");
  console.log("   PASS: X/Twitter 1-to-1 numeric ID match, tweetText title, sorted #1, zero contamination.");

  // 4) Thumbnail extraction + Wildcard-CORS fallback test
  console.log("[4/7] Testing automatic offscreen JPEG thumbnails (HLS, CORS-strict HLS, AES-128, DASH, MP4)...");
  await pageCdp.send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/thumb-page.html` });
  let streamItems = [];
  const sWaitEnd = Date.now() + 12000;
  while (Date.now() < sWaitEnd) {
    const res = await ev(popupCdp, `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    const all = res?.state?.allItems || [];
    const want = [
      "/hls/master.m3u8",
      "/cors/cmaster.m3u8",
      "/aes/enc.m3u8",
      "/dash/manifest.mpd",
      "/sample.mp4",
    ];
    const matchedAll = want.map((p) => all.find((i) => i.url.includes(p)));
    if (matchedAll.every((x) => x && (x.url.includes(".mp4") || x.manifest))) {
      streamItems = matchedAll;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(streamItems.length, 5, "Did not detect & enrich all 5 stream types");

  const [hlsItem, corsItem, aesItem, dashItem, mp4Item] = streamItems;
  assert.notEqual(hlsItem.sizeBytes, hlsMasterLen, "HLS manifest text length leaked as sizeBytes!");
  assert.equal(hlsItem.resolution, "240p");
  assert.ok(hlsItem.duration >= 2.5, `Expected HLS duration >= 2.5s, got ${hlsItem.duration}`);
  assert.equal(corsItem.resolution, "240p", "Wildcard-CORS HLS failed to enrich!");

  for (const [label, it] of [
    ["HLS", hlsItem],
    ["CORS-HLS", corsItem],
    ["AES-128 HLS", aesItem],
    ["DASH fMP4", dashItem],
    ["Progressive MP4", mp4Item],
  ]) {
    const tRes = await ev(
      popupCdp,
      `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:generate-thumbnail", itemId: ${JSON.stringify(it.id)} }, r))`
    );
    assert.ok(tRes?.ok, `${label} thumbnail IPC failed: ${tRes?.error}`);
    assert.ok(
      typeof tRes.poster === "string" && tRes.poster.startsWith("data:image/jpeg;base64,") && tRes.poster.length > 500,
      `${label} returned invalid/empty JPEG thumbnail (len=${tRes?.poster?.length || 0})`
    );
    assert.equal(tRes.width, 320, `${label} expected width 320, got ${tRes.width}`);
    assert.equal(tRes.height, 240, `${label} expected height 240, got ${tRes.height}`);
    console.log(`   PASS: ${label} thumbnail JPEG (${tRes.poster.length} chars, ${tRes.width}x${tRes.height})`);
  }

  // 5) Live popup.html check: rendered <img> inside .thumb-wrap + clickable inline HLS preview
  console.log("[5/7] Checking live popup.html <img> thumbnails & clickable inline HLS preview...");
  await popupCdp.send("Page.bringToFront");
  await popupCdp.send("Page.reload");
  await new Promise((r) => setTimeout(r, 900));
  // Switch popup scope to All so we see all 5 items
  await ev(popupCdp, `document.querySelectorAll('.scope-btn')[1]?.click()`);
  await new Promise((r) => setTimeout(r, 600));

  const thumbImgCheck = await ev(popupCdp, `(() => {
    const imgs = [...document.querySelectorAll('.thumb-wrap img')];
    return { count: imgs.length, loaded: imgs.filter((im) => im.complete && im.naturalWidth > 0).length };
  })()`);
  assert.ok(thumbImgCheck.count >= 5, `Expected >=5 thumbnail <img> in popup, got ${thumbImgCheck.count}`);
  assert.ok(thumbImgCheck.loaded >= 5, `Expected >=5 loaded thumbnail <img> in popup, got ${thumbImgCheck.loaded}`);

  // Click the HLS card's .thumb-wrap to trigger inline HLS preview
  const clicked = await ev(popupCdp, `(() => {
    const cards = [...document.querySelectorAll('.media-strip')];
    const hlsCard = cards.find((c) => c.querySelector('.badge.is-kind')?.textContent?.includes('HLS') && !c.querySelector('.badge.is-onpage'));
    const tw = hlsCard?.querySelector('.thumb-wrap.is-clickable');
    if (!tw) return false;
    tw.click();
    return true;
  })()`);
  assert.equal(clicked, true, "Could not find clickable HLS .thumb-wrap in popup");

  let previewOk = false;
  const prevEnd = Date.now() + 12000;
  while (Date.now() < prevEnd) {
    const st = await ev(popupCdp, `(() => {
      const v = document.querySelector('.preview-deck video');
      if (!v) return null;
      return { src: v.currentSrc || v.src || "", readyState: v.readyState, duration: v.duration || 0 };
    })()`);
    if (st && st.src.startsWith("blob:") && (st.readyState >= 1 || st.duration > 0)) {
      previewOk = true;
      console.log(`   PASS: Inline HLS preview playing (readyState=${st.readyState}, duration=${st.duration.toFixed(2)}s)`);
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(previewOk, true, "Inline HLS preview video failed to load playable blob:");

  // 6) Live dashboard.html check: .studio-list-thumb <img> renders
  console.log("[6/7] Checking live dashboard.html .studio-list-thumb images...");
  const dashTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/dashboard.html`, { method: "PUT" })).json();
  dashCdp = new CdpClient(dashTab.webSocketDebuggerUrl);
  await dashCdp.send("Runtime.enable");
  await new Promise((r) => setTimeout(r, 900));

  const dashCheck = await ev(dashCdp, `(() => {
    const imgs = [...document.querySelectorAll('.studio-list-thumb img')];
    return { count: imgs.length, loaded: imgs.filter((im) => im.complete && im.naturalWidth > 0).length };
  })()`);
  assert.ok(dashCheck.count >= 5, `Expected >=5 .studio-list-thumb <img> in dashboard, got ${dashCheck.count}`);
  assert.ok(dashCheck.loaded >= 5, `Expected >=5 loaded .studio-list-thumb <img> in dashboard, got ${dashCheck.loaded}`);
  console.log(`   PASS: Dashboard rendered ${dashCheck.loaded}/${dashCheck.count} thumbnails.`);

  // 7) Zero errors & zero leaked DNR rules
  console.log("[7/7] Auditing SW errors, UI exceptions, and DNR cleanup...");
  const diagEnd = await ev(popupCdp, `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diagEnd?.diagnostics?.activeDnrRules, 0, `Leaked DNR rules: ${diagEnd?.diagnostics?.activeDnrRules}`);

  const popEx = popupCdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
  const dashEx = dashCdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
  const swEx = swCdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
  const swLogs = swCdp.events.filter(
    (e) => e.method === "Log.entryAdded" && e.params?.entry?.level === "error" && !String(e.params.entry.text || "").includes("127.0.0.1")
  );
  assert.equal(popEx.length, 0, `Popup exceptions: ${JSON.stringify(popEx)}`);
  assert.equal(dashEx.length, 0, `Dashboard exceptions: ${JSON.stringify(dashEx)}`);
  assert.equal(swEx.length, 0, `SW exceptions: ${JSON.stringify(swEx)}`);
  assert.equal(swLogs.length, 0, `SW error logs: ${JSON.stringify(swLogs)}`);
  console.log("ALL THUMBNAIL & X/TWITTER E2E CHECKS PASSED (DNR=0, 0 SW/UI errors)!");
} finally {
  dashCdp?.close();
  popupCdp?.close();
  pageCdp?.close();
  swCdp?.close();
  browserCdp?.close();
  try { chrome.kill(); } catch { /* ignore */ }
  server.close();
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
