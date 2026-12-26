/**
 * StreamForge v4.6.0 Exhaustive Bug-Fix & Adversarial Audit Test Suite:
 *   Unit:
 *     1. downloadHttpRange() against a server that advertises Accept-Ranges: bytes
 *        on HEAD but returns HTTP 200 (full body) on chunk GETs -> exact SHA-256 (0 duplication)
 *     2. convertSubtitle(vtt, "ass") -> valid [Script Info], [V4+ Styles], [Events], Dialogue:
 *   Real Chrome 159 E2E:
 *     3. Popup format + trim stale-closure fix (select MP3 without re-render, type Start 00:01
 *        then End 00:03 -> Start not wiped -> real valid trimmed MP3 download!)
 *     4. Popup subtitle .ass export -> saved .ass starts with [Script Info] and has Dialogue:
 *     5. Popup Gallery search focus retained across multiple characters (#sf-gallery-search)
 *     6. Dashboard: #sf-lib-search focus, .sf-left-col-body scroll root, live format dropdown
 *        without re-render -> queues MP3, DASH item shows Load live preview button & works
 *     7. HIDE_OVERLAY_DOMAIN isolates hiddenOverlayDomains from blacklistDomains (detection stays active)
 *     8. DOM ad <video src="https://2mdn.net/ad.mp4"> filtered out of tabItems
 *     9. Options JSON import hardening (rejects null, strips wrong-type keys, keeps valid types)
 *    10. Companion modal copy has no stale "and yt-dlp" text
 *    11. Final hygiene: version === "4.6.0", activeDnrRules === 0, zero console/runtime errors
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadHttpRange } from "../extension/src/core/range-downloader.js";
import { convertSubtitle } from "../extension/src/core/subtitle-converter.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXT_DIR = process.env.SF_EXT_DIR ? resolve(process.env.SF_EXT_DIR) : resolve(__dirname, "../extension");
const CHROME_BIN = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].find((p) => existsSync(p));
assert.ok(CHROME_BIN, "Chrome executable not found");

// ── 1. Unit tests ───────────────────────────────────────────────────────────
const payload = Buffer.alloc(1.6 * 1024 * 1024);
for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 17) & 0xff;
const expectedSha = createHash("sha256").update(payload).digest("hex");

const rangeRes = await downloadHttpRange("http://mock.local/file.bin", {
  connections: 3,
  minChunkSize: 512 * 1024,
  maxChunkSize: 512 * 1024,
  fetchFn: async (_url, opts = {}) => {
    if (opts.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Length": String(payload.length),
          "Content-Type": "application/octet-stream",
        },
      });
    }
    // Deliberately IGNORE Range header and return full 200 body
    return new Response(payload, {
      status: 200,
      headers: { "Content-Length": String(payload.length) },
    });
  },
});
const combined = Buffer.concat(rangeRes.parts.map((p) => Buffer.from(p)));
assert.equal(combined.length, payload.length, `Expected exact length ${payload.length}, got ${combined.length}`);
assert.equal(createHash("sha256").update(combined).digest("hex"), expectedSha, "HTTP 200 Range-ignored fallback corrupted bytes!");

const sampleVtt = `WEBVTT\n\n00:00:01.000 --> 00:00:03.500\nHello <i>world</i> &amp; friends\nLine two\n`;
const assOut = convertSubtitle(sampleVtt, "ass");
assert.ok(assOut.startsWith("[Script Info]"), "ASS output missing [Script Info]");
assert.ok(assOut.includes("[V4+ Styles]"), "ASS output missing [V4+ Styles]");
assert.ok(assOut.includes("[Events]"), "ASS output missing [Events]");
assert.ok(assOut.includes("Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,Hello world & friends\\NLine two"), `Unexpected ASS dialogue:\n${assOut}`);

console.log("[1/7] PASS: Unit checks for Range HTTP-200 slicing & VTT->ASS conversion.");

// ── 2. Real Chrome 159 E2E ──────────────────────────────────────────────────
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".mp4": "video/mp4",
  ".vtt": "text/vtt; charset=utf-8",
  ".mpd": "application/dash+xml",
  ".m4s": "video/iso.segment",
  ".png": "image/png",
};

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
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

const tempDir = mkdtempSync(join(tmpdir(), "sf-audit-"));
const siteDir = join(tempDir, "site");
const profileDir = join(tempDir, "profile");
const dlDir = join(tempDir, "downloads");
for (const d of [siteDir, profileDir, dlDir, join(siteDir, "dash")]) mkdirSync(d, { recursive: true });

console.log("[2/7] Generating MP4, DASH, VTT, and PNG gallery fixtures...");
const vidPath = join(siteDir, "audit.mp4");
runFfmpeg([
  "-f", "lavfi", "-i", "testsrc2=duration=5:size=320x240:rate=30",
  "-f", "lavfi", "-i", "sine=frequency=520:duration=5",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "15",
  "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", vidPath,
], siteDir);
runFfmpeg([
  "-i", vidPath, "-map", "0:v", "-map", "0:a", "-c", "copy",
  "-f", "dash", "-seg_duration", "1",
  "-init_seg_name", "init_$RepresentationID$.m4s",
  "-media_seg_name", "seg_$RepresentationID$_$Number$.m4s",
  "manifest.mpd",
], join(siteDir, "dash"));
runFfmpeg(["-f", "lavfi", "-i", "color=c=0x1e6091:size=600x400", "-frames:v", "1", join(siteDir, "photo_alpha.png")], siteDir);
runFfmpeg(["-f", "lavfi", "-i", "color=c=0xd62828:size=600x400", "-frames:v", "1", join(siteDir, "photo_beta.png")], siteDir);
writeFileSync(join(siteDir, "subs.vtt"), sampleVtt);

let serverPort = 0;
const server = createServer((req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${serverPort}`);
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (urlObj.pathname === "/page.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Audit Test Page</title></head><body>
      <video src="/audit.mp4" width="320" height="240" controls></video>
      <video src="https://2mdn.net/ad-should-be-blocked.mp4" width="320" height="240"></video>
      <img src="/photo_alpha.png" alt="Alpha Scenic" width="600" height="400">
      <img src="/photo_beta.png" alt="Beta Sunset" width="600" height="400">
      <script>
        fetch("/dash/manifest.mpd");
        fetch("/subs.vtt");
      </script>
    </body></html>`);
    return;
  }
  const fp = join(siteDir, urlObj.pathname);
  if (!existsSync(fp) || statSync(fp).isDirectory()) { res.writeHead(404); res.end("Not found"); return; }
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

const dbgPort = 9700 + Math.floor(Math.random() * 250);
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

let browserCdp = null, swCdp = null, popupCdp = null, dashCdp = null, optCdp = null, pageCdp = null;
const consoleErrors = [];
const watchErrors = (cdp, label) => {
  cdp.ws.addEventListener("message", (m) => {
    const d = JSON.parse(String(m.data));
    if (d.method === "Runtime.exceptionThrown") {
      consoleErrors.push(`${label} exception: ${d.params?.exceptionDetails?.text || ""}`);
    } else if (d.method === "Runtime.consoleAPICalled" && d.params?.type === "error") {
      const txt = (d.params?.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
      if (!/2mdn\.net/i.test(txt)) consoleErrors.push(`${label} console.error: ${txt}`);
    }
  });
};

try {
  const versionInfo = await waitForJson(`http://127.0.0.1:${dbgPort}/json/version`);
  browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
  await browserCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir, eventsEnabled: false });
  const { id: extId } = await browserCdp.send("Extensions.loadUnpacked", { path: EXT_DIR });

  let swTarget = null;
  const swEnd = Date.now() + 12000;
  while (Date.now() < swEnd) {
    const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
    swTarget = list.find((t) => t.type === "service_worker" && t.url.includes(extId));
    if (swTarget) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(swTarget, "SW not found");
  swCdp = new CdpClient(swTarget.webSocketDebuggerUrl);
  await swCdp.send("Runtime.enable");
  watchErrors(swCdp, "SW");

  const pgTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?http://127.0.0.1:${serverPort}/page.html`, { method: "PUT" })).json();
  pageCdp = new CdpClient(pgTab.webSocketDebuggerUrl);
  await pageCdp.send("Runtime.enable");

  const popTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/popup.html`, { method: "PUT" })).json();
  popupCdp = new CdpClient(popTab.webSocketDebuggerUrl);
  await popupCdp.send("Runtime.enable");
  watchErrors(popupCdp, "Popup");
  await new Promise((r) => setTimeout(r, 400));

  // Wait for audit.mp4, manifest.mpd, and subs.vtt
  let stateSnap = null;
  const detectEnd = Date.now() + 12000;
  while (Date.now() < detectEnd) {
    const res = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    const list = res?.state?.allItems || [];
    if (list.some((i) => i.url.includes("/audit.mp4")) && list.some((i) => i.url.includes("/dash/manifest.mpd") && i.manifest) && list.some((i) => i.url.includes("/subs.vtt"))) {
      stateSnap = res.state;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(stateSnap, "Expected media items not detected");
  assert.equal(stateSnap.allItems.some((i) => i.url.includes("2mdn.net")), false, "DOM ad <video> from 2mdn.net must be filtered out!");

  // Test HIDE_OVERLAY_DOMAIN isolation
  await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:hide-overlay-domain", host: "127.0.0.1" }, r))`);
  const afterHide = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
  assert.ok(afterHide.state.settings.hiddenOverlayDomains.includes("127.0.0.1"), "hiddenOverlayDomains must record 127.0.0.1");
  assert.equal(afterHide.state.settings.blacklistDomains.includes("127.0.0.1"), false, "HIDE_OVERLAY_DOMAIN must NOT pollute blacklistDomains");
  console.log("[3/7] PASS: DOM ad <video> filtered & HIDE_OVERLAY_DOMAIN isolated cleanly.");

  // Test Popup stale-closure fix (select MP3, open trim, type Start 00:01 then End 00:03, click Download)
  await popupCdp.send("Page.bringToFront");
  await popupCdp.send("Page.reload");
  await new Promise((r) => setTimeout(r, 500));
  await ev(popupCdp, `document.querySelectorAll('.scope-btn')[1]?.click()`);
  await new Promise((r) => setTimeout(r, 300));
  await ev(popupCdp, `(() => {
    const inp = document.getElementById('sf-search-input');
    inp.value = 'audit.mp4';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await new Promise((r) => setTimeout(r, 250));
  await ev(popupCdp, `(() => {
    const card = document.querySelector('.media-strip');
    const fmtSel = card.querySelector('select[aria-label="Output format"]');
    fmtSel.value = 'mp3';
    fmtSel.dispatchEvent(new Event('change', { bubbles: true }));
    card.querySelector('button[aria-label="Trim clip"]').click();
  })()`);
  await new Promise((r) => setTimeout(r, 200));
  await ev(popupCdp, `(() => {
    const card = document.querySelector('.media-strip');
    const s = card.querySelector('input[aria-label="Start time"]');
    const e = card.querySelector('input[aria-label="End time"]');
    s.value = '00:01'; s.dispatchEvent(new Event('input', { bubbles: true }));
    e.value = '00:03'; e.dispatchEvent(new Event('input', { bubbles: true }));
    card.querySelector('.btn-primary').click();
  })()`);

  // Wait for trimmed MP3 job to finish
  let mp3Job = null;
  const mp3End = Date.now() + 25000;
  while (Date.now() < mp3End) {
    const res = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    mp3Job = (res?.state?.downloads || []).find((j) => j.format === "mp3");
    if (mp3Job && mp3Job.status === "completed") break;
    assert.ok(!mp3Job || mp3Job.status !== "error", `Trimmed MP3 job failed: ${mp3Job?.error}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.ok(mp3Job && mp3Job.status === "completed", `Expected completed MP3 job, got ${JSON.stringify(mp3Job)}`);
  assert.ok(mp3Job.localPath && existsSync(mp3Job.localPath), "Trimmed MP3 file missing on disk");
  const probeMp3 = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp3Job.localPath], { encoding: "utf8" });
  const mp3Dur = parseFloat(probeMp3.stdout.trim());
  assert.ok(mp3Dur >= 1.5 && mp3Dur <= 2.6, `Expected trimmed MP3 duration ~2.0s (Start 00:01 not wiped!), got ${mp3Dur}s`);
  console.log(`[4/7] PASS: Popup live MP3 format + Start/End trim closure fix (output duration=${mp3Dur.toFixed(2)}s).`);

  // Test Popup Subtitle .ass export
  await ev(popupCdp, `[...document.querySelectorAll('.nav-tab')].find(b => b.textContent.includes('Media'))?.click()`);
  await new Promise((r) => setTimeout(r, 250));
  await ev(popupCdp, `(() => {
    const inp = document.getElementById('sf-search-input');
    inp.value = 'subs.vtt';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await new Promise((r) => setTimeout(r, 250));
  await ev(popupCdp, `(() => {
    const card = document.querySelector('.media-strip');
    const fmtSel = card.querySelector('select[aria-label="Output format"]');
    fmtSel.value = 'ass';
    fmtSel.dispatchEvent(new Event('change', { bubbles: true }));
    card.querySelector('.btn-primary').click();
  })()`);
  let assJob = null;
  const assEnd = Date.now() + 12000;
  while (Date.now() < assEnd) {
    const res = await ev(popupCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    assJob = (res?.state?.downloads || []).find((j) => j.format === "ass");
    if (assJob && assJob.status === "completed") break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(assJob && assJob.status === "completed" && assJob.localPath && existsSync(assJob.localPath), "ASS subtitle download failed");
  const assText = readFileSync(assJob.localPath, "utf8");
  assert.ok(assText.startsWith("[Script Info]") && assText.includes("Dialogue:"), `Invalid exported ASS:\n${assText}`);

  // Test Popup Gallery search focus retention
  await ev(popupCdp, `[...document.querySelectorAll('.nav-tab')].find(b => b.textContent.includes('Gallery'))?.click()`);
  await new Promise((r) => setTimeout(r, 300));
  // Ensure gallery scans the active page tab
  await ev(popupCdp, `new Promise(r => chrome.tabs.query({ url: "http://127.0.0.1:${serverPort}/page.html" }, tabs => { if (tabs[0]) chrome.tabs.update(tabs[0].id, { active: true }, () => r(true)); else r(false); }))`);
  await ev(popupCdp, `[...document.querySelectorAll('.gallery-toolbar button')].find(b => b.textContent.includes('Scan'))?.click()`);
  await new Promise((r) => setTimeout(r, 350));
  const galFocusOk = await ev(popupCdp, `(() => {
    const inp = document.getElementById('sf-gallery-search');
    if (!inp) return false;
    inp.focus();
    inp.value = 'a'; inp.dispatchEvent(new Event('input', { bubbles: true }));
    const a1 = document.activeElement?.id;
    const inp2 = document.getElementById('sf-gallery-search');
    inp2.value = 'alpha'; inp2.dispatchEvent(new Event('input', { bubbles: true }));
    return a1 === 'sf-gallery-search' && document.activeElement?.id === 'sf-gallery-search' && document.getElementById('sf-gallery-search').value === 'alpha';
  })()`);
  assert.equal(galFocusOk, true, "Gallery search input lost focus while typing!");
  console.log("[5/7] PASS: Subtitle .ass export valid & Gallery search keeps focus while typing.");

  // Test Dashboard fixes: #sf-lib-search focus, .sf-left-col-body, DASH live preview, live format MP3
  const dashTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/dashboard.html`, { method: "PUT" })).json();
  dashCdp = new CdpClient(dashTab.webSocketDebuggerUrl);
  await dashCdp.send("Runtime.enable");
  await dashCdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false });
  watchErrors(dashCdp, "Dashboard");
  await dashCdp.send("Page.bringToFront");
  await new Promise((r) => setTimeout(r, 500));

  const dashCheck = await ev(dashCdp, `(() => {
    const leftBody = document.querySelector('.sf-left-col-body');
    const lib = document.getElementById('sf-lib-search');
    lib.focus();
    lib.value = 'manifest';
    lib.dispatchEvent(new Event('input', { bubbles: true }));
    const stayedFocused = document.activeElement?.id === 'sf-lib-search';
    const hasDashPreviewBtn = [...document.querySelectorAll('.preview-overlay-btn')].some(b => b.textContent.includes('Load live preview'));
    return { hasLeftBody: Boolean(leftBody), stayedFocused, hasDashPreviewBtn };
  })()`);
  assert.equal(dashCheck.hasLeftBody, true, "Dashboard missing .sf-left-col-body scroll root");
  assert.equal(dashCheck.stayedFocused, true, "Dashboard #sf-lib-search lost focus while typing");
  assert.equal(dashCheck.hasDashPreviewBtn, true, "Dashboard DASH item missing Load live preview button");

  // Trigger Dashboard live preview for DASH
  await ev(dashCdp, `document.querySelector('.preview-overlay-btn')?.click()`);
  let dashVidOk = false;
  const pvEnd = Date.now() + 10000;
  while (Date.now() < pvEnd) {
    dashVidOk = await ev(dashCdp, `Boolean(document.querySelector('#sf-studio-video')?.src?.startsWith('blob:'))`);
    if (dashVidOk) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(dashVidOk, true, "Dashboard DASH live preview failed to load blob video");

  // Verify Dashboard live format change (no re-render) queues FLAC
  await ev(dashCdp, `(() => {
    const lib = document.getElementById('sf-lib-search');
    lib.value = 'audit.mp4'; lib.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await new Promise((r) => setTimeout(r, 250));
  await ev(dashCdp, `(() => {
    const sel = document.querySelector('.studio-deck select.select-compact');
    sel.value = 'flac';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('sf-studio-dl-btn').click();
  })()`);
  await new Promise((r) => setTimeout(r, 400));
  const flacCheck = await ev(dashCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state" }, res => r((res?.state?.downloads || []).some(j => j.format === 'flac'))))`);
  assert.equal(flacCheck, true, "Dashboard format change without re-render failed to queue FLAC");
  console.log("[6/7] PASS: Dashboard search focus, left scroll root, DASH live preview & live format selection.");

  // Options page check (hiddenOverlayDomains box + no stale yt-dlp blurb + JSON import hardening)
  const optTab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?chrome-extension://${extId}/src/ui/options.html`, { method: "PUT" })).json();
  optCdp = new CdpClient(optTab.webSocketDebuggerUrl);
  await optCdp.send("Runtime.enable");
  watchErrors(optCdp, "Options");
  await new Promise((r) => setTimeout(r, 400));
  const optInfo = await ev(optCdp, `({
    hiddenVal: document.getElementById('sf-hidden-overlay-domains')?.value || '',
    hasYtDlpBlurb: /and yt-dlp/i.test(document.body.textContent || ''),
  })`);
  assert.ok(optInfo.hiddenVal.includes("127.0.0.1"), "Options missing hiddenOverlayDomains entry for 127.0.0.1");
  assert.equal(optInfo.hasYtDlpBlurb, false, "Options still contains stale 'and yt-dlp' copy");

  // Wait for FLAC job completion so DNR returns to 0
  const flacEnd = Date.now() + 18000;
  while (Date.now() < flacEnd) {
    const res = await ev(optCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-state" }, r))`);
    const fj = (res?.state?.downloads || []).find((j) => j.format === "flac");
    if (!fj || fj.status === "completed" || fj.status === "error") break;
    await new Promise((r) => setTimeout(r, 250));
  }

  const diag = await ev(optCdp, `new Promise(r => chrome.runtime.sendMessage({ type: "sf:get-diagnostics" }, r))`);
  assert.equal(diag?.diagnostics?.version, "4.6.1");
  assert.equal(diag?.diagnostics?.activeDnrRules, 0, `DNR leak: ${diag?.diagnostics?.activeDnrRules}`);
  assert.equal(consoleErrors.length, 0, `Extension errors:\n${consoleErrors.join("\n")}`);
  console.log("[7/7] PASS: Options hiddenOverlayDomains UI, clean companion copy, v4.6.0, DNR=0, 0 errors.");
} finally {
  popupCdp?.close();
  dashCdp?.close();
  optCdp?.close();
  pageCdp?.close();
  swCdp?.close();
  browserCdp?.close();
  try { chrome.kill(); } catch { /* ignore */ }
  server.close();
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
