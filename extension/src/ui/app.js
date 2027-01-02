import { buildCurlCommand, buildFfmpegCommand, buildYtDlpCommand } from "../core/cli-exporter.js";
import { COMPANION_FORMATS, COMPANION_HW_FORMATS, MSG } from "../core/constants.js";
import {
  formatBitrate,
  formatBytes,
  formatDuration,
  formatFriendlyJobError,
  stripFolderPrefix,
} from "../core/media-classifier.js";
import { icon } from "./icons.js";
import { buildTransferThumbItem, canAutoplayThumb, ThumbPlayerManager } from "./thumb-player.js";

const isPopup = document.body.classList.contains("mode-popup");
const appEl = document.getElementById("app");

const ui = {
  view: "media", // "media" | "queue" | "gallery" | "history"
  prevView: "media",
  scope: "tab", // "tab" | "all"
  filter: "all", // "all" | "video" | "audio" | "streams" | "subtitles"
  search: "",
  galleryMinPx: 400,
  galleryExt: "all",
  gallerySearch: "",
  gallerySort: "largest", // "largest" | "smallest" | "name"
  galleryItems: [],
  gallerySelected: new Set(),
  galleryScanned: false,
  expandedIds: new Set(),
  trimOpenIds: new Set(),
  trimValues: new Map(), // itemId -> { start, end }
  selectedVariant: new Map(), // itemId -> index
  selectedFormat: new Map(), // itemId -> format value
  selectedAudio: new Map(), // itemId -> index
  selectedSub: new Map(), // itemId -> index | ""
  batchMode: false,
  batchSelected: new Set(),
  ingestOpen: false,
  ingestText: "",
  previewOpenIds: new Set(),
  thumbRequestedIds: new Set(),
  thumbLoadingIds: new Set(),
  hlsPreviewUrls: new Map(), // itemId -> blobUrl
  hlsPreviewLoadingIds: new Set(),
  hlsPreviewErrors: new Map(),
  pageRecording: false,
  companionModalReason: "",
  panelHovered: false,
  manualScrollUntil: 0,
  autoScrolling: false,
  lastFollowedId: "",
  frozenOrderIds: [],
  toastText: "",
  toastTimer: null,
  state: {
    activeTabId: null,
    pageMeta: {},
    drmDetectedOnTab: false,
    mseCapture: { armed: false, videoBytes: 0, audioBytes: 0, chunks: 0 },
    tabItems: [],
    allItems: [],
    downloads: [],
    history: [],
    settings: { theme: "dark", showRawSegments: false },
    companion: { available: false, ffmpegVersion: "", hwEncoders: [], ytDlpAvailable: false },
  },
};

function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "value") el.value = v;
    else if (k === "disabled") el.disabled = Boolean(v);
    else if (k === "checked") el.checked = Boolean(v);
    else if (k === "selected") el.selected = Boolean(v);
    else if (k === "muted") { el.muted = Boolean(v); if (v) el.setAttribute("muted", ""); }
    else if (k === "autoplay") { el.autoplay = Boolean(v); if (v) el.setAttribute("autoplay", ""); }
    else if (k === "controls") { el.controls = Boolean(v); if (v) el.setAttribute("controls", ""); }
    else if (k === "playsinline") { el.playsInline = Boolean(v); if (v) el.setAttribute("playsinline", ""); }
    else el.setAttribute(k, String(v));
  }
  for (const c of Array.isArray(children) ? children : [children]) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return el;
}

function sendMsg(type, payload = {}) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type, ...payload }, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(res || { ok: false });
      });
    } catch (err) {
      resolve({ ok: false, error: err?.message || String(err) });
    }
  });
}

function applyTheme(pref) {
  let theme = pref || "dark";
  if (theme === "system") {
    theme = window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  document.documentElement.setAttribute("data-theme", theme);
}

function showToast(text) {
  ui.toastText = text;
  if (ui.toastTimer) clearTimeout(ui.toastTimer);
  renderToast();
  ui.toastTimer = setTimeout(() => {
    ui.toastText = "";
    renderToast();
  }, 2200);
}

async function copyText(text, label = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    showToast("Copy blocked by browser");
  }
}

async function refreshState() {
  const res = await sendMsg(MSG.GET_STATE);
  if (res.ok && res.state) {
    ui.state = res.state;
    applyTheme(ui.state.settings?.theme || "dark");
    render();
  }
}

let thumbQueueRunning = 0;
const thumbQueue = [];
const preservedPreviewVideos = new Map();
const thumbPlayers = new ThumbPlayerManager({ maxConcurrent: 3, sendMsg });

function stashPreviewVideos(container) {
  preservedPreviewVideos.clear();
  if (!container) return;
  for (const v of container.querySelectorAll(".preview-deck video[id]")) {
    preservedPreviewVideos.set(v.id, v);
  }
}

function releaseDetachedPreviewVideos() {
  for (const v of preservedPreviewVideos.values()) {
    try {
      v.pause();
      v.removeAttribute("src");
      v.load();
    } catch {
      // ignore
    }
  }
  preservedPreviewVideos.clear();
}

function needsAutoThumbnail(item, videoCountOnTab) {
  if (!item || item.isDrm || item.isRawSegment || item.kind === "audio" || item.kind === "subtitle" || item.isAudioOnly) return false;
  if (item.poster && !(item.posterSource === "page-meta" && videoCountOnTab > 1)) return false;
  return true;
}

function drainThumbQueue() {
  while (thumbQueueRunning < 2 && thumbQueue.length > 0) {
    const itemId = thumbQueue.shift();
    thumbQueueRunning++;
    ui.thumbLoadingIds.add(itemId);
    sendMsg(MSG.GENERATE_THUMBNAIL, { itemId })
      .then((res) => {
        if (res?.ok && res.poster) {
          const patchItem = (arr) => {
            const target = (arr || []).find((i) => i.id === itemId);
            if (target) {
              target.poster = res.poster;
              target.posterSource = "frame";
              if (!target.width && res.width) target.width = res.width;
              if (!target.height && res.height) target.height = res.height;
            }
          };
          patchItem(ui.state.tabItems);
          patchItem(ui.state.allItems);
        }
      })
      .finally(() => {
        thumbQueueRunning--;
        ui.thumbLoadingIds.delete(itemId);
        if (ui.view === "media") renderContentOnly();
        drainThumbQueue();
      });
  }
}

function requestMissingThumbnails(items) {
  const videoCount = items.filter(
    (i) => !i.isRawSegment && ["video", "hls-master", "hls-media", "dash-mpd"].includes(i.kind)
  ).length;
  let queuedAny = false;
  for (const item of items.slice(0, 12)) {
    if (!needsAutoThumbnail(item, videoCount)) continue;
    if (ui.thumbRequestedIds.has(item.id)) continue;
    ui.thumbRequestedIds.add(item.id);
    thumbQueue.push(item.id);
    queuedAny = true;
  }
  if (queuedAny) drainThumbQueue();
}

async function fetchInlineHlsPreview(item, activeVar) {
  if (ui.hlsPreviewLoadingIds.has(item.id)) return;
  ui.hlsPreviewLoadingIds.add(item.id);
  ui.hlsPreviewErrors.delete(item.id);
  renderContentOnly();
  const res = await sendMsg(MSG.PREVIEW_HLS_CLIP, {
    url: activeVar?.url || item.url,
    headers: item.headers || {},
  });
  ui.hlsPreviewLoadingIds.delete(item.id);
  if (res?.ok && res.blobUrl) {
    ui.hlsPreviewUrls.set(item.id, res.blobUrl);
  } else {
    ui.hlsPreviewErrors.set(item.id, res?.error || "Preview unavailable");
  }
  renderContentOnly();
}

function toggleInlinePreview(item, activeVar, isHlsStream) {
  if (ui.previewOpenIds.has(item.id)) {
    ui.previewOpenIds.delete(item.id);
    renderContentOnly();
    return;
  }
  ui.previewOpenIds.add(item.id);
  if (isHlsStream && !ui.hlsPreviewUrls.has(item.id)) {
    fetchInlineHlsPreview(item, activeVar);
    return;
  }
  renderContentOnly();
}

async function toggleTheme() {
  const cur = document.documentElement.getAttribute("data-theme") || "dark";
  const next = cur === "dark" ? "light" : "dark";
  applyTheme(next);
  ui.state.settings = { ...ui.state.settings, theme: next };
  await sendMsg(MSG.SET_SETTINGS, { settings: { theme: next } });
  render();
}

async function dockInSidePanel() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.windowId !== undefined && chrome.sidePanel?.open) {
      await chrome.sidePanel.open({ windowId: tab.windowId });
      window.close();
    }
  } catch {
    showToast("Side panel unavailable in this window");
  }
}

async function scanGallery() {
  const res = await sendMsg(MSG.SCAN_GALLERY, { minPx: ui.galleryMinPx });
  ui.galleryScanned = true;
  if (res.ok && Array.isArray(res.items)) {
    ui.galleryItems = res.items;
    ui.gallerySelected.clear();
  } else {
    ui.galleryItems = [];
  }
  render();
}

function getScopedMedia() {
  const source = ui.scope === "all" ? ui.state.allItems || [] : ui.state.tabItems || [];
  const showRaw = Boolean(ui.state.settings?.showRawSegments);
  const q = ui.search.trim().toLowerCase();

  const filtered = source.filter((item) => {
    if (item.isRawSegment && !showRaw) return false;
    if (ui.filter === "onscreen" && !item.domActive) return false;
    if (ui.filter === "video" && (!(item.kind === "video" || item.kind === "hls-master" || item.kind === "hls-media" || item.kind === "dash-mpd") || item.isAudioOnly)) {
      return false;
    }
    if (ui.filter === "audio" && item.kind !== "audio" && !item.isAudioOnly) return false;
    if (ui.filter === "streams" && !(item.kind === "hls-master" || item.kind === "hls-media" || item.kind === "dash-mpd")) {
      return false;
    }
    if (ui.filter === "subtitles" && item.kind !== "subtitle") return false;
    if (q) {
      const hay = `${item.title || ""} ${item.url || ""} ${item.codecLabel || ""} ${item.container || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  // In Side Panel, freeze card order while user hovers or scrolls manually so buttons never jump
  if (!isPopup && (ui.panelHovered || Date.now() < ui.manualScrollUntil) && ui.frozenOrderIds.length > 0) {
    const rank = new Map(ui.frozenOrderIds.map((id, idx) => [id, idx]));
    filtered.sort((a, b) => (rank.has(a.id) ? rank.get(a.id) : 1e9) - (rank.has(b.id) ? rank.get(b.id) : 1e9));
  } else {
    ui.frozenOrderIds = filtered.map((it) => it.id);
  }
  return filtered;
}

function getVariants(item) {
  if (item.kind === "hls-master" && item.manifest?.variants?.length) return item.manifest.variants;
  if (item.kind === "dash-mpd" && item.manifest?.videoVariants?.length) return item.manifest.videoVariants;
  return [];
}

function getAudioTracks(item) {
  return item.manifest?.audioTracks || [];
}

function getSubtitleTracks(item) {
  return item.manifest?.subtitleTracks || [];
}

function kindBadgeLabel(item) {
  if (item.kind === "hls-master" || item.kind === "hls-media") return "HLS";
  if (item.kind === "dash-mpd") return "DASH";
  if (item.kind === "subtitle") return (item.ext || "VTT").toUpperCase();
  if (item.kind === "audio") return (item.ext || "AUDIO").toUpperCase();
  if (item.isRawSegment) return "SEG";
  return (item.ext || "VIDEO").toUpperCase();
}

function formatEta(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return "";
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function formatTimeAgo(ts) {
  const diff = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diff < 60) return "Just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}

// --- Renderers ---

function renderSparklineSvg(speedHistory = []) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 240 28");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("class", "sparkline-svg");

  const pts = speedHistory.length >= 2 ? speedHistory : [0, ...speedHistory, 0];
  const maxVal = Math.max(1, ...pts);
  const stepX = 240 / Math.max(1, pts.length - 1);
  const coords = pts.map((v, i) => [(i * stepX).toFixed(1), (26 - (v / maxVal) * 22).toFixed(1)]);
  const lineD = coords.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x},${y}`).join(" ");
  const area = document.createElementNS(ns, "path");
  area.setAttribute("d", `${lineD} L240,28 L0,28 Z`);
  area.setAttribute("fill", "rgba(240, 154, 26, 0.16)");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", lineD);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "#F09A1A");
  path.setAttribute("stroke-width", "1.6");
  svg.append(area, path);
  return svg;
}

function renderHeatmap(chunkStates = []) {
  if (!chunkStates.length) return null;
  return h(
    "div",
    { class: "heatmap-bar", title: "Per-segment map (green=done, amber=active, red=error)" },
    chunkStates.map((st) =>
      h("span", {
        class: `heatmap-cell ${st === 2 ? "is-done" : st === 1 ? "is-active" : st === 3 ? "is-error" : ""}`,
      })
    )
  );
}

function getCompanionFormats() {
  const hw = (ui.state.companion?.hwEncoders || []).some((e) => e.includes("nvenc")) ? COMPANION_HW_FORMATS : [];
  return [...COMPANION_FORMATS, ...hw];
}

function renderTopbar() {
  const comp = ui.state.companion || {};
  const isTurbo = Boolean(comp.available);
  const isLight = (document.documentElement.getAttribute("data-theme") || "dark") === "light";

  const pill = h(
    "button",
    {
      class: `engine-pill ${isTurbo ? "is-turbo" : "is-browser"}`,
      style: isTurbo ? "" : "cursor:pointer;border:none;",
      title: isTurbo
        ? `Desktop FFmpeg companion connected (${comp.ffmpegVersion || "ready"})`
        : "Processed locally in Chrome. Click for optional desktop FFmpeg setup.",
      onClick: isTurbo
        ? undefined
        : () => {
            ui.companionModalReason = "Install the desktop companion if you want GPU encoding (NVENC/QSV/AMF) or to convert files larger than 256 MB.";
            render();
          },
    },
    [h("span", { class: "dot" }), isTurbo ? "Desktop FFmpeg" : "Built-in"]
  );

  const actions = [
    h(
      "button",
      {
        class: "icon-btn",
        title: "Open full-tab Studio Dashboard",
        "aria-label": "Open Studio Dashboard",
        onClick: () => sendMsg(MSG.OPEN_DASHBOARD),
      },
      [icon("maximize", 14)]
    ),
    h(
      "button",
      {
        class: "icon-btn",
        title: "Rescan page media",
        "aria-label": "Rescan page media",
      onClick: async () => {
        const res = await sendMsg(MSG.RESCAN_TAB);
        await refreshState();
        if (res?.needsPageReload) showToast("Reload this tab once to attach StreamForge");
        else if (res?.restrictedReason) showToast(res.restrictedReason);
        else showToast("Rescanned page");
      },
      },
      [icon("refresh", 14)]
    ),
  ];

  if (isPopup) {
    actions.push(
      h(
        "button",
        {
          class: "icon-btn",
          title: "Dock in Side Panel",
          "aria-label": "Dock in Side Panel",
          onClick: dockInSidePanel,
        },
        [icon("sidepanel", 14)]
      )
    );
  }

  actions.push(
    h(
      "button",
      {
        class: "icon-btn",
        title: isLight ? "Switch to dark theme" : "Switch to light theme",
        "aria-label": "Toggle theme",
        onClick: toggleTheme,
      },
      [icon(isLight ? "moon" : "sun", 14)]
    ),
    h(
      "button",
      {
        class: "icon-btn",
        title: "Settings & FFmpeg Companion",
        "aria-label": "Open settings",
        onClick: () => chrome.runtime.openOptionsPage?.(),
      },
      [icon("settings", 14)]
    )
  );

  return h("header", { class: "topbar" }, [
    h("div", { class: "brand" }, [
      h("img", { src: "../../icons/icon48.png", alt: "", class: "brand-mark" }),
      h("span", { class: "brand-name", text: "StreamForge" }),
      pill,
    ]),
    h("div", { class: "topbar-actions" }, actions),
  ]);
}

function renderNavTabs() {
  const mediaCount = getScopedMedia().length;
  const activeJobs = (ui.state.downloads || []).filter((j) =>
    ["queued", "fetching", "muxing", "saving", "recording", "paused"].includes(j.status)
  );
  const hasLive = activeJobs.some((j) => j.status === "recording");

  const makeTab = (id, label, count = null, isLive = false) =>
    h(
      "button",
      {
        class: `nav-tab ${ui.view === id ? "is-active" : ""}`,
        onClick: () => {
          ui.view = id;
          if (id === "gallery" && !ui.galleryScanned) scanGallery();
          else render();
        },
      },
      [
        label,
        count !== null && count > 0
          ? h("span", { class: `tab-count ${isLive ? "is-live" : ""}`, text: String(count) })
          : null,
      ]
    );

  return h("nav", { class: "nav-tabs", "aria-label": "StreamForge views" }, [
    h("div", { class: "nav-tab-group" }, [
      makeTab("media", "Media", mediaCount),
      makeTab("queue", "Queue", activeJobs.length, hasLive),
      makeTab("gallery", "Gallery", ui.galleryItems.length || null),
      makeTab("history", "History", null),
    ]),
    ui.view === "media"
      ? h("div", { class: "scope-toggle", role: "group", "aria-label": "Tab scope" }, [
          h("button", {
            class: `scope-btn ${ui.scope === "tab" ? "is-active" : ""}`,
            text: "Tab",
            onClick: () => {
              ui.scope = "tab";
              render();
            },
          }),
          h("button", {
            class: `scope-btn ${ui.scope === "all" ? "is-active" : ""}`,
            text: "All",
            onClick: () => {
              ui.scope = "all";
              render();
            },
          }),
        ])
      : null,
  ]);
}

function renderFilterBar() {
  const source = ui.scope === "all" ? ui.state.allItems || [] : ui.state.tabItems || [];
  const onScreenCount = source.filter((it) => !it.isRawSegment && it.domActive).length;
  const filters = [
    ["all", "All"],
    ["onscreen", onScreenCount > 0 ? `On screen (${onScreenCount})` : "On screen"],
    ["video", "Video"],
    ["streams", "Streams"],
    ["audio", "Audio"],
    ["subtitles", "Subs"],
  ];

  const searchInput = h("input", {
    type: "search",
    class: "search-input",
    id: "sf-search-input",
    placeholder: "Filter media...",
    value: ui.search,
    onInput: (e) => {
      ui.search = e.target.value;
      renderContentOnly();
    },
  });

  const mse = ui.state.mseCapture || {};

  return h("div", { class: "filter-bar" }, [
    h(
      "div",
      { class: "filter-row" },
      filters.map(([id, label]) =>
        h("button", {
          class: `chip ${ui.filter === id ? "is-active" : ""}`,
          text: label,
          onClick: () => {
            ui.filter = id;
            render();
          },
        })
      )
    ),
    h("div", { class: "search-row" }, [
      h("div", { class: "search-wrap" }, [icon("search", 13), searchInput]),
      h(
        "button",
        {
          class: `btn-icon-sq ${ui.ingestOpen ? "is-active" : ""}`,
          title: "Paste URL or DevTools curl command",
          "aria-label": "Add URL or curl",
          onClick: () => {
            ui.ingestOpen = !ui.ingestOpen;
            render();
          },
        },
        [icon("plus", 14)]
      ),
      h(
        "button",
        {
          class: `btn-icon-sq ${ui.batchMode ? "is-active" : ""}`,
          title: "Batch select multiple streams",
          "aria-label": "Toggle batch select",
          onClick: () => {
            ui.batchMode = !ui.batchMode;
            if (!ui.batchMode) ui.batchSelected.clear();
            render();
          },
        },
        [icon("checkSquare", 13)]
      ),
      ui.scope === "tab" && (ui.state.tabItems || []).length > 6
        ? h(
            "button",
            {
              class: "btn-icon-sq",
              title: "Clear old detected items and rescan this tab",
              "aria-label": "Clear tab media",
              onClick: async () => {
                await sendMsg(MSG.CLEAR_TAB_MEDIA);
                await sendMsg(MSG.RESCAN_TAB);
                showToast("Cleared old items");
                await refreshState();
              },
            },
            [icon("trash", 12)]
          )
        : null,
      h(
        "button",
        {
          class: `btn-ghost ${mse.armed ? "is-recording" : ""}`,
          title: "Capture playing video stream buffer (non-DRM only). Click once to arm, play video, click again to save.",
          onClick: async () => {
            if (mse.armed) {
              await sendMsg(MSG.SAVE_MSE_CAPTURE);
              showToast("Saving captured video buffer");
            } else {
              const res = await sendMsg(MSG.TOGGLE_MSE_CAPTURE, { action: "enable" });
              showToast(res.ok ? "Buffer capture on. Play the video, then click Save." : "Open a video tab first");
            }
            await refreshState();
          },
        },
        [icon("cpu", 12), mse.armed ? `Save ${formatBytes((mse.videoBytes || 0) + (mse.audioBytes || 0)) || "buffer"}` : "Buffer"]
      ),
      !isPopup
        ? h(
            "button",
            {
              class: `btn-ghost ${ui.state.settings?.followPageScroll !== false ? "is-active" : ""}`,
              id: "sf-follow-toggle",
              title: "Scroll the list to match the video you are viewing.",
              onClick: async () => {
                const next = ui.state.settings?.followPageScroll === false;
                ui.state.settings = { ...ui.state.settings, followPageScroll: next };
                await sendMsg(MSG.SET_SETTINGS, { settings: { followPageScroll: next } });
                showToast(next ? "Following page scroll" : "Follow paused");
                render();
              },
            },
            [icon("eye", 12), "Follow"]
          )
        : null,
      h(
        "button",
        {
          class: `btn-ghost ${ui.pageRecording ? "is-recording" : ""}`,
          title: "Record the playing video on this page as WebM.",
          onClick: async () => {
            const res = await sendMsg(MSG.TOGGLE_PAGE_RECORDER);
            if (res.error) {
              showToast(res.error);
              return;
            }
            ui.pageRecording = Boolean(res.recording);
            showToast(ui.pageRecording ? "Recording video player" : "Saved player capture");
            render();
          },
        },
        [icon(ui.pageRecording ? "stop" : "record", 12), ui.pageRecording ? "Stop rec" : "Rec"]
      ),
    ]),
  ]);
}

function renderIngestAndBatchBars() {
  const nodes = [];
  if (ui.ingestOpen && ui.view === "media") {
    nodes.push(
      h("div", { class: "ingest-bar" }, [
        h("input", {
          type: "text",
          class: "ingest-input",
          placeholder: "Paste stream URL or copied curl command...",
          value: ui.ingestText,
          onInput: (e) => (ui.ingestText = e.target.value),
        }),
        h(
          "button",
          {
            class: "btn-primary",
            onClick: async () => {
              if (!ui.ingestText.trim()) return;
              const res = await sendMsg(MSG.ADD_MANUAL_URL, { rawText: ui.ingestText });
              if (res.ok) {
                ui.ingestText = "";
                ui.ingestOpen = false;
                showToast("Added to media list");
                await refreshState();
              } else {
                showToast(res.error || "Invalid URL or curl");
              }
            },
          },
          [icon("plus", 12), "Add"]
        ),
      ])
    );
  }
  if (ui.batchMode && ui.batchSelected.size > 0 && ui.view === "media") {
    nodes.push(
      h("div", { class: "batch-bar" }, [
        h("span", { text: `${ui.batchSelected.size} selected for batch queue` }),
        h(
          "button",
          {
            class: "btn-primary",
            onClick: async () => {
              const res = await sendMsg(MSG.BATCH_START_DOWNLOADS, { itemIds: [...ui.batchSelected] });
              ui.batchSelected.clear();
              ui.batchMode = false;
              showToast(`Queued ${res.queued || 0} downloads`);
              ui.view = "queue";
              await refreshState();
            },
          },
          [icon("download", 12), "Download selected"]
        ),
      ])
    );
  }
  return nodes;
}

function resolveDefaultAudioIndex(audioTracks, activeVar) {
  if (!audioTracks?.length) return 0;
  if (activeVar?.audioGroupId) {
    const grp = audioTracks.findIndex((a) => a.groupId === activeVar.audioGroupId);
    if (grp >= 0) return grp;
  }
  const def = audioTracks.findIndex((a) => a.isDefault);
  if (def >= 0) return def;
  return audioTracks.length - 1;
}

function formatAudioTrackLabel(a, idx, allTracks) {
  const base = a.name || a.language || String(idx + 1);
  const dupCount = allTracks.filter((t) => (t.name || t.language || "") === (a.name || a.language || "")).length;
  if (dupCount > 1 && a.groupId) {
    const m = /(\d{4,7})/.exec(a.groupId);
    if (m) return `${base} · ${Math.round(Number(m[1]) / 1000)} kbps`;
    return `${base} (${a.groupId})`;
  }
  return base;
}

function renderMediaStrip(item) {
  const variants = getVariants(item);
  const audioTracks = getAudioTracks(item);
  const subTracks = getSubtitleTracks(item);
  const compAvailable = Boolean(ui.state.companion?.available);

  const vIdx = Math.min(ui.selectedVariant.get(item.id) ?? 0, Math.max(0, variants.length - 1));
  const activeVar = variants[vIdx] || null;
  const defaultFmt = item.kind === "audio" || item.isAudioOnly ? "m4a" : item.kind === "subtitle" ? "srt" : "mp4";
  const fmt = ui.selectedFormat.get(item.id) || defaultFmt;
  const rawAIdx = ui.selectedAudio.has(item.id) ? ui.selectedAudio.get(item.id) : resolveDefaultAudioIndex(audioTracks, activeVar);
  const aIdx = Math.min(Math.max(0, rawAIdx), Math.max(0, audioTracks.length - 1));
  const activeAudio = audioTracks[aIdx] || null;
  const sIdxStr = ui.selectedSub.get(item.id) ?? "";
  const activeSub = sIdxStr !== "" ? subTracks[Number(sIdxStr)] : null;

  const isExpanded = ui.expandedIds.has(item.id);
  const isTrimOpen = ui.trimOpenIds.has(item.id);
  const isPreviewOpen = ui.previewOpenIds.has(item.id);
  const trimState = ui.trimValues.get(item.id) || { start: "", end: "" };
  const isHlsOrDash = item.kind === "hls-master" || item.kind === "hls-media" || item.kind === "dash-mpd";
  void isHlsOrDash;
  const canTrim = !item.isDrm && !item.isLive && item.kind !== "subtitle";
  const isDirectPlayable =
    !item.isDrm &&
    (item.kind === "video" ||
      item.kind === "audio" ||
      /\.(mp4|webm|mov|m4a|mp3|ogg)(\?|$)/i.test(activeVar?.url || item.url));
  const isHlsStream = !item.isDrm && !item.isAudioOnly && (item.kind === "hls-master" || item.kind === "hls-media" || item.kind === "dash-mpd");
  const canInlinePreview = isDirectPlayable || isHlsStream;

  const badges = [h("span", { class: "badge is-kind", text: kindBadgeLabel(item) })];
  if (item.domMatched) {
    badges.push(
      h("span", {
        class: "badge is-onpage",
        text: item.domPlaying ? "Playing" : item.domActive ? "In view" : "On page",
      })
    );
  }
  const resText = activeVar?.resolution || item.resolution;
  if (resText) badges.push(h("span", { class: "badge is-res", text: resText }));
  const codecText = activeVar?.codecLabel || item.codecLabel;
  if (codecText) badges.push(h("span", { class: "badge", text: codecText }));
  if (activeVar?.bandwidth) badges.push(h("span", { class: "badge", text: formatBitrate(activeVar.bandwidth) }));
  if (item.sizeBytes > 0 && !item.isLive) {
    badges.push(h("span", { class: "badge", text: `~${formatBytes(item.sizeBytes)}` }));
  }
  if (item.suggestedAudioId) badges.push(h("span", { class: "badge is-pair", text: "Pair A+V" }));
  if (item.isLive) badges.push(h("span", { class: "badge is-live", text: "LIVE" }));
  if (item.isEncrypted && !item.isDrm) badges.push(h("span", { class: "badge is-enc", text: "AES-128" }));
  if (item.isDrm) {
    badges.push(
      h("span", { class: "badge is-drm" }, [
        icon("lock", 10),
        item.drmSchemes?.length ? item.drmSchemes[0] : "DRM",
      ])
    );
  }

  const isThumbLoading = ui.thumbLoadingIds.has(item.id);
  const thumbContent = item.poster
    ? h("img", { src: item.poster, alt: "", loading: "lazy" })
    : icon(item.kind === "audio" || item.isAudioOnly ? "music" : item.kind === "subtitle" ? "subtitles" : "film", 20);
  const playHint = canInlinePreview
    ? h("span", { class: "thumb-play-hint", "aria-hidden": "true" }, [icon("play", 12)])
    : null;

  const durOverlay = item.isLive
    ? h("span", { class: "thumb-duration is-live", text: "LIVE" })
    : item.duration > 0
      ? h("span", { class: "thumb-duration", text: formatDuration(item.duration) })
      : null;

  const formatOptions =
    item.kind === "subtitle"
      ? [
          { value: "vtt", label: "VTT" },
          { value: "srt", label: "SRT" },
          { value: "txt", label: "TXT (Transcript)" },
          { value: "ass", label: "ASS" },
        ]
      : getCompanionFormats();

  const handleDownload = async () => {
    if (item.isDrm) {
      showToast("DRM stream cannot be downloaded");
      return;
    }
    const isSub = item.kind === "subtitle";
    const liveVIdx = Math.min(ui.selectedVariant.get(item.id) ?? 0, Math.max(0, variants.length - 1));
    const liveVar = variants[liveVIdx] || null;
    const liveFmt = ui.selectedFormat.get(item.id) || defaultFmt;
    const rawLiveA = ui.selectedAudio.has(item.id)
      ? ui.selectedAudio.get(item.id)
      : resolveDefaultAudioIndex(audioTracks, liveVar);
    const liveAudio = audioTracks[Math.min(Math.max(0, rawLiveA), Math.max(0, audioTracks.length - 1))] || null;
    const liveTrim = ui.trimValues.get(item.id) || { start: "", end: "" };
    const liveSubIdx = ui.selectedSub.get(item.id) ?? "";
    const liveSub = liveSubIdx !== "" ? subTracks[Number(liveSubIdx)] : null;
    const res =
      !isSub && item.suggestedAudioId && liveFmt === "mp4" && !ui.trimOpenIds.has(item.id)
        ? await sendMsg(MSG.PAIR_MERGE_TRACKS, {
            videoItemId: item.id,
            audioItemId: item.suggestedAudioId,
          })
        : await sendMsg(MSG.START_DOWNLOAD, {
            item,
            variant: liveVar,
            variantUrl: liveVar?.url || item.url,
            audioTrack: liveAudio,
            subtitleTrack: isSub ? { url: item.url, language: "sub" } : liveSub,
            format: liveFmt,
            trimStart: ui.trimOpenIds.has(item.id) ? liveTrim.start : "",
            trimEnd: ui.trimOpenIds.has(item.id) ? liveTrim.end : "",
            subtitleOnly: isSub,
            convertSubtitleToSrt: isSub && liveFmt === "srt",
            targetSubtitleFormat: isSub ? liveFmt : "",
          });
    if (!res.ok) {
      const errText = String(res.error || "Download failed to start");
      if (errText.includes("COMPANION_REQUIRED")) {
        ui.companionModalReason = errText.replace(/^COMPANION_REQUIRED:\s*/, "");
        render();
        return;
      }
      showToast(errText);
      return;
    }
    showToast(item.isLive ? "Live recording started" : "Added to download queue");
    ui.view = "queue";
    await refreshState();
  };

  const controls = [];
  if (variants.length > 0 && !item.isDrm) {
    controls.push(
      h(
        "select",
        {
          class: "select-compact grow",
          "aria-label": "Select quality",
          onChange: (e) => {
            ui.selectedVariant.set(item.id, Number(e.target.value));
            ui.selectedAudio.delete(item.id);
            renderContentOnly();
          },
        },
        variants.map((v, idx) =>
          h("option", {
            value: String(idx),
            selected: idx === vIdx,
            text: `${v.resolution}${v.frameRate > 30 ? ` ${Math.round(v.frameRate)}fps` : ""}${v.bandwidth ? ` · ${formatBitrate(v.bandwidth)}` : ""}`,
          })
        )
      )
    );
  }

  if (audioTracks.length > 1 && !item.isDrm) {
    controls.push(
      h(
        "select",
        {
          class: "select-compact",
          "aria-label": "Select audio track",
          onChange: (e) => {
            ui.selectedAudio.set(item.id, Number(e.target.value));
          },
        },
        audioTracks.map((a, idx) =>
          h("option", {
            value: String(idx),
            selected: idx === aIdx,
            text: `Audio: ${formatAudioTrackLabel(a, idx, audioTracks)}`,
          })
        )
      )
    );
  }

  if (!item.isDrm) {
    controls.push(
      h(
        "select",
        {
          class: "select-compact",
          "aria-label": "Output format",
          onChange: (e) => {
            ui.selectedFormat.set(item.id, e.target.value);
          },
        },
        formatOptions.map((o) =>
          h("option", {
            value: o.value,
            selected: o.value === fmt,
            text: o.label,
          })
        )
      )
    );

    if (canTrim) {
      controls.push(
        h(
          "button",
          {
            class: `btn-icon-sq ${isTrimOpen ? "is-active" : ""}`,
            title: "Trim clip",
            "aria-label": "Trim clip",
            onClick: () => {
              if (ui.trimOpenIds.has(item.id)) ui.trimOpenIds.delete(item.id);
              else ui.trimOpenIds.add(item.id);
              renderContentOnly();
            },
          },
          [icon("scissors", 13)]
        )
      );
    }

    if (item.suggestedAudioId && (fmt !== "mp4" || isTrimOpen)) {
      controls.push(
        h(
          "button",
          {
            class: "btn-ghost",
            title: "Merge this video-only stream with its paired audio track",
            onClick: async () => {
              const res = await sendMsg(MSG.PAIR_MERGE_TRACKS, {
                videoItemId: item.id,
                audioItemId: item.suggestedAudioId,
              });
              showToast(res.ok ? "Merging video + audio pair" : res.error || "Merge failed");
              if (res.ok) {
                ui.view = "queue";
                await refreshState();
              }
            },
          },
          [icon("layers", 12), "Merge A+V"]
        )
      );
    }

    if (canInlinePreview) {
      controls.push(
        h(
          "button",
          {
            class: `btn-icon-sq ${isPreviewOpen ? "is-active" : ""}`,
            title: isHlsStream ? "Generate inline stream preview clip" : "Inline video preview & PNG frame grabber",
            "aria-label": "Preview video",
            onClick: () => toggleInlinePreview(item, activeVar, isHlsStream),
          },
          [icon("play", 12)]
        )
      );
    }

    controls.push(
      h(
        "button",
        {
          class: `btn-primary ${item.isLive ? "is-record" : ""}`,
          title: item.suggestedAudioId && fmt === "mp4" && !isTrimOpen ? "Download video + paired audio" : undefined,
          onClick: handleDownload,
        },
        [icon(item.isLive ? "record" : "download", 13), item.isLive ? "Record live" : "Download"]
      )
    );
  }

  controls.push(
    h(
      "button",
      {
        class: `btn-icon-sq ${isExpanded ? "is-active" : ""}`,
        title: "Stream inspector & CLI export",
        "aria-label": "Inspect stream details",
        onClick: () => {
          if (ui.expandedIds.has(item.id)) ui.expandedIds.delete(item.id);
          else ui.expandedIds.add(item.id);
          renderContentOnly();
        },
      },
      [icon(isExpanded ? "chevronUp" : "chevronDown", 14)]
    )
  );

  const trimRow =
    isTrimOpen && canTrim
      ? h("div", { class: "trim-row" }, [
          h("span", { text: "Clip:" }),
          h("input", {
            type: "text",
            class: "trim-input",
            placeholder: "00:00",
            value: trimState.start,
            "aria-label": "Start time",
            onInput: (e) => {
              const cur = ui.trimValues.get(item.id) || { start: "", end: "" };
              ui.trimValues.set(item.id, { ...cur, start: e.target.value });
            },
          }),
          h("span", { text: "to" }),
          h("input", {
            type: "text",
            class: "trim-input",
            placeholder: "end",
            value: trimState.end,
            "aria-label": "End time",
            onInput: (e) => {
              const cur = ui.trimValues.get(item.id) || { start: "", end: "" };
              ui.trimValues.set(item.id, { ...cur, end: e.target.value });
            },
          }),
        ])
      : null;

  const hlsBlobUrl = ui.hlsPreviewUrls.get(item.id);
  const hlsLoading = ui.hlsPreviewLoadingIds.has(item.id);
  const hlsErr = ui.hlsPreviewErrors.get(item.id);
  const previewSrc = isDirectPlayable ? activeVar?.url || item.url : hlsBlobUrl;

  const vidId = `sf-prev-${item.id.replace(/[^a-z0-9]/gi, "")}`;
  let previewVideoEl = null;
  if (previewSrc) {
    const cached = preservedPreviewVideos.get(vidId);
    if (cached && cached.getAttribute("src") === previewSrc) {
      preservedPreviewVideos.delete(vidId);
      previewVideoEl = cached;
    } else {
      previewVideoEl = h("video", {
        class: "preview-video",
        src: previewSrc,
        poster: item.poster || undefined,
        controls: true,
        muted: isHlsStream,
        playsinline: true,
        autoplay: isHlsStream,
        preload: isHlsStream ? "auto" : "metadata",
        id: vidId,
      });
    }
  }

  const previewDeck =
    isPreviewOpen && canInlinePreview
      ? h("div", { class: "preview-deck" }, [
          previewVideoEl ||
            h("div", { class: `preview-status ${hlsErr ? "is-error" : ""}` }, [
              h("span", {
                text: hlsLoading ? "Remuxing short HLS preview…" : hlsErr || "Loading preview…",
              }),
              hlsErr
                ? h("button", {
                    class: "btn-ghost",
                    text: "Retry",
                    onClick: () => fetchInlineHlsPreview(item, activeVar),
                  })
                : null,
            ]),
          previewSrc
            ? h("div", { class: "trim-actions" }, [
                h("button", {
                  class: "btn-ghost",
                  onClick: () => {
                    const vid = document.getElementById(vidId);
                    if (!vid || !vid.videoWidth) {
                      showToast("Wait for video frame to load");
                      return;
                    }
                    try {
                      const c = document.createElement("canvas");
                      c.width = vid.videoWidth;
                      c.height = vid.videoHeight;
                      c.getContext("2d").drawImage(vid, 0, 0);
                      const a = document.createElement("a");
                      a.href = c.toDataURL("image/png");
                      a.download = `${(item.title || "frame").replace(/[^\w.-]+/g, "_")}.png`;
                      a.click();
                      showToast("Saved PNG frame");
                    } catch {
                      showToast("Cross-origin canvas blocked");
                    }
                  },
                }, [icon("camera", 12), "Snap PNG"]),
              ])
            : null,
        ])
      : null;

  const inspector = isExpanded
    ? h("div", { class: "inspector" }, [
        h("div", {}, [
          h("div", { class: "inspector-label", text: "Stream URL" }),
          h("div", { class: "url-box", text: activeVar?.url || item.url }),
        ]),
        h("div", { class: "inspector-actions" }, [
          h(
            "button",
            {
              class: "btn-ghost",
              onClick: () => copyText(activeVar?.url || item.url, "Copied URL"),
            },
            [icon("copy", 12), "Copy URL"]
          ),
          h(
            "button",
            {
              class: "btn-ghost",
              onClick: () => {
                const liveVIdx = Math.min(ui.selectedVariant.get(item.id) ?? 0, Math.max(0, variants.length - 1));
                const liveVar = variants[liveVIdx] || null;
                const liveFmt = ui.selectedFormat.get(item.id) || defaultFmt;
                const rawLiveA = ui.selectedAudio.has(item.id)
                  ? ui.selectedAudio.get(item.id)
                  : resolveDefaultAudioIndex(audioTracks, liveVar);
                const liveAudio = audioTracks[Math.min(Math.max(0, rawLiveA), Math.max(0, audioTracks.length - 1))] || null;
                const liveTrim = ui.trimValues.get(item.id) || { start: "", end: "" };
                copyText(
                  buildFfmpegCommand(item, {
                    variantUrl: liveVar?.url,
                    audioUrl: liveAudio?.url,
                    format: liveFmt,
                    trimStart: liveTrim.start,
                    trimEnd: liveTrim.end,
                  }),
                  "Copied ffmpeg command"
                );
              },
            },
            [icon("terminal", 12), "Copy ffmpeg"]
          ),
          h(
            "button",
            {
              class: "btn-ghost",
              onClick: () => {
                const liveVIdx = Math.min(ui.selectedVariant.get(item.id) ?? 0, Math.max(0, variants.length - 1));
                const liveVar = variants[liveVIdx] || null;
                const liveFmt = ui.selectedFormat.get(item.id) || defaultFmt;
                const liveTrim = ui.trimValues.get(item.id) || { start: "", end: "" };
                copyText(
                  buildYtDlpCommand(item, {
                    variantUrl: liveVar?.url,
                    format: liveFmt,
                    trimStart: liveTrim.start,
                    trimEnd: liveTrim.end,
                  }),
                  "Copied yt-dlp command"
                );
              },
            },
            [icon("terminal", 12), "Copy yt-dlp"]
          ),
          h(
            "button",
            {
              class: "btn-ghost",
              onClick: () => copyText(buildCurlCommand(item, { variantUrl: activeVar?.url }), "Copied curl command"),
            },
            [icon("copy", 12), "Copy curl"]
          ),
        ]),
        subTracks.length > 0
          ? h("div", {}, [
              h("div", { class: "inspector-label", text: "Subtitles" }),
              h(
                "div",
                { class: "inspector-actions" },
                subTracks.map((sub) =>
                  h(
                    "button",
                    {
                      class: "btn-ghost",
                      onClick: async () => {
                        await sendMsg(MSG.START_DOWNLOAD, {
                          item,
                          subtitleTrack: sub,
                          subtitleOnly: true,
                          convertSubtitleToSrt: true,
                        });
                        showToast(`Downloading ${sub.name || sub.language} SRT`);
                      },
                    },
                    [icon("subtitles", 12), `${sub.name || sub.language || "Sub"} (.srt)`]
                  )
                )
              ),
            ])
          : null,
        variants.length > 1
          ? h("div", {}, [
              h("div", { class: "inspector-label", text: `Available qualities (${variants.length})` }),
              h(
                "div",
                { class: "variant-table" },
                variants.slice(0, 8).map((v) =>
                  h("div", { class: "variant-row" }, [
                    h("span", { text: `${v.resolution}${v.width ? ` (${v.width}×${v.height})` : ""}` }),
                    h("span", { class: "tabular", text: [v.codecLabel, formatBitrate(v.bandwidth)].filter(Boolean).join(" · ") }),
                  ])
                )
              ),
            ])
          : null,
      ])
    : null;

  const isInViewSpotlight = Boolean(item.domActive && item.id === ui.state.activeViewportItemId);
  return h("article", { class: `media-strip ${item.isDrm ? "is-drm" : ""} ${isInViewSpotlight ? "is-in-view" : ""}`, "data-item-id": item.id }, [
    h("div", { class: "media-top" }, [
      ui.batchMode && !item.isDrm
        ? h("input", {
            type: "checkbox",
            class: "select-box",
            checked: ui.batchSelected.has(item.id),
            "aria-label": `Select ${item.title}`,
            onChange: (e) => {
              if (e.target.checked) ui.batchSelected.add(item.id);
              else ui.batchSelected.delete(item.id);
              render();
            },
          })
        : null,
      h(
        "div",
        {
          class: `thumb-wrap ${canInlinePreview ? "is-clickable" : ""} ${isThumbLoading ? "is-loading" : ""}`,
          "data-thumb-id": canAutoplayThumb(item, ui.state.settings) ? item.id : undefined,
          title: canInlinePreview ? "Click to preview clip" : undefined,
          onClick: canInlinePreview ? () => toggleInlinePreview(item, activeVar, isHlsStream) : undefined,
          onMouseenter: canAutoplayThumb(item, ui.state.settings) ? () => thumbPlayers.setHovered(item.id) : undefined,
          onMouseleave: canAutoplayThumb(item, ui.state.settings) ? () => thumbPlayers.setHovered(null) : undefined,
        },
        [
          thumbContent,
          canAutoplayThumb(item, ui.state.settings)
            ? h("div", { class: "thumb-progress" }, [h("span", { class: "thumb-progress-fill" })])
            : null,
          playHint,
          durOverlay,
        ]
      ),
      h("div", { class: "media-meta" }, [
        h("h3", { class: "media-title", text: item.title || "Untitled media" }),
        h("div", { class: "badge-row" }, badges),
      ]),
    ]),
    item.isDrm
      ? h("div", {
          class: "drm-note",
          text: `Protected with ${item.drmSchemes?.join(", ") || "DRM"}. StreamForge detects DRM streams and never bypasses copy protection.`,
        })
      : null,
    h("div", { class: "media-controls" }, controls),
    trimRow,
    previewDeck,
    inspector,
  ]);
}

function renderNowViewingSpotlight(items) {
  if (ui.scope !== "tab" || ui.search || ui.filter !== "all") return null;
  const playableCount = items.filter((i) => !i.isRawSegment && !i.isDrm && i.kind !== "subtitle").length;
  if (playableCount < 2) return null;
  const activeId = ui.state.activeViewportItemId;
  if (!activeId) return null;
  const activeItem = items.find((i) => i.id === activeId);
  if (!activeItem) return null;

  return h("div", { id: "sf-now-viewing", class: "now-viewing-strip" }, [
    h("span", { class: "nv-thumb" }, [
      activeItem.poster ? h("img", { src: activeItem.poster, alt: "" }) : icon("film", 12),
    ]),
    h("span", { class: `nv-dot ${activeItem.domPlaying ? "is-playing" : ""}` }),
    h("div", { class: "nv-meta" }, [
      h("span", { class: "nv-label", text: activeItem.domPlaying ? "PLAYING" : "IN VIEW" }),
      h("span", { class: "nv-title", text: activeItem.title || "Current video" }),
    ]),
    activeItem.resolution ? h("span", { class: "badge is-res", text: activeItem.resolution }) : null,
    h(
      "button",
      {
        class: "btn-ghost nv-btn",
        title: "Scroll to this video in the list",
        onClick: () => {
          const card = document.querySelector(`[data-item-id="${CSS.escape(activeItem.id)}"]`);
          if (card) {
            ui.autoScrolling = true;
            card.scrollIntoView({ behavior: "smooth", block: "nearest" });
            setTimeout(() => (ui.autoScrolling = false), 450);
          }
        },
      },
      [icon("chevronDown", 11), "Jump"]
    ),
    !activeItem.isDrm
      ? h(
          "button",
          {
            class: "btn-primary nv-btn",
            onClick: async () => {
              const res = activeItem.suggestedAudioId
                ? await sendMsg(MSG.PAIR_MERGE_TRACKS, {
                    videoItemId: activeItem.id,
                    audioItemId: activeItem.suggestedAudioId,
                  })
                : await sendMsg(MSG.START_DOWNLOAD, {
                    item: activeItem,
                    format: activeItem.kind === "audio" || activeItem.isAudioOnly ? "m4a" : "mp4",
                  });
              showToast(res.ok ? "Added to download queue" : res.error || "Download failed");
              if (res.ok) await refreshState();
            },
          },
          [icon("download", 11), "Save"]
        )
      : null,
  ]);
}

function renderTransferThumb(entry, prefix) {
  const thumbItem = buildTransferThumbItem(entry, prefix);
  const canPlay = Boolean(thumbItem && canAutoplayThumb(thumbItem, ui.state.settings));
  const fmt = String(entry.format || "").toLowerCase();
  const iconName =
    entry.kind === "audio" || entry.isAudioOnly || ["mp3", "m4a", "flac", "wav", "opus", "aac", "ogg"].includes(fmt)
      ? "music"
      : entry.kind === "subtitle" || ["srt", "vtt", "ass", "ssa", "txt"].includes(fmt)
        ? "subtitles"
        : ["jpg", "jpeg", "png", "webp", "avif", "gif"].includes(fmt)
          ? "image"
          : "film";
  const isRec = entry.status === "recording";
  return h(
    "div",
    {
      class: "job-thumb",
      "data-thumb-id": canPlay ? thumbItem.id : undefined,
      onMouseenter: canPlay ? () => thumbPlayers.setHovered(thumbItem.id) : undefined,
      onMouseleave: canPlay ? () => thumbPlayers.setHovered(null) : undefined,
    },
    [
      entry.poster ? h("img", { src: entry.poster, alt: "", loading: "lazy" }) : icon(iconName, 16),
      canPlay ? h("div", { class: "thumb-progress" }, [h("span", { class: "thumb-progress-fill" })]) : null,
      isRec
        ? h("span", { class: "thumb-duration is-live", text: "LIVE" })
        : entry.duration > 0
          ? h("span", { class: "thumb-duration", text: formatDuration(entry.duration) })
          : null,
    ]
  );
}

function syncFollowAndThumbnails(main, scoped) {
  if (ui.view === "media") {
    const activeId = ui.state.activeViewportItemId || null;
    thumbPlayers.syncMounted(main, scoped, ui.state.settings, ui.previewOpenIds, activeId);
    if (
      !isPopup &&
      ui.state.settings?.followPageScroll !== false &&
      !ui.panelHovered &&
      Date.now() >= ui.manualScrollUntil &&
      !ui.search &&
      ui.filter === "all" &&
      activeId &&
      activeId !== ui.lastFollowedId
    ) {
      const card = main.querySelector(`[data-item-id="${CSS.escape(activeId)}"]`);
      if (card) {
        ui.lastFollowedId = activeId;
        ui.autoScrolling = true;
        card.scrollIntoView({ behavior: "smooth", block: "nearest" });
        setTimeout(() => (ui.autoScrolling = false), 450);
      }
    }
  } else if (ui.view === "queue") {
    const queueThumbItems = (ui.state.downloads || []).map((j) => buildTransferThumbItem(j, "job")).filter(Boolean);
    thumbPlayers.syncMounted(main, queueThumbItems, ui.state.settings);
  } else if (ui.view === "history") {
    const histThumbItems = (ui.state.history || []).map((e) => buildTransferThumbItem(e, "hist")).filter(Boolean);
    thumbPlayers.syncMounted(main, histThumbItems, ui.state.settings);
  } else {
    thumbPlayers.pauseAll();
  }
}

function renderMediaView() {
  const items = getScopedMedia();
  if (!items.length) {
    if (ui.state.restrictedReason) {
      return [h("div", { class: "empty-state" }, [
        h("div", { class: "empty-icon" }, [icon("lock", 20)]),
        h("p", { class: "empty-title", text: "Restricted page" }),
        h("p", { class: "empty-desc", text: ui.state.restrictedReason }),
      ])];
    }
    if (ui.state.needsPageReload) {
      return [h("div", { class: "empty-state" }, [
        h("div", { class: "empty-icon" }, [icon("refresh", 20)]),
        h("p", { class: "empty-title", text: "Reload this tab once to detect videos" }),
        h("p", {
          class: "empty-desc",
          text: "This tab was open before StreamForge started. Reload it once to detect videos on this page.",
        }),
        h("div", { class: "inspector-actions", style: "justify-content:center;" }, [
          h(
            "button",
            {
              class: "btn-primary",
              onClick: async () => {
                await sendMsg(MSG.RELOAD_TAB);
                showToast("Reloading tab…");
                setTimeout(() => refreshState(), 1400);
              },
            },
            [icon("refresh", 13), "Reload tab"]
          ),
          h(
            "button",
            {
              class: "btn-ghost",
              onClick: async () => {
                const res = await sendMsg(MSG.RESCAN_TAB);
                await refreshState();
                showToast(res?.needsPageReload ? "Reload this tab once to attach StreamForge" : "Rescanned page");
              },
            },
            [icon("search", 13), "Scan this page"]
          ),
        ]),
      ])];
    }
    return [h("div", { class: "empty-state" }, [
      h("div", { class: "empty-icon" }, [icon("film", 20)]),
      h("p", { class: "empty-title", text: "No media detected yet" }),
      h("p", {
        class: "empty-desc",
        text: "Play a video or audio clip on this tab to detect it here.",
      }),
      h(
        "button",
        {
          class: "btn-ghost",
          onClick: async () => {
            const res = await sendMsg(MSG.RESCAN_TAB);
            await refreshState();
            if (res?.needsPageReload) showToast("Reload this tab once to attach StreamForge");
          },
        },
        [icon("refresh", 13), "Scan this page"]
      ),
    ])];
  }
  requestMissingThumbnails(items);
  const spotlight = renderNowViewingSpotlight(items);
  const cards = items.map((item) => renderMediaStrip(item));
  return spotlight ? [spotlight, ...cards] : cards;
}

function renderQueueView() {
  const jobs = ui.state.downloads || [];
  if (!jobs.length) {
    return [h("div", { class: "empty-state" }, [
      h("div", { class: "empty-icon" }, [icon("download", 20)]),
      h("p", { class: "empty-title", text: "Download queue is empty" }),
      h("p", {
        class: "empty-desc",
        text: "Pick a stream in Media or select images in Gallery to start downloading.",
      }),
    ])];
  }

  const header = h("div", { class: "gallery-toolbar" }, [
    h("span", { class: "inspector-label", text: `${jobs.length} transfer${jobs.length === 1 ? "" : "s"}` }),
    h(
      "button",
      {
        class: "btn-ghost",
        onClick: async () => {
          await sendMsg(MSG.CLEAR_FINISHED_DOWNLOADS);
          await refreshState();
        },
      },
      [icon("trash", 12), "Clear finished"]
    ),
  ]);

  const cards = jobs.map((job) => {
    const isLive = job.status === "recording";
    const isDone = job.status === "completed";
    const isErr = job.status === "error";
    const isPaused = job.status === "paused";
    const fillClass = isLive ? "is-live" : isDone ? "is-done" : isErr ? "is-error" : "";

    const statLeft = isLive
      ? `REC · ${formatDuration(job.elapsedSeconds)} · ${formatBytes(job.downloadedBytes)}`
      : isDone
        ? `Saved · ${formatBytes(job.totalBytes || job.downloadedBytes)}`
        : job.status === "transcoding"
          ? "Converting..."
          : job.status === "muxing"
            ? "Building MP4..."
            : job.status === "saving"
              ? "Saving to disk..."
              : job.status === "cancelled"
                ? "Cancelled"
                : `${job.percent || 0}%${job.segmentsTotal ? ` (${job.segmentsDone}/${job.segmentsTotal})` : ""}`;

    const statRight = isLive || isDone || isErr
      ? job.engine === "companion" ? "Desktop" : "Local"
      : [job.speedBps > 0 ? `${formatBytes(job.speedBps)}/s` : "", formatEta(job.etaSeconds)].filter(Boolean).join(" · ");

    const actions = [];
    if (isLive) {
      actions.push(
        h(
          "button",
          {
            class: "btn-primary is-record",
            onClick: () => sendMsg(MSG.STOP_LIVE_RECORDING, { jobId: job.id }),
          },
          [icon("stop", 12), "Stop & save"]
        )
      );
    } else if (job.status === "fetching") {
      actions.push(
        h(
          "button",
          {
            class: "btn-ghost",
            onClick: () => sendMsg(MSG.PAUSE_DOWNLOAD, { jobId: job.id }),
          },
          [icon("pause", 12), "Pause"]
        )
      );
    } else if (isPaused) {
      actions.push(
        h(
          "button",
          {
            class: "btn-ghost",
            onClick: () => sendMsg(MSG.RESUME_DOWNLOAD, { jobId: job.id }),
          },
          [icon("play", 12), "Resume"]
        )
      );
    }

    if (!isDone && !isErr && job.status !== "cancelled") {
      actions.push(
        h(
          "button",
          {
            class: "btn-icon-sq",
            title: "Cancel transfer",
            "aria-label": "Cancel transfer",
            onClick: () => sendMsg(MSG.CANCEL_DOWNLOAD, { jobId: job.id }),
          },
          [icon("x", 13)]
        )
      );
    }

    if (isDone) {
      actions.push(
        h(
          "button",
          {
            class: "btn-ghost",
            onClick: () => sendMsg(MSG.OPEN_DOWNLOAD_FOLDER, { entry: job }),
          },
          [icon("folder", 12), "Show in folder"]
        )
      );
    } else if (isErr || job.status === "cancelled") {
      actions.push(
        h(
          "button",
          {
            class: "btn-ghost",
            onClick: async () => {
              const res = await sendMsg(MSG.RETRY_DOWNLOAD, { jobId: job.id });
              showToast(res.ok ? "Retrying download" : res.error || "Retry failed");
              await refreshState();
            },
          },
          [icon("refresh", 12), "Retry"]
        )
      );
    }

    return h("div", { class: "job-card" }, [
      h("div", { class: "job-top" }, [
        renderTransferThumb(job, "job"),
        h("div", { class: "job-meta" }, [
          h("div", { class: "job-head" }, [
            h("span", {
              class: "job-title",
              title: job.filename || job.title || "",
              text: stripFolderPrefix(job.filename || job.title),
            }),
            h("span", {
              class: "badge",
              text: (job.format || "MP4").toUpperCase(),
            }),
          ]),
          job.resolution ? h("div", { class: "badge-row" }, [h("span", { class: "badge is-res", text: job.resolution })]) : null,
        ]),
      ]),
      job.speedHistory?.length ? renderSparklineSvg(job.speedHistory) : null,
      job.chunkStates?.length ? renderHeatmap(job.chunkStates) : null,
      h("div", { class: "progress-track" }, [
        h("div", { class: `progress-fill ${fillClass}`, style: isLive ? "" : `width:${job.percent || 0}%` }),
      ]),
      h("div", { class: "job-stats" }, [h("span", { text: statLeft }), h("span", { text: statRight })]),
      isErr && job.error
        ? (() => {
            const friendly = formatFriendlyJobError(job.error);
            const showDetails = job.error !== friendly || job.error.length > 90;
            return h("div", { class: "job-error" }, [
              h("div", { text: friendly }),
              showDetails
                ? h("details", { class: "job-error-details" }, [
                    h("summary", { text: "Details" }),
                    h("code", { class: "job-error-raw", text: job.error }),
                  ])
                : null,
            ]);
          })()
        : null,
      actions.length ? h("div", { class: "job-actions" }, actions) : null,
    ]);
  });

  return [header, ...cards];
}

function renderGalleryView() {
  const minOptions = [100, 200, 400, 800, 1200];
  const extOptions = ["all", "png", "jpg", "webp", "avif"];
  const q = ui.gallerySearch.trim().toLowerCase();
  const visibleGallery = ui.galleryItems
    .filter((img) => {
      if (ui.galleryExt !== "all") {
        const e = (img.ext || "").toLowerCase();
        if (ui.galleryExt === "jpg" ? !(e === "jpg" || e === "jpeg") : e !== ui.galleryExt) return false;
      }
      if (q && !`${img.alt || ""} ${img.url || ""}`.toLowerCase().includes(q)) return false;
      return true;
    })
    .sort((a, b) => {
      if (ui.gallerySort === "smallest") return a.width * a.height - b.width * b.height;
      if (ui.gallerySort === "name") return (a.alt || a.url).localeCompare(b.alt || b.url);
      return b.width * b.height - a.width * a.height;
    });

  const searchBox = h("div", { class: "search-row", style: "width:100%;margin-top:4px;" }, [
    h("div", { class: "search-wrap" }, [
      icon("search", 13),
      h("input", {
        type: "search",
        id: "sf-gallery-search",
        class: "search-input",
        placeholder: "Search image name or URL",
        value: ui.gallerySearch,
        onInput: (e) => {
          ui.gallerySearch = e.target.value;
          renderContentOnly();
        },
      }),
    ]),
    h(
      "select",
      {
        class: "select-compact",
        "aria-label": "Sort gallery",
        onChange: (e) => {
          ui.gallerySort = e.target.value;
          renderContentOnly();
        },
      },
      [
        h("option", { value: "largest", selected: ui.gallerySort === "largest", text: "Largest" }),
        h("option", { value: "smallest", selected: ui.gallerySort === "smallest", text: "Smallest" }),
        h("option", { value: "name", selected: ui.gallerySort === "name", text: "Name" }),
      ]
    ),
  ]);

  const toolbar = h("div", { class: "gallery-toolbar" }, [
    h("div", { class: "inspector-actions" }, [
      h(
        "select",
        {
          class: "select-compact",
          "aria-label": "Minimum image dimension",
          onChange: (e) => {
            ui.galleryMinPx = Number(e.target.value);
            scanGallery();
          },
        },
        minOptions.map((px) =>
          h("option", { value: String(px), selected: px === ui.galleryMinPx, text: `≥ ${px}px` })
        )
      ),
      h(
        "select",
        {
          class: "select-compact",
          "aria-label": "Image format filter",
          onChange: (e) => {
            ui.galleryExt = e.target.value;
            renderContentOnly();
          },
        },
        extOptions.map((ext) =>
          h("option", { value: ext, selected: ext === ui.galleryExt, text: ext === "all" ? "All types" : ext.toUpperCase() })
        )
      ),
      h(
        "button",
        { class: "btn-ghost", onClick: scanGallery },
        [icon("refresh", 12), "Scan"]
      ),
      visibleGallery.length
        ? h("button", {
            class: "btn-ghost",
            text: ui.gallerySelected.size === visibleGallery.length ? "Clear" : "Select all",
            onClick: () => {
              if (ui.gallerySelected.size === visibleGallery.length) {
                ui.gallerySelected.clear();
              } else {
                visibleGallery.forEach((it) => ui.gallerySelected.add(it.url));
              }
              renderContentOnly();
            },
          })
        : null,
      visibleGallery.length
        ? h(
            "button",
            {
              class: "btn-ghost",
              title: "Copy all matching image URLs",
              onClick: () => {
                const chosen = ui.gallerySelected.size
                  ? visibleGallery.filter((it) => ui.gallerySelected.has(it.url))
                  : visibleGallery;
                copyText(chosen.map((it) => it.url).join("\n"), `Copied ${chosen.length} URLs`);
              },
            },
            [icon("copy", 12), "Copy URLs"]
          )
        : null,
    ]),
    ui.gallerySelected.size > 0
      ? h(
          "button",
          {
            class: "btn-primary",
            onClick: async () => {
              const chosen = ui.galleryItems.filter((it) => ui.gallerySelected.has(it.url));
              const res = await sendMsg(MSG.BATCH_DOWNLOAD_GALLERY, { items: chosen });
              showToast(`Queued ${res.queued || chosen.length} images`);
            },
          },
          [icon("download", 13), `Download (${ui.gallerySelected.size})`]
        )
      : null,
  ]);

  if (!visibleGallery.length) {
    return [
      toolbar,
      searchBox,
      h("div", { class: "empty-state" }, [
        h("div", { class: "empty-icon" }, [icon("image", 20)]),
        h("p", { class: "empty-title", text: ui.galleryScanned ? "No matching images found" : "Scan page gallery" }),
        h("p", {
          class: "empty-desc",
          text: "Lower the pixel threshold or click Scan to collect high-resolution images from this page.",
        }),
      ]),
    ];
  }

  const grid = h(
    "div",
    { class: "gallery-grid" },
    visibleGallery.map((img) => {
      const selected = ui.gallerySelected.has(img.url);
      return h(
        "div",
        {
          class: `gallery-tile ${selected ? "is-selected" : ""}`,
          title: `${img.alt || img.url} (${img.width}×${img.height})`,
          onClick: () => {
            if (ui.gallerySelected.has(img.url)) ui.gallerySelected.delete(img.url);
            else ui.gallerySelected.add(img.url);
            renderContentOnly();
          },
        },
        [
          h("img", { src: img.url, alt: img.alt || "", loading: "lazy" }),
          h("span", { class: "gallery-check" }, [selected ? icon("check", 11) : null]),
          img.width && img.height
            ? h("span", { class: "gallery-dim", text: `${img.width}×${img.height}` })
            : null,
        ]
      );
    })
  );

  return [toolbar, searchBox, grid];
}

function renderHistoryView() {
  const history = ui.state.history || [];
  if (!history.length) {
    return [h("div", { class: "empty-state" }, [
      h("div", { class: "empty-icon" }, [icon("folder", 20)]),
      h("p", { class: "empty-title", text: "No completed downloads yet" }),
      h("p", {
        class: "empty-desc",
        text: "Finished videos, audio tracks, and subtitles appear here for quick folder access or re-download.",
      }),
    ])];
  }

  const toolbar = h("div", { class: "gallery-toolbar" }, [
    h("span", { class: "inspector-label", text: `${history.length} saved` }),
    h(
      "button",
      {
        class: "btn-ghost",
        onClick: async () => {
          await sendMsg(MSG.CLEAR_HISTORY);
          await refreshState();
        },
      },
      [icon("trash", 12), "Clear history"]
    ),
  ]);

  const rows = history.map((entry) =>
    h("div", { class: "job-card" }, [
      h("div", { class: "job-top" }, [
        renderTransferThumb(entry, "hist"),
        h("div", { class: "job-meta" }, [
          h("div", { class: "job-head" }, [
            h("span", {
              class: "job-title",
              title: entry.filename || entry.title || "",
              text: stripFolderPrefix(entry.filename || entry.title),
            }),
            h("span", { class: "badge", text: (entry.format || "MP4").toUpperCase() }),
          ]),
          h("div", { class: "job-stats" }, [
            h("span", { text: [entry.resolution, formatBytes(entry.sizeBytes)].filter(Boolean).join(" · ") || "Saved" }),
            h("span", { text: formatTimeAgo(entry.completedAt) }),
          ]),
        ]),
      ]),
      h("div", { class: "job-actions" }, [
        entry.url
          ? h(
              "button",
              {
                class: "btn-ghost",
                onClick: async () => {
                  const res = await sendMsg(MSG.START_DOWNLOAD, {
                    item: {
                      id: "",
                      title: entry.title,
                      url: entry.url,
                      pageUrl: entry.pageUrl,
                      kind: entry.kind || "video",
                      ext: entry.format || "mp4",
                      headers: entry.headers || {},
                      poster: entry.poster || "",
                      previewUrl: entry.previewUrl || "",
                      previewKind: entry.previewKind || "",
                      duration: Number(entry.duration) || 0,
                      isAudioOnly: Boolean(entry.isAudioOnly),
                    },
                    format: entry.format || "mp4",
                  });
                  showToast(res.ok ? "Re-queued download" : res.error || "Failed");
                  ui.view = "queue";
                  await refreshState();
                },
              },
              [icon("refresh", 12), "Again"]
            )
          : null,
        h(
          "button",
          {
            class: "btn-ghost",
            onClick: () => copyText(entry.url, "Copied URL"),
          },
          [icon("copy", 12), "Copy URL"]
        ),
        h(
          "button",
          {
            class: "btn-ghost",
            onClick: () => sendMsg(MSG.OPEN_DOWNLOAD_FOLDER, { entry }),
          },
          [icon("folder", 12), "Folder"]
        ),
      ]),
    ])
  );

  return [toolbar, ...rows];
}

function renderTransferBar() {
  const active = (ui.state.downloads || []).find((j) =>
    ["recording", "fetching", "muxing", "saving", "queued"].includes(j.status)
  );
  if (!active) return null;

  const isLive = active.status === "recording";
  const stat = isLive
    ? `REC ${formatDuration(active.elapsedSeconds)}`
    : `${active.percent || 0}%${active.speedBps > 0 ? ` · ${formatBytes(active.speedBps)}/s` : ""}`;

  return h("footer", { class: "transfer-bar" }, [
    h("div", { class: "transfer-info" }, [
      h("div", { class: "transfer-line" }, [
        h("span", { class: "transfer-name", text: active.filename || active.title }),
        h("span", { class: "transfer-stat", text: stat }),
      ]),
      h("div", { class: "progress-track" }, [
        h("div", {
          class: `progress-fill ${isLive ? "is-live" : ""}`,
          style: isLive ? "" : `width:${active.percent || 0}%`,
        }),
      ]),
    ]),
    isLive
      ? h(
          "button",
          {
            class: "btn-primary is-record",
            onClick: () => sendMsg(MSG.STOP_LIVE_RECORDING, { jobId: active.id }),
          },
          [icon("stop", 12), "Stop"]
        )
      : h(
          "button",
          {
            class: "btn-icon-sq",
            title: "Cancel transfer",
            "aria-label": "Cancel transfer",
            onClick: () => sendMsg(MSG.CANCEL_DOWNLOAD, { jobId: active.id }),
          },
          [icon("x", 13)]
        ),
  ]);
}

function renderToast() {
  let el = document.getElementById("sf-toast");
  if (!ui.toastText) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = h("div", { id: "sf-toast", class: "toast", role: "status" });
    document.body.appendChild(el);
  }
  el.textContent = ui.toastText;
}

function renderContentOnly() {
  const main = document.getElementById("sf-main-content");
  if (!main) return render();
  const galFocused = document.activeElement?.id === "sf-gallery-search";
  const galSel = galFocused ? document.activeElement.selectionStart : 0;
  const scrollTop = main.scrollTop;
  stashPreviewVideos(main);
  main.replaceChildren();
  let nodes = [];
  if (ui.view === "media") nodes = renderMediaView();
  else if (ui.view === "queue") nodes = renderQueueView();
  else if (ui.view === "gallery") nodes = renderGalleryView();
  else if (ui.view === "history") nodes = renderHistoryView();
  for (const n of Array.isArray(nodes) ? nodes : [nodes]) {
    if (n) main.appendChild(n);
  }
  releaseDetachedPreviewVideos();
  main.scrollTop = scrollTop;
  if (galFocused) {
    const inp = document.getElementById("sf-gallery-search");
    if (inp) {
      inp.focus();
      try { inp.setSelectionRange(galSel, galSel); } catch { /* ignore */ }
    }
  }
  syncFollowAndThumbnails(main, getScopedMedia());
}

function renderCompanionModal() {
  if (!ui.companionModalReason) return null;
  const cmd = `powershell -ExecutionPolicy Bypass -File companion\\install-windows.ps1 -ExtensionId ${chrome.runtime?.id || "acaaefdffmhdgdkaplelmbfdadaoahnk"}`;
  return h("div", { class: "sf-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) { ui.companionModalReason = ""; render(); } } }, [
    h("div", { class: "sf-modal", role: "dialog", "aria-modal": "true" }, [
      h("div", { class: "sf-modal-head" }, [
        h("h3", { text: "Desktop FFmpeg companion (optional)" }),
        h("button", { class: "btn-icon-sq", "aria-label": "Close", onClick: () => { ui.companionModalReason = ""; render(); } }, [icon("x", 13)]),
      ]),
      h("p", { class: "sf-modal-body", text: ui.companionModalReason }),
      h("p", { class: "sf-modal-note", text: "Chrome's built-in FFmpeg already handles MP4, MKV, WebM, GIF, MP3, FLAC, trimming, and volume normalization without extra software. Download the companion folder from github.com/eric-rolph/streamforge, then run:" }),
      h("div", { class: "url-box", text: cmd }),
      h("div", { class: "sf-modal-actions" }, [
        h("button", { class: "btn-ghost", onClick: () => copyText(cmd, "Copied install command") }, [icon("copy", 12), "Copy command"]),
        h("button", {
          class: "btn-ghost",
          onClick: async () => {
            if (chrome.permissions?.request) {
              await chrome.permissions.request({ permissions: ["nativeMessaging"] }).catch(() => {});
            }
            const res = await sendMsg(MSG.CHECK_COMPANION);
            if (res.companion) ui.state.companion = res.companion;
            showToast(res.companion?.available ? "Companion connected!" : "Companion not found yet");
            if (res.companion?.available) ui.companionModalReason = "";
            render();
          },
        }, [icon("refresh", 12), "Grant & re-check"]),
        h("button", { class: "btn-primary", text: "Close", onClick: () => { ui.companionModalReason = ""; render(); } }),
      ]),
    ]),
  ]);
}

function render() {
  const searchFocused = document.activeElement?.id === "sf-search-input";
  const selStart = searchFocused ? document.activeElement.selectionStart : 0;
  const prevScrollTop = ui.view === ui.prevView ? document.getElementById("sf-main-content")?.scrollTop || 0 : 0;
  ui.prevView = ui.view;

  stashPreviewVideos(appEl);
  appEl.replaceChildren();
  appEl.appendChild(renderTopbar());
  appEl.appendChild(renderNavTabs());
  if (ui.view === "media") {
    appEl.appendChild(renderFilterBar());
    for (const bar of renderIngestAndBatchBars()) appEl.appendChild(bar);
  }

  const main = h("main", { id: "sf-main-content", class: "content" });
  main.addEventListener(
    "scroll",
    () => {
      if (!ui.autoScrolling) ui.manualScrollUntil = Date.now() + 4000;
    },
    { passive: true }
  );
  let nodes = [];
  if (ui.view === "media") nodes = renderMediaView();
  else if (ui.view === "queue") nodes = renderQueueView();
  else if (ui.view === "gallery") nodes = renderGalleryView();
  else if (ui.view === "history") nodes = renderHistoryView();
  for (const n of Array.isArray(nodes) ? nodes : [nodes]) {
    if (n) main.appendChild(n);
  }
  releaseDetachedPreviewVideos();
  appEl.appendChild(main);
  if (prevScrollTop > 0) main.scrollTop = prevScrollTop;

  const bar = renderTransferBar();
  if (bar) appEl.appendChild(bar);
  const modal = renderCompanionModal();
  if (modal) appEl.appendChild(modal);

  if (searchFocused) {
    const inp = document.getElementById("sf-search-input");
    if (inp) {
      inp.focus();
      try {
        inp.setSelectionRange(selStart, selStart);
      } catch {
        // ignore
      }
    }
  }
  syncFollowAndThumbnails(main, getScopedMedia());
  renderToast();
}

appEl.addEventListener("mouseenter", () => {
  ui.panelHovered = true;
});
appEl.addEventListener("mouseleave", () => {
  ui.panelHovered = false;
});

chrome.runtime.onMessage?.addListener((msg) => {
  if (msg?.type === MSG.STATE_UPDATED) {
    refreshState();
  }
});

window.addEventListener("unload", () => {
  thumbPlayers.destroy();
  for (const blobUrl of ui.hlsPreviewUrls.values()) {
    chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_RELEASE_BLOB, blobUrl }).catch(() => {});
  }
});

(async () => {
  await refreshState();
  const rec = await sendMsg(MSG.GET_PAGE_RECORDER_STATE);
  if (rec.ok) {
    ui.pageRecording = Boolean(rec.recording);
    render();
  }
})();
