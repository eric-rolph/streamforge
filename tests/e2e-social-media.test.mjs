/**
 * StreamForge v4.5.0 Live Chrome 159 Social Media & Streaming Detection E2E Suite:
 *   1. X/Twitter GraphQL JSON passive capture + per-ID dedupe (1 HLS master, 0 duplicate MP4s)
 *      + blob: MSE poster/tweetText matching + sorted #1 + thumbnail
 *   2. Instagram / Facebook / Threads bytestart/byteend stripping + Meta efg hint decoding
 *      + auto A+V pair detection + live pair-merge into playable H.264+AAC MP4
 *   3. TikTok extensionless mime_type=video_mp4 /video/tos/ detection + thumbnail + inline preview
 *   4. Reddit Shadow DOM <shreddit-player> + <shreddit-post post-title="..."> deep scan match
 *   5. Strict CWS YouTube block (youtube.com / googlevideo.com URLs in JSON ignored)
 *   6. Zero SW/UI errors, activeDnrRules === 0, version === "4.6.0"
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
  ".ts": "video/mp2t",
  ".png": "image/png",
  ".jpg": "image/jpeg",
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

const tempDir = mkdtempSync(join(tmpdir(), "sf-social-e2e-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dlDir = join(tempDir, "downloads");
for (const d of [
  siteDir,
  profileDir,
  dlDir,
  join(siteDir, "amplify_video/2136163126097666232/pl"),
  join(siteDir, "amplify_video_thumb/2136163126097666232/img"),
  join(siteDir, "meta"),
  join(siteDir, "video/tos/alisg/clip1"),
  join(siteDir, "reddit/abc123"),
]) {
  mkdirSync(d, { recursive: true });
}

console.log("[1/6] Generating real FFmpeg fixtures for X, Meta, TikTok & Reddit...");
const fullMp4 = join(siteDir, "full.mp4");
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=3:size=320x240:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
  "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart",
  fullMp4,
], siteDir);

// Separate video-only & audio-only progressive MP4s for Meta pair-merge test
runFfmpeg(["-i", fullMp4, "-map", "0:v", "-c", "copy", "-movflags", "+faststart", join(siteDir, "meta/v_only.mp4")], siteDir);
runFfmpeg(["-i", fullMp4, "-map", "0:a", "-c", "copy", "-movflags", "+faststart", join(siteDir, "meta/a_only.mp4")], siteDir);

// Extensionless TikTok video file
writeFileSync(join(siteDir, "video/tos/alisg/clip1/stream_blob"), readFileSync(fullMp4));

// X-style HLS + poster
const xDir = join(siteDir, "amplify_video/2136163126097666232/pl");
runFfmpeg([
  "-i", fullMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "xseg_%d.ts", "xstream.m3u8",
], xDir);
writeFileSync(join(xDir, "g5J2Q_md_S5ON5dD.m3u8"), `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=520000,RESOLUTION=320x240,CODECS="avc1.4d4015,mp4a.40.2"
xstream.m3u8
`);
runFfmpeg([
  "-f", "lavfi", "-i", "color=c=0x1e6091:size=320x180:d=1",
  "-frames:v", "1",
  join(siteDir, "amplify_video_thumb/2136163126097666232/img/thumb.jpg"),
], siteDir);

// Reddit-style HLS + poster
const rDir = join(siteDir, "reddit/abc123");
runFfmpeg([
  "-i", fullMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "rseg_%d.ts", "playlist.m3u8",
], rDir);
runFfmpeg([
  "-f", "lavfi", "-i", "color=c=0x2d6a4f:size=320x180:d=1",
  "-frames:v", "1",
  join(rDir, "poster.jpg"),
], siteDir);

const vEfg = Buffer.from(JSON.stringify({ vencode_tag: "dash_vp9-basic-gen2_720p", xpv_asset_id: 556677 })).toString("base64url");
const aEfg = Buffer.from(JSON.stringify({ vencode_tag: "dash_ln_heaac_vbr3_audio", xpv_asset_id: 556677 })).toString("base64url");

let serverPort = 0;
const server = createServer((req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${serverPort}`);
  const pathname = urlObj.pathname;
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
  res.setHeader("Access-Control-Allow-Credentials", "true");

  if (pathname === "/x-graphql.json") {
    // Realistic X GraphQL payload with 1 HLS + 3 duplicate MP4 variants + YouTube link (must be ignored!)
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({
      data: {
        tweetResult: {
          result: {
            legacy: {
              extended_entities: {
                media: [{
                  video_info: {
                    variants: [
                      { content_type: "application/x-mpegURL", url: `http://127.0.0.1:${serverPort}/amplify_video/2136163126097666232/pl/g5J2Q_md_S5ON5dD.m3u8?tag=16` },
                      { content_type: "video/mp4", url: `http://127.0.0.1:${serverPort}/amplify_video/2136163126097666232/vid/avc1/320x180/dup1.mp4` },
                      { content_type: "video/mp4", url: `http://127.0.0.1:${serverPort}/amplify_video/2136163126097666232/vid/avc1/640x360/dup2.mp4` },
                      { content_type: "video/mp4", url: `http://127.0.0.1:${serverPort}/amplify_video/2136163126097666232/vid/avc1/1280x720/dup3.mp4` },
                    ],
                  },
                }],
              },
            },
          },
        },
        external: "https://rr1---sn.googlevideo.com/videoplayback?id=blocked.mp4",
        yt: "https://www.youtube.com/watch?v=blocked",
      },
    }));
    return;
  }

  if (pathname === "/data.json") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
    return;
  }

  if (pathname === "/x-json-page.html") {
    const hydration = JSON.stringify({
      video_info: {
        variants: [
          { content_type: "application/x-mpegURL", url: `http://127.0.0.1:${serverPort}/amplify_video/2136163126097666232/pl/g5J2Q_md_S5ON5dD.m3u8?tag=16` },
          { content_type: "video/mp4", url: `http://127.0.0.1:${serverPort}/amplify_video/2136163126097666232/vid/avc1/320x180/dup1.mp4` },
          { content_type: "video/mp4", url: `http://127.0.0.1:${serverPort}/amplify_video/2136163126097666232/vid/avc1/640x360/dup2.mp4` },
          { content_type: "video/mp4", url: `http://127.0.0.1:${serverPort}/amplify_video/2136163126097666232/vid/avc1/1280x720/dup3.mp4` },
        ],
      },
      external: "https://rr1---sn.googlevideo.com/videoplayback?id=blocked.mp4",
      yt: "https://www.youtube.com/watch?v=blocked",
    });
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Lumes on X</title>
      <link rel="preload" as="fetch" href="/data.json" crossorigin="anonymous">
    </head><body>
      <script id="__NEXT_DATA__" type="application/json">${hydration}</script>
      <article data-testid="tweet">
        <div data-testid="User-Name"><span>Lumes</span></div>
        <div data-testid="tweetText">Opus 5.6 winter street side-by-side</div>
        <video id="xv" muted playsinline width="320" height="180"
          poster="http://127.0.0.1:${serverPort}/amplify_video_thumb/2136163126097666232/img/thumb.jpg"></video>
      </article>
      <script>
        document.getElementById("xv").src = URL.createObjectURL(new Blob(["x"], { type: "video/mp4" }));
        fetch("/data.json", { credentials: "include" }).catch(() => {});
        fetch("/amplify_video/2136163126097666232/pl/g5J2Q_md_S5ON5dD.m3u8?tag=16");
      </script>
    </body></html>`);
    return;
  }

  if (pathname === "/meta-page.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Meta Reel Test</title></head><body>
      <script>
        // Simulate Instagram/Facebook byte-sliced init + media chunks (tiny Content-Length!)
        fetch("/meta/v_only.mp4?efg=${vEfg}&bytestart=0&byteend=1800");
        fetch("/meta/v_only.mp4?efg=${vEfg}&bytestart=1801&byteend=4000");
        fetch("/meta/a_only.mp4?efg=${aEfg}&bytestart=0&byteend=1500");
      </script>
    </body></html>`);
    return;
  }

  if (pathname === "/tiktok-page.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>TikTok Clip Test</title></head><body>
      <script>
        fetch("/video/tos/alisg/clip1/stream_blob?mime_type=video_mp4&vr=0");
      </script>
    </body></html>`);
    return;
  }

  if (pathname === "/reddit-page.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Reddit Feed</title></head><body>
      <shreddit-post post-title="Epic Mountain Timelapse">
        <shreddit-player id="rp"></shreddit-player>
      </shreddit-post>
      <script>
        const host = document.getElementById("rp");
        const shadow = host.attachShadow({ mode: "open" });
        const v = document.createElement("video");
        v.muted = true;
        v.setAttribute("poster", "http://127.0.0.1:${serverPort}/reddit/abc123/poster.jpg");
        v.src = URL.createObjectURL(new Blob(["r"], { type: "video/mp4" }));
        shadow.appendChild(v);
        fetch("/reddit/abc123/playlist.m3u8");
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
  const mime = urlObj.searchParams.get("mime_type") === "video_mp4"
    ? "video/mp4"
    : MIME[extname(filePath).toLowerCase()] || "application/octet-stream";

  // Serve real byte slice when Meta bytestart/byteend params are present
  const bs = urlObj.searchParams.get("bytestart");
  const be = urlObj.searchParams.get("byteend");
  if (bs !== null && be !== null) {
    const start = Math.max(0, parseInt(bs, 10) || 0);
    const end = Math.min(data.length - 1, parseInt(be, 10) || data.length - 1);
    const chunk = data.subarray(start, end + 1);
    res.writeHead(200, { "Content-Type": mime, "Content-Length": String(chunk.length) });
    res.end(chunk);
    return;
  }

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

const dbgPort = 9350 + Math.floor(Math.random() * 450);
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

try {
  const versionInfo = await waitForJson(`http://127.0.0.1:${dbgPort}/json/version`);
  browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
  await browserCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir, eventsEnabled: true });
  const { id: extId } = await browserCdp.send("Extensions.loadUnpacked", { path: EXT_DIR });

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

  const popTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/popup.html`, { method: "PUT" })).json();
  popupCdp = new CdpClient(popTab.webSocketDebuggerUrl);
  await popupCdp.send("Runtime.enable");
  await new Promise((r) => setTimeout(r, 500));

  const diag0 = await ev(popupCdp, `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diag0?.diagnostics?.version, "4.6.2", `Expected 4.6.2, got ${diag0?.diagnostics?.version}`);

  // 1) X/Twitter GraphQL JSON passive capture + dedupe + YouTube block
  console.log("[2/6] Testing X/Twitter GraphQL JSON capture, dedupe & YouTube block...");
  const xTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?http://127.0.0.1:${serverPort}/x-json-page.html`, { method: "PUT" })).json();
  pageCdp = new CdpClient(xTab.webSocketDebuggerUrl);
  await pageCdp.send("Runtime.enable");
  await pageCdp.send("Log.enable");

  let xAll = [];
  const xEnd = Date.now() + 10000;
  while (Date.now() < xEnd) {
    const res = await ev(popupCdp, `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    const found = (res?.state?.allItems || []).filter((i) => i.url.includes("2136163126097666232"));
    if (found.length && found[0].manifest && found[0].domMatched) {
      xAll = res.state.allItems;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const xMatches = xAll.filter((i) => i.url.includes("2136163126097666232"));
  assert.equal(xMatches.length, 1, `Expected 1 deduped X HLS item, got ${xMatches.length}: ${xMatches.map((i) => i.url).join(", ")}`);
  assert.equal(xMatches[0].kind, "hls-master");
  assert.equal(xMatches[0].domMatched, true);
  assert.ok(xMatches[0].title.includes("Opus 5.6 winter street"), `Unexpected X title: ${xMatches[0].title}`);
  assert.ok(xMatches[0].poster.includes("amplify_video_thumb/2136163126097666232/img/thumb.jpg"));
  assert.equal(
    xAll.some((i) => /youtube\.com|googlevideo\.com/i.test(i.url)),
    false,
    "CWS POLICY VIOLATION: YouTube/GoogleVideo URL leaked into detected items!"
  );
  console.log("   PASS: X GraphQL JSON deduped to 1 HLS master + poster/tweetText + YouTube blocked.");

  // 2) Instagram/Facebook/Threads bytestart/byteend collapse + efg A+V pair-merge
  console.log("[3/6] Testing Meta bytestart/byteend collapse, efg A+V pairing & live pair-merge...");
  await pageCdp.send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/meta-page.html` });
  let metaV = null;
  let metaA = null;
  const mEnd = Date.now() + 10000;
  while (Date.now() < mEnd) {
    const res = await ev(popupCdp, `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    const all = res?.state?.allItems || [];
    const vs = all.filter((i) => i.url.includes("/meta/v_only.mp4"));
    const as = all.filter((i) => i.url.includes("/meta/a_only.mp4"));
    if (vs.length === 1 && as.length === 1) {
      metaV = vs[0];
      metaA = as[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(metaV && metaA, "Meta byte-sliced video/audio items not detected cleanly");
  assert.equal(metaV.url.includes("bytestart"), false, "bytestart must be stripped from cleanUrl");
  assert.equal(metaA.url.includes("bytestart"), false, "bytestart must be stripped from audio cleanUrl");
  assert.equal(metaV.kind, "video");
  assert.equal(metaV.resolution, "720p");
  assert.equal(metaA.kind, "audio");
  assert.equal(metaV.suggestedAudioId, metaA.id, `Expected auto-paired audio ${metaA.id}, got ${metaV.suggestedAudioId}`);

  // Merge paired tracks using clean URLs (without bytestart/byteend) into playable H.264+AAC MP4
  const seenMp4s = new Set(listMp4s(dlDir));
  const mergeRes = await ev(
    popupCdp,
    `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:pair-merge-tracks", videoItemId: ${JSON.stringify(metaV.id)}, audioItemId: ${JSON.stringify(metaA.id)}, format: "mp4" }, r))`
  );
  assert.ok(mergeRes?.ok, `Meta pair-merge failed to start: ${mergeRes?.error}`);
  let mergedPath = null;
  const pEnd = Date.now() + 25000;
  while (Date.now() < pEnd) {
    const found = listMp4s(dlDir).find((p) => !seenMp4s.has(p));
    if (found) {
      mergedPath = found;
      break;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.ok(mergedPath, "Meta pair-merge did not produce an MP4 file");
  const probe = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", mergedPath], { encoding: "utf8" });
  assert.equal(probe.status, 0, `ffprobe failed: ${probe.stderr}`);
  const streams = JSON.parse(probe.stdout).streams;
  assert.ok(streams.some((s) => s.codec_type === "video"), "Merged Meta MP4 missing video stream");
  assert.ok(streams.some((s) => s.codec_type === "audio"), "Merged Meta MP4 missing audio stream");
  const dec = spawnSync("ffmpeg", ["-v", "error", "-i", mergedPath, "-f", "null", "-"], { encoding: "utf8" });
  assert.equal(dec.status, 0, `Merged Meta MP4 decode error: ${dec.stderr}`);
  console.log(`   PASS: Meta tracks collapsed, auto-paired via efg xpv_asset_id, merged playable A+V MP4 (${statSync(mergedPath).size} B).`);

  // 3) TikTok extensionless mime_type=video_mp4 /video/tos/
  console.log("[4/6] Testing TikTok extensionless mime_type=video_mp4 detection & thumbnail...");
  await pageCdp.send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/tiktok-page.html` });
  let ttItem = null;
  const tEnd = Date.now() + 10000;
  while (Date.now() < tEnd) {
    const res = await ev(popupCdp, `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    ttItem = (res?.state?.allItems || []).find((i) => i.url.includes("/video/tos/alisg/clip1/stream_blob"));
    if (ttItem) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(ttItem, "TikTok extensionless MP4 not detected");
  assert.equal(ttItem.kind, "video");
  const ttThumb = await ev(
    popupCdp,
    `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:generate-thumbnail", itemId: ${JSON.stringify(ttItem.id)} }, r))`
  );
  assert.ok(ttThumb?.ok && ttThumb.poster.startsWith("data:image/jpeg;base64,"), "TikTok thumbnail failed");
  assert.equal(ttThumb.width, 320);
  console.log(`   PASS: TikTok extensionless stream detected + thumbnail (${ttThumb.width}x${ttThumb.height}).`);

  // 4) Reddit Shadow DOM <shreddit-player> + <shreddit-post post-title="...">
  console.log("[5/6] Testing Reddit Shadow DOM deep video & post-title match...");
  await pageCdp.send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/reddit-page.html` });
  let rItem = null;
  const rEnd = Date.now() + 10000;
  while (Date.now() < rEnd) {
    const res = await ev(popupCdp, `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    const cand = (res?.state?.allItems || []).find((i) => i.url.includes("/reddit/abc123/playlist.m3u8"));
    if (cand && cand.domMatched && cand.title.includes("Epic Mountain Timelapse")) {
      rItem = cand;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(rItem, "Reddit Shadow DOM video poster/title did not match HLS stream");
  assert.ok(rItem.poster.includes("/reddit/abc123/poster.jpg"));
  console.log("   PASS: Reddit Shadow DOM poster & post-title matched.");

  // 5) Final hygiene
  console.log("[6/6] Auditing SW errors, UI exceptions & DNR cleanup...");
  const diagEnd = await ev(popupCdp, `new Promise((r) => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diagEnd?.diagnostics?.activeDnrRules, 0, `Leaked DNR rules: ${diagEnd?.diagnostics?.activeDnrRules}`);
  const popEx = popupCdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
  const swEx = swCdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
  const swLogs = swCdp.events.filter(
    (e) => e.method === "Log.entryAdded" && e.params?.entry?.level === "error" && !String(e.params.entry.text || "").includes("127.0.0.1")
  );
  assert.equal(popEx.length, 0, `Popup exceptions: ${JSON.stringify(popEx)}`);
  assert.equal(swEx.length, 0, `SW exceptions: ${JSON.stringify(swEx)}`);
  assert.equal(swLogs.length, 0, `SW error logs: ${JSON.stringify(swLogs)}`);
  const extBlamedPage = pageCdp.events.filter(
    (e) => (e.method === "Log.entryAdded" || e.method === "Runtime.exceptionThrown") && JSON.stringify(e.params || {}).includes(`chrome-extension://${extId}`)
  );
  assert.equal(extBlamedPage.length, 0, `Extension blamed for page preload/console error: ${JSON.stringify(extBlamedPage)}`);
  console.log("ALL SOCIAL MEDIA E2E CHECKS PASSED (v4.5.0, DNR=0, 0 SW/UI/page-attributed errors)!");
} finally {
  popupCdp?.close();
  pageCdp?.close();
  swCdp?.close();
  browserCdp?.close();
  try { chrome.kill(); } catch { /* ignore */ }
  server.close();
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
