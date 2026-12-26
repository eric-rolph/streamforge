/**
 * Self-contained Chrome Web Store artwork & showcase screenshot generator for StreamForge v4.6.0.
 *
 * 1. Serves the REAL extension/src/ui/*.html pages over localhost with a truthful v4.6.0
 *    mock chrome.* harness + 4 original 16:9 cinema video frames (release/cws-assets/frames/).
 * 2. Captures crisp 2x Retina screenshots of Dashboard, Popup (Dark/Light/Queue/History),
 *    Follow-Page Side Panel, and Options via headless Chrome.
 * 3. Composites 7 broadcast-deck Store assets (ZERO blurry glow orbs, ZERO all-caps eyebrow pills,
 *    ZERO version tags, ZERO yt-dlp references) and converts every PNG to strict 24-bit RGB
 *    (colorType === 2, no alpha) via FFmpeg.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const EXT_DIR = join(ROOT, "extension");
const FRAMES_DIR = join(ROOT, "release/cws-assets/frames");
const OUT_DIR = join(ROOT, "release/cws-assets");
mkdirSync(OUT_DIR, { recursive: true });

const CHROME_BIN = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].find((p) => existsSync(p));
if (!CHROME_BIN) {
  console.error("Chrome executable not found.");
  process.exit(1);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
};

function fileDataUri(p, mime = "image/png") {
  return `data:${mime};base64,${readFileSync(p).toString("base64")}`;
}

const alpineUri = fileDataUri(join(FRAMES_DIR, "frame-alpine.jpg"), "image/jpeg");
const coastalUri = fileDataUri(join(FRAMES_DIR, "frame-coastal.jpg"), "image/jpeg");
const studioUri = fileDataUri(join(FRAMES_DIR, "frame-studio.jpg"), "image/jpeg");
const oceanUri = fileDataUri(join(FRAMES_DIR, "frame-ocean.jpg"), "image/jpeg");
const iconUri = fileDataUri(join(EXT_DIR, "icons/icon128.png"), "image/png");

function buildMockState(theme = "dark") {
  const now = Date.now();
  const items = [
    {
      id: "42:alpine",
      tabId: 42,
      url: "https://cdn.example.org/alpine/master.m3u8",
      kind: "hls-master",
      container: "hls",
      ext: "mp4",
      title: "Alpine Ridge Expedition — Dawn Traverse (4K)",
      poster: alpineUri,
      posterSource: "dom-video",
      domMatched: true,
      domActive: true,
      domPlaying: true,
      domVisibleRatio: 0.92,
      duration: 842,
      width: 3840,
      height: 2160,
      resolution: "4K",
      codecLabel: "H.264 / AAC",
      sizeBytes: 312_000_000,
      isLive: false,
      isEncrypted: false,
      isDrm: false,
      drmSchemes: [],
      headers: { referer: "https://example.org/docs/alpine" },
      manifest: {
        kind: "master",
        variants: [
          { resolution: "4K", width: 3840, height: 2160, frameRate: 60, bandwidth: 14_500_000, codecLabel: "H.264 / AAC", url: "https://cdn.example.org/alpine/4k.m3u8" },
          { resolution: "1080p", width: 1920, height: 1080, frameRate: 60, bandwidth: 6_200_000, codecLabel: "H.264 / AAC", url: "https://cdn.example.org/alpine/1080p.m3u8" },
          { resolution: "720p", width: 1280, height: 720, frameRate: 30, bandwidth: 2_800_000, codecLabel: "H.264 / AAC", url: "https://cdn.example.org/alpine/720p.m3u8" },
        ],
        audioTracks: [
          { name: "English (Stereo)", language: "en", isDefault: true, url: "https://cdn.example.org/alpine/audio_en.m3u8" },
          { name: "Ambient Field Audio", language: "und", url: "https://cdn.example.org/alpine/audio_amb.m3u8" },
        ],
        subtitleTracks: [
          { name: "English CC", language: "en", url: "https://cdn.example.org/alpine/sub_en.vtt" },
        ],
      },
    },
    {
      id: "42:coastal",
      tabId: 42,
      url: "https://cdn.example.org/coastal/playlist.m3u8",
      kind: "hls-media",
      container: "hls",
      ext: "mp4",
      title: "Pacific Coast Highway at Twilight",
      poster: coastalUri,
      posterSource: "dom-video",
      domMatched: true,
      domActive: true,
      domPlaying: false,
      domVisibleRatio: 0.45,
      duration: 218,
      width: 1920,
      height: 1080,
      resolution: "1080p",
      codecLabel: "H.264 / AAC",
      sizeBytes: 118_000_000,
      isLive: false,
      isEncrypted: false,
      isDrm: false,
      drmSchemes: [],
      headers: {},
    },
    {
      id: "42:studio",
      tabId: 42,
      url: "https://cdn.example.org/synth/session.mp4",
      kind: "video",
      container: "mp4",
      ext: "mp4",
      title: "Analog Synth & Console Recording Session",
      poster: studioUri,
      posterSource: "dom-video",
      domMatched: true,
      domActive: false,
      domPlaying: false,
      duration: 465,
      width: 1920,
      height: 1080,
      resolution: "1080p",
      codecLabel: "HEVC / AAC",
      sizeBytes: 194_000_000,
      isLive: false,
      isEncrypted: false,
      isDrm: false,
      drmSchemes: [],
      headers: {},
    },
    {
      id: "42:drm1",
      tabId: 42,
      url: "https://drm.example.org/feature/manifest.mpd",
      kind: "dash-mpd",
      container: "dash",
      ext: "mp4",
      title: "Protected Feature Trailer",
      poster: oceanUri,
      posterSource: "dom-video",
      domMatched: false,
      domActive: false,
      domPlaying: false,
      duration: 154,
      width: 1920,
      height: 1080,
      resolution: "1080p",
      codecLabel: "H.264 / AAC",
      sizeBytes: 42_000_000,
      isLive: false,
      isDrm: true,
      drmSchemes: ["Widevine"],
      headers: {},
    },
  ];

  const downloads = [
    {
      id: "job_q1",
      filename: "StreamForge/Alpine Ridge [4K].mp4",
      title: "Alpine Ridge Expedition",
      url: "https://cdn.example.org/alpine/master.m3u8",
      previewUrl: "https://cdn.example.org/alpine/720p.m3u8",
      previewKind: "hls-media",
      poster: alpineUri,
      duration: 842,
      resolution: "4K",
      format: "mp4",
      engine: "turbo",
      status: "fetching",
      percent: 72,
      downloadedBytes: 224_600_000,
      totalBytes: 312_000_000,
      speedBps: 18_400_000,
      etaSeconds: 5,
      segmentsDone: 31,
      segmentsTotal: 42,
      speedHistory: [6.2e6, 9.8e6, 12.1e6, 14.5e6, 13.8e6, 16.9e6, 19.2e6, 17.4e6, 18.8e6, 19.6e6, 18.4e6],
      chunkStates: [2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,1,1,1,1,0,0,0],
    },
    {
      id: "job_q2",
      filename: "StreamForge/Coastal Highway [1080p].mp4",
      title: "Pacific Coast Highway at Twilight",
      url: "https://cdn.example.org/coastal/playlist.m3u8",
      poster: coastalUri,
      duration: 218,
      resolution: "1080p",
      format: "mp4",
      engine: "browser",
      status: "completed",
      percent: 100,
      downloadedBytes: 118_000_000,
      totalBytes: 118_000_000,
      speedHistory: [8.1e6, 11.4e6, 14.2e6, 16.1e6, 15.6e6, 17.2e6, 16.8e6, 14.9e6, 13.2e6],
      chunkStates: Array(32).fill(2),
    },
    {
      id: "job_q3",
      filename: "StreamForge/Basalt Waves Slow-Mo [1080p].mp4",
      title: "Volcanic Basalt Ocean Waves",
      url: "https://cdn.example.org/ocean/waves.mp4",
      poster: oceanUri,
      duration: 94,
      resolution: "1080p",
      format: "mp4",
      engine: "turbo",
      status: "completed",
      percent: 100,
      downloadedBytes: 64_500_000,
      totalBytes: 64_500_000,
      speedHistory: [10.2e6, 14.8e6, 19.5e6, 21.2e6, 18.4e6, 16.7e6],
      chunkStates: Array(32).fill(2),
    },
  ];

  const history = [
    {
      id: "h1",
      filename: "StreamForge/Coastal Highway [1080p].mp4",
      title: "Pacific Coast Highway at Twilight",
      format: "mp4",
      resolution: "1080p",
      sizeBytes: 118_000_000,
      duration: 218,
      completedAt: now - 180_000,
      poster: coastalUri,
      url: "https://cdn.example.org/coastal/playlist.m3u8",
    },
    {
      id: "h2",
      filename: "StreamForge/Analog Synth Session [1080p].mp4",
      title: "Analog Synth & Console Recording Session",
      format: "mp4",
      resolution: "1080p",
      sizeBytes: 194_000_000,
      duration: 465,
      completedAt: now - 900_000,
      poster: studioUri,
      url: "https://cdn.example.org/synth/session.mp4",
    },
    {
      id: "h3",
      filename: "StreamForge/Basalt Waves Slow-Mo [1080p].mp4",
      title: "Volcanic Basalt Ocean Waves",
      format: "mp4",
      resolution: "1080p",
      sizeBytes: 64_500_000,
      duration: 94,
      completedAt: now - 2_400_000,
      poster: oceanUri,
      url: "https://cdn.example.org/ocean/waves.mp4",
    },
  ];

  return {
    activeTabId: 42,
    activeViewportItemId: "42:alpine",
    pageMeta: { title: "Alpine Ridge Expedition 4K", pageUrl: "https://example.org/docs/alpine" },
    drmDetectedOnTab: false,
    mseCapture: { armed: false, videoBytes: 0, audioBytes: 0, chunks: 0, blockedByDrm: false },
    tabItems: items,
    allItems: items,
    downloads,
    history,
    settings: {
      theme,
      preferredEngine: "auto",
      concurrency: 6,
      maxParallelDownloads: 3,
      httpRangeConnections: 4,
      useOpfsStreaming: true,
      preferHwAccel: true,
      normalizeAudio: false,
      floatingOverlay: true,
      filenameTemplate: "{title} [{resolution}].{ext}",
      minMediaSizeBytes: 65536,
      ignoreAdDomains: true,
      blacklistDomains: ["ads.example.net"],
      hiddenOverlayDomains: ["news-demo.example"],
      notifications: true,
      showRawSegments: false,
      autoplayThumbnails: true,
      followPageScroll: true,
      saveFolderPrefix: "StreamForge",
    },
    companion: {
      available: false,
      permissionMissing: false,
      ffmpegVersion: "",
      ffprobeAvailable: false,
      hostVersion: "",
      hwEncoders: [],
      ytDlpAvailable: false,
      ytDlpVersion: "",
    },
  };
}

function buildInjectHarness(theme, view) {
  const mockState = buildMockState(theme);
  const diag = {
    version: "4.6.0",
    trackedTabs: 3,
    totalDetectedItems: 4,
    activeDownloads: 1,
    liveRecordings: 0,
    historyCount: 3,
    storageBytes: 18432,
    activeDnrRules: 0,
    optionalPermissions: { notifications: false, nativeMessaging: false },
    companion: mockState.companion,
  };
  return `<style>
  /* Visual polish ONLY inside Store capture harness to depict active autoplaying progress hairlines */
  .media-strip:nth-of-type(1) .thumb-progress-fill, .studio-list-item:nth-child(1) .thumb-progress-fill, .job-card:nth-of-type(1) .thumb-progress-fill { width: 42% !important; }
  .media-strip:nth-of-type(2) .thumb-progress-fill, .studio-list-item:nth-child(2) .thumb-progress-fill, .job-card:nth-of-type(2) .thumb-progress-fill { width: 64% !important; }
  .media-strip:nth-of-type(3) .thumb-progress-fill, .studio-list-item:nth-child(3) .thumb-progress-fill, .job-card:nth-of-type(3) .thumb-progress-fill { width: 23% !important; }
  .thumb-progress-fill { width: 35% !important; }
  /* Hide posterless video error flash in static offline mock */
  video.thumb-video { display: none !important; }
  /* Hide Dashboard center video loading flash when offline */
  #sf-studio-video { object-fit: cover; }
  /* Slight crisp playback badge overlay on bottom-left of video thumbnails for still frames */
  .job-thumb::after, .media-strip:not(.is-drm) .thumb-wrap::after {
    content: "";
    position: absolute; left: 5px; bottom: 5px; z-index: 4;
    width: 6px; height: 6px; border-radius: 50%;
    background: #18B87A;
    box-shadow: 0 0 0 2px rgba(12,15,19,0.75);
  }
</style>
<script>
window.chrome = {
  runtime: {
    id: "acaaefdffmhdgdkaplelmbfdadaoahnk",
    lastError: null,
    onMessage: { addListener() {} },
    openOptionsPage() {},
    getURL(p) { return "/" + p; },
    sendMessage(msg, cb) {
      if (msg.type === "sf:get-state") cb?.({ ok: true, state: ${JSON.stringify(mockState)} });
      else if (msg.type === "sf:get-page-recorder-state") cb?.({ ok: true, recording: false });
      else if (msg.type === "sf:get-diagnostics") cb?.({ ok: true, diagnostics: ${JSON.stringify(diag)} });
      else if (msg.type === "sf:check-companion") cb?.({ ok: true, companion: ${JSON.stringify(mockState.companion)} });
      else cb?.({ ok: true });
    }
  },
  tabs: { query(_q, cb) { cb?.([{ id: 42, windowId: 1 }]); } },
  sidePanel: { open() { return Promise.resolve(); } },
  permissions: { contains(_p, cb) { cb?.(false); return Promise.resolve(false); } }
};
window.addEventListener("load", () => {
  const hideYt = () => {
    for (const el of document.querySelectorAll("button")) {
      if (/yt-dlp/i.test(el.textContent || "")) el.remove();
    }
  };
  setTimeout(() => {
    const view = ${JSON.stringify(view)};
    if (view === "queue") {
      [...document.querySelectorAll(".nav-tab")].find(b => b.textContent.includes("Queue"))?.click();
    } else if (view === "history") {
      [...document.querySelectorAll(".nav-tab")].find(b => b.textContent.includes("History"))?.click();
    }
    hideYt();
    setTimeout(hideYt, 250);
  }, 350);
});
</script>`;
}

const server = createServer((req, res) => {
  const urlObj = new URL(req.url, "http://127.0.0.1");
  const theme = urlObj.searchParams.get("theme") || "dark";
  const view = urlObj.searchParams.get("view") || "media";
  const fp = join(EXT_DIR, decodeURIComponent(urlObj.pathname));
  if (!existsSync(fp)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const ext = extname(fp).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  if (ext === ".html") {
    res.end(readFileSync(fp, "utf8").replace("</head>", `${buildInjectHarness(theme, view)}</head>`));
  } else {
    res.end(readFileSync(fp));
  }
});

function runChrome(args, timeoutMs = 22000) {
  return new Promise((res) => {
    const proc = spawn(CHROME_BIN, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    proc.stderr.on("data", (d) => (err += d.toString("utf8")));
    const t = setTimeout(() => {
      proc.kill("SIGKILL");
      res({ status: -1, err });
    }, timeoutMs);
    proc.on("close", (status) => {
      clearTimeout(t);
      res({ status, err });
    });
  });
}

function toRgb24Png(srcPng, dstPng) {
  const r = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", srcPng, "-pix_fmt", "rgb24", dstPng], {
    encoding: "utf8",
  });
  if (r.status !== 0) {
    throw new Error(`ffmpeg rgb24 conversion failed for ${dstPng}: ${r.stderr}`);
  }
}

function assertPngSpec(p, expectedW, expectedH, expectRgb24 = true) {
  const b = readFileSync(p);
  if (b.readUInt32BE(0) !== 0x89504e47) throw new Error(`Invalid PNG signature: ${p}`);
  const w = b.readUInt32BE(16);
  const h = b.readUInt32BE(20);
  const colorType = b[25];
  if (w !== expectedW || h !== expectedH) {
    throw new Error(`${p}: got ${w}x${h}, expected ${expectedW}x${expectedH}`);
  }
  if (expectRgb24 && colorType !== 2) {
    throw new Error(`${p}: expected 24-bit RGB colorType=2 (no alpha), got colorType=${colorType}`);
  }
  return { w, h, colorType };
}

function rulerTicks(count = 13) {
  let html = "";
  for (let i = 0; i < count; i++) {
    const major = i % 3 === 0;
    const sec = i * 5;
    const label = `00:${String(sec).padStart(2, "0")}`;
    html += `<div class="tick ${major ? "is-major" : ""}">${major ? `<span>${label}</span>` : ""}</div>`;
  }
  return `<div class="ruler">${html}</div>`;
}

function shell(w, h, innerHtml) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box;margin:0;padding:0;}
  html,body{
    width:${w}px;height:${h}px;overflow:hidden;
    font-family:"Segoe UI Variable Display","Segoe UI",system-ui,-apple-system,sans-serif;
    background:#0C0F13;color:#F3F5F8;
    -webkit-font-smoothing:antialiased;
  }
  .canvas{
    position:relative;width:100%;height:100%;
    background:#0C0F13;
    border:1px solid #1E242D;
  }
  /* Precision broadcast ruler along bottom edge — single restrained motif */
  .ruler{
    position:absolute;left:0;right:0;bottom:0;height:20px;
    display:flex;align-items:flex-end;justify-content:space-between;
    padding:0 36px;border-top:1px solid #1B212A;background:#0A0D10;
    z-index:20;
  }
  .tick{position:relative;width:1px;height:6px;background:#262F3C;}
  .tick.is-major{height:11px;background:#3B4758;}
  .tick.is-major span{
    position:absolute;bottom:1px;left:5px;
    font-family:Consolas,"Cascadia Code",monospace;
    font-size:9px;color:#5B6778;letter-spacing:0.02em;white-space:nowrap;
  }
  .brand-row{display:inline-flex;align-items:center;gap:10px;}
  .brand-row img{width:28px;height:28px;border-radius:7px;}
  .brand-word{font-size:16px;font-weight:700;letter-spacing:-0.015em;color:#F3F5F8;}
  .amber-rule{width:34px;height:3px;border-radius:2px;background:#F09A1A;}
  h1{font-weight:800;letter-spacing:-0.032em;line-height:1.06;color:#F3F5F8;}
  p.lead{color:#94A0B0;line-height:1.48;font-weight:400;}
  .deck-frame{
    border:1px solid #2A323E;border-radius:10px;overflow:hidden;
    background:#101419;box-shadow:0 24px 60px rgba(0,0,0,0.68);
  }
  .deck-frame img{display:block;width:100%;height:100%;object-fit:cover;object-position:top center;}
  .stat-row{display:flex;gap:10px;flex-wrap:wrap;}
  .stat-chip{
    display:inline-flex;align-items:center;gap:7px;
    padding:7px 12px;border-radius:7px;
    background:#141920;border:1px solid #262E39;
    font-size:13px;font-weight:600;color:#DCE2EA;
  }
  .stat-chip .dot{width:7px;height:7px;border-radius:50%;background:#18B87A;}
  .stat-chip .dot.amber{background:#F09A1A;}
  </style></head><body><div class="canvas">${innerHtml}</div></body></html>`;
}

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const tmpDir = mkdtempSync(join(tmpdir(), "sf-cws-v46-"));
const profDir = join(tmpDir, "prof");

try {
  // Capture 2x Retina live v4.6.0 UI views (460px wide so 440px popup/sidepanel CSS never clips right edge)
  const captures = [
    { key: "dash", path: "/src/ui/dashboard.html?theme=dark", w: 1440, h: 900, wait: 1100 },
    { key: "popDark", path: "/src/ui/popup.html?theme=dark&view=media", w: 460, h: 610, wait: 900 },
    { key: "popLight", path: "/src/ui/popup.html?theme=light&view=media", w: 460, h: 610, wait: 900 },
    { key: "sideFollow", path: "/src/ui/sidepanel.html?theme=dark&view=media", w: 510, h: 860, wait: 950 },
    { key: "popQueue", path: "/src/ui/popup.html?theme=dark&view=queue", w: 460, h: 610, wait: 1300 },
    { key: "popHistory", path: "/src/ui/popup.html?theme=dark&view=history", w: 460, h: 610, wait: 1300 },
    { key: "options", path: "/src/ui/options.html?theme=dark", w: 1080, h: 900, wait: 950 },
  ];

  const uiUris = {};
  for (const c of captures) {
    const out = join(tmpDir, `${c.key}.png`);
    const run = await runChrome([
      "--headless=new",
      `--user-data-dir=${profDir}`,
      "--disable-extensions",
      "--disable-gpu",
      "--hide-scrollbars",
      "--force-device-scale-factor=2",
      `--virtual-time-budget=${c.wait}`,
      `--window-size=${c.w},${c.h}`,
      `--screenshot=${out}`,
      `http://127.0.0.1:${port}${c.path}`,
    ]);
    if (run.status !== 0 || !existsSync(out)) {
      throw new Error(`UI capture failed (${c.key}): ${run.err}`);
    }
    uiUris[c.key] = fileDataUri(out, "image/png");
    console.log(`Captured UI: ${c.key} (${c.w}x${c.h} @2x)`);
  }

  // Crop one sharp real Popup card for the Small Promo Tile peek
  const peekRaw = join(tmpDir, "peek-card.png");
  const cropRes = spawnSync(
    "ffmpeg",
    ["-y", "-hide_banner", "-loglevel", "error", "-i", join(tmpDir, "popDark.png"), "-vf", "crop=920:540:0:220", peekRaw],
    { encoding: "utf8" }
  );
  if (cropRes.status !== 0) throw new Error(`Crop failed: ${cropRes.stderr}`);
  const peekUri = fileDataUri(peekRaw, "image/png");

  const assets = [
    // 1. Hero — Full Broadcast Studio Dashboard
    {
      name: "screenshot-1-studio-1280x800.png",
      w: 1280,
      h: 800,
      html: shell(
        1280,
        800,
        `<div style="display:flex;flex-direction:column;height:100%;padding:32px 44px 36px;gap:18px;">
          <div style="display:flex;align-items:flex-end;justify-content:space-between;gap:28px;">
            <div style="max-width:720px;">
              <div class="brand-row" style="margin-bottom:10px;">
                <img src="${iconUri}" alt="">
                <span class="brand-word">StreamForge</span>
                <span class="amber-rule"></span>
              </div>
              <h1 style="font-size:36px;">A full video studio built right into Chrome</h1>
              <p class="lead" style="font-size:15px;margin-top:6px;">No companion app, no watermarks, no paywalls. Remux, trim, and convert locally with built-in FFmpeg.</p>
            </div>
            <div class="stat-row" style="flex-shrink:0;padding-bottom:4px;">
              <span class="stat-chip"><span class="dot"></span>Zero install</span>
              <span class="stat-chip"><span class="dot amber"></span>100% free</span>
            </div>
          </div>
          <div class="deck-frame" style="flex:1;min-height:0;">
            <img src="${uiUris.dash}" style="object-position:top center;">
          </div>
        </div>
        ${rulerTicks(13)}`
      ),
    },

    // 2. Live Autoplaying Video Previews (Dark & Light Popup)
    {
      name: "screenshot-2-popup-1280x800.png",
      w: 1280,
      h: 800,
      html: shell(
        1280,
        800,
        `<div style="display:flex;align-items:center;justify-content:space-between;height:100%;padding:40px 54px 52px;gap:42px;">
          <div style="width:410px;display:flex;flex-direction:column;gap:18px;">
            <div class="amber-rule"></div>
            <h1 style="font-size:43px;">Preview full videos right inside the list</h1>
            <p class="lead" style="font-size:16px;">Watch silent looping previews right inside each thumbnail card so you know exactly what you are saving. Strict viewport caps keep CPU usage low while you browse.</p>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:4px;">
              <div style="background:#141920;border:1px solid #262E39;border-radius:8px;padding:12px 14px;">
                <div style="font-size:14px;font-weight:700;color:#F3F5F8;">Dark &amp; Light themes</div>
                <div style="font-size:12px;color:#8E9BAE;margin-top:3px;">Matches Chrome instantly</div>
              </div>
              <div style="background:#141920;border:1px solid #262E39;border-radius:8px;padding:12px 14px;">
                <div style="font-size:14px;font-weight:700;color:#F3F5F8;">Honest DRM checks</div>
                <div style="font-size:12px;color:#8E9BAE;margin-top:3px;">Flags Widevine &amp; EME</div>
              </div>
              <div style="background:#141920;border:1px solid #262E39;border-radius:8px;padding:12px 14px;">
                <div style="font-size:14px;font-weight:700;color:#F3F5F8;">HLS, DASH &amp; MP4</div>
                <div style="font-size:12px;color:#8E9BAE;margin-top:3px;">H.264, HEVC, AAC, MP3</div>
              </div>
              <div style="background:#141920;border:1px solid #262E39;border-radius:8px;padding:12px 14px;">
                <div style="font-size:14px;font-weight:700;color:#F3F5F8;">Subtitles &amp; galleries</div>
                <div style="font-size:12px;color:#8E9BAE;margin-top:3px;">VTT, SRT, ASS &amp; images</div>
              </div>
            </div>
          </div>
          <div style="display:flex;align-items:flex-start;gap:20px;flex-shrink:0;">
            <div class="deck-frame" style="width:356px;height:472px;margin-top:0;">
              <img src="${uiUris.popDark}">
            </div>
            <div class="deck-frame" style="width:356px;height:472px;margin-top:54px;border-color:#343D4B;">
              <img src="${uiUris.popLight}">
            </div>
          </div>
        </div>
        ${rulerTicks(13)}`
      ),
    },

    // 3. Proactive Follow-Page Side Panel + Hovered Quick-Grab Pill
    {
      name: "screenshot-3-follow-1280x800.png",
      w: 1280,
      h: 800,
      html: shell(
        1280,
        800,
        `<div style="display:flex;flex-direction:column;height:100%;padding:32px 44px 36px;gap:18px;">
          <div style="display:flex;align-items:flex-end;justify-content:space-between;gap:24px;">
            <div>
              <h1 style="font-size:35px;">Follows the video you're scrolling past</h1>
              <p class="lead" style="font-size:15px;margin-top:5px;">Dock StreamForge beside any feed. The Spotlight Strip highlights what's playing on screen and matches hovered Quick-Grab saves to the exact clip.</p>
            </div>
            <span class="stat-chip" style="flex-shrink:0;"><span class="dot"></span>Hide pill per site</span>
          </div>
          <div class="deck-frame" style="flex:1;min-height:0;display:flex;flex-direction:column;">
            <!-- Clean browser chrome bar -->
            <div style="height:34px;background:#161B22;border-bottom:1px solid #262E39;display:flex;align-items:center;padding:0 14px;gap:12px;flex-shrink:0;">
              <div style="display:flex;gap:6px;">
                <span style="width:10px;height:10px;border-radius:50%;background:#3A4352;"></span>
                <span style="width:10px;height:10px;border-radius:50%;background:#3A4352;"></span>
                <span style="width:10px;height:10px;border-radius:50%;background:#3A4352;"></span>
              </div>
              <div style="flex:1;max-width:520px;height:22px;border-radius:5px;background:#0E1217;border:1px solid #262E39;padding:0 10px;display:flex;align-items:center;font-size:11.5px;color:#8E9BAE;">
                example.org/docs/alpine-expedition
              </div>
            </div>
            <!-- Split webpage + docked live Side Panel -->
            <div style="flex:1;min-height:0;display:flex;background:#11151B;">
              <!-- Webpage feed mockup -->
              <div style="flex:1;padding:24px 28px;display:flex;flex-direction:column;gap:18px;overflow:hidden;border-right:1px solid #262E39;">
                <div style="display:flex;flex-direction:column;gap:10px;">
                  <div style="font-size:17px;font-weight:700;color:#F3F5F8;">Alpine Ridge Expedition — Dawn Traverse</div>
                  <div style="position:relative;height:316px;border-radius:10px;overflow:hidden;border:1px solid #2A323E;">
                    <img src="${alpineUri}" style="width:100%;height:100%;object-fit:cover;">
                    <!-- Real closed-shadow Quick-Grab Pill design -->
                    <div style="position:absolute;top:14px;right:14px;display:inline-flex;align-items:center;gap:5px;padding:5px 7px 5px 11px;border-radius:999px;background:rgba(15,18,21,0.92);border:1px solid #394452;box-shadow:0 8px 22px rgba(0,0,0,0.52);font-size:12px;font-weight:600;color:#EEF1F4;">
                      <span style="width:7px;height:7px;border-radius:50%;background:#F09A1A;"></span>
                      <span>StreamForge</span>
                      <span style="background:#F09A1A;color:#120D05;padding:4px 10px;border-radius:999px;font-size:11px;font-weight:700;margin-left:3px;">Save 4K</span>
                      <span style="background:#212730;border:1px solid #394452;color:#EEF1F4;padding:4px 9px;border-radius:999px;font-size:11px;font-weight:600;">Studio</span>
                      <span style="color:#98A2B0;padding:0 5px;font-size:13px;">×</span>
                    </div>
                    <!-- Minimal player scrubber -->
                    <div style="position:absolute;left:0;right:0;bottom:0;padding:24px 16px 12px;background:linear-gradient(transparent, rgba(0,0,0,0.72));display:flex;align-items:center;gap:12px;">
                      <span style="font-family:Consolas,monospace;font-size:11px;color:#F3F5F8;">04:12</span>
                      <div style="flex:1;height:4px;border-radius:2px;background:rgba(255,255,255,0.22);overflow:hidden;">
                        <div style="width:36%;height:100%;background:#F09A1A;"></div>
                      </div>
                      <span style="font-family:Consolas,monospace;font-size:11px;color:#CBD5E1;">14:02</span>
                    </div>
                  </div>
                </div>
                <div style="display:flex;flex-direction:column;gap:8px;opacity:0.65;">
                  <div style="font-size:14px;font-weight:600;color:#D6DCE4;">Up next — Pacific Coast Highway at Twilight</div>
                  <div style="height:124px;border-radius:8px;overflow:hidden;border:1px solid #262E39;">
                    <img src="${coastalUri}" style="width:100%;height:100%;object-fit:cover;object-position:center 60%;">
                  </div>
                </div>
              </div>
              <!-- Real Side Panel v4.6.0 -->
              <div style="width:378px;flex-shrink:0;background:#0F1215;overflow:hidden;">
                <img src="${uiUris.sideFollow}" style="width:100%;height:100%;object-fit:contain;object-position:top center;background:#0F1215;">
              </div>
            </div>
          </div>
        </div>
        ${rulerTicks(13)}`
      ),
    },

    // 4. Queue & History Autoplaying Thumbnails + Range Turbo Telemetry
    {
      name: "screenshot-4-queue-1280x800.png",
      w: 1280,
      h: 800,
      html: shell(
        1280,
        800,
        `<div style="display:flex;align-items:center;justify-content:space-between;height:100%;padding:40px 54px 52px;gap:42px;">
          <div style="width:390px;display:flex;flex-direction:column;gap:18px;">
            <div class="amber-rule"></div>
            <h1 style="font-size:41px;">Watch thumbnails play in Queue and History</h1>
            <p class="lead" style="font-size:16px;">Every finished and in-flight video stays recognizable at a glance — with live speed sparklines, segment heatmaps, and instant folder access.</p>
            <div style="display:flex;flex-direction:column;gap:10px;margin-top:4px;">
              <div style="display:flex;align-items:center;gap:12px;background:#141920;border:1px solid #262E39;border-radius:8px;padding:12px 14px;">
                <div style="font-size:22px;font-weight:800;color:#F09A1A;width:54px;">8×</div>
                <div>
                  <div style="font-size:13.5px;font-weight:700;">Parallel Range Turbo</div>
                  <div style="font-size:12px;color:#8E9BAE;">Pause, resume, and automatic retries</div>
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:12px;background:#141920;border:1px solid #262E39;border-radius:8px;padding:12px 14px;">
                <div style="font-size:22px;font-weight:800;color:#18B87A;width:54px;">OPFS</div>
                <div>
                  <div style="font-size:13.5px;font-weight:700;">Low-RAM disk streaming</div>
                  <div style="font-size:12px;color:#8E9BAE;">Spills large files (&gt;48 MB) cleanly to disk</div>
                </div>
              </div>
            </div>
          </div>
          <div style="display:flex;align-items:flex-start;gap:20px;flex-shrink:0;">
            <div class="deck-frame" style="width:366px;height:486px;">
              <img src="${uiUris.popQueue}">
            </div>
            <div class="deck-frame" style="width:366px;height:486px;margin-top:46px;">
              <img src="${uiUris.popHistory}">
            </div>
          </div>
        </div>
        ${rulerTicks(13)}`
      ),
    },

    // 5. Privacy, Zero-Install FFmpeg WASM & Total Control (Settings)
    {
      name: "screenshot-5-settings-1280x800.png",
      w: 1280,
      h: 800,
      html: shell(
        1280,
        800,
        `<div style="display:flex;flex-direction:column;height:100%;padding:32px 44px 36px;gap:18px;">
          <div style="display:flex;align-items:flex-end;justify-content:space-between;gap:24px;">
            <div>
              <h1 style="font-size:35px;">100% local processing, total control</h1>
              <p class="lead" style="font-size:15px;margin-top:5px;">Zero accounts, analytics, or cloud uploads. Customize filenames, concurrency, and per-site pill visibility.</p>
            </div>
            <div class="stat-row" style="flex-shrink:0;padding-bottom:4px;">
              <span class="stat-chip"><span class="dot"></span>Zero tracking</span>
              <span class="stat-chip"><span class="dot amber"></span>Built-in FFmpeg</span>
            </div>
          </div>
          <div class="deck-frame" style="flex:1;min-height:0;">
            <img src="${uiUris.options}" style="object-position:top center;">
          </div>
        </div>
        ${rulerTicks(13)}`
      ),
    },

    // 6. Small Promo Tile (440x280) — Editorial asymmetric layout with real UI card peek
    {
      name: "promo-small-440x280.png",
      w: 440,
      h: 280,
      html: shell(
        440,
        280,
        `<div style="display:flex;height:100%;position:relative;overflow:hidden;">
          <div style="width:248px;padding:26px 14px 26px 26px;display:flex;flex-direction:column;justify-content:space-between;z-index:2;flex-shrink:0;">
            <div class="brand-row">
              <img src="${iconUri}" style="width:36px;height:36px;border-radius:8px;">
              <div>
                <div style="font-size:17px;font-weight:800;letter-spacing:-0.02em;line-height:1.1;">StreamForge</div>
                <div style="font-size:11px;font-weight:600;color:#18B87A;margin-top:2px;">100% Free &amp; Local</div>
              </div>
            </div>
            <div>
              <div class="amber-rule" style="margin-bottom:12px;"></div>
              <h1 style="font-size:24px;line-height:1.12;">Save web video, 100% locally.</h1>
              <p class="lead" style="font-size:12px;margin-top:8px;">No companion app or paywalls</p>
            </div>
          </div>
          <div style="flex:1;position:relative;">
            <div style="position:absolute;top:24px;left:0;width:270px;height:218px;border:1px solid #303946;border-right:none;border-radius:10px 0 0 10px;overflow:hidden;background:#0F1215;box-shadow:-14px 16px 36px rgba(0,0,0,0.65);">
              <img src="${peekUri}" style="width:100%;height:100%;object-fit:cover;object-position:left top;">
            </div>
            <div style="position:absolute;left:0;right:0;bottom:0;height:20px;background:linear-gradient(transparent,#0C0F13);"></div>
          </div>
          <div style="position:absolute;left:0;right:0;bottom:0;height:3px;background:#F09A1A;"></div>
        </div>`
      ),
    },

    // 7. Marquee Promo Tile (1400x560) — Wide Broadcast Hero + layered Follow-Page Side Panel
    {
      name: "promo-marquee-1400x560.png",
      w: 1400,
      h: 560,
      html: shell(
        1400,
        560,
        `<div style="display:flex;align-items:center;justify-content:space-between;height:100%;padding:38px 54px 48px;gap:42px;position:relative;">
          <div style="width:490px;display:flex;flex-direction:column;gap:18px;flex-shrink:0;">
            <div class="brand-row">
              <img src="${iconUri}" style="width:46px;height:46px;border-radius:11px;">
              <div>
                <div style="font-size:24px;font-weight:800;letter-spacing:-0.025em;line-height:1.05;">StreamForge</div>
                <div style="font-size:12.5px;font-weight:600;color:#18B87A;margin-top:3px;">Free, open-source &amp; local-first</div>
              </div>
            </div>
            <div class="amber-rule" style="width:44px;"></div>
            <h1 style="font-size:48px;line-height:1.04;">Zero-install video studio inside Chrome.</h1>
            <p class="lead" style="font-size:16.5px;">Live autoplaying previews, Follow-Page side panel, pure-JS HLS/DASH remuxing, and built-in FFmpeg — no accounts, watermarks, or tracking.</p>
          </div>
          <div style="flex:1;position:relative;height:434px;">
            <div class="deck-frame" style="position:absolute;top:0;left:0;right:68px;bottom:0;">
              <img src="${uiUris.dash}" style="object-position:top left;">
            </div>
            <div class="deck-frame" style="position:absolute;top:24px;right:0;width:244px;bottom:0;border-color:#F09A1A66;box-shadow:-18px 20px 50px rgba(0,0,0,0.75);background:#0F1215;">
              <img src="${uiUris.sideFollow}" style="object-fit:contain;object-position:top center;background:#0F1215;">
            </div>
          </div>
        </div>
        ${rulerTicks(13)}`
      ),
    },
  ];

  for (const s of assets) {
    const htmlPath = join(tmpDir, `${s.name}.html`);
    const rawPng = join(tmpDir, `raw-${s.name}`);
    const finalPng = join(OUT_DIR, s.name);
    writeFileSync(htmlPath, s.html, "utf8");
    const run = await runChrome([
      "--headless=new",
      `--user-data-dir=${profDir}`,
      "--disable-extensions",
      "--disable-gpu",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      `--window-size=${s.w},${s.h}`,
      `--screenshot=${rawPng}`,
      pathToFileURL(htmlPath).href,
    ]);
    if (run.status !== 0 || !existsSync(rawPng)) {
      throw new Error(`Failed rendering ${s.name}: ${run.err}`);
    }
    toRgb24Png(rawPng, finalPng);
    const meta = assertPngSpec(finalPng, s.w, s.h, true);
    console.log(`Generated ${s.name} (${meta.w}x${meta.h}, colorType=${meta.colorType} RGB24)`);
  }

  // Copy 128x128 store icon
  const iconOut = join(OUT_DIR, "store-icon-128.png");
  copyFileSync(join(EXT_DIR, "icons/icon128.png"), iconOut);
  const iconMeta = assertPngSpec(iconOut, 128, 128, false);
  console.log(`Copied store-icon-128.png (${iconMeta.w}x${iconMeta.h}, colorType=${iconMeta.colorType})`);
} finally {
  server.close();
  rmSync(tmpDir, { recursive: true, force: true });
}
