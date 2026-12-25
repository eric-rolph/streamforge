/**
 * Generates official Chrome Web Store promotional artwork and 1280x800 showcase screenshots
 * by rendering HTML/CSS studio frames with real headless Chrome.
 * Produces:
 *   release/cws-assets/screenshot-1-studio-1280x800.png
 *   release/cws-assets/screenshot-2-popup-1280x800.png
 *   release/cws-assets/screenshot-3-queue-1280x800.png
 *   release/cws-assets/screenshot-4-trimmer-1280x800.png
 *   release/cws-assets/screenshot-5-settings-1280x800.png
 *   release/cws-assets/promo-small-440x280.png
 *   release/cws-assets/promo-marquee-1400x560.png
 *   release/cws-assets/store-icon-128.png
 */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const ART_DIR = join(ROOT, "test-artifacts");
const OUT_DIR = join(ROOT, "release/cws-assets");
mkdirSync(OUT_DIR, { recursive: true });

const CHROME_BIN = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].find((p) => existsSync(p));

if (!CHROME_BIN) {
  console.error("Chrome not found.");
  process.exit(1);
}

function imgDataUri(path) {
  const b64 = readFileSync(path).toString("base64");
  return `data:image/png;base64,${b64}`;
}

const dashUri = imgDataUri(join(ART_DIR, "dashboard-dark.png"));
const popupDarkUri = imgDataUri(join(ART_DIR, "popup-dark.png"));
const popupLightUri = imgDataUri(join(ART_DIR, "popup-light.png"));
const sideUri = imgDataUri(join(ART_DIR, "sidepanel-dark.png"));
const optionsUri = imgDataUri(join(ART_DIR, "options-dark.png"));
const iconUri = imgDataUri(join(ROOT, "extension/icons/icon128.png"));

function pageShell(w, h, innerHtml) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box;margin:0;padding:0;}
  html,body{width:${w}px;height:${h}px;overflow:hidden;font-family:"Segoe UI",system-ui,sans-serif;
    background:radial-gradient(ellipse at 18% 12%, #1D2430 0%, #0D1014 58%, #090B0E 100%);
    color:#EEF1F4;}
  .accent-glow{position:absolute;border-radius:50%;filter:blur(90px);opacity:0.22;pointer-events:none;}
  .frame{border:1px solid #303946;border-radius:12px;overflow:hidden;box-shadow:0 28px 64px rgba(0,0,0,0.62);background:#0F1215;}
  .pill{display:inline-flex;align-self:flex-start;width:fit-content;align-items:center;gap:7px;padding:5px 12px;border-radius:999px;
    background:rgba(240,154,26,0.14);border:1px solid rgba(240,154,26,0.42);color:#F6AD3C;
    font-size:13px;font-weight:700;letter-spacing:0.01em;}
  h1{font-weight:800;letter-spacing:-0.03em;line-height:1.08;}
  p.sub{color:#9AA5B4;line-height:1.45;}
  .feature-chip{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:7px;
    background:#171C22;border:1px solid #2A323E;color:#D6DCE4;font-size:13px;font-weight:600;}
  .dot-ok{width:7px;height:7px;border-radius:50%;background:#18B87A;}
  </style></head><body>${innerHtml}</body></html>`;
}

const specs = [
  {
    name: "screenshot-1-studio-1280x800.png",
    w: 1280,
    h: 800,
    html: pageShell(
      1280,
      800,
      `<div class="accent-glow" style="width:420px;height:420px;background:#F09A1A;top:-140px;left:-100px;"></div>
       <div style="display:flex;flex-direction:column;height:100%;padding:40px 48px 34px;gap:22px;position:relative;">
         <div style="display:flex;align-items:center;justify-content:space-between;">
           <div>
             <div class="pill" style="margin-bottom:10px;"><img src="${iconUri}" style="width:16px;height:16px;border-radius:3px;">StreamForge v4.0 · 100% Free & Local</div>
             <h1 style="font-size:38px;">Your Broadcast Media Studio in Chrome</h1>
           </div>
           <div style="display:flex;gap:8px;">
             <span class="feature-chip"><span class="dot-ok"></span>Pure-JS Remuxer</span>
             <span class="feature-chip"><span class="dot-ok"></span>Zero Paywalls</span>
           </div>
         </div>
         <div class="frame" style="flex:1;display:flex;"><img src="${dashUri}" style="width:100%;height:100%;object-fit:cover;object-position:top center;"></div>
       </div>`
    ),
  },
  {
    name: "screenshot-2-popup-1280x800.png",
    w: 1280,
    h: 800,
    html: pageShell(
      1280,
      800,
      `<div class="accent-glow" style="width:460px;height:460px;background:#18B87A;bottom:-140px;right:-100px;"></div>
       <div style="display:flex;align-items:center;justify-content:space-between;height:100%;padding:56px 64px;gap:48px;position:relative;">
         <div style="width:410px;display:flex;flex-direction:column;gap:20px;">
           <div class="pill">Dark Studio & Light Desk</div>
           <h1 style="font-size:44px;">One-Click Capture for Every Format</h1>
           <p class="sub" style="font-size:17px;">Auto-detects MP4, HLS, DASH, live broadcasts, AES-128 streams, and WebVTT subtitles — with honest DRM badges and zero telemetry.</p>
           <div style="display:flex;flex-wrap:wrap;gap:9px;margin-top:4px;">
             <span class="feature-chip">HEVC hvc1 & H.264</span>
             <span class="feature-chip">MP3-in-TS & ADTS AAC</span>
             <span class="feature-chip">Live HLS DVR</span>
             <span class="feature-chip">Batch Gallery</span>
           </div>
         </div>
         <div style="display:flex;align-items:center;gap:26px;">
           <div class="frame" style="width:330px;height:450px;"><img src="${popupDarkUri}" style="width:100%;height:100%;object-fit:cover;"></div>
           <div class="frame" style="width:330px;height:450px;margin-top:60px;"><img src="${popupLightUri}" style="width:100%;height:100%;object-fit:cover;"></div>
         </div>
       </div>`
    ),
  },
  {
    name: "screenshot-3-queue-1280x800.png",
    w: 1280,
    h: 800,
    html: pageShell(
      1280,
      800,
      `<div class="accent-glow" style="width:480px;height:480px;background:#F09A1A;top:-120px;right:80px;"></div>
       <div style="display:flex;align-items:center;justify-content:space-between;height:100%;padding:56px 64px;gap:48px;position:relative;">
         <div class="frame" style="width:440px;height:680px;flex-shrink:0;"><img src="${sideUri}" style="width:100%;height:100%;object-fit:cover;object-position:top;"></div>
         <div style="flex:1;display:flex;flex-direction:column;gap:22px;">
           <div class="pill">Side Panel + Live Telemetry</div>
           <h1 style="font-size:44px;">Range Turbo Speed & Live Heatmaps</h1>
           <p class="sub" style="font-size:17px;">Dock StreamForge alongside any tab. Multi-connection byte-range downloads, OPFS zero-RAM spilling, and automatic retry recovery keep transfers rock solid.</p>
           <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
             <div style="background:#151A20;border:1px solid #2A323E;border-radius:9px;padding:16px;">
               <div style="color:#F09A1A;font-weight:800;font-size:26px;">8×</div>
               <div style="color:#9AA5B4;font-size:13px;margin-top:3px;">Parallel Range Turbo streams</div>
             </div>
             <div style="background:#151A20;border:1px solid #2A323E;border-radius:9px;padding:16px;">
               <div style="color:#18B87A;font-weight:800;font-size:26px;">0 KB</div>
               <div style="color:#9AA5B4;font-size:13px;margin-top:3px;">Cloud uploads or tracking</div>
             </div>
           </div>
         </div>
       </div>`
    ),
  },
  {
    name: "screenshot-4-trimmer-1280x800.png",
    w: 1280,
    h: 800,
    html: pageShell(
      1280,
      800,
      `<div class="accent-glow" style="width:460px;height:460px;background:#4C9AFF;bottom:-140px;left:180px;"></div>
       <div style="display:flex;flex-direction:column;height:100%;padding:42px 48px 34px;gap:20px;position:relative;">
         <div style="display:flex;align-items:flex-end;justify-content:space-between;">
           <div>
             <div class="pill" style="margin-bottom:10px;">Live Preview · Visual Trimmer · CLI</div>
             <h1 style="font-size:36px;">Clip, Snap PNG Frames & Export Commands</h1>
           </div>
           <p class="sub" style="font-size:14px;max-width:390px;text-align:right;">Drag IN/OUT handles, use NLE shortcuts (Space, I, O, S), or copy ready-made ffmpeg / yt-dlp / curl commands.</p>
         </div>
         <div class="frame" style="flex:1;"><img src="${dashUri}" style="width:100%;height:100%;object-fit:cover;object-position:center;"></div>
       </div>`
    ),
  },
  {
    name: "screenshot-5-settings-1280x800.png",
    w: 1280,
    h: 800,
    html: pageShell(
      1280,
      800,
      `<div class="accent-glow" style="width:420px;height:420px;background:#18B87A;top:-120px;left:480px;"></div>
       <div style="display:flex;flex-direction:column;height:100%;padding:40px 48px 34px;gap:20px;position:relative;">
         <div style="display:flex;align-items:center;justify-content:space-between;">
           <div>
             <div class="pill" style="margin-bottom:10px;">Optional Local FFmpeg Companion</div>
             <h1 style="font-size:36px;">GPU Acceleration & Total Control</h1>
           </div>
           <div style="display:flex;gap:8px;">
             <span class="feature-chip">NVENC / QSV / AMF</span>
             <span class="feature-chip">EBU R128 Loudnorm</span>
           </div>
         </div>
         <div class="frame" style="flex:1;"><img src="${optionsUri}" style="width:100%;height:100%;object-fit:cover;object-position:top center;"></div>
       </div>`
    ),
  },
  {
    name: "promo-small-440x280.png",
    w: 440,
    h: 280,
    html: pageShell(
      440,
      280,
      `<div class="accent-glow" style="width:220px;height:220px;background:#F09A1A;top:-70px;right:-60px;"></div>
       <div style="display:flex;flex-direction:column;justify-content:space-between;height:100%;padding:28px;position:relative;">
         <div style="display:flex;align-items:center;gap:12px;">
           <img src="${iconUri}" style="width:44px;height:44px;border-radius:10px;">
           <div>
             <div style="font-size:21px;font-weight:800;letter-spacing:-0.02em;">StreamForge</div>
             <div style="font-size:11.5px;color:#18B87A;font-weight:700;">100% Free · Local-First</div>
           </div>
         </div>
         <div>
           <h1 style="font-size:26px;margin-bottom:8px;">Video & Media<br>Studio for Chrome</h1>
           <p class="sub" style="font-size:12.5px;">HLS/DASH remux · HEVC MP4 · Live DVR · Trimmer</p>
         </div>
       </div>`
    ),
  },
  {
    name: "promo-marquee-1400x560.png",
    w: 1400,
    h: 560,
    html: pageShell(
      1400,
      560,
      `<div class="accent-glow" style="width:520px;height:520px;background:#F09A1A;top:-160px;left:-120px;"></div>
       <div style="display:flex;align-items:center;justify-content:space-between;height:100%;padding:48px 64px;gap:48px;position:relative;">
         <div style="width:500px;display:flex;flex-direction:column;gap:18px;">
           <div style="display:flex;align-items:center;gap:14px;">
             <img src="${iconUri}" style="width:52px;height:52px;border-radius:12px;">
             <span style="font-size:26px;font-weight:800;">StreamForge</span>
             <span class="pill">v4.0</span>
           </div>
           <h1 style="font-size:48px;">Zero-Paywall Broadcast Media Studio</h1>
           <p class="sub" style="font-size:17px;">Pure-JS HLS/DASH/HEVC remuxing, Range Turbo, visual clip trimmer, live DVR recorder, and optional local GPU FFmpeg companion.</p>
         </div>
         <div class="frame" style="flex:1;height:440px;"><img src="${dashUri}" style="width:100%;height:100%;object-fit:cover;object-position:top center;"></div>
       </div>`
    ),
  },
];

function runChrome(args) {
  return new Promise((res) => {
    const proc = spawn(CHROME_BIN, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    proc.stderr.on("data", (d) => (err += d.toString("utf8")));
    const t = setTimeout(() => {
      proc.kill("SIGKILL");
      res({ status: -1, err });
    }, 20000);
    proc.on("close", (status) => {
      clearTimeout(t);
      res({ status, err });
    });
  });
}

function readPngDim(p) {
  const b = readFileSync(p);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

const tmpDir = mkdtempSync(join(tmpdir(), "sf-cws-art-"));
try {
  for (const s of specs) {
    const htmlPath = join(tmpDir, `${s.name}.html`);
    const outPng = join(OUT_DIR, s.name);
    writeFileSync(htmlPath, s.html, "utf8");
    const run = await runChrome([
      "--headless=new",
      `--user-data-dir=${join(tmpDir, "prof")}`,
      "--disable-extensions",
      "--disable-gpu",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      `--window-size=${s.w},${s.h}`,
      `--screenshot=${outPng}`,
      pathToFileURL(htmlPath).href,
    ]);
    if (run.status !== 0 || !existsSync(outPng)) {
      throw new Error(`Failed rendering ${s.name}: ${run.err}`);
    }
    const dim = readPngDim(outPng);
    if (dim.w !== s.w || dim.h !== s.h) {
      throw new Error(`${s.name} size mismatch: got ${dim.w}x${dim.h}, expected ${s.w}x${s.h}`);
    }
    console.log(`Generated ${s.name} (${dim.w}x${dim.h})`);
  }

  // Copy 128x128 store icon
  const iconOut = join(OUT_DIR, "store-icon-128.png");
  copyFileSync(join(ROOT, "extension/icons/icon128.png"), iconOut);
  console.log(`Copied store-icon-128.png (128x128)`);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
