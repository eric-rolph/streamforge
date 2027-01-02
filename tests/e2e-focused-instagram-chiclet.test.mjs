/**
 * StreamForge v4.6.2 Live Chrome 159 Focused Instagram Reel & Corner-Rehover Chiclet E2E Suite:
 *   1. Instagram-style /reels/DgfmZztSon9/ route with:
 *      - Hydration JSON mapping shortcode DgfmZztSon9 -> xpv_asset_id 991122
 *      - 3 duplicate video renditions sharing xpv_asset_id 991122 (360p, 720p, 1080p) collapsing into 1 card (1080p!)
 *      - 1 matching audio track (xpv_asset_id 991122) auto-paired via suggestedAudioId
 *      - 2 unrelated background reels (xpv_asset_id 445566, 778899) that must NOT wear DgfmZztSon9's title
 *      - Transparent overlay <div> covering the <video> (like Instagram's real player)
 *   2. Verifies focused reel is sorted #1, domActive=true, #sf-now-viewing shows thumbnail + caption
 *   3. Verifies floating chiclet:
 *      - Hovering center shows pill
 *      - Clicking × hides pill and does NOT add host to hiddenOverlayDomains
 *      - Hovering center stays hidden (soft-dismissed)
 *      - Hovering upper-right corner hotzone (even over transparent overlay <div>) automatically re-shows pill!
 *      - Clicking Save on the re-shown pill merges the paired A+V tracks into a playable MP4 (video + audio verified by ffprobe)
 *   4. SPA route change to /reels/NoHintReel2/ (no hydration hint) -> Pass 2.5 active-stream matches by duration + route
 *   5. Hygiene: version === "4.6.2", activeDnrRules === 0, zero SW/UI/page-attributed errors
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

const MIME = { ".html": "text/html; charset=utf-8", ".mp4": "video/mp4", ".jpg": "image/jpeg" };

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

function runFfmpeg(args) {
  const r = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

function probeStreams(mp4Path) {
  const r = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", mp4Path],
    { encoding: "utf8" }
  );
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout || "{}").streams || [];
}

async function ev(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression });
  if (r.exceptionDetails) throw new Error(`Evaluate failed: ${r.exceptionDetails.text || JSON.stringify(r.exceptionDetails)}`);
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

const b64Efg = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const focusedVidEfg360 = b64Efg({ vencode_tag: "dash_vp9-basic-gen2_360p", xpv_asset_id: 991122 });
const focusedVidEfg720 = b64Efg({ vencode_tag: "dash_vp9-basic-gen2_720p", xpv_asset_id: 991122 });
const focusedVidEfg1080 = b64Efg({ vencode_tag: "dash_h264-basic-gen2_1080p", xpv_asset_id: 991122 });
const focusedAudEfg = b64Efg({ vencode_tag: "dash_ln_heaac_vbr3_audio", xpv_asset_id: 991122 });
const bg1Efg = b64Efg({ vencode_tag: "dash_vp9-basic-gen2_720p", xpv_asset_id: 445566 });
const bg2Efg = b64Efg({ vencode_tag: "dash_vp9-basic-gen2_720p", xpv_asset_id: 778899 });

const tempDir = mkdtempSync(join(tmpdir(), "sf-ig-chiclet-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dlDir = join(tempDir, "downloads");
for (const d of [siteDir, profileDir, dlDir]) mkdirSync(d, { recursive: true });

console.log("[1/5] Generating real FFmpeg fixtures for Instagram Reel A+V & background clips...");
runFfmpeg([
  "-f", "lavfi", "-i", "color=c=0x1e6091:size=320x240:duration=2.5:rate=24",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=2.5",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "24",
  "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart",
  join(siteDir, "full.mp4"),
]);
runFfmpeg(["-i", join(siteDir, "full.mp4"), "-map", "0:v", "-c", "copy", "-movflags", "+faststart", join(siteDir, "v_only.mp4")]);
runFfmpeg(["-i", join(siteDir, "full.mp4"), "-map", "0:a", "-c", "copy", "-movflags", "+faststart", join(siteDir, "a_only.mp4")]);
runFfmpeg([
  "-f", "lavfi", "-i", "color=c=0x2d6a4f:size=240x360:duration=5:rate=24",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "24",
  "-movflags", "+faststart",
  join(siteDir, "reel2.mp4"),
]);
runFfmpeg([
  "-f", "lavfi", "-i", "color=c=0xe76f51:size=320x240:duration=1",
  "-frames:v", "1",
  join(siteDir, "fish_cover.jpg"),
]);

let serverPort = 0;
const server = createServer((req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${serverPort}`);
  const pathname = urlObj.pathname;
  if (pathname.startsWith("/reels/DgfmZztSon9")) {
    const origin = `http://127.0.0.1:${serverPort}`;
    const hydration = {
      data: {
        items: [
          {
            code: "DgfmZztSon9",
            xpv_asset_id: "991122",
            caption: { text: "Bamboo Fish Cooking Reel" },
            image_versions2: { url: `${origin}/fish_cover.jpg` },
            video_url: `${origin}/v_only.mp4?efg=${focusedVidEfg1080}`,
          },
        ],
      },
    };
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head>
      <title>Bamboo Fish Cooking Reel</title>
      <meta property="og:title" content="Bamboo Fish Cooking Reel">
      <script type="application/json">${JSON.stringify(hydration)}</script>
      <style>
        body { margin: 0; font-family: sans-serif; background: #fafafa; }
        .player-wrap { position: relative; width: 480px; height: 320px; margin: 40px; background: #000; }
        video { width: 100%; height: 100%; display: block; object-fit: cover; }
        .overlay-shield { position: absolute; inset: 0; background: transparent; z-index: 2; }
      </style>
    </head><body>
      <div class="player-wrap">
        <video id="active-vid" muted loop playsinline autoplay></video>
        <div class="overlay-shield" id="shield"></div>
      </div>
      <script>
        const v = document.getElementById('active-vid');
        // Set blob: MSE-like source (no direct URL on <video>)
        fetch('/full.mp4').then(r => r.blob()).then(b => { v.src = URL.createObjectURL(b); v.play().catch(()=>{}); });
        // Simulate preloaded background reels + 3 adaptive renditions + audio track
        setTimeout(() => {
          fetch('/v_only.mp4?efg=${bg1Efg}&bytestart=0&byteend=50000');
          fetch('/v_only.mp4?efg=${bg2Efg}&bytestart=0&byteend=50000');
          fetch('/v_only.mp4?efg=${focusedVidEfg360}&bytestart=0&byteend=40000');
          fetch('/v_only.mp4?efg=${focusedVidEfg720}&bytestart=0&byteend=40000');
          fetch('/v_only.mp4?efg=${focusedVidEfg1080}&bytestart=0&byteend=60000');
          fetch('/a_only.mp4?efg=${focusedAudEfg}&bytestart=0&byteend=30000');
        }, 500);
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
  res.writeHead(200, { "Content-Type": mime, "Content-Length": String(data.length), "Accept-Ranges": "bytes" });
  res.end(data);
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
serverPort = server.address().port;

const dbgPort = 9720 + Math.floor(Math.random() * 250);
const chrome = spawn(CHROME_BIN, [
  "--headless=new",
  "--enable-unsafe-extension-debugging",
  `--remote-debugging-port=${dbgPort}`,
  `--user-data-dir=${profileDir}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-gpu",
  "--window-size=1024,720",
  "--autoplay-policy=no-user-gesture-required",
  "about:blank",
], { stdio: "ignore" });

let browserCdp = null;
let swCdp = null;
let pageCdp = null;
let popupCdp = null;

try {
  const versionInfo = await waitForJson(`http://127.0.0.1:${dbgPort}/json/version`);
  browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
  await browserCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir, eventsEnabled: true });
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

  const pgTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?http://127.0.0.1:${serverPort}/reels/DgfmZztSon9/`, { method: "PUT" })).json();
  pageCdp = new CdpClient(pgTab.webSocketDebuggerUrl);
  await pageCdp.send("Runtime.enable");
  await pageCdp.send("Log.enable");
  await pageCdp.send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false });

  const popTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/popup.html`, { method: "PUT" })).json();
  popupCdp = new CdpClient(popTab.webSocketDebuggerUrl);
  await popupCdp.send("Runtime.enable");
  await popupCdp.send("Log.enable");

  const diag0 = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diag0?.diagnostics?.version, "4.6.2");

  // Wait for tab items to settle
  let igTabId = null;
  let state = null;
  const settleEnd = Date.now() + 12000;
  while (Date.now() < settleEnd) {
    igTabId = await ev(popupCdp, `new Promise(r => chrome.tabs.query({}, ts => r(ts.find(t => (t.url||"").includes("/reels/DgfmZztSon9"))?.id ?? null)))`);
    if (typeof igTabId === "number") {
      const res = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${igTabId} }, r))`);
      const items = res?.state?.tabItems || [];
      if (
        items.some((i) => i.assetId === "991122" && i.kind === "video") &&
        items.some((i) => i.assetId === "991122" && i.kind === "audio") &&
        items.some((i) => i.assetId === "445566") &&
        items.some((i) => i.assetId === "778899")
      ) {
        state = res.state;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(state, "Timed out waiting for Instagram Reel items");

  // 2a. Verify 3 duplicate xpv_asset_id 991122 video qualities collapsed into 1 card keeping 1080p H.264!
  const focusedVids = state.tabItems.filter((i) => i.assetId === "991122" && i.kind === "video");
  assert.equal(focusedVids.length, 1, `Expected 1 collapsed video card for 991122, got ${focusedVids.length}`);
  assert.equal(focusedVids[0].resolution, "1080p", `Expected best rendition 1080p, got ${focusedVids[0].resolution}`);
  assert.ok(focusedVids[0].suggestedAudioId, "Focused Reel video must auto-pair with audio track");
  assert.equal(state.tabItems[0].assetId, "991122", `Focused Reel must be sorted #1, got ${state.tabItems[0].assetId}`);
  assert.equal(state.tabItems[0].domActive, true, "Focused Reel must have domActive=true");
  assert.equal(state.activeViewportItemId, state.tabItems[0].id, "activeViewportItemId must point to focused Reel");

  // 2b. Verify background reels do NOT inherit DgfmZztSon9's caption
  const bg1 = state.tabItems.find((i) => i.assetId === "445566");
  const bg2 = state.tabItems.find((i) => i.assetId === "778899");
  assert.equal(bg1.title.includes("Bamboo Fish Cooking Reel"), false, `bg1 contaminated with active Reel title: ${bg1.title}`);
  assert.equal(bg2.title.includes("Bamboo Fish Cooking Reel"), false, `bg2 contaminated with active Reel title: ${bg2.title}`);

  // 2c. Verify Popup renders Spotlight thumbnail (#sf-now-viewing .nv-thumb img)
  await ev(popupCdp, `chrome.tabs.update(${igTabId}, { active: true })`);
  await popupCdp.send("Page.reload");
  await new Promise((r) => setTimeout(r, 700));
  const nvInfo = await ev(popupCdp, `(() => ({
    hasStrip: Boolean(document.getElementById('sf-now-viewing')),
    hasThumbImg: Boolean(document.querySelector('#sf-now-viewing .nv-thumb img')),
    text: document.getElementById('sf-now-viewing')?.textContent || '',
  }))()`);
  assert.equal(nvInfo.hasStrip, true, "Spotlight strip missing in Popup");
  assert.equal(nvInfo.hasThumbImg, true, "Spotlight thumbnail img missing in Popup");
  assert.ok(nvInfo.text.includes("Bamboo Fish Cooking Reel"), `Spotlight title mismatch: ${nvInfo.text}`);
  console.log("[2/5] PASS: xpv_asset_id collapsed 3->1 (1080p H.264), #1 focused match, 0 title leak, Spotlight thumb rendered.");

  // 3. Verify floating chiclet: hover center -> visible -> click × -> soft-dismiss (NOT persisted) -> center stays hidden -> upper-right corner re-shows -> Save merges A+V!
  await pageCdp.send("Page.bringToFront");
  const vRect = await ev(pageCdp, `(() => { const r = document.getElementById('active-vid').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; })()`);
  const getPillRect = () => ev(pageCdp, `(() => {
    const h = [...document.body.children].find(el => el.tagName === 'DIV' && getComputedStyle(el).position === 'fixed' && getComputedStyle(el).zIndex === '2147483647');
    if (!h) return null;
    const r = h.getBoundingClientRect();
    return { display: h.style.display, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  })()`);
  const beforeClicks = (await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${igTabId} }, r))`))?.state?.downloads?.length || 0;

  // Move to center over transparent shield <div> -> pill becomes visible
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(vRect.left + 120), y: Math.round(vRect.top + 160) });
  await new Promise((r) => setTimeout(r, 400));
  const pill1 = await getPillRect();
  assert.ok(pill1 && pill1.display === "block" && pill1.width > 120, `Chiclet did not appear on center hover: ${JSON.stringify(pill1)}`);
  assert.ok(pill1.right <= vRect.right + 2, `Chiclet overflowed video right edge: pill.right=${pill1.right} vRect.right=${vRect.right}`);

  // Click exact × button on right end of pill (pill1.right - 14)
  const closeX = Math.round(pill1.right - 14);
  const closeY = Math.round(pill1.top + pill1.height / 2);
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: closeX, y: closeY });
  await new Promise((r) => setTimeout(r, 120));
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: closeX, y: closeY, button: "left", clickCount: 1 });
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: closeX, y: closeY, button: "left", clickCount: 1 });
  await new Promise((r) => setTimeout(r, 250));

  const pillAfterX = await getPillRect();
  assert.equal(pillAfterX?.display, "none", `Chiclet should hide after clicking ×: ${JSON.stringify(pillAfterX)}`);
  const afterDismissState = (await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${igTabId} }, r))`))?.state;
  assert.equal((afterDismissState?.settings?.hiddenOverlayDomains || []).length, 0, "Clicking × must NOT persist hiddenOverlayDomains!");

  // Wait past 900ms dismiss cooldown, move to center -> pill MUST stay hidden (soft-dismissed)
  await new Promise((r) => setTimeout(r, 1000));
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(vRect.left + 120), y: Math.round(vRect.top + 160) });
  await new Promise((r) => setTimeout(r, 300));
  const pillInCenter = await getPillRect();
  assert.equal(pillInCenter?.display, "none", `Chiclet should stay hidden in center after ×: ${JSON.stringify(pillInCenter)}`);

  // Hover upper-right corner hotzone -> pill MUST reappear automatically!
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(vRect.right - 30), y: Math.round(vRect.top + 20) });
  await new Promise((r) => setTimeout(r, 300));
  const pillReappeared = await getPillRect();
  assert.ok(pillReappeared && pillReappeared.display === "block", `Chiclet did NOT reappear on upper-right corner hover: ${JSON.stringify(pillReappeared)}`);

  // Click exact Save button (left of Studio+× buttons -> ~pillReappeared.right - 108)
  const saveX = Math.round(pillReappeared.left + 122);
  const saveY = Math.round(pillReappeared.top + pillReappeared.height / 2);
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: saveX, y: saveY });
  await new Promise((r) => setTimeout(r, 120));
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: saveX, y: saveY, button: "left", clickCount: 1 });
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: saveX, y: saveY, button: "left", clickCount: 1 });

  let mergedFile = "";
  let lastDlState = null;
  const dlEnd = Date.now() + 14000;
  while (Date.now() < dlEnd) {
    lastDlState = (await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${igTabId} }, r))`))?.state?.downloads || [];
    const mp4s = listMp4s(dlDir);
    if (mp4s.length > beforeClicks) {
      mergedFile = mp4s[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(mergedFile, `Save on re-shown chiclet failed to merge A+V! pill=${JSON.stringify(pillReappeared)} downloads=${JSON.stringify(lastDlState.map(d=>({st:d.status,err:d.error,fn:d.filename})))}`);
  const streams = probeStreams(mergedFile);
  assert.ok(streams.some((s) => s.codec_type === "video"), `Merged MP4 missing video stream: ${JSON.stringify(streams)}`);
  assert.ok(streams.some((s) => s.codec_type === "audio"), `Merged MP4 missing audio stream: ${JSON.stringify(streams)}`);
  console.log(`[3/5] PASS: Chiclet soft-dismissed (0 hiddenOverlayDomains), reappeared on upper-right corner hover over shield <div>, and Save merged A+V MP4 (${statSync(mergedFile).size} B).`);

  // 4. SPA route change to /reels/NoHintReel2/ without hydration hint -> Pass 2.5 active-stream matches by route + duration/aspect!
  await ev(pageCdp, `(() => {
    history.pushState({}, '', '/reels/NoHintReel2/');
    fetch('/reel2.mp4');
    const v = document.getElementById('active-vid');
    fetch('/reel2.mp4').then(r => r.blob()).then(b => { v.src = URL.createObjectURL(b); v.play().catch(()=>{}); });
  })()`);

  let activeAfterSpa = "";
  const spaEnd = Date.now() + 10000;
  while (Date.now() < spaEnd) {
    const st = (await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${igTabId} }, r))`))?.state;
    const hit = st?.tabItems?.find((i) => i.id === st.activeViewportItemId);
    if (hit?.url?.includes("reel2.mp4")) {
      activeAfterSpa = hit.url;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(activeAfterSpa.includes("reel2.mp4"), `SPA fallback matcher failed to track reel2.mp4, got: ${activeAfterSpa}`);
  console.log("[4/5] PASS: SPA route change without hydration hint tracked reel2.mp4 via active-stream matcher.");

  // 5. Hygiene check
  const diagEnd = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diagEnd?.diagnostics?.activeDnrRules, 0, `DNR leak: ${diagEnd?.diagnostics?.activeDnrRules}`);
  assert.equal(popupCdp.events.filter((e) => e.method === "Runtime.exceptionThrown").length, 0, "Popup exception");
  assert.equal(swCdp.events.filter((e) => e.method === "Runtime.exceptionThrown").length, 0, "SW exception");
  const extBlamedPage = pageCdp.events.filter(
    (e) => (e.method === "Log.entryAdded" || e.method === "Runtime.exceptionThrown") && JSON.stringify(e.params || {}).includes(`chrome-extension://${extId}`)
  );
  assert.equal(extBlamedPage.length, 0, `Extension blamed on page: ${JSON.stringify(extBlamedPage)}`);
  console.log("[5/5] PASS: Hygiene clean (v4.6.2, DNR=0, 0 SW/UI/page-attributed errors).");
  console.log("\nALL INSTAGRAM REEL FOCUS & CHICLET RE-HOVER E2E CHECKS PASSED!");
} finally {
  popupCdp?.close();
  pageCdp?.close();
  swCdp?.close();
  browserCdp?.close();
  try { chrome.kill(); } catch { /* ignore */ }
  server.close();
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
