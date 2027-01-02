/**
 * StreamForge v4.5.0 Live Chrome 159 Proactive Follow-Page & Quick-Grab E2E Suite:
 *   1. Tall 3-video scrollable feed (vid1 at y=80, vid2 at y=1200, vid3 at y=2350)
 *   2. Side Panel renders #sf-now-viewing spotlight, .is-in-view highlight & "On screen" chip
 *   3. Scrolling the page updates activeViewportItemId & #sf-now-viewing automatically (IntersectionObserver)
 *   4. Clicking the "On screen" filter chip shows ONLY the video currently visible on screen
 *   5. Hovering video #2 & clicking the closed-shadow Quick-Grab Save button queues vid2.mp4 specifically
 *   6. Hygiene: version === "4.6.0", DNR=0, 0 SW/UI/page-attributed errors
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

const MIME = { ".html": "text/html; charset=utf-8", ".mp4": "video/mp4" };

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

async function ev(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression });
  if (r.exceptionDetails) throw new Error(`Evaluate failed: ${r.exceptionDetails.text || JSON.stringify(r.exceptionDetails)}`);
  return r.result?.value;
}

const tempDir = mkdtempSync(join(tmpdir(), "sf-follow-e2e-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dlDir = join(tempDir, "downloads");
for (const d of [siteDir, profileDir, dlDir]) mkdirSync(d, { recursive: true });

console.log("[1/5] Generating 3 distinct MP4 feed clips...");
const colors = ["0x1e6091", "0x2d6a4f", "0x9b2226"];
for (let i = 0; i < 3; i++) {
  const r = spawnSync(
    "ffmpeg",
    [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", `color=c=${colors[i]}:size=360x240:duration=3:rate=24`,
      "-f", "lavfi", "-i", `sine=frequency=${330 + i * 110}:duration=3`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "24",
      "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart",
      join(siteDir, `vid${i + 1}.mp4`),
    ],
    { encoding: "utf8" }
  );
  assert.equal(r.status, 0, r.stderr);
}

let serverPort = 0;
const server = createServer((req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${serverPort}`);
  const pathname = urlObj.pathname;
  if (pathname === "/feed.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Scroll Feed</title>
      <style>
        body { margin: 0; height: 3600px; font-family: sans-serif; }
        article { position: absolute; left: 40px; width: 420px; }
        video { width: 360px; height: 240px; display: block; background: #000; }
      </style>
    </head><body>
      <article style="top:80px;"><h2>Story One Launch</h2><video id="v1" src="/vid1.mp4" muted loop playsinline preload="auto"></video></article>
      <article style="top:1200px;"><h2>Story Two Summit</h2><video id="v2" src="/vid2.mp4" muted loop playsinline preload="auto"></video></article>
      <article style="top:2350px;"><h2>Story Three Finale</h2><video id="v3" src="/vid3.mp4" muted loop playsinline preload="auto"></video></article>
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

const dbgPort = 9650 + Math.floor(Math.random() * 300);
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
let sideCdp = null;
let pageCdp = null;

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
  await swCdp.send("Log.enable");

  const pgTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?http://127.0.0.1:${serverPort}/feed.html`, { method: "PUT" })).json();
  pageCdp = new CdpClient(pgTab.webSocketDebuggerUrl);
  await pageCdp.send("Runtime.enable");
  await pageCdp.send("Log.enable");
  await pageCdp.send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false });

  const sideTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/sidepanel.html`, { method: "PUT" })).json();
  sideCdp = new CdpClient(sideTab.webSocketDebuggerUrl);
  await sideCdp.send("Runtime.enable");
  await sideCdp.send("Log.enable");

  const diag0 = await ev(sideCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diag0?.diagnostics?.version, "4.6.2", `Expected 4.6.2, got ${diag0?.diagnostics?.version}`);

  // Wait for feed tabId & all 3 videos detected
  let feedTabId = null;
  const waitFeed = async () => {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      feedTabId = await ev(sideCdp, `new Promise(r => chrome.tabs.query({}, ts => r(ts.find(t => (t.url||"").includes("/feed.html"))?.id ?? null)))`);
      if (typeof feedTabId === "number") {
        const st = await ev(sideCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${feedTabId} }, r))`);
        const items = st?.state?.tabItems || [];
        if (["vid1.mp4", "vid2.mp4", "vid3.mp4"].every((u) => items.some((i) => i.url.includes(u)))) return st.state;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("Timed out waiting for 3 feed videos");
  };
  await waitFeed();

  const waitActiveVideo = async (expectedSubstr) => {
    const end = Date.now() + 8000;
    let last = "";
    while (Date.now() < end) {
      const st = await ev(sideCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${feedTabId} }, r))`);
      last = st?.state?.activeViewportItemId || "";
      if (last.includes(expectedSubstr)) return st.state;
      await new Promise((r) => setTimeout(r, 180));
    }
    throw new Error(`Expected activeViewportItemId matching ${expectedSubstr}, got ${last}`);
  };

  // Focus feed tab so IntersectionObserver fires reliably in headless Chrome
  await pageCdp.send("Page.bringToFront");
  await ev(pageCdp, `window.scrollTo(0, 0)`);
  const st1 = await waitActiveVideo("vid1.mp4");
  console.log(`[2/5] PASS: scrollY=0 -> activeViewportItemId=${st1.activeViewportItemId}`);

  // Verify Side Panel Follow toggle, #sf-now-viewing spotlight, .is-in-view highlight & On screen filter chip
  await ev(sideCdp, `chrome.tabs.update(${feedTabId}, { active: true })`);
  await sideCdp.send("Page.reload");
  await new Promise((r) => setTimeout(r, 800));
  const spCheck = await ev(sideCdp, `(() => ({
    hasFollow: Boolean(document.getElementById('sf-follow-toggle')),
    nvText: document.getElementById('sf-now-viewing')?.textContent || '',
    inViewCount: document.querySelectorAll('.media-strip.is-in-view').length,
  }))()`);
  assert.equal(spCheck.hasFollow, true, "Side panel Follow toggle missing");
  assert.ok(spCheck.nvText.includes("Story One"), `Spotlight missing Story One: ${spCheck.nvText}`);
  assert.ok(spCheck.inViewCount >= 1, "No .media-strip.is-in-view card highlighted");

  // Click On screen filter chip -> only vid1.mp4
  await ev(sideCdp, `[...document.querySelectorAll('.filter-row .chip')].find(c => c.textContent.startsWith('On screen'))?.click()`);
  await new Promise((r) => setTimeout(r, 250));
  const osIds = await ev(sideCdp, `[...document.querySelectorAll('.media-strip')].map(c => c.dataset.itemId || '')`);
  assert.equal(osIds.length, 1, `Expected 1 card under On screen filter, got ${osIds.length}: ${osIds.join(",")}`);
  assert.ok(osIds[0].includes("vid1.mp4"), `Unexpected On screen card: ${osIds[0]}`);
  console.log("[3/5] PASS: Side Panel spotlight, Follow toggle, .is-in-view & On screen chip verified.");

  // Switch back to All chip, scroll feed to video #2 and #3
  await ev(sideCdp, `[...document.querySelectorAll('.filter-row .chip')].find(c => c.textContent === 'All')?.click()`);
  await pageCdp.send("Page.bringToFront");
  await ev(pageCdp, `window.scrollTo(0, 1150)`);
  const st2 = await waitActiveVideo("vid2.mp4");
  assert.ok(st2.tabItems.find((i) => i.id === st2.activeViewportItemId)?.title?.includes("Story Two"));
  await ev(pageCdp, `window.scrollTo(0, 2300)`);
  const st3 = await waitActiveVideo("vid3.mp4");
  assert.ok(st3.tabItems.find((i) => i.id === st3.activeViewportItemId)?.title?.includes("Story Three"));
  console.log("[4/5] PASS: Scroll tracked vid1 -> vid2 -> vid3 automatically via IntersectionObserver.");

  // Scroll back to video #2, hover it and click the floating Quick-Grab pill Save button
  await ev(pageCdp, `window.scrollTo(0, 1150)`);
  await new Promise((r) => setTimeout(r, 350));
  const v2Rect = await ev(pageCdp, `(() => { const r = document.getElementById('v2').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; })()`);
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(v2Rect.left + 80), y: Math.round(v2Rect.top + 80) });
  await new Promise((r) => setTimeout(r, 500));
  // Click the Save button inside the pill (located flush inside top-right corner of v2)
  const pillRect = await ev(pageCdp, `(() => {
    const h = [...document.body.children].find(el => el.tagName === 'DIV' && getComputedStyle(el).position === 'fixed' && getComputedStyle(el).zIndex === '2147483647');
    if (!h) return null;
    const r = h.getBoundingClientRect();
    return { display: h.style.display, left: r.left, top: r.top, right: r.right, height: r.height };
  })()`);
  assert.ok(pillRect && pillRect.display === "block", `Quick-Grab pill did not appear on v2: ${JSON.stringify(pillRect)}`);
  const pillX = Math.round(pillRect.left + 122);
  const pillY = Math.round(pillRect.top + pillRect.height / 2);
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pillX, y: pillY });
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pillX, y: pillY, button: "left", clickCount: 1 });
  await pageCdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pillX, y: pillY, button: "left", clickCount: 1 });

  let queuedUrl = "";
  const qEnd = Date.now() + 6000;
  while (Date.now() < qEnd) {
    const st = await ev(sideCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state", tabId: ${feedTabId} }, r))`);
    const dl = (st?.state?.downloads || [])[0];
    if (dl?.url) { queuedUrl = dl.url; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(queuedUrl.includes("vid2.mp4"), `Quick-Grab Save should queue vid2.mp4 specifically, got: ${queuedUrl}`);
  console.log(`[5/5] PASS: Quick-Grab pill on hovered video #2 queued exact match (${queuedUrl}).`);

  const diagEnd = await ev(sideCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diagEnd?.diagnostics?.activeDnrRules, 0, `DNR leak: ${diagEnd?.diagnostics?.activeDnrRules}`);
  assert.equal(sideCdp.events.filter((e) => e.method === "Runtime.exceptionThrown").length, 0, "Sidepanel exception");
  assert.equal(swCdp.events.filter((e) => e.method === "Runtime.exceptionThrown").length, 0, "SW exception");
  const extBlamedPage = pageCdp.events.filter(
    (e) => (e.method === "Log.entryAdded" || e.method === "Runtime.exceptionThrown") && JSON.stringify(e.params || {}).includes(`chrome-extension://${extId}`)
  );
  assert.equal(extBlamedPage.length, 0, `Extension blamed on page: ${JSON.stringify(extBlamedPage)}`);
  console.log("\nALL PROACTIVE FOLLOW-PAGE E2E CHECKS PASSED (v4.5.0, DNR=0, 0 SW/UI/page-attributed errors)!");
} finally {
  sideCdp?.close();
  pageCdp?.close();
  swCdp?.close();
  browserCdp?.close();
  try { chrome.kill(); } catch { /* ignore */ }
  server.close();
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
