import { APP_VERSION, DEFAULT_SETTINGS, MSG } from "../core/constants.js";
import { getRestrictionReason, isRestrictedPlatformUrl } from "../core/cws-policy.js";
import { parseDashManifest } from "../core/dash-parser.js";
import { parseHlsManifest } from "../core/hls-parser.js";
import {
  classifyRequest,
  estimateSizeFromBitrate,
  parseCodecString,
  parsePastedInput,
  resolutionLabel,
} from "../core/media-classifier.js";
import { CompanionBridge } from "./companion-bridge.js";
import { clearOrphanedSessionRules, getActiveRuleCount, withHeaderRule } from "./dnr-headers.js";
import { DownloadManager } from "./download-manager.js";
import { StateStore } from "./state-store.js";

const store = new StateStore();
const companion = new CompanionBridge();
const requestHeadersCache = new Map(); // requestId -> { referer, origin, userAgent }
const parsedManifestUrls = new Set(); // avoid duplicate auto-fetches per session
const manifestFailCounts = new Map(); // `${tabId}:${url}` -> attempts
const thumbInFlight = new Map(); // itemId -> Promise
const thumbFailed = new Set(); // capped at 300
const offscreenCreating = { promise: null };

function markThumbFailed(itemId) {
  thumbFailed.add(itemId);
  if (thumbFailed.size > 300) {
    const oldest = thumbFailed.values().next().value;
    if (oldest) thumbFailed.delete(oldest);
  }
}

const safeAsync = (fn) => (...args) => Promise.resolve().then(() => fn(...args)).catch(() => {});

async function ensureOffscreen() {
  if (!chrome.offscreen) throw new Error("Offscreen API unavailable");
  const hasDoc = await chrome.offscreen.hasDocument?.();
  if (hasDoc) return;
  if (offscreenCreating.promise) return offscreenCreating.promise;

  offscreenCreating.promise = (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: chrome.runtime.getURL("src/offscreen/offscreen.html"),
        reasons: ["BLOBS", "WORKERS"],
        justification: "Download and remux HLS/DASH media streams in-browser without blocking UI or expiring service worker.",
      });
    } catch (err) {
      if (!(await chrome.offscreen.hasDocument?.().catch(() => false))) throw err;
    } finally {
      offscreenCreating.promise = null;
    }
  })();
  return offscreenCreating.promise;
}

const downloads = new DownloadManager(store, companion, ensureOffscreen);

function updateBadge(tabId = null) {
  const { active, recording } = downloads.getActiveCounts();

  const applyForTab = (tid) => {
    if (recording > 0) {
      chrome.action.setBadgeText({ text: "REC", tabId: tid }).catch(() => {});
      chrome.action.setBadgeBackgroundColor({ color: "#E5484D", tabId: tid }).catch(() => {});
      return;
    }
    if (active > 0) {
      chrome.action.setBadgeText({ text: `${active}`, tabId: tid }).catch(() => {});
      chrome.action.setBadgeBackgroundColor({ color: "#18B87A", tabId: tid }).catch(() => {});
      return;
    }
    const count = store.getTabVisibleCount(tid);
    if (count > 0) {
      chrome.action.setBadgeText({ text: count > 99 ? "99+" : String(count), tabId: tid }).catch(() => {});
      chrome.action.setBadgeBackgroundColor({ color: "#F09A1A", tabId: tid }).catch(() => {});
    } else {
      chrome.action.setBadgeText({ text: "", tabId: tid }).catch(() => {});
    }
  };

  if (typeof tabId === "number" && tabId >= 0) {
    applyForTab(tabId);
  } else {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (chrome.runtime.lastError) return;
      if (tabs?.[0]?.id !== undefined) applyForTab(tabs[0].id);
    });
  }
}

store.onBadgeChange((tid) => updateBadge(tid));

// --- Bootstrapping ---
let initPromise = null;
let contextMenuSetupPromise = null;

function init({ rebuildMenus = false } = {}) {
  if (!initPromise) {
    initPromise = (async () => {
      await store.ensureHydrated();
      setupAlarms();
      if (downloads.getActiveCounts().active === 0) {
        clearOrphanedSessionRules().catch(() => {});
      }
      // Probe companion silently in background (only connects if optional permission granted)
      companion.checkStatus().then((status) => store.setCompanionStatus(status)).catch(() => {});
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  if (rebuildMenus) {
    return initPromise.then(() => setupContextMenus());
  }
  return initPromise;
}

function setupAlarms() {
  if (!chrome.alarms) return;
  chrome.alarms.get("sf-maintenance", (existing) => {
    if (chrome.runtime.lastError || existing) return;
    chrome.alarms.create("sf-maintenance", { periodInMinutes: 30 });
  });
}

chrome.alarms?.onAlarm?.addListener(safeAsync(async (alarm) => {
  if (alarm?.name !== "sf-maintenance") return;
  await store.ensureHydrated();
  // Prune closed tabs from session registry
  try {
    const liveTabs = await chrome.tabs.query({});
    const liveIds = new Set(liveTabs.map((t) => t.id));
    for (const tabId of [...store.tabs.keys()]) {
      if (!liveIds.has(tabId)) store.clearTab(tabId);
    }
  } catch {
    // ignore
  }
  // Prune stale header cache & orphaned DNR session rules
  if (requestHeadersCache.size > 500) requestHeadersCache.clear();
  await clearOrphanedSessionRules();
  // Sweep orphan OPFS temp files if offscreen is open
  chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_CLEANUP_OPFS }).catch(() => {});
}));

function createContextMenuSafe(props) {
  return new Promise((resolve) => {
    try {
      chrome.contextMenus.create(props, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

function setupContextMenus() {
  if (!chrome.contextMenus) return Promise.resolve();
  if (contextMenuSetupPromise) return contextMenuSetupPromise;
  contextMenuSetupPromise = new Promise((resolve) => {
    chrome.contextMenus.removeAll(async () => {
      void chrome.runtime.lastError;
      await createContextMenuSafe({
        id: "sf-open-sidepanel",
        title: "Open StreamForge Side Panel",
        contexts: ["page", "video", "audio", "image"],
      });
      await createContextMenuSafe({
        id: "sf-download-media",
        title: "Download this media with StreamForge",
        contexts: ["video", "audio", "image"],
      });
      await createContextMenuSafe({
        id: "sf-scan-gallery",
        title: "Scan page media gallery",
        contexts: ["page"],
      });
      resolve();
    });
  }).finally(() => {
    contextMenuSetupPromise = null;
  });
  return contextMenuSetupPromise;
}

chrome.runtime.onInstalled?.addListener(() => {
  init({ rebuildMenus: true });
  // Enable side panel icon click preference kept as popup so users choose Dock in Side Panel
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});
});

chrome.runtime.onStartup?.addListener(() => {
  init({ rebuildMenus: true });
});

init();

// --- Passive Header Capture ---
chrome.webRequest?.onBeforeSendHeaders?.addListener(
  (details) => {
    if (details.initiator && details.initiator.includes(chrome.runtime.id)) return;
    const hdrs = details.requestHeaders || [];
    const captured = {};
    for (const h of hdrs) {
      const name = (h.name || "").toLowerCase();
      if (name === "referer") captured.referer = h.value || "";
      else if (name === "origin") captured.origin = h.value || "";
      else if (name === "user-agent") captured.userAgent = h.value || "";
    }
    if (captured.referer || captured.origin || captured.userAgent) {
      requestHeadersCache.set(details.requestId, captured);
      // Guard against memory growth
      if (requestHeadersCache.size > 1200) {
        const oldest = requestHeadersCache.keys().next().value;
        requestHeadersCache.delete(oldest);
      }
    }
  },
  { urls: ["http://*/*", "https://*/*"] },
  ["requestHeaders", "extraHeaders"]
);

chrome.webRequest?.onHeadersReceived?.addListener(
  safeAsync(async (details) => {
    await store.ensureHydrated();

    // Ignore requests initiated by our own extension or restricted platforms (CWS policy)
    if (details.initiator && details.initiator.includes(chrome.runtime.id)) {
      requestHeadersCache.delete(details.requestId);
      return;
    }
    if (isRestrictedPlatformUrl(details.url) || isRestrictedPlatformUrl(details.initiator)) {
      requestHeadersCache.delete(details.requestId);
      return;
    }

    const reqHeaders = requestHeadersCache.get(details.requestId) || {};
    requestHeadersCache.delete(details.requestId);

    // Only inspect successful / partial media responses
    if (details.statusCode >= 400) return;

    let mimeType = "";
    let contentLength = 0;
    let contentDisposition = "";
    for (const h of details.responseHeaders || []) {
      const name = (h.name || "").toLowerCase();
      if (name === "content-type") mimeType = h.value || "";
      else if (name === "content-length") contentLength = parseInt(h.value || "0", 10) || 0;
      else if (name === "content-disposition") contentDisposition = h.value || "";
      else if (name === "content-range") {
        const totalMatch = /\/(\d+)/.exec(h.value || "");
        if (totalMatch) contentLength = Math.max(contentLength, parseInt(totalMatch[1], 10) || 0);
      }
    }

    const info = classifyRequest({
      url: details.url,
      mimeType,
      contentLength,
      contentDisposition,
      initiator: details.initiator || "",
      ignoreAdDomains: store.settings.ignoreAdDomains,
      blacklistDomains: store.settings.blacklistDomains,
      minMediaSizeBytes: /(video\.twimg\.com|video\.bsky\.app|v\.redd\.it|tiktokcdn|fbcdn\.net|cdninstagram\.com|licdn\.com|i\.imgur\.com|media\.tenor\.com|giphy\.com|va\.media\.tumblr\.com|pinimg\.com|sc-cdn\.net|cdn\.discordapp\.com|clips\.twitchcdn\.net|vimeocdn\.com|wistia\.com|wistia\.net)/i.test(details.url)
        ? Math.min(store.settings.minMediaSizeBytes, 16384)
        : store.settings.minMediaSizeBytes,
    });

    if (info.isNoise || info.kind === "ignore" || info.kind === "image") return;

    let targetTabId = details.tabId;
    if (targetTabId < 0) {
      // Attribute site Service Worker (e.g. x.com/sw.js) media fetches to the matching open tab
      if (info.isSegment) return;
      let origin = "";
      for (const candidate of [details.initiator, reqHeaders.origin, reqHeaders.referer]) {
        if (!candidate || !/^https?:/i.test(candidate)) continue;
        try {
          origin = new URL(candidate).origin;
          break;
        } catch {
          // ignore
        }
      }
      if (!origin || isRestrictedPlatformUrl(origin)) return;
      try {
        const tabs = await chrome.tabs.query({ url: `${origin}/*` });
        const picked = tabs.find((t) => t.active && typeof t.id === "number") || tabs.find((t) => typeof t.id === "number");
        if (!picked) return;
        targetTabId = picked.id;
      } catch {
        return;
      }
    }

    const mediaUrl = info.cleanUrl || details.url;
    const isManifest = info.kind === "hls-master" || info.kind === "hls-media" || info.kind === "dash-mpd";
    const item = store.upsertMediaItem(targetTabId, {
      url: mediaUrl,
      canonicalKey: info.canonicalKey,
      kind: info.kind,
      container: info.container,
      ext: info.ext,
      mimeType,
      sizeBytes: isManifest || info.wasByteSliced ? 0 : contentLength,
      ...(info.resolutionHint ? { resolution: info.resolutionHint } : {}),
      ...(info.assetId ? { assetId: info.assetId } : {}),
      ...(info.qualityScore ? { qualityScore: info.qualityScore } : {}),
      ...(info.codecHint ? { codecHint: info.codecHint } : {}),
      isRawSegment: info.isSegment,
      headers: reqHeaders,
      fallbackTitle: info.filenameHint ? info.filenameHint.replace(/\.[a-z0-9]{2,5}$/i, "") : undefined,
      source: "network",
    });

    // Auto-enrich manifests in background so UI immediately shows resolutions/codecs/DRM
    const mKey = `${targetTabId}:${mediaUrl}`;
    if (isManifest && !parsedManifestUrls.has(mKey)) {
      parsedManifestUrls.add(mKey);
      parseAndAttachManifest(targetTabId, item.id, mediaUrl, info.kind, reqHeaders).catch(() => {
        const tries = (manifestFailCounts.get(mKey) || 0) + 1;
        manifestFailCounts.set(mKey, tries);
        if (tries < 2) parsedManifestUrls.delete(mKey);
      });
    }
  }),
  { urls: ["http://*/*", "https://*/*"] },
  ["responseHeaders", "extraHeaders"]
);

chrome.webRequest?.onErrorOccurred?.addListener(
  (details) => requestHeadersCache.delete(details.requestId),
  { urls: ["http://*/*", "https://*/*"] }
);

async function fetchTextOnce(url, credentials = "include", timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { credentials, signal: controller.signal });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return { text: await res.text(), finalUrl: res.url || url };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithHeaders(url, headers = {}) {
  let lastErr;
  try {
    return await withHeaderRule(url, headers, async () => {
      try {
        return await fetchTextOnce(url, "include");
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        // Wildcard CORS CDNs (e.g. video.twimg.com) reject credentials:"include"
        if (!err.status || err.status === 400 || err.status === 401 || err.status === 403) {
          return await fetchTextOnce(url, "omit");
        }
        throw err;
      }
    });
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    lastErr = err;
  }
  if (headers?.origin) {
    try {
      const noOrigin = { ...headers, origin: "" };
      return await withHeaderRule(url, noOrigin, () => fetchTextOnce(url, "omit"));
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      lastErr = err;
    }
  }
  if (headers?.referer && (!lastErr?.status || lastErr.status === 401 || lastErr.status === 403)) {
    const bareRes = await fetchTextOnce(url, "omit");
    return { ...bareRes, usedBare: true };
  }
  throw lastErr;
}

async function parseAndAttachManifest(tabId, itemId, url, kind, headers = {}) {
  const { text, finalUrl, usedBare } = await fetchTextWithHeaders(url, headers);
  if (!text) return null;
  const effectiveHeaders = usedBare ? {} : headers;
  const headerPatch = usedBare ? { headers: {}, replaceHeaders: true } : { headers: effectiveHeaders };

  if (kind === "dash-mpd" || text.trimStart().startsWith("<?xml") || text.includes("<MPD")) {
    const manifest = parseDashManifest(text, finalUrl);
    const best = manifest.videoVariants[0];
    const isAudioOnly = Boolean(manifest.isAudioOnly);
    const estSize = best && manifest.duration ? estimateSizeFromBitrate(best.bandwidth, manifest.duration) : 0;
    return store.upsertMediaItem(tabId, {
      id: itemId,
      url,
      kind: "dash-mpd",
      container: "dash",
      ext: isAudioOnly ? "m4a" : "mp4",
      isAudioOnly,
      duration: manifest.duration,
      width: best?.width || 0,
      height: best?.height || 0,
      resolution: best?.resolution || "",
      codecLabel: best ? [best.videoCodec, manifest.audioTracks[0]?.codecLabel].filter(Boolean).join(" / ") : manifest.audioTracks[0]?.codecLabel || "",
      sizeBytes: estSize,
      isLive: manifest.isLive,
      isDrm: manifest.isDrm,
      drmSchemes: manifest.drmSchemes,
      drmChecked: true,
      manifest,
      ...headerPatch,
      forceTopLevel: true,
    });
  }

  const parsed = parseHlsManifest(text, finalUrl);
  if (parsed.kind === "master") {
    // Remove any child variant URLs previously caught individually
    for (const v of parsed.variants) store.hideSubordinateVariant(tabId, v.url, url);
    for (const a of parsed.audioTracks) store.hideSubordinateVariant(tabId, a.url, url);

    // Peek the top variant briefly to obtain duration, live status, container, and AES-128/DRM info
    let duration = 0;
    let isLive = false;
    let isEncrypted = false;
    let isDrm = parsed.isDrm;
    let subAudioOnly = false;
    const drmSchemes = new Set(parsed.drmSchemes);

    const best = parsed.variants[0];
    if (best?.url) {
      try {
        const { text: subText, finalUrl: subFinalUrl } = await fetchTextWithHeaders(best.url, effectiveHeaders);
        const sub = parseHlsManifest(subText, subFinalUrl);
        duration = sub.totalDuration || 0;
        isLive = sub.isLive;
        isEncrypted = sub.isEncrypted;
        subAudioOnly = Boolean(sub.isAudioOnly);
        if (sub.isDrm) {
          isDrm = true;
          sub.drmSchemes.forEach((s) => drmSchemes.add(s));
        }
        best.isLive = isLive;
        best.container = sub.container;
        best.segmentCount = sub.segments.length;
        best.duration = duration;
        best.isEncrypted = isEncrypted;
      } catch {
        // Keep master info even if child peek fails
      }
    }

    const isAudioOnly = Boolean(parsed.isAudioOnly || subAudioOnly);
    const estSize = best && duration ? estimateSizeFromBitrate(best.averageBandwidth || best.bandwidth, duration) : 0;
    const codecInfo = best ? parseCodecString(best.codecs) : { label: "" };

    const saved = store.upsertMediaItem(tabId, {
      id: itemId,
      url,
      kind: "hls-master",
      container: "hls",
      ext: isAudioOnly ? "m4a" : "mp4",
      isAudioOnly,
      duration,
      width: best?.width || 0,
      height: best?.height || 0,
      resolution: best?.resolution || resolutionLabel(best?.width, best?.height),
      codecLabel: best?.codecLabel || codecInfo.label,
      sizeBytes: estSize,
      isLive,
      isEncrypted,
      isDrm,
      drmSchemes: [...drmSchemes],
      drmChecked: true,
      manifest: parsed,
      ...headerPatch,
      forceTopLevel: true,
    });
    for (const v of parsed.variants) store.hideSubordinateVariant(tabId, v.url, url);
    for (const a of parsed.audioTracks) store.hideSubordinateVariant(tabId, a.url, url);
    return saved;
  }

  // Standalone HLS media playlist
  const isAudioOnly = Boolean(parsed.isAudioOnly);
  return store.upsertMediaItem(tabId, {
    id: itemId,
    url,
    kind: "hls-media",
    container: parsed.container || "mpegts",
    ext: isAudioOnly ? "m4a" : "mp4",
    isAudioOnly,
    duration: parsed.totalDuration || 0,
    isLive: parsed.isLive,
    isEncrypted: parsed.isEncrypted,
    isDrm: parsed.isDrm,
    drmSchemes: parsed.drmSchemes,
    drmChecked: true,
    manifest: parsed,
    ...headerPatch,
    forceTopLevel: false,
  });
}

// --- Tab Lifecycle ---
chrome.tabs?.onRemoved?.addListener((tabId) => {
  store.clearTab(tabId);
  for (const key of parsedManifestUrls) {
    if (key.startsWith(`${tabId}:`)) parsedManifestUrls.delete(key);
  }
  for (const key of manifestFailCounts.keys()) {
    if (key.startsWith(`${tabId}:`)) manifestFailCounts.delete(key);
  }
  for (const key of thumbFailed) {
    if (key.startsWith(`${tabId}:`)) thumbFailed.delete(key);
  }
});

chrome.tabs?.onActivated?.addListener(({ tabId }) => {
  updateBadge(tabId);
});

chrome.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading" && changeInfo.url) {
    // Clear stale items when tab navigates to a new document
    store.clearTab(tabId);
    for (const key of parsedManifestUrls) {
      if (key.startsWith(`${tabId}:`)) parsedManifestUrls.delete(key);
    }
    for (const key of manifestFailCounts.keys()) {
      if (key.startsWith(`${tabId}:`)) manifestFailCounts.delete(key);
    }
    for (const key of thumbFailed) {
      if (key.startsWith(`${tabId}:`)) thumbFailed.delete(key);
    }
  } else if (changeInfo.url || changeInfo.title) {
    const patch = {};
    if (changeInfo.url) patch.pageUrl = changeInfo.url;
    if (changeInfo.title) patch.title = changeInfo.title;
    store.updatePageMeta(tabId, patch);
  }
});

// --- Context Menus & Commands ---
chrome.contextMenus?.onClicked?.addListener(safeAsync(async (info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === "sf-open-sidepanel") {
    chrome.sidePanel?.open?.({ windowId: tab.windowId }).catch(() => {});
  } else if (info.menuItemId === "sf-download-media" && info.srcUrl) {
    if (isRestrictedPlatformUrl(info.srcUrl) || isRestrictedPlatformUrl(tab.url)) return;
    await store.ensureHydrated();
    const cls = classifyRequest({ url: info.srcUrl, minMediaSizeBytes: 0 });
    const item = store.upsertMediaItem(tab.id, {
      url: info.srcUrl,
      kind: cls.kind !== "ignore" ? cls.kind : "video",
      ext: cls.ext || "mp4",
      title: tab.title || "media",
      pageUrl: tab.url || "",
      headers: tab.url ? { referer: tab.url } : {},
      source: "context-menu",
    });
    downloads.startDownload({ item, format: cls.kind === "audio" ? "m4a" : cls.ext || "mp4" }).catch(() => {});
  } else if (info.menuItemId === "sf-scan-gallery") {
    chrome.sidePanel?.open?.({ windowId: tab.windowId }).catch(() => {});
  }
}));

chrome.commands?.onCommand?.addListener(safeAsync(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  if (command === "open-side-panel") {
    chrome.sidePanel?.open?.({ windowId: tab.windowId }).catch(() => {});
  } else if (command === "quick-download-top") {
    await store.ensureHydrated();
    const snap = store.buildSnapshot(tab.id);
    const top = snap.tabItems.find((it) => !it.isRawSegment && !it.isDrm && it.kind !== "subtitle");
    if (top) {
      if (top.suggestedAudioId) {
        const audioItem = store.getItemById(top.suggestedAudioId);
        if (audioItem) {
          downloads.startPairMerge({ videoItem: top, audioItem }).catch(() => {});
          return;
        }
      }
      downloads.startDownload({ item: top, format: top.kind === "audio" ? "m4a" : "mp4" }).catch(() => {});
    }
  }
}));

// --- Runtime Messaging Router ---
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  // Fire-and-forget events from Offscreen Worker
  if (msg.type === MSG.OFFSCREEN_JOB_PROGRESS) {
    downloads.handleOffscreenProgress(msg);
    return false;
  }
  if (msg.type === MSG.OFFSCREEN_JOB_COMPLETE) {
    downloads.handleOffscreenComplete(msg);
    return false;
  }
  if (msg.type === MSG.OFFSCREEN_JOB_ERROR) {
    downloads.handleOffscreenError(msg);
    return false;
  }

  handleMessageAsync(msg, sender)
    .then((res) => sendResponse({ ok: true, ...res }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});

async function getActiveTabId(explicitTabId) {
  if (typeof explicitTabId === "number" && explicitTabId >= 0) return explicitTabId;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

async function handleMessageAsync(msg, sender) {
  await store.ensureHydrated();
  const senderTabId = sender?.tab?.id ?? -1;

  switch (msg.type) {
    // --- Content Script Reports ---
    case MSG.CONTENT_PAGE_META: {
      if (senderTabId >= 0) {
        store.updatePageMeta(senderTabId, msg.meta || {}, { fromContent: true });
      }
      return {};
    }

    case MSG.CONTENT_VIDEO_POSTERS: {
      if (senderTabId >= 0 && !isRestrictedPlatformUrl(sender.tab?.url)) {
        const pageUrl =
          sender.frameId > 0
            ? sender.tab?.url || msg.pageUrl || ""
            : msg.pageUrl || sender.tab?.url || "";
        store.updateVideoPosters(senderTabId, msg.entries || [], pageUrl);
      }
      return {};
    }

    case MSG.CONTENT_FOCUSED_HINT: {
      if (senderTabId >= 0 && msg.hint && !isRestrictedPlatformUrl(sender.tab?.url)) {
        store.setFocusedHint(senderTabId, msg.hint);
      }
      return {};
    }

    case MSG.CONTENT_MEDIA_ELEMENT: {
      if (
        senderTabId >= 0 &&
        msg.element?.url &&
        /^https?:/i.test(msg.element.url) &&
        !isRestrictedPlatformUrl(msg.element.url) &&
        !isRestrictedPlatformUrl(sender.tab?.url)
      ) {
        const cls = classifyRequest({
          url: msg.element.url,
          ignoreAdDomains: store.settings.ignoreAdDomains,
          blacklistDomains: store.settings.blacklistDomains,
          minMediaSizeBytes: 0,
        });
        if (cls.isNoise || cls.kind === "ignore" || cls.kind === "image") return {};
        const kind = msg.element.kind || (cls.kind !== "ignore" ? cls.kind : "video");
        const frameReferer =
          sender.frameId > 0 && sender.url && /^https?:/i.test(sender.url)
            ? sender.url
            : sender.tab?.url || "";
        store.upsertMediaItem(senderTabId, {
          url: msg.element.url,
          kind,
          ext: cls.ext || (kind === "audio" ? "m4a" : kind === "subtitle" ? "vtt" : "mp4"),
          width: msg.element.width || 0,
          height: msg.element.height || 0,
          resolution: resolutionLabel(msg.element.width, msg.element.height),
          duration: msg.element.duration || 0,
          poster: msg.element.poster || "",
          title: msg.element.title || "",
          pageUrl: sender.tab?.url || "",
          headers: frameReferer ? { referer: frameReferer } : {},
          source: "dom",
        });
      }
      return {};
    }

    case MSG.CONTENT_DETECTED_URL: {
      if (
        senderTabId >= 0 &&
        msg.url &&
        /^https?:/i.test(msg.url) &&
        !isRestrictedPlatformUrl(msg.url) &&
        !isRestrictedPlatformUrl(sender.tab?.url)
      ) {
        const cls = classifyRequest({
          url: msg.url,
          ignoreAdDomains: store.settings.ignoreAdDomains,
          blacklistDomains: store.settings.blacklistDomains,
        });
        if (!cls.isNoise && cls.kind !== "ignore" && cls.kind !== "image" && !cls.isSegment) {
          const mediaUrl = cls.cleanUrl || msg.url;
          const frameReferer =
            sender.frameId > 0 && sender.url && /^https?:/i.test(sender.url)
              ? sender.url
              : sender.tab?.url || "";
          const headers = frameReferer ? { referer: frameReferer } : {};
          const item = store.upsertMediaItem(senderTabId, {
            url: mediaUrl,
            canonicalKey: cls.canonicalKey,
            kind: cls.kind,
            container: cls.container,
            ext: cls.ext,
            ...(cls.resolutionHint ? { resolution: cls.resolutionHint } : {}),
            ...(cls.assetId ? { assetId: cls.assetId } : {}),
            ...(cls.qualityScore ? { qualityScore: cls.qualityScore } : {}),
            ...(cls.codecHint ? { codecHint: cls.codecHint } : {}),
            pageUrl: sender.tab?.url || "",
            headers,
            source: "page-bridge",
          });
          const mKey = `${senderTabId}:${mediaUrl}`;
          if (
            (cls.kind === "hls-master" || cls.kind === "hls-media" || cls.kind === "dash-mpd") &&
            !parsedManifestUrls.has(mKey)
          ) {
            parsedManifestUrls.add(mKey);
            parseAndAttachManifest(senderTabId, item.id, mediaUrl, cls.kind, headers).catch(() => {
              const tries = (manifestFailCounts.get(mKey) || 0) + 1;
              manifestFailCounts.set(mKey, tries);
              if (tries < 2) parsedManifestUrls.delete(mKey);
            });
          }
        }
      }
      return {};
    }

    case MSG.CONTENT_DRM_DETECTED: {
      if (senderTabId >= 0) {
        store.markDrmDetected(senderTabId, msg.detail || "EME DRM");
      }
      return {};
    }

    case MSG.CONTENT_MSE_CODEC: {
      if (senderTabId >= 0) {
        store.recordMseCodec(senderTabId, msg.codec || "");
      }
      return {};
    }

    case MSG.CONTENT_RECORDER_SAVE: {
      if (isRestrictedPlatformUrl(sender.tab?.url)) return {};
      if (msg.dataUrl && msg.filename) {
        const prefix = store.settings.saveFolderPrefix ? `${store.settings.saveFolderPrefix}/` : "";
        const dlId = await chrome.downloads.download({
          url: msg.dataUrl,
          filename: `${prefix}${msg.filename}`,
          saveAs: false,
          conflictAction: "uniquify",
        });
        store.addHistoryEntry({
          title: msg.title || "Screen/video capture",
          url: sender.tab?.url || "",
          pageUrl: sender.tab?.url || "",
          filename: msg.filename,
          chromeDownloadId: dlId || null,
          format: "webm",
          sizeBytes: msg.sizeBytes || 0,
          engine: "browser-recorder",
        });
      }
      return {};
    }

    // --- UI Queries & Controls ---
    case MSG.GET_STATE: {
      const tabId = await getActiveTabId(msg.tabId);
      let tabUrl = "";
      if (tabId !== null) {
        try {
          const tabInfo = await chrome.tabs.get(tabId);
          tabUrl = tabInfo?.url || "";
          if (tabUrl && /^https?:/i.test(tabUrl) && !store.getTabState(tabId).pageMeta.pageUrl) {
            store.updatePageMeta(tabId, { pageUrl: tabUrl, title: tabInfo.title || "" });
          }
        } catch {
          // ignore
        }
      }
      const tabState = tabId !== null ? store.getTabState(tabId) : null;
      const restrictedReason = getRestrictionReason(tabUrl);
      const needsPageReload = Boolean(
        tabState &&
          tabUrl &&
          /^https?:/i.test(tabUrl) &&
          !restrictedReason &&
          !tabState.contentConnected &&
          tabState.items.size === 0
      );
      return { state: store.buildSnapshot(tabId, { restrictedReason, needsPageReload }) };
    }

    case MSG.SET_SETTINGS: {
      const settings = await store.updateSettings(msg.settings || {});
      return { settings };
    }

    case MSG.CLEAR_TAB_MEDIA: {
      const tabId = await getActiveTabId(msg.tabId);
      if (tabId !== null) store.clearTabMediaOnly(tabId);
      return {};
    }

    case MSG.REMOVE_MEDIA_ITEM: {
      store.removeItem(msg.itemId);
      return {};
    }

    case MSG.RESCAN_TAB: {
      const tabId = await getActiveTabId(msg.tabId);
      if (tabId === null) return { rescanned: false };
      for (const key of thumbFailed) {
        if (key.startsWith(`${tabId}:`)) thumbFailed.delete(key);
      }
      const tabState = store.getTabState(tabId);
      for (const it of tabState.items.values()) {
        if (!it.manifest && (it.kind === "hls-master" || it.kind === "hls-media" || it.kind === "dash-mpd")) {
          parseAndAttachManifest(tabId, it.id, it.url, it.kind, it.headers || {}).catch(() => {});
        }
      }
      try {
        await chrome.tabs.sendMessage(tabId, { type: "sf:trigger-rescan" });
        return { rescanned: true, needsPageReload: false };
      } catch {
        let tabUrl = "";
        try {
          tabUrl = (await chrome.tabs.get(tabId))?.url || "";
        } catch {
          // ignore
        }
        const restrictedReason = getRestrictionReason(tabUrl);
        return {
          rescanned: false,
          needsPageReload: Boolean(tabUrl && /^https?:/i.test(tabUrl) && !restrictedReason),
          restrictedReason,
        };
      }
    }

    case MSG.RELOAD_TAB: {
      const tabId = await getActiveTabId(msg.tabId);
      if (tabId !== null) {
        await chrome.tabs.reload(tabId);
      }
      return {};
    }

    case MSG.PARSE_MANIFEST: {
      const item = store.getItemById(msg.itemId);
      if (!item) throw new Error("Media item not found");
      const updated = await parseAndAttachManifest(item.tabId, item.id, item.url, item.kind, item.headers);
      return { item: updated };
    }

    case MSG.START_DOWNLOAD: {
      const item = msg.item || store.getItemById(msg.itemId);
      if (!item) throw new Error("Media item not found");
      const job = await downloads.startDownload({ ...msg, item });
      return { job };
    }

    case MSG.PAUSE_DOWNLOAD: {
      await downloads.pauseDownload(msg.jobId);
      return {};
    }

    case MSG.RESUME_DOWNLOAD: {
      await downloads.resumeDownload(msg.jobId);
      return {};
    }

    case MSG.CANCEL_DOWNLOAD: {
      await downloads.cancelDownload(msg.jobId);
      return {};
    }

    case MSG.RETRY_DOWNLOAD: {
      const job = await downloads.retryDownload(msg.jobId);
      return { job };
    }

    case MSG.STOP_LIVE_RECORDING: {
      await downloads.stopLiveRecording(msg.jobId);
      return {};
    }

    case MSG.CLEAR_FINISHED_DOWNLOADS: {
      downloads.clearFinished();
      return {};
    }

    case MSG.CLEAR_HISTORY: {
      await store.clearHistory();
      return {};
    }

    case MSG.REMOVE_HISTORY_ITEM: {
      await store.removeHistoryEntry(msg.id);
      return {};
    }

    case MSG.OPEN_DOWNLOAD_FOLDER: {
      return downloads.openDownloadFolder(msg.entry || {});
    }

    case MSG.SCAN_GALLERY: {
      const tabId = await getActiveTabId(msg.tabId);
      if (tabId === null) return { items: [] };
      try {
        const res = await chrome.tabs.sendMessage(tabId, {
          type: "sf:scan-gallery",
          minPx: msg.minPx || store.settings.minGalleryImagePx || 200,
        });
        return { items: res?.items || [] };
      } catch {
        return { items: [] };
      }
    }

    case MSG.BATCH_DOWNLOAD_GALLERY: {
      return downloads.batchDownloadGallery(msg.items || [], msg.subfolder || "");
    }

    case MSG.CHECK_COMPANION: {
      const status = await companion.checkStatus();
      store.setCompanionStatus(status);
      return { companion: status };
    }

    case MSG.PROBE_MEDIA: {
      const res = await companion.probeMedia(msg.url, msg.headers || {});
      return { probe: res.probe };
    }

    case MSG.TOGGLE_PAGE_RECORDER: {
      const tabId = await getActiveTabId(msg.tabId);
      if (tabId === null) throw new Error("No active tab");
      return chrome.tabs.sendMessage(tabId, { type: "sf:toggle-page-recorder" });
    }

    case MSG.GET_PAGE_RECORDER_STATE: {
      const tabId = await getActiveTabId(msg.tabId);
      if (tabId === null) return { recording: false };
      try {
        return await chrome.tabs.sendMessage(tabId, { type: "sf:get-page-recorder-state" });
      } catch {
        return { recording: false };
      }
    }

    case MSG.ADD_MANUAL_URL: {
      const parsed = parsePastedInput(msg.rawText || msg.url || "");
      if (!parsed?.url) throw new Error("Paste a valid HTTP(S) URL or Chrome DevTools curl command.");
      if (isRestrictedPlatformUrl(parsed.url)) {
        throw new Error(getRestrictionReason(parsed.url) || "This URL is restricted.");
      }
      const tabId = await getActiveTabId(msg.tabId);
      const targetTabId = tabId ?? 0;
      const cls = classifyRequest({ url: parsed.url, minMediaSizeBytes: 0 });
      const kind = cls.kind !== "ignore" && cls.kind !== "image" ? cls.kind : "video";
      const item = store.upsertMediaItem(targetTabId, {
        url: parsed.url,
        kind,
        container: cls.container || cls.ext || "mp4",
        ext: cls.ext || (kind === "audio" ? "m4a" : "mp4"),
        headers: parsed.headers || {},
        fallbackTitle: parsed.filenameHint ? parsed.filenameHint.replace(/\.[a-z0-9]{2,5}$/i, "") : undefined,
        source: "manual",
        forceTopLevel: true,
      });
      if (kind === "hls-master" || kind === "hls-media" || kind === "dash-mpd") {
        parseAndAttachManifest(targetTabId, item.id, item.url, kind, parsed.headers || {}).catch(() => {});
      }
      return { item };
    }

    case MSG.PAIR_MERGE_TRACKS: {
      const videoItem = msg.videoItem || store.getItemById(msg.videoItemId);
      const audioItem = msg.audioItem || store.getItemById(msg.audioItemId);
      const job = await downloads.startPairMerge(videoItem, audioItem, { format: msg.format || "mp4" });
      return { job };
    }

    case MSG.BATCH_START_DOWNLOADS: {
      const items = (msg.itemIds || []).map((id) => store.getItemById(id)).filter(Boolean);
      return downloads.startBatchDownloads(items, { format: msg.format });
    }

    case MSG.TOGGLE_MSE_CAPTURE: {
      const tabId = await getActiveTabId(msg.tabId);
      if (tabId === null) throw new Error("No active tab");
      return chrome.tabs.sendMessage(tabId, { type: "sf:toggle-mse-capture", action: msg.action || "toggle" });
    }

    case MSG.GET_MSE_CAPTURE_STATE: {
      const tabId = await getActiveTabId(msg.tabId);
      if (tabId === null) return { mseCapture: { armed: false, videoBytes: 0, audioBytes: 0, chunks: 0 } };
      return { mseCapture: store.getTabState(tabId).mseCapture };
    }

    case MSG.SAVE_MSE_CAPTURE: {
      const tabId = await getActiveTabId(msg.tabId);
      if (tabId === null) throw new Error("No active tab");
      return chrome.tabs.sendMessage(tabId, { type: "sf:export-mse-capture" });
    }

    case MSG.CONTENT_MSE_STATUS: {
      if (senderTabId >= 0) {
        store.updateMseCaptureStatus(senderTabId, msg.status || {});
      }
      return {};
    }

    case MSG.CONTENT_MSE_EXPORT: {
      if (msg.videoChunksB64?.length || msg.audioChunksB64?.length) {
        await downloads.saveMseCapture({
          title: msg.title || sender.tab?.title || "mse_capture",
          pageUrl: sender.tab?.url || "",
          videoChunksB64: msg.videoChunksB64 || [],
          audioChunksB64: msg.audioChunksB64 || [],
          totalBytes: msg.totalBytes || 0,
        });
      }
      return {};
    }

    case MSG.OPEN_DASHBOARD: {
      const baseDashUrl = chrome.runtime.getURL("src/ui/dashboard.html");
      const targetUrl = msg.focusItemId ? `${baseDashUrl}#focus=${encodeURIComponent(String(msg.focusItemId))}` : baseDashUrl;
      const existingTabs = await chrome.tabs.query({ url: `${baseDashUrl}*` });
      if (existingTabs?.length) {
        const patch = msg.focusItemId ? { active: true, url: targetUrl } : { active: true };
        await chrome.tabs.update(existingTabs[0].id, patch);
        await chrome.windows?.update?.(existingTabs[0].windowId, { focused: true });
      } else {
        await chrome.tabs.create({ url: targetUrl });
      }
      return {};
    }

    case MSG.HIDE_OVERLAY_DOMAIN: {
      const host = String(msg.host || "").trim().toLowerCase();
      if (host) {
        const list = [...new Set([...(store.settings.hiddenOverlayDomains || []), host])];
        await store.updateSettings({ hiddenOverlayDomains: list });
      }
      return {};
    }

    case MSG.GET_DIAGNOSTICS: {
      let storageBytes = 0;
      try {
        storageBytes = (await chrome.storage.local.getBytesInUse?.(null)) || 0;
      } catch {
        storageBytes = 0;
      }
      let notifGranted = false;
      let nativeGranted = false;
      try {
        notifGranted = Boolean(await chrome.permissions?.contains?.({ permissions: ["notifications"] }));
        nativeGranted = Boolean(await chrome.permissions?.contains?.({ permissions: ["nativeMessaging"] }));
      } catch {
        // ignore
      }
      return {
        diagnostics: {
          version: APP_VERSION,
          trackedTabs: store.tabs.size,
          totalDetectedItems: [...store.tabs.values()].reduce((a, t) => a + t.items.size, 0),
          activeDownloads: downloads.getActiveCounts().active,
          liveRecordings: downloads.getActiveCounts().recording,
          historyCount: store.history.length,
          storageBytes,
          activeDnrRules: getActiveRuleCount(),
          optionalPermissions: { notifications: notifGranted, nativeMessaging: nativeGranted },
          companion: store.companionStatus,
        },
      };
    }

    case MSG.RESET_SETTINGS: {
      const settings = await store.updateSettings({ ...DEFAULT_SETTINGS });
      return { settings };
    }

    case MSG.FETCH_SUBTITLE_PREVIEW: {
      const url = msg.url;
      if (!url || isRestrictedPlatformUrl(url)) throw new Error("Subtitle URL unavailable");
      const { text } = await fetchTextWithHeaders(url, msg.headers || {});
      return { text: String(text || "").slice(0, 12000) };
    }

    case MSG.THUMB_FETCH_BYTES: {
      const url = msg.url;
      if (!url || !/^https?:/i.test(url) || isRestrictedPlatformUrl(url)) {
        throw new Error("Thumbnail fetch URL unavailable");
      }
      const MAX_BYTES = 8 * 1024 * 1024;
      const reqHeaders = {};
      if (msg.byteRange && msg.byteRange.start >= 0) {
        reqHeaders.Range =
          msg.byteRange.end >= 0 ? `bytes=${msg.byteRange.start}-${msg.byteRange.end}` : `bytes=${msg.byteRange.start}-`;
      }
      const doFetch = async (credentials) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        try {
          const res = await fetch(url, { credentials, headers: reqHeaders, signal: ctrl.signal });
          if (!res.ok) {
            const err = new Error(`HTTP ${res.status}`);
            err.status = res.status;
            throw err;
          }
          const buf = new Uint8Array(await res.arrayBuffer());
          if (buf.byteLength > MAX_BYTES) {
            throw new Error(`Thumbnail chunk exceeds ${MAX_BYTES} bytes`);
          }
          let bin = "";
          const chunk = 0x8000;
          for (let i = 0; i < buf.length; i += chunk) {
            bin += String.fromCharCode.apply(null, buf.subarray(i, i + chunk));
          }
          return {
            b64: btoa(bin),
            finalUrl: res.url || url,
            contentType: res.headers.get("content-type") || "",
          };
        } finally {
          clearTimeout(timer);
        }
      };
      const hdrs = msg.headers || {};
      let lastErr;
      try {
        return await withHeaderRule(url, hdrs, async () => {
          try {
            return await doFetch("include");
          } catch (err) {
            if (err?.name === "AbortError") throw err;
            if (!err.status || err.status === 400 || err.status === 401 || err.status === 403) {
              return await doFetch("omit");
            }
            throw err;
          }
        });
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        lastErr = err;
      }
      if (hdrs.origin) {
        try {
          return await withHeaderRule(url, { ...hdrs, origin: "" }, () => doFetch("omit"));
        } catch (err) {
          if (err?.name === "AbortError") throw err;
          lastErr = err;
        }
      }
      if (hdrs.referer && (!lastErr?.status || lastErr.status === 401 || lastErr.status === 403)) {
        return await doFetch("omit");
      }
      throw lastErr;
    }

    case MSG.GENERATE_THUMBNAIL: {
      const item = store.getItemById(msg.itemId);
      if (!item || item.isDrm || item.isRawSegment || item.kind === "audio" || item.kind === "subtitle" || item.isAudioOnly) {
        return { poster: "" };
      }
      if (item.poster && item.posterSource !== "page-meta") {
        return { poster: item.poster, width: item.width || 0, height: item.height || 0 };
      }
      if (thumbFailed.has(item.id)) {
        return { poster: "" };
      }
      if (thumbInFlight.has(item.id)) {
        return await thumbInFlight.get(item.id);
      }

      const work = (async () => {
        try {
          await ensureOffscreen();
          let variantUrl = "";
          let dashVariant = null;
          if (item.kind === "hls-master" && item.manifest?.variants?.length) {
            const smallest = [...item.manifest.variants].sort(
              (a, b) => (a.bandwidth || a.height || 1e12) - (b.bandwidth || b.height || 1e12)
            )[0];
            variantUrl = smallest?.url || "";
          } else if (item.kind === "dash-mpd" && item.manifest?.videoVariants?.length) {
            dashVariant = [...item.manifest.videoVariants].sort(
              (a, b) => (a.bandwidth || a.height || 1e12) - (b.bandwidth || b.height || 1e12)
            )[0];
          }
          const targetUrl = variantUrl || item.url;
          const runOnce = (hdrs) =>
            withHeaderRule(targetUrl, hdrs, async () => {
              return new Promise((resolveThumb, rejectThumb) => {
                const timer = setTimeout(() => rejectThumb(new Error("Thumbnail timed out")), 15000);
                chrome.runtime.sendMessage(
                  {
                    type: MSG.OFFSCREEN_START_JOB,
                    jobId: `thumb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    config: {
                      mode: "generate-thumbnail",
                      url: item.url,
                      kind: item.kind,
                      variantUrl,
                      dashVariant,
                      mimeType: item.mimeType || "",
                      sizeBytes: item.sizeBytes || 0,
                    },
                  },
                  (res) => {
                    clearTimeout(timer);
                    if (chrome.runtime.lastError) {
                      rejectThumb(new Error(chrome.runtime.lastError.message));
                      return;
                    }
                    if (res?.ok && res.poster) resolveThumb(res);
                    else rejectThumb(new Error(res?.error || "Thumbnail extraction failed"));
                  }
                );
              });
            });

          let thumbRes;
          try {
            thumbRes = await runOnce(item.headers || {});
          } catch (firstErr) {
            if (item.headers?.origin) {
              try {
                thumbRes = await runOnce({ ...item.headers, origin: "" });
              } catch (secondErr) {
                if (item.headers?.referer) thumbRes = await runOnce({});
                else throw secondErr;
              }
            } else if (item.headers?.referer) {
              thumbRes = await runOnce({});
            } else {
              throw firstErr;
            }
          }

          const latest = store.getItemById(item.id) || item;
          const isAdaptive = latest.kind === "hls-master" || latest.kind === "dash-mpd";
          store.upsertMediaItem(item.tabId, {
            id: item.id,
            url: item.url,
            poster: thumbRes.poster,
            posterSource: "frame",
            ...(!isAdaptive && !latest.width && thumbRes.width ? { width: thumbRes.width } : {}),
            ...(!isAdaptive && !latest.height && thumbRes.height ? { height: thumbRes.height } : {}),
            ...(!isAdaptive && !latest.resolution && thumbRes.height
              ? { resolution: resolutionLabel(thumbRes.width, thumbRes.height) }
              : {}),
            forceTopLevel: true,
          });
          return { poster: thumbRes.poster, width: thumbRes.width || 0, height: thumbRes.height || 0 };
        } catch {
          markThumbFailed(item.id);
          return { poster: "" };
        } finally {
          thumbInFlight.delete(item.id);
        }
      })();

      thumbInFlight.set(item.id, work);
      return await work;
    }

    case MSG.PREVIEW_HLS_CLIP: {
      const url = msg.url;
      if (!url || isRestrictedPlatformUrl(url)) throw new Error("Preview unavailable");
      await ensureOffscreen();
      const runPreview = (hdrs) =>
        withHeaderRule(url, hdrs, async () => {
          return new Promise((resolvePreview, rejectPreview) => {
            const timer = setTimeout(() => rejectPreview(new Error("Preview timed out")), 18000);
            chrome.runtime.sendMessage(
              {
                type: MSG.OFFSCREEN_START_JOB,
                jobId: `prev_${Date.now()}`,
                config: { mode: "hls-preview", url },
                awaitPreview: true,
              },
              (res) => {
                clearTimeout(timer);
                if (chrome.runtime.lastError) {
                  rejectPreview(new Error(chrome.runtime.lastError.message));
                  return;
                }
                if (res?.ok && res.blobUrl) resolvePreview(res);
                else rejectPreview(new Error(res?.error || "Failed to generate HLS preview"));
              }
            );
          });
        });
      let previewRes;
      try {
        previewRes = await runPreview(msg.headers || {});
      } catch (firstErr) {
        if (msg.headers?.origin) {
          try {
            previewRes = await runPreview({ ...msg.headers, origin: "" });
          } catch (secondErr) {
            if (msg.headers?.referer) previewRes = await runPreview({});
            else throw secondErr;
          }
        } else if (msg.headers?.referer) {
          previewRes = await runPreview({});
        } else {
          throw firstErr;
        }
      }
      return { blobUrl: previewRes.blobUrl, duration: previewRes.duration || 0 };
    }

    default:
      return {};
  }
}
