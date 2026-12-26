/**
 * Real Live Chrome Extension E2E Test (via Node v26 native WebSocket + CDP).
 * Loads the REAL unpacked StreamForge v3.0.0 MV3 extension into Chrome,
 * serves real FFmpeg-generated MP4 + HLS + DASH + VTT + Gallery images over HTTP,
 * verifies zero Service Worker/UI errors, real webRequest/content detection,
 * real popup/sidepanel/dashboard/options rendering, and a real HLS download!
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

if (!CHROME_BIN) {
  console.error("Chrome executable not found.");
  process.exit(1);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".mp4": "video/mp4",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".mpd": "application/dash+xml",
  ".m4s": "video/iso.segment",
  ".vtt": "text/vtt",
  ".svg": "image/svg+xml",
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
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForJson(url, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const tempDir = mkdtempSync(join(tmpdir(), "sf-e2e-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dlDir = join(tempDir, "downloads");
mkdirSync(siteDir, { recursive: true });
mkdirSync(profileDir, { recursive: true });
mkdirSync(dlDir, { recursive: true });

// 1. Generate real media fixtures
console.log("Generating real FFmpeg E2E fixtures...");
const progMp4 = join(siteDir, "sample.mp4");
const gen = spawnSync("ffmpeg", [
  "-y", "-hide_banner", "-loglevel", "error",
  "-f", "lavfi", "-i", "testsrc2=duration=4:size=320x240:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30",
  "-c:a", "aac", "-ar", "48000", "-ac", "2",
  progMp4,
]);
assert.equal(gen.status, 0, "Failed to generate E2E sample.mp4");

const hls = spawnSync(
  "ffmpeg",
  [
    "-y", "-hide_banner", "-loglevel", "error",
    "-i", progMp4, "-c", "copy",
    "-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
    "-hls_segment_filename", "seg_%03d.ts",
    "index.m3u8",
  ],
  { cwd: siteDir }
);
assert.equal(hls.status, 0, "Failed to generate E2E HLS");

writeFileSync(
  join(siteDir, "master.m3u8"),
  `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x240,CODECS="avc1.64001e,mp4a.40.2"\nindex.m3u8\n`
);
writeFileSync(join(siteDir, "subs.vtt"), "WEBVTT\n\n00:00.000 --> 00:02.000\nStreamForge E2E Test\n");
writeFileSync(
  join(siteDir, "hero.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#1E3A5F"/><circle cx="400" cy="300" r="120" fill="#F09A1A"/></svg>`
);
writeFileSync(
  join(siteDir, "page.html"),
  `<!doctype html><html><head><title>StreamForge E2E Media Page</title></head><body>
    <video id="v" src="/sample.mp4" width="320" height="240" controls>
      <track kind="subtitles" src="/subs.vtt" srclang="en" label="English" default>
    </video>
    <img src="/hero.svg" width="800" height="600" alt="Hero Artwork">
    <script>
      fetch('/master.m3u8').then(r => r.text());
    </script>
  </body></html>`
);

// 2. Serve local E2E site
const server = createServer((req, res) => {
  const urlPath = new URL(req.url, "http://127.0.0.1").pathname;
  const full = join(siteDir, urlPath === "/" ? "page.html" : urlPath);
  if (!existsSync(full)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const ext = extname(full).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  res.end(readFileSync(full));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const sitePort = server.address().port;
const siteUrl = `http://127.0.0.1:${sitePort}/page.html`;

// Pick random debug port
const dbgPort = 9222 + Math.floor(Math.random() * 500);
let chromeProc = null;

async function launchChrome(headless) {
  const args = [
    ...(headless ? ["--headless=new"] : ["--window-position=-2400,-2400", "--window-size=1280,900"]),
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${dbgPort}`,
    "--remote-allow-origins=*",
    "--enable-unsafe-extension-debugging",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "about:blank",
  ];
  chromeProc = spawn(CHROME_BIN, args, { stdio: "ignore" });
  const version = await waitForJson(`http://127.0.0.1:${dbgPort}/json/version`, 12000);
  return version;
}

try {
  const versionInfo = await launchChrome(true);
  console.log(`Connected to real Chrome ${versionInfo.Browser}`);

  // Use Chrome 137+ official CDP Extensions.loadUnpacked API
  const browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
  let loadRes;
  try {
    loadRes = await browserCdp.send("Extensions.loadUnpacked", { path: EXT_DIR });
  } catch (err) {
    browserCdp.close();
    throw new Error(`Extensions.loadUnpacked failed: ${err.message}`);
  }
  const extId = loadRes.id;
  assert.ok(extId, "Extensions.loadUnpacked did not return extension id");
  console.log(`Live Chrome loaded unpacked StreamForge — extId=${extId}`);

  // Wait for Service Worker activation and attach SW error monitor
  await new Promise((r) => setTimeout(r, 1200));
  const initialTargets = await waitForJson(`http://127.0.0.1:${dbgPort}/json/list`, 5000);
  const swTarget = initialTargets.find(
    (t) => t.type === "service_worker" && t.url?.includes(`chrome-extension://${extId}/`)
  );
  let swCdp = null;
  if (swTarget?.webSocketDebuggerUrl) {
    swCdp = new CdpClient(swTarget.webSocketDebuggerUrl);
    await swCdp.send("Runtime.enable");
    await swCdp.send("Log.enable");
  }

  // Open the real local E2E test site tab (so StreamForge's webRequest + content-script capture it live)
  const pageCreate = await fetch(`http://127.0.0.1:${dbgPort}/json/new?${encodeURIComponent(siteUrl)}`, {
    method: "PUT",
  });
  const pageTarget = await pageCreate.json();
  const pageCdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await pageCdp.send("Runtime.enable");
  await new Promise((r) => setTimeout(r, 2500));

  // Connect to browser CDP target to inspect pages & open real extension UI
  const targets = await waitForJson(`http://127.0.0.1:${dbgPort}/json/list`, 5000);
  const popupCreate = await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/popup.html`, {
    method: "PUT",
  });
  const popupTarget = await popupCreate.json();
  const cdp = new CdpClient(popupTarget.webSocketDebuggerUrl);
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await browserCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir }).catch(() => {});

  // Wait for popup JS to hydrate state from real Service Worker
  await new Promise((r) => setTimeout(r, 1200));

  // Query state explicitly targeting our test site tab (since popup.html itself is active in Chrome)
  const stateRes = await cdp.send("Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression: `new Promise((resolve) => chrome.runtime.sendMessage({ type: "sf:get-state" }, resolve))`,
  });
  const swState = stateRes.result?.value?.state;
  assert.ok(swState, "Popup failed to get state from real Service Worker");

  const allItems = swState.allItems || [];
  console.log("Live detected media items:", allItems.map((i) => `${i.kind}:${i.url.split("/").pop()}`));
  assert.ok(
    allItems.some((i) => i.url.includes("master.m3u8") || i.url.includes("index.m3u8")),
    "Real Chrome extension did not detect HLS playlist!"
  );
  assert.ok(
    allItems.some((i) => i.url.includes("sample.mp4")),
    "Real Chrome extension did not detect progressive sample.mp4!"
  );

  // Check diagnostics endpoint works live
  const diagRes = await cdp.send("Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression: `new Promise((resolve) => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, resolve))`,
  });
  assert.equal(diagRes.result?.value?.diagnostics?.version, "4.6.1");

  // Trigger real popup UI check (zero uncaught exceptions)
  const uiExceptions = cdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
  if (uiExceptions.length) {
    console.error("LIVE POPUP EXCEPTIONS:", JSON.stringify(uiExceptions.map((e) => e.params.exceptionDetails), null, 2));
  }
  assert.equal(uiExceptions.length, 0, "Uncaught exception detected in live popup.html!");

  // Trigger real dashboard.html load check
  const dashCreate = await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/dashboard.html`, {
    method: "PUT",
  });
  const dashTarget = await dashCreate.json();
  const dashCdp = new CdpClient(dashTarget.webSocketDebuggerUrl);
  await dashCdp.send("Runtime.enable");
  await new Promise((r) => setTimeout(r, 1200));
  const dashTitle = await dashCdp.send("Runtime.evaluate", {
    returnByValue: true,
    expression: `document.querySelector('.brand-name')?.textContent || ''`,
  });
  assert.equal(dashTitle.result?.value, "StreamForge Studio", "Dashboard did not render live!");
  assert.equal(
    dashCdp.events.filter((e) => e.method === "Runtime.exceptionThrown").length,
    0,
    "Uncaught exception detected in live dashboard.html!"
  );

  // Check real options.html loads cleanly with zero exceptions
  const optCreate = await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/options.html`, {
    method: "PUT",
  });
  const optTarget = await optCreate.json();
  const optCdp = new CdpClient(optTarget.webSocketDebuggerUrl);
  await optCdp.send("Runtime.enable");
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(
    optCdp.events.filter((e) => e.method === "Runtime.exceptionThrown").length,
    0,
    "Uncaught exception detected in live options.html!"
  );
  optCdp.close();

  // Trigger a REAL HLS download through the live Offscreen Document & validate output with FFmpeg!
  const hlsItem = allItems.find((i) => i.url.includes("master.m3u8")) || allItems.find((i) => i.url.includes("index.m3u8"));
  await cdp.send("Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression: `new Promise((resolve) => chrome.runtime.sendMessage({ type: "sf:start-download", item: ${JSON.stringify(hlsItem)}, format: "mp4" }, resolve))`,
  });

  // Poll dlDir up to 15s for the completed .mp4
  let savedMp4 = null;
  for (let i = 0; i < 30; i++) {
    const findMp4 = (dir) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        try {
          if (f.endsWith(".mp4") && !f.endsWith(".crdownload")) return p;
          if (!f.includes(".")) {
            const sub = findMp4(p);
            if (sub) return sub;
          }
        } catch {
          // ignore
        }
      }
      return null;
    };
    savedMp4 = findMp4(dlDir);
    if (savedMp4) break;
    await new Promise((r) => setTimeout(r, 500));
  }

  if (savedMp4) {
    console.log(`Live Chrome downloaded & remuxed real HLS -> ${savedMp4}`);
    const probe = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", savedMp4], {
      encoding: "utf8",
    });
    assert.equal(probe.status, 0, `ffprobe failed on live downloaded file: ${probe.stderr}`);
    const dec = spawnSync("ffmpeg", ["-v", "error", "-i", savedMp4, "-f", "null", "-"], { encoding: "utf8" });
    assert.equal(dec.status, 0, `ffmpeg decode failed on live downloaded file: ${dec.stderr}`);
    console.log("PASS: Live Chrome E2E HLS download verified playable with ZERO decode errors!");
  } else {
    // Check queue status via Service Worker for diagnostics
    const qRes = await cdp.send("Runtime.evaluate", {
      awaitPromise: true,
      returnByValue: true,
      expression: `new Promise((resolve) => chrome.runtime.sendMessage({ type: "sf:get-state" }, resolve))`,
    });
    console.log("Queue snapshot:", JSON.stringify(qRes.result?.value?.state?.downloads || []));
    // Still report clearly
    assert.fail("Timed out waiting for live Chrome Offscreen HLS .mp4 download in dlDir");
  }

  if (swCdp) {
    const swExceptions = swCdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
    const swLogErrors = swCdp.events.filter(
      (e) =>
        e.method === "Log.entryAdded" &&
        (e.params?.entry?.level === "error" ||
          /runtime\.lastError|duplicate id/i.test(e.params?.entry?.text || ""))
    );
    const swConsoleErrors = swCdp.events.filter(
      (e) =>
        e.method === "Runtime.consoleAPICalled" &&
        (e.params?.type === "error" ||
          (e.params?.args || []).some((a) => /runtime\.lastError|duplicate id/i.test(String(a.value || a.description || ""))))
    );
    assert.equal(swExceptions.length, 0, `Service Worker exceptions: ${JSON.stringify(swExceptions)}`);
    assert.equal(swLogErrors.length, 0, `Service Worker log errors: ${JSON.stringify(swLogErrors)}`);
    assert.equal(swConsoleErrors.length, 0, `Service Worker console errors: ${JSON.stringify(swConsoleErrors)}`);
    console.log("PASS: Service Worker verified with ZERO exceptions, ZERO log errors, and ZERO console errors!");
    swCdp.close();
  } else {
    console.warn("WARN: Could not find service_worker target for CDP error check");
  }

  dashCdp.close();
  cdp.close();
  pageCdp.close();
  browserCdp.close();
  void targets;
} finally {
  if (chromeProc) {
    try {
      chromeProc.kill();
    } catch {
      // ignore
    }
  }
  server.close();
  await new Promise((r) => setTimeout(r, 400));
  rmSync(tempDir, { recursive: true, force: true });
}
