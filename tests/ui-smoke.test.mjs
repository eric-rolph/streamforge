/**
 * Headless Chrome UI visual smoke check.
 * Serves the real extension UI pages with an injected mock chrome.* API harness
 * and captures Popup (440x600), Side Panel (420x860), and Options (1080x820) screenshots.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXT_DIR = resolve(__dirname, "../extension");
const OUT_DIR = resolve(__dirname, "../test-artifacts");
mkdirSync(OUT_DIR, { recursive: true });

const CHROME_PATHS = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];
const CHROME_BIN = CHROME_PATHS.find((p) => existsSync(p));
if (!CHROME_BIN) {
  console.error("Chrome executable not found.");
  process.exit(1);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

const SVG_POSTER_1 =
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1E3A5F"/><stop offset="1" stop-color="#0E1726"/></linearGradient></defs><rect width="320" height="180" fill="url(#g)"/><circle cx="245" cy="54" r="24" fill="#F09A1A" opacity="0.85"/><path d="M0 140 L95 72 L170 124 L235 84 L320 138 V180 H0Z" fill="#0B111A"/></svg>`
  );

const SVG_POSTER_2 =
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><rect width="320" height="180" fill="#1C1917"/><rect x="28" y="34" width="264" height="112" rx="8" fill="#292524" stroke="#E5484D" stroke-width="2"/><circle cx="70" cy="90" r="10" fill="#E5484D"/><rect x="96" y="76" width="160" height="12" rx="4" fill="#44403C"/><rect x="96" y="96" width="108" height="10" rx="4" fill="#57534E"/></svg>`
  );

function mockChromeScript(theme = "dark") {
  const mockState = {
    activeTabId: 42,
    pageMeta: { title: "Alpine Ridge Expedition 4K", pageUrl: "https://example.org/watch/alpine" },
    drmDetectedOnTab: false,
    tabItems: [
      {
        id: "42:hls1",
        tabId: 42,
        url: "https://cdn.example.org/alpine/master.m3u8",
        kind: "hls-master",
        container: "hls",
        ext: "mp4",
        title: "Alpine Ridge Expedition — Dawn Traverse (4K HDR Master)",
        poster: SVG_POSTER_1,
        duration: 842,
        width: 3840,
        height: 2160,
        resolution: "4K",
        codecLabel: "H.264 / AAC",
        sizeBytes: 312_000_000,
        isLive: false,
        isEncrypted: true,
        isDrm: false,
        drmSchemes: [],
        headers: { referer: "https://example.org/watch/alpine" },
        manifest: {
          kind: "master",
          variants: [
            { resolution: "4K", width: 3840, height: 2160, frameRate: 60, bandwidth: 14_500_000, codecLabel: "H.264 / AAC", url: "https://cdn.example.org/alpine/4k.m3u8" },
            { resolution: "1080p", width: 1920, height: 1080, frameRate: 60, bandwidth: 6_200_000, codecLabel: "H.264 / AAC", url: "https://cdn.example.org/alpine/1080p.m3u8" },
            { resolution: "720p", width: 1280, height: 720, frameRate: 30, bandwidth: 2_800_000, codecLabel: "H.264 / AAC", url: "https://cdn.example.org/alpine/720p.m3u8" },
          ],
          audioTracks: [
            { name: "English (Stereo)", language: "en", url: "https://cdn.example.org/alpine/audio_en.m3u8" },
            { name: "Original Ambient", language: "und", url: "https://cdn.example.org/alpine/audio_amb.m3u8" },
          ],
          subtitleTracks: [
            { name: "English CC", language: "en", url: "https://cdn.example.org/alpine/sub_en.vtt" },
          ],
        },
      },
      {
        id: "42:live1",
        tabId: 42,
        url: "https://live.example.org/summit-cam/playlist.m3u8",
        kind: "hls-media",
        container: "hls",
        ext: "mp4",
        title: "Summit Weather Station — Live Broadcast",
        poster: SVG_POSTER_2,
        duration: 0,
        width: 1920,
        height: 1080,
        resolution: "1080p",
        codecLabel: "H.264 / AAC",
        sizeBytes: 0,
        isLive: true,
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
        poster: "",
        duration: 154,
        width: 1920,
        height: 1080,
        resolution: "1080p",
        codecLabel: "HEVC / AAC",
        sizeBytes: 42_000_000,
        isLive: false,
        isDrm: true,
        drmSchemes: ["Widevine"],
        headers: {},
      },
    ],
    allItems: [],
    downloads: [
      {
        id: "job_demo_1",
        filename: "StreamForge/Alpine Ridge [1080p].mp4",
        title: "Alpine Ridge",
        format: "mp4",
        engine: "turbo",
        status: "fetching",
        percent: 68,
        downloadedBytes: 68_400_000,
        totalBytes: 100_000_000,
        speedBps: 14_200_000,
        etaSeconds: 2,
        segmentsDone: 28,
        segmentsTotal: 42,
        speedHistory: [4.1e6, 6.2e6, 8.9e6, 11.4e6, 10.2e6, 13.8e6, 15.1e6, 12.6e6, 14.9e6, 16.4e6, 14.2e6],
        chunkStates: [
          2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
          2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 0, 0, 0, 0,
        ],
      },
      {
        id: "job_demo_2",
        filename: "StreamForge/Coastal Drive [4K].mp4",
        title: "Coastal Drive",
        format: "mp4",
        engine: "companion",
        status: "completed",
        percent: 100,
        downloadedBytes: 482_000_000,
        totalBytes: 482_000_000,
        speedHistory: [],
        chunkStates: [],
      },
    ],
    history: [
      {
        id: "h1",
        filename: "StreamForge/Coastal Drive [4K].mp4",
        format: "mp4",
        resolution: "4K",
        sizeBytes: 482_000_000,
        completedAt: Date.now() - 420_000,
        url: "https://cdn.example.org/coastal/master.m3u8",
      },
    ],
    settings: {
      theme,
      preferredEngine: "auto",
      concurrency: 8,
      maxParallelDownloads: 3,
      filenameTemplate: "{title} [{resolution}].{ext}",
      minMediaSizeBytes: 65536,
      ignoreAdDomains: true,
      blacklistDomains: ["ads.example.net"],
      notifications: true,
      showRawSegments: false,
      saveFolderPrefix: "StreamForge",
    },
    companion: {
      available: true,
      ffmpegVersion: "9.1",
      ffprobeAvailable: true,
      hostVersion: "2.0.0",
      hwEncoders: ["h264_nvenc", "hevc_nvenc", "av1_nvenc"],
      ytDlpAvailable: false,
      ytDlpVersion: "",
    },
  };
  mockState.allItems = mockState.tabItems;

  return `<script>
window.chrome = {
  runtime: {
    id: "abcdefghijklmnopabcdefghijklmnop",
    lastError: null,
    onMessage: { addListener() {} },
    openOptionsPage() {},
    sendMessage(msg, cb) {
      if (msg.type === "sf:get-state") cb({ ok: true, state: ${JSON.stringify(mockState)} });
      else if (msg.type === "sf:get-page-recorder-state") cb({ ok: true, recording: false });
      else if (msg.type === "sf:check-companion") cb({ ok: true, companion: ${JSON.stringify(mockState.companion)} });
      else cb({ ok: true });
    }
  },
  tabs: { query(_q, cb) { cb([{ id: 42, windowId: 1 }]); } },
  sidePanel: { open() { return Promise.resolve(); } }
};
</script>`;
}

const server = createServer((req, res) => {
  const urlObj = new URL(req.url, "http://127.0.0.1");
  const theme = urlObj.searchParams.get("theme") || "dark";
  let filePath = join(EXT_DIR, decodeURIComponent(urlObj.pathname));
  if (!existsSync(filePath)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const ext = extname(filePath).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  if (ext === ".html") {
    const html = readFileSync(filePath, "utf8").replace("</head>", `${mockChromeScript(theme)}</head>`);
    res.end(html);
  } else {
    res.end(readFileSync(filePath));
  }
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const shots = [
  { name: "popup-dark.png", path: "/src/ui/popup.html?theme=dark", size: "440,600" },
  { name: "popup-light.png", path: "/src/ui/popup.html?theme=light", size: "440,600" },
  { name: "sidepanel-dark.png", path: "/src/ui/sidepanel.html?theme=dark", size: "520,840" },
  { name: "dashboard-dark.png", path: "/src/ui/dashboard.html?theme=dark", size: "1440,900" },
  { name: "options-dark.png", path: "/src/ui/options.html?theme=dark", size: "1080,920" },
];

function runChromeShot(args) {
  return new Promise((resolveRun) => {
    let stderr = "";
    const proc = spawn(CHROME_BIN, args, { stdio: ["ignore", "ignore", "pipe"] });
    proc.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolveRun({ status: -1, stderr: `TIMEOUT\n${stderr}` });
    }, 20000);
    proc.on("close", (status) => {
      clearTimeout(timer);
      resolveRun({ status, stderr });
    });
  });
}

const tmpProfile = mkdtempSync(join(tmpdir(), "sf-chrome-ui-"));

try {
  for (const s of shots) {
    const outPng = join(OUT_DIR, s.name);
    const url = `http://127.0.0.1:${port}${s.path}`;
    const run = await runChromeShot([
      "--headless=new",
      `--user-data-dir=${tmpProfile}`,
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--force-device-scale-factor=2",
      `--window-size=${s.size}`,
      `--screenshot=${outPng}`,
      url,
    ]);
    if (run.status !== 0 || !existsSync(outPng)) {
      console.error(`FAIL capturing ${s.name}: status=${run.status} stderr=${run.stderr}`);
      server.close();
      process.exit(1);
    }
    console.log(`Captured ${outPng}`);
  }
} finally {
  server.close();
  rmSync(tmpProfile, { recursive: true, force: true });
}
