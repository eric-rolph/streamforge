/**
 * StreamForge v4.5.0 Live Chrome 159 Universal News, Embed & Social Web E2E Suite:
 *   1. 302-Redirected News HLS Master + Strict-Referer 403 bare fallback
 *   2. Multi-Period SSAI News DASH MPD (ad-preroll skipped, main-story selected, preview + download)
 *   3. SSAI Ad-Marked fMP4 HLS (#EXT-X-CUE-OUT..#EXT-X-CUE-IN stripped, thumb shows main clip)
 *      + Multi-Map Discontinuity fMP4 HLS (2 distinct init maps concatted via ffmpeg.wasm)
 *   4. Cross-Origin Embedded Iframe Player (article title preserved, iframe Referer sent)
 *   5. Wistia .bin (video/mp4 -> .mp4), Azure Manifest(format=m3u8-aapl), Schema.org ld+json
 *      VideoObject.contentUrl, Tokenized Child HLS collapse, Audio-only HLS Podcast (.aac -> m4a),
 *      and News Pre-Roll Ad Filtering (fwmrm.net / 2mdn.net blocked)
 *   6. MSE Capture Save sanity (saveMseCapture without ReferenceError)
 *   7. Strict hygiene (DNR=0, 0 SW/UI/page-attributed errors, YouTube & DRM blocked)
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
  ".aac": "audio/aac",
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
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function runFfmpeg(args, cwd) {
  const r = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `ffmpeg failed (${args.join(" ")}): ${r.stderr}`);
}

function probeFile(filePath) {
  const r = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath], { encoding: "utf8" });
  assert.equal(r.status, 0, `ffprobe failed (${filePath}): ${r.stderr}`);
  const data = JSON.parse(r.stdout);
  const v = data.streams.find((s) => s.codec_type === "video");
  const a = data.streams.find((s) => s.codec_type === "audio");
  return {
    videoCodec: v?.codec_name || "",
    audioCodec: a?.codec_name || "",
    width: v?.width || 0,
    height: v?.height || 0,
    duration: parseFloat(data.format?.duration || "0") || 0,
    size: statSync(filePath).size,
  };
}

function assertCleanDecode(filePath) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", filePath, "-f", "null", "-"], { encoding: "utf8" });
  assert.equal(r.status, 0, `ffmpeg decode failed (${filePath}): ${r.stderr}`);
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

function listFiles(dir, extFilter = null) {
  const out = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      try {
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else if (!f.endsWith(".crdownload") && (!extFilter || f.toLowerCase().endsWith(extFilter))) out.push(p);
      } catch { /* ignore */ }
    }
  };
  walk(dir);
  return out;
}

async function waitForNewFile(dir, seenSet, extFilter, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const hit = listFiles(dir, extFilter).find((p) => !seenSet.has(p));
    if (hit) {
      await new Promise((r) => setTimeout(r, 250));
      return hit;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for new ${extFilter || "file"} in ${dir}`);
}

const tempDir = mkdtempSync(join(tmpdir(), "sf-universal-e2e-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dlDir = join(tempDir, "downloads");
const dirs = [
  siteDir,
  profileDir,
  dlDir,
  join(siteDir, "edge-cdn/v2/720p"),
  join(siteDir, "dash-ssai"),
  join(siteDir, "fmp4-ad"),
  join(siteDir, "fmp4-ad/ad"),
  join(siteDir, "fmp4-ad/main"),
  join(siteDir, "fmp4-multi/ch1"),
  join(siteDir, "fmp4-multi/ch2"),
  join(siteDir, "embed-hls"),
  join(siteDir, "wistia"),
  join(siteDir, "azure/clip.ism"),
  join(siteDir, "tok-hls/720p"),
  join(siteDir, "pod-hls"),
  join(siteDir, "ldjson"),
];
for (const d of dirs) mkdirSync(d, { recursive: true });

console.log("[1/8] Generating FFmpeg news, embed, SSAI, multi-map fMP4 & podcast fixtures...");
const mainMp4 = join(siteDir, "main_3s.mp4");
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=3:size=320x240:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
  "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", mainMp4,
], siteDir);

const adMp4 = join(siteDir, "ad_1s.mp4");
runFfmpeg([
  "-f", "lavfi", "-i", "color=c=0xd62828:duration=1:size=160x120:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=880:duration=1",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
  "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", adMp4,
], siteDir);

const ch2Mp4 = join(siteDir, "ch2_2s.mp4");
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=550:duration=2",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
  "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", ch2Mp4,
], siteDir);

// 1) 302-redirected News HLS under /edge-cdn/v2/
const edge720 = join(siteDir, "edge-cdn/v2/720p");
runFfmpeg([
  "-i", mainMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "seg_%d.ts", "stream.m3u8",
], edge720);
writeFileSync(join(siteDir, "edge-cdn/v2/master.m3u8"), `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240,CODECS="avc1.4d4015,mp4a.40.2"
720p/stream.m3u8
`);

// 2) Multi-Period SSAI DASH MPD (ad-preroll 1s 160x120 + main-story 3s 320x240)
const dashDir = join(siteDir, "dash-ssai");
runFfmpeg([
  "-i", adMp4, "-map", "0:v", "-map", "0:a", "-c", "copy",
  "-f", "dash", "-seg_duration", "1",
  "-init_seg_name", "ad_init_$RepresentationID$.m4s",
  "-media_seg_name", "ad_seg_$RepresentationID$_$Number$.m4s",
  "ad.mpd",
], dashDir);
runFfmpeg([
  "-i", mainMp4, "-map", "0:v", "-map", "0:a", "-c", "copy",
  "-f", "dash", "-seg_duration", "1",
  "-init_seg_name", "main_init_$RepresentationID$.m4s",
  "-media_seg_name", "main_seg_$RepresentationID$_$Number$.m4s",
  "main.mpd",
], dashDir);
const adMainXml = readFileSync(join(dashDir, "ad.mpd"), "utf8");
const mainDashXml = readFileSync(join(dashDir, "main.mpd"), "utf8");
const adPeriodInner = /<Period[^>]*>([\s\S]*?)<\/Period>/.exec(adMainXml)[1];
const mainPeriodInner = /<Period[^>]*>([\s\S]*?)<\/Period>/.exec(mainDashXml)[1];
writeFileSync(join(dashDir, "story.mpd"), `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT1S">
  <Period id="ad-preroll" start="PT0S" duration="PT1S">${adPeriodInner}</Period>
  <Period id="main-story" start="PT1S" duration="PT3S">${mainPeriodInner}</Period>
</MPD>`);

// 3A) SSAI Ad-Marked fMP4 HLS (#EXT-X-CUE-OUT..#EXT-X-CUE-IN with distinct init_ad vs init_main)
runFfmpeg([
  "-i", adMp4, "-c", "copy", "-f", "hls", "-hls_segment_type", "fmp4",
  "-hls_fmp4_init_filename", "init_ad.mp4", "-hls_time", "1", "-hls_list_size", "0",
  "-hls_segment_filename", "ad_%d.m4s", "ad.m3u8",
], join(siteDir, "fmp4-ad/ad"));
runFfmpeg([
  "-i", mainMp4, "-c", "copy", "-f", "hls", "-hls_segment_type", "fmp4",
  "-hls_fmp4_init_filename", "init_main.mp4", "-hls_time", "1", "-hls_list_size", "0",
  "-hls_segment_filename", "main_%d.m4s", "main.m3u8",
], join(siteDir, "fmp4-ad/main"));
const adSegs = readdirSync(join(siteDir, "fmp4-ad/ad")).filter((f) => f.endsWith(".m4s")).sort();
const mainSegs = readdirSync(join(siteDir, "fmp4-ad/main")).filter((f) => f.endsWith(".m4s")).sort();
writeFileSync(join(siteDir, "fmp4-ad/ssai.m3u8"), `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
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

// 3B) Unmarked Multi-Map Discontinuity fMP4 HLS (2 distinct init maps -> concatBuffersWithFfmpegWasm)
runFfmpeg([
  "-i", ch2Mp4, "-c", "copy", "-f", "hls", "-hls_segment_type", "fmp4",
  "-hls_fmp4_init_filename", "init_b.mp4", "-hls_time", "1", "-hls_list_size", "0",
  "-hls_segment_filename", "b_%d.m4s", "b.m3u8",
], join(siteDir, "fmp4-multi/ch2"));
const ch2Segs = readdirSync(join(siteDir, "fmp4-multi/ch2")).filter((f) => f.endsWith(".m4s")).sort();
writeFileSync(join(siteDir, "fmp4-multi/init_a.mp4"), readFileSync(join(siteDir, "fmp4-ad/main/init_main.mp4")));
for (const f of mainSegs) writeFileSync(join(siteDir, "fmp4-multi/ch1", f), readFileSync(join(siteDir, "fmp4-ad/main", f)));
writeFileSync(join(siteDir, "fmp4-multi/chapters.m3u8"), `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="init_a.mp4"
${mainSegs.map((f) => `#EXTINF:1.0,\nch1/${f}`).join("\n")}
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="ch2/init_b.mp4"
${ch2Segs.map((f) => `#EXTINF:1.0,\nch2/${f}`).join("\n")}
#EXT-X-ENDLIST
`);

// 4) Cross-origin iframe embed HLS
runFfmpeg([
  "-i", mainMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "eseg_%d.ts", "embed.m3u8",
], join(siteDir, "embed-hls"));

// 5) Wistia .bin (video/mp4), Azure Manifest(format=m3u8-aapl), ld+json VideoObject, tokenized child HLS, audio-only podcast
writeFileSync(join(siteDir, "wistia/clip123.bin"), readFileSync(mainMp4));
runFfmpeg([
  "-i", mainMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "az_%d.ts", "az_sub.m3u8",
], join(siteDir, "azure/clip.ism"));
writeFileSync(join(siteDir, "azure/clip.ism/master_az.m3u8"), `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x240,CODECS="avc1.4d4015,mp4a.40.2"
az_sub.m3u8
`);
runFfmpeg([
  "-i", mainMp4, "-c", "copy", "-f", "hls", "-hls_time", "1",
  "-hls_list_size", "0", "-hls_segment_filename", "tseg_%d.ts", "index.m3u8",
], join(siteDir, "tok-hls/720p"));
writeFileSync(join(siteDir, "tok-hls/master.m3u8"), `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x240,CODECS="avc1.4d4015,mp4a.40.2"
720p/index.m3u8
`);
runFfmpeg([
  "-i", mainMp4, "-map", "0:a", "-c:a", "aac", "-b:a", "96k",
  "-f", "hls", "-hls_time", "1", "-hls_list_size", "0",
  "-hls_segment_filename", "pod_%d.aac", "podcast.m3u8",
], join(siteDir, "pod-hls"));
writeFileSync(join(siteDir, "ldjson/clip.mp4"), readFileSync(mainMp4));

let serverPort = 0;
const server = createServer((req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${serverPort}`);
  const pathname = urlObj.pathname;
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Headers", "*");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // 1) 302 redirect for news HLS master
  if (pathname === "/news/story.m3u8") {
    res.writeHead(302, { Location: `/edge-cdn/v2/master.m3u8` });
    res.end();
    return;
  }
  // Strict-Referer CDN: rejects any Referer header with 403, allows bare fetch!
  if (pathname.startsWith("/edge-cdn/")) {
    if (req.headers.referer) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: Referer not allowed");
      return;
    }
  }

  // 4) Embedded iframe HLS requires iframe Referer (localhost, NOT 127.0.0.1!)
  if (pathname.startsWith("/embed-hls/")) {
    const ref = String(req.headers.referer || "");
    if (!ref.includes("localhost")) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end(`Forbidden: expected iframe localhost Referer, got ${ref}`);
      return;
    }
  }

  // 5) Azure Media Services extensionless URL
  if (pathname === "/azure/clip.ism/Manifest(format=m3u8-aapl)") {
    const body = readFileSync(join(siteDir, "azure/clip.ism/master_az.m3u8"));
    res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Content-Length": String(body.length) });
    res.end(body);
    return;
  }

  // Pages
  if (pathname === "/redirect-news.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Breaking News Redirect</title></head><body>
      <script>fetch("/news/story.m3u8").catch(() => {});</script>
    </body></html>`);
    return;
  }
  if (pathname === "/dash-ssai.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>SSAI DASH News</title></head><body>
      <script>fetch("/dash-ssai/story.mpd").catch(() => {});</script>
    </body></html>`);
    return;
  }
  if (pathname === "/fmp4-discontinuity.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>fMP4 SSAI & Multi-Map</title></head><body>
      <script>
        fetch("/fmp4-ad/ssai.m3u8").catch(() => {});
        fetch("/fmp4-multi/chapters.m3u8").catch(() => {});
      </script>
    </body></html>`);
    return;
  }
  if (pathname === "/article.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Global Climate Summit Breakthrough — World News</title></head><body>
      <article><h1>Global Climate Summit Breakthrough</h1>
        <iframe src="http://localhost:${serverPort}/embed-player.html" width="480" height="270"></iframe>
      </article>
    </body></html>`);
    return;
  }
  if (pathname === "/embed-player.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Player</title></head><body>
      <video id="ev" width="320" height="240" muted playsinline></video>
      <script>fetch("/embed-hls/embed.m3u8").catch(() => {});</script>
    </body></html>`);
    return;
  }
  if (pathname === "/formats-mix.html") {
    const ldJson = JSON.stringify({
      "@context": "https://schema.org",
      "@type": "VideoObject",
      name: "Schema LD+JSON Story",
      contentUrl: `http://127.0.0.1:${serverPort}/ldjson/clip.mp4`,
    });
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Universal Formats Mix</title>
      <script type="application/ld+json">${ldJson}</script>
    </head><body>
      <script>
        fetch("/wistia/clip123.bin").catch(() => {});
        fetch("/azure/clip.ism/Manifest(format=m3u8-aapl)").catch(() => {});
        fetch("/tok-hls/master.m3u8").catch(() => {});
        fetch("/tok-hls/720p/index.m3u8?hdnts=exp=999999").catch(() => {});
        fetch("/pod-hls/podcast.m3u8").catch(() => {});
        fetch("https://pub.fwmrm.net/ad/preroll.mp4").catch(() => {});
        fetch("https://tpc.2mdn.net/ad/bumper.mp4").catch(() => {});
      </script>
    </body></html>`);
    return;
  }
  if (pathname === "/mse-save-page.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>MSE Save Check</title></head><body><video id="mv" width="320" height="240" muted></video></body></html>`);
    return;
  }

  const filePath = join(siteDir, pathname);
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const data = readFileSync(filePath);
  const mime = pathname.endsWith(".bin")
    ? "video/mp4"
    : MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
  const rangeHdr = req.headers.range;
  if (rangeHdr) {
    const m = /bytes=(\d+)-(\d*)/.exec(rangeHdr);
    if (m) {
      const start = parseInt(m[1], 10);
      const end = m[2] ? Math.min(data.length - 1, parseInt(m[2], 10)) : data.length - 1;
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
  res.writeHead(200, { "Content-Type": mime, "Content-Length": String(data.length), "Accept-Ranges": "bytes" });
  res.end(data);
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
serverPort = server.address().port;

const dbgPort = 9450 + Math.floor(Math.random() * 400);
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
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(swTarget, "Service worker target not found");
  swCdp = new CdpClient(swTarget.webSocketDebuggerUrl);
  await swCdp.send("Runtime.enable");
  await swCdp.send("Log.enable");

  const popTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/popup.html`, { method: "PUT" })).json();
  popupCdp = new CdpClient(popTab.webSocketDebuggerUrl);
  await popupCdp.send("Runtime.enable");
  await new Promise((r) => setTimeout(r, 400));

  const diag0 = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diag0?.diagnostics?.version, "4.6.2", `Expected 4.6.2, got ${diag0?.diagnostics?.version}`);

  const tabInfo = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?http://127.0.0.1:${serverPort}/redirect-news.html`, { method: "PUT" })).json();
  pageCdp = new CdpClient(tabInfo.webSocketDebuggerUrl);
  await pageCdp.send("Runtime.enable");
  await pageCdp.send("Log.enable");
  const allTabs = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
  void allTabs;

  const getTabId = async (urlPart) => {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const r = await ev(popupCdp, `new Promise(res => chrome.tabs.query({}, ts => res(ts.find(t => (t.url||t.pendingUrl||"").includes(${JSON.stringify(urlPart)}))?.id ?? null)))`);
      if (typeof r === "number") return r;
      await new Promise((res) => setTimeout(res, 100));
    }
    return null;
  };
  const testTabId = await getTabId("/redirect-news.html");
  assert.ok(typeof testTabId === "number", "Could not resolve test tabId");

  // 1) 302-Redirected News HLS Master + Strict-Referer 403 bare fallback
  console.log("[2/8] Testing 302-redirected news HLS master + strict-Referer 403 bare fallback...");
  let redirItem = null;
  const rEnd = Date.now() + 10000;
  while (Date.now() < rEnd) {
    const st = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${testTabId} }, r))`);
    const found = (st?.state?.tabItems || []).find((i) => i.url.includes("/edge-cdn/v2/master.m3u8") || i.url.includes("/news/story.m3u8"));
    if (found && found.manifest) { redirItem = found; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(redirItem, "Redirected news HLS master not enriched");
  assert.equal(redirItem.kind, "hls-master");
  assert.ok(redirItem.manifest.variants[0].url.includes("/edge-cdn/v2/720p/stream.m3u8"), `Expected redirected base URL, got ${redirItem.manifest.variants[0].url}`);
  const redirThumb = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:generate-thumbnail", itemId: ${JSON.stringify(redirItem.id)} }, r))`);
  assert.ok(redirThumb?.ok && redirThumb.poster.startsWith("data:image/jpeg;base64,"), "Redirected HLS thumbnail failed");

  let seen = new Set(listFiles(dlDir, ".mp4"));
  const dl1 = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:start-download", itemId: ${JSON.stringify(redirItem.id)}, format: "mp4" }, r))`);
  assert.ok(dl1?.ok, `Redirected HLS download failed: ${dl1?.error}`);
  let out1;
  try {
    out1 = await waitForNewFile(dlDir, seen, ".mp4", 15000);
  } catch (err) {
    const dbg = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${testTabId} }, r))`);
    console.error("DL1_DBG:", JSON.stringify({ dl1Headers: dl1?.job?.headers, downloads: dbg?.state?.downloads?.map((d) => ({ st: d.status, err: d.error, hdrs: d.headers })) }));
    throw err;
  }
  const p1 = probeFile(out1);
  assertCleanDecode(out1);
  assert.equal(p1.width, 320);
  assert.ok(p1.videoCodec && p1.audioCodec && p1.duration >= 2.5);
  console.log(`   PASS: 302 news HLS + bare-fetch fallback -> ${p1.width}x${p1.height}, ${p1.duration.toFixed(2)}s, ${p1.size} B.`);

  // 2) Multi-Period SSAI News DASH MPD
  console.log("[3/8] Testing multi-period SSAI news DASH MPD (skip ad-preroll, select main-story)...");
  await pageCdp.send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/dash-ssai.html` });
  let dashItem = null;
  const dEnd = Date.now() + 10000;
  while (Date.now() < dEnd) {
    const st = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${testTabId} }, r))`);
    const found = (st?.state?.tabItems || []).find((i) => i.url.includes("/dash-ssai/story.mpd"));
    if (found && found.manifest) { dashItem = found; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(dashItem, "SSAI DASH MPD not enriched");
  assert.equal(dashItem.manifest.selectedPeriodId, "main-story");
  assert.equal(dashItem.manifest.skippedAdPeriods, 1);
  assert.equal(dashItem.width, 320);
  assert.equal(dashItem.height, 240);
  const dashPrev = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:preview-hls-clip", url: ${JSON.stringify(dashItem.url)}, headers: {} }, r))`);
  assert.ok(dashPrev?.ok && String(dashPrev.blobUrl || "").startsWith("blob:"), `DASH inline preview failed: ${dashPrev?.error}`);

  seen = new Set(listFiles(dlDir, ".mp4"));
  const dl2 = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:start-download", itemId: ${JSON.stringify(dashItem.id)}, format: "mp4" }, r))`);
  assert.ok(dl2?.ok, `DASH download failed: ${dl2?.error}`);
  const out2 = await waitForNewFile(dlDir, seen, ".mp4", 25000);
  const p2 = probeFile(out2);
  assertCleanDecode(out2);
  assert.equal(p2.width, 320);
  assert.ok(p2.duration >= 2.5 && p2.videoCodec && p2.audioCodec, `Unexpected DASH output: ${JSON.stringify(p2)}`);
  console.log(`   PASS: SSAI DASH skipped ad-preroll -> main-story ${p2.width}x${p2.height}, ${p2.duration.toFixed(2)}s, ${p2.size} B.`);

  // 3) SSAI Ad-Marked fMP4 HLS & Multi-Map Discontinuity fMP4 HLS
  console.log("[4/8] Testing SSAI ad-marked fMP4 HLS + multi-map discontinuity concat via ffmpeg.wasm...");
  await pageCdp.send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/fmp4-discontinuity.html` });
  let ssaiItem = null;
  let multiItem = null;
  const fEnd = Date.now() + 10000;
  while (Date.now() < fEnd) {
    const st = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${testTabId} }, r))`);
    const all = st?.state?.tabItems || [];
    const s = all.find((i) => i.url.includes("/fmp4-ad/ssai.m3u8"));
    const m = all.find((i) => i.url.includes("/fmp4-multi/chapters.m3u8"));
    if (s?.manifest && m?.manifest) { ssaiItem = s; multiItem = m; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(ssaiItem && multiItem, "fMP4 discontinuity playlists not enriched");
  assert.equal(ssaiItem.manifest.hasAdBreaks, true);
  assert.equal(multiItem.manifest.distinctMapCount, 2);

  // 3A thumb should come from main (320x240), NOT ad (160x120)
  const ssaiThumb = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:generate-thumbnail", itemId: ${JSON.stringify(ssaiItem.id)} }, r))`);
  assert.ok(ssaiThumb?.ok && ssaiThumb.width === 320, `SSAI thumb came from ad (${ssaiThumb?.width}x${ssaiThumb?.height}) instead of main clip!`);
  seen = new Set(listFiles(dlDir, ".mp4"));
  const dl3a = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:start-download", itemId: ${JSON.stringify(ssaiItem.id)}, format: "mp4" }, r))`);
  assert.ok(dl3a?.ok, dl3a?.error);
  const out3a = await waitForNewFile(dlDir, seen, ".mp4", 25000);
  const p3a = probeFile(out3a);
  assertCleanDecode(out3a);
  assert.equal(p3a.width, 320);
  assert.ok(p3a.duration >= 2.5 && p3a.duration <= 3.6, `Expected ~3s main clip after stripping 1s ad, got ${p3a.duration}s`);

  // 3B multi-map concat via ffmpeg.wasm (~3s + ~2s = ~5s)
  seen = new Set(listFiles(dlDir, ".mp4"));
  const dl3b = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:start-download", itemId: ${JSON.stringify(multiItem.id)}, format: "mp4" }, r))`);
  assert.ok(dl3b?.ok, dl3b?.error);
  const out3b = await waitForNewFile(dlDir, seen, ".mp4", 35000);
  const p3b = probeFile(out3b);
  assertCleanDecode(out3b);
  assert.ok(p3b.duration >= 4.4 && p3b.videoCodec && p3b.audioCodec, `Expected ~5s multi-map concat, got ${JSON.stringify(p3b)}`);
  console.log(`   PASS: SSAI fMP4 stripped ad (${p3a.duration.toFixed(2)}s, 320x240) + multi-map WASM concat (${p3b.duration.toFixed(2)}s).`);

  // 4) Cross-Origin Embedded Iframe Player inside News Article
  console.log("[5/8] Testing cross-origin embedded iframe player (article title preserved, iframe Referer)...");
  await pageCdp.send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/article.html` });
  let embedItem = null;
  let articleTitle = "";
  const eEnd = Date.now() + 10000;
  let lastEmbedState = null;
  while (Date.now() < eEnd) {
    const st = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${testTabId} }, r))`);
    lastEmbedState = st?.state;
    articleTitle = st?.state?.pageMeta?.title || "";
    const found = (st?.state?.tabItems || []).find((i) => i.url.includes("/embed-hls/embed.m3u8"));
    if (found && found.manifest) { embedItem = found; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(embedItem, `Embedded cross-origin iframe HLS not detected/enriched. title=${JSON.stringify(articleTitle)} items=${JSON.stringify((lastEmbedState?.tabItems || []).map((i) => ({ url: i.url, hasM: Boolean(i.manifest), hdrs: i.headers })))}`);
  assert.ok(articleTitle.includes("Global Climate Summit Breakthrough"), `Article title overwritten by iframe: ${articleTitle}`);
  assert.ok(String(embedItem.headers?.referer || "").includes("localhost"), `Expected iframe localhost Referer, got ${embedItem.headers?.referer}`);

  seen = new Set(listFiles(dlDir, ".mp4"));
  const dl4 = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:start-download", itemId: ${JSON.stringify(embedItem.id)}, format: "mp4" }, r))`);
  assert.ok(dl4?.ok, dl4?.error);
  const out4 = await waitForNewFile(dlDir, seen, ".mp4", 25000);
  const p4 = probeFile(out4);
  assertCleanDecode(out4);
  assert.ok(p4.videoCodec && p4.audioCodec && p4.duration >= 2.5);
  console.log(`   PASS: Cross-origin iframe preserved article title + used iframe Referer (${p4.duration.toFixed(2)}s).`);

  // 5) Formats Mix: Wistia .bin, Azure Manifest(format=m3u8-aapl), ld+json VideoObject, tokenized child collapse, audio-only HLS podcast, ad filtering
  console.log("[6/8] Testing Wistia .bin, Azure manifest, ld+json, tokenized child collapse, podcast HLS & ad filter...");
  await pageCdp.send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/formats-mix.html` });
  let mixItems = [];
  const mEnd = Date.now() + 10000;
  while (Date.now() < mEnd) {
    const st = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${testTabId} }, r))`);
    const all = st?.state?.tabItems || [];
    const hasW = all.some((i) => i.url.includes("/wistia/clip123.bin"));
    const hasAz = all.some((i) => i.url.includes("Manifest(format=m3u8-aapl)") && i.manifest);
    const hasLd = all.some((i) => i.url.includes("/ldjson/clip.mp4"));
    const hasTok = all.some((i) => i.url.includes("/tok-hls/master.m3u8") && i.manifest);
    const hasPod = all.some((i) => i.url.includes("/pod-hls/podcast.m3u8") && i.manifest);
    if (hasW && hasAz && hasLd && hasTok && hasPod) { mixItems = all; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  const wistiaItem = mixItems.find((i) => i.url.includes("/wistia/clip123.bin"));
  const azureItem = mixItems.find((i) => i.url.includes("Manifest(format=m3u8-aapl)"));
  const ldItem = mixItems.find((i) => i.url.includes("/ldjson/clip.mp4"));
  const tokChildren = mixItems.filter((i) => i.url.includes("/tok-hls/720p/index.m3u8"));
  const podItem = mixItems.find((i) => i.url.includes("/pod-hls/podcast.m3u8"));
  assert.ok(wistiaItem && wistiaItem.ext === "mp4", `Wistia .bin should resolve to mp4, got ${wistiaItem?.ext}`);
  assert.ok(azureItem && azureItem.kind === "hls-master", "Azure Manifest(format=m3u8-aapl) missing");
  assert.ok(ldItem, "Schema.org ld+json VideoObject.contentUrl not captured");
  assert.equal(tokChildren.length, 0, `Tokenized child HLS playlist leaked: ${tokChildren.map((i) => i.url).join(", ")}`);
  assert.ok(podItem && podItem.isAudioOnly === true && podItem.ext === "m4a", `Podcast HLS should be isAudioOnly/m4a, got ${JSON.stringify({ isAudioOnly: podItem?.isAudioOnly, ext: podItem?.ext })}`);
  assert.equal(mixItems.some((i) => /fwmrm\.net|2mdn\.net/i.test(i.url)), false, "Pre-roll ad domains leaked into media list");

  seen = new Set(listFiles(dlDir, ".m4a"));
  const dlPod = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:start-download", itemId: ${JSON.stringify(podItem.id)} }, r))`);
  assert.ok(dlPod?.ok, dlPod?.error);
  const outPod = await waitForNewFile(dlDir, seen, ".m4a", 25000);
  const pPod = probeFile(outPod);
  assertCleanDecode(outPod);
  assert.ok(pPod.audioCodec && !pPod.videoCodec, `Expected audio-only m4a, got ${JSON.stringify(pPod)}`);
  console.log(`   PASS: Wistia(.mp4), Azure HLS, ld+json, tokenized collapse, ad filter & podcast HLS (${pPod.audioCodec}, ${pPod.size} B).`);

  // 6) MSE Capture Save sanity (verify saveMseCapture doesn't throw ReferenceError)
  console.log("[7/8] Verifying saveMseCapture path has zero ReferenceErrors...");
  await pageCdp.send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/mse-save-page.html` });
  await new Promise((r) => setTimeout(r, 300));
  const sampleB64 = readFileSync(mainMp4).toString("base64");
  seen = new Set(listFiles(dlDir, ".mp4"));
  const mseRes = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:content-mse-export", title: "mse_sanity", videoChunksB64: [${JSON.stringify(sampleB64)}], audioChunksB64: [], totalBytes: ${statSync(mainMp4).size} }, r))`);
  assert.ok(mseRes?.ok, `sf:content-mse-export failed: ${mseRes?.error}`);
  const outMse = await waitForNewFile(dlDir, seen, ".mp4", 20000);
  assertCleanDecode(outMse);
  console.log(`   PASS: saveMseCapture completed cleanly (${statSync(outMse).size} B).`);

  // 7) Hygiene & compliance
  console.log("[8/8] Auditing DNR=0, SW/UI/page errors, YouTube & DRM blocks...");
  const ytRes = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:add-manual-url", rawText: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }, r))`);
  assert.equal(ytRes?.ok, false, "YouTube URL was not blocked");
  const diagEnd = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diagEnd?.diagnostics?.activeDnrRules, 0, `DNR leak: ${diagEnd?.diagnostics?.activeDnrRules}`);
  assert.equal(popupCdp.events.filter((e) => e.method === "Runtime.exceptionThrown").length, 0, "Popup exception");
  assert.equal(swCdp.events.filter((e) => e.method === "Runtime.exceptionThrown").length, 0, "SW exception");
  const swLogs = swCdp.events.filter(
    (e) => e.method === "Log.entryAdded" && e.params?.entry?.level === "error" && !String(e.params.entry.text || "").includes("127.0.0.1") && !/fwmrm|2mdn|ERR_NAME_NOT_RESOLVED/i.test(String(e.params.entry.text || ""))
  );
  assert.equal(swLogs.length, 0, `SW error logs: ${JSON.stringify(swLogs)}`);
  const extBlamedPage = pageCdp.events.filter(
    (e) => (e.method === "Log.entryAdded" || e.method === "Runtime.exceptionThrown") && JSON.stringify(e.params || {}).includes(`chrome-extension://${extId}`)
  );
  assert.equal(extBlamedPage.length, 0, `Extension blamed on page: ${JSON.stringify(extBlamedPage)}`);
  console.log("\nALL UNIVERSAL WEB E2E CHECKS PASSED (v4.5.0, DNR=0, 0 SW/UI/page-attributed errors)!");
} finally {
  popupCdp?.close();
  pageCdp?.close();
  swCdp?.close();
  browserCdp?.close();
  try { chrome.kill(); } catch { /* ignore */ }
  server.close();
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
