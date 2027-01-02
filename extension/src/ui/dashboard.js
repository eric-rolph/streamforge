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

/**
 * StreamForge v2.0 Full-Tab 3-Column Broadcast Studio Dashboard.
 * Left: Multi-tab Media Library + URL/cURL Ingest + Batch Select + MSE Capture
 * Center: Live Preview Monitor + Visual IN/OUT Trimmer + Frame Grabber + Export Deck + CLI
 * Right: Active Transfer Deck with Live SVG Speed Sparkline, Segment Heatmap & History
 */

const root = document.getElementById("dashboard-root");
const thumbPlayers = new ThumbPlayerManager({ maxConcurrent: 2, sendMsg });
const transferThumbPlayers = new ThumbPlayerManager({ maxConcurrent: 2, sendMsg });

const ui = {
  scope: "all",
  filter: "all",
  search: "",
  selectedId: null,
  batchSelected: new Set(),
  ingestText: "",
  trimIn: 0,
  trimOut: 0,
  variantIdx: 0,
  audioIdx: 0,
  format: "mp4",
  preciseTrim: false,
  normalizeAudio: false,
  cliShell: "posix", // "posix" | "powershell"
  historySearch: "",
  companionModalReason: "",
  toastText: "",
  toastTimer: null,
  rightTab: "queue", // "queue" | "history"
  pairOpen: false,
  pairVideoId: "",
  pairAudioId: "",
  hlsPreviewUrls: new Map(), // itemId -> blobUrl
  hlsPreviewLoading: false,
  thumbRequestedIds: new Set(),
  thumbLoadingIds: new Set(),
  subtitlePreviewText: "",
  subtitlePreviewId: "",
  state: {
    activeTabId: null,
    tabItems: [],
    allItems: [],
    downloads: [],
    history: [],
    mseCapture: { armed: false, videoBytes: 0, audioBytes: 0, chunks: 0 },
    settings: { theme: "dark" },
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
    else if (k === "checked") el.checked = Boolean(v);
    else if (k === "selected") el.selected = Boolean(v);
    else if (k === "disabled") el.disabled = Boolean(v);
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
        if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
        else resolve(res || { ok: false });
      });
    } catch (err) {
      resolve({ ok: false, error: err?.message || String(err) });
    }
  });
}

function showToast(text) {
  ui.toastText = text;
  let el = document.getElementById("sf-toast");
  if (!el) {
    el = h("div", { id: "sf-toast", class: "toast", role: "status" });
    document.body.appendChild(el);
  }
  el.textContent = text;
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => {
    el?.remove();
    ui.toastText = "";
  }, 2200);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    showToast("Copy blocked by browser");
  }
}

function applyTheme(pref) {
  let theme = pref || "dark";
  if (theme === "system") {
    theme = window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  document.documentElement.setAttribute("data-theme", theme);
}

function renderSparklineSvg(speedHistory = []) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 240 28");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("class", "sparkline-svg");

  const pts = speedHistory.length >= 2 ? speedHistory : [0, ...speedHistory, 0];
  const maxVal = Math.max(1, ...pts);
  const stepX = 240 / Math.max(1, pts.length - 1);

  const coords = pts.map((v, i) => {
    const x = i * stepX;
    const y = 26 - (v / maxVal) * 22;
    return [x.toFixed(1), y.toFixed(1)];
  });

  const lineD = coords.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x},${y}`).join(" ");
  const areaD = `${lineD} L240,28 L0,28 Z`;

  const area = document.createElementNS(ns, "path");
  area.setAttribute("d", areaD);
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
  const bar = h(
    "div",
    { class: "heatmap-bar", title: "Per-segment transfer map (green=done, amber=active, red=error)" },
    chunkStates.map((st) =>
      h("span", {
        class: `heatmap-cell ${st === 2 ? "is-done" : st === 1 ? "is-active" : st === 3 ? "is-error" : ""}`,
      })
    )
  );
  return bar;
}

function getFilteredItems() {
  const source = ui.scope === "all" ? ui.state.allItems || [] : ui.state.tabItems || [];
  const q = ui.search.trim().toLowerCase();
  return source.filter((it) => {
    if (it.isRawSegment && !ui.state.settings?.showRawSegments) return false;
    if (ui.filter === "video" && (!["video", "hls-master", "hls-media", "dash-mpd"].includes(it.kind) || it.isAudioOnly)) return false;
    if (ui.filter === "streams" && !["hls-master", "hls-media", "dash-mpd"].includes(it.kind)) return false;
    if (ui.filter === "audio" && it.kind !== "audio" && !it.isAudioOnly) return false;
    if (ui.filter === "subtitles" && it.kind !== "subtitle") return false;
    if (q && !`${it.title || ""} ${it.url || ""} ${it.codecLabel || ""}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function getSelectedItem(items) {
  let found = items.find((it) => it.id === ui.selectedId);
  if (!found && items.length) {
    found = items[0];
    ui.selectedId = found.id;
    ui.trimIn = 0;
    ui.trimOut = found.duration || 0;
    ui.variantIdx = 0;
    ui.audioIdx = -1;
    ui.format = found.kind === "audio" || found.isAudioOnly ? "m4a" : "mp4";
  }
  return found || null;
}

function getVariants(item) {
  if (!item) return [];
  if (item.kind === "hls-master" && item.manifest?.variants?.length) return item.manifest.variants;
  if (item.kind === "dash-mpd" && item.manifest?.videoVariants?.length) return item.manifest.videoVariants;
  return [];
}

function getFormatList() {
  const comp = ui.state.companion || {};
  const hw = comp.available && (comp.hwEncoders || []).some((e) => e.includes("nvenc")) ? COMPANION_HW_FORMATS : [];
  return [...COMPANION_FORMATS, ...hw];
}

function renderTopbar() {
  const comp = ui.state.companion || {};
  const isLight = (document.documentElement.getAttribute("data-theme") || "dark") === "light";
  const hwLabel = comp.hwEncoders?.length ? ` · ${comp.hwEncoders[0].toUpperCase()}` : "";

  return h("header", { class: "topbar" }, [
    h("div", { class: "brand" }, [
      h("img", { src: "../../icons/icon48.png", alt: "", class: "brand-mark" }),
      h("span", { class: "brand-name", text: "StreamForge Studio" }),
      h(
        "button",
        {
          class: `engine-pill ${comp.available ? "is-turbo" : "is-browser"}`,
          style: comp.available ? "" : "cursor:pointer;border:none;",
          title: comp.available
            ? `Desktop FFmpeg companion connected (${comp.ffmpegVersion || "ready"})`
            : "Processed locally in Chrome. Click for optional desktop FFmpeg setup.",
          onClick: comp.available
            ? undefined
            : () => {
                ui.companionModalReason = "Install the desktop companion if you want GPU encoding (NVENC/QSV/AMF) or to convert files larger than 256 MB.";
                render();
              },
        },
        [
          h("span", { class: "dot" }),
          comp.available ? `FFmpeg ${comp.ffmpegVersion || "Connected"}${hwLabel}` : "Built-in",
        ]
      ),
    ]),
    h("div", { class: "topbar-actions" }, [
      h(
        "button",
        {
          class: "btn-ghost",
          onClick: async () => {
            await refreshState();
            showToast("Synced");
          },
        },
        [icon("refresh", 13), "Refresh"]
      ),
      h(
        "button",
        {
          class: "icon-btn",
          title: "Toggle theme",
          onClick: async () => {
            const next = isLight ? "dark" : "light";
            applyTheme(next);
            ui.state.settings = { ...ui.state.settings, theme: next };
            await sendMsg(MSG.SET_SETTINGS, { settings: { theme: next } });
            render();
          },
        },
        [icon(isLight ? "moon" : "sun", 14)]
      ),
      h(
        "button",
        {
          class: "icon-btn",
          title: "Open settings",
          onClick: () => chrome.runtime.openOptionsPage?.(),
        },
        [icon("settings", 14)]
      ),
    ]),
  ]);
}

function renderLeftColumn(items) {
  const mse = ui.state.mseCapture || {};
  const ingestBar = h("div", { class: "ingest-bar" }, [
    h("input", {
      type: "text",
      class: "ingest-input",
      placeholder: "Paste URL or DevTools curl command...",
      value: ui.ingestText,
      onInput: (e) => (ui.ingestText = e.target.value),
      onKeydown: async (e) => {
        if (e.key === "Enter" && ui.ingestText.trim()) {
          const res = await sendMsg(MSG.ADD_MANUAL_URL, { rawText: ui.ingestText });
          if (res.ok) {
            ui.ingestText = "";
            ui.selectedId = res.item?.id || ui.selectedId;
            showToast("Added stream to library");
            await refreshState();
          } else {
            showToast(res.error || "Invalid URL or curl");
          }
        }
      },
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
            ui.selectedId = res.item?.id || ui.selectedId;
            showToast("Added stream to library");
            await refreshState();
          } else {
            showToast(res.error || "Invalid URL or curl");
          }
        },
      },
      [icon("plus", 13), "Add"]
    ),
  ]);

  const batchBar =
    ui.batchSelected.size > 0
      ? h("div", { class: "batch-bar" }, [
          h("span", { text: `${ui.batchSelected.size} selected` }),
          h("div", { class: "inspector-actions" }, [
            h("button", {
              class: "btn-ghost",
              text: "Clear",
              onClick: () => {
                ui.batchSelected.clear();
                render();
              },
            }),
            h(
              "button",
              {
                class: "btn-primary",
                onClick: async () => {
                  const res = await sendMsg(MSG.BATCH_START_DOWNLOADS, {
                    itemIds: [...ui.batchSelected],
                  });
                  ui.batchSelected.clear();
                  showToast(`Queued ${res.queued || 0} downloads`);
                  await refreshState();
                },
              },
              [icon("download", 12), "Queue all"]
            ),
          ]),
        ])
      : null;

  const list = items.map((it) => {
    const isSel = it.id === ui.selectedId;
    const isChecked = ui.batchSelected.has(it.id);
    const isThumbLoading = ui.thumbLoadingIds.has(it.id);
    return h(
      "div",
      {
        class: `studio-list-item ${isSel ? "is-selected" : ""} ${it.isDrm ? "is-drm" : ""}`,
        onClick: () => {
          ui.selectedId = it.id;
          ui.trimIn = 0;
          ui.trimOut = it.duration || 0;
          ui.variantIdx = 0;
          ui.audioIdx = -1;
          ui.format = it.kind === "audio" ? "m4a" : "mp4";
          render();
        },
      },
      [
        !it.isDrm
          ? h("input", {
              type: "checkbox",
              class: "select-box",
              checked: isChecked,
              "aria-label": `Select ${it.title}`,
              onClick: (e) => e.stopPropagation(),
              onChange: (e) => {
                if (e.target.checked) ui.batchSelected.add(it.id);
                else ui.batchSelected.delete(it.id);
                render();
              },
            })
          : null,
        h(
          "div",
          {
            class: `studio-list-thumb ${isThumbLoading ? "is-loading" : ""}`,
            "data-thumb-id": canAutoplayThumb(it, ui.state.settings) ? it.id : undefined,
            onMouseenter: canAutoplayThumb(it, ui.state.settings) ? () => thumbPlayers.setHovered(it.id) : undefined,
            onMouseleave: canAutoplayThumb(it, ui.state.settings) ? () => thumbPlayers.setHovered(null) : undefined,
          },
          [
            it.poster
              ? h("img", { src: it.poster, alt: "", loading: "lazy" })
              : icon(it.kind === "audio" || it.isAudioOnly ? "music" : it.kind === "subtitle" ? "subtitles" : "film", 14),
            canAutoplayThumb(it, ui.state.settings)
              ? h("div", { class: "thumb-progress" }, [h("span", { class: "thumb-progress-fill" })])
              : null,
          ]
        ),
        h("div", { class: "media-meta" }, [
          h("h3", { class: "media-title", text: it.title || "Untitled media" }),
          h("div", { class: "badge-row" }, [
            h("span", { class: "badge is-kind", text: (it.ext || it.kind).toUpperCase() }),
            it.domMatched ? h("span", { class: "badge is-onpage", text: "On page" }) : null,
            it.resolution ? h("span", { class: "badge is-res", text: it.resolution }) : null,
            it.isLive ? h("span", { class: "badge is-live", text: "LIVE" }) : null,
            it.isDrm ? h("span", { class: "badge is-drm", text: it.drmSchemes?.[0] || "DRM" }) : null,
            it.suggestedAudioId ? h("span", { class: "badge is-pair", text: "Pair A+V" }) : null,
            it.sizeBytes > 0 && !it.isLive ? h("span", { class: "badge", text: formatBytes(it.sizeBytes) }) : null,
          ]),
        ]),
      ]
    );
  });

  const allItems = ui.state.allItems || [];
  const videoCandidates = allItems.filter((it) => !it.isDrm && ["video", "hls-master", "hls-media", "dash-mpd"].includes(it.kind));
  const audioCandidates = allItems.filter((it) => !it.isDrm && (it.kind === "audio" || it.kind === "hls-media" || /audio/i.test(it.url || "")));
  const pairBar =
    ui.pairOpen && videoCandidates.length && audioCandidates.length
      ? h("div", { class: "pair-bar" }, [
          h(
            "select",
            {
              class: "select-compact grow",
              "aria-label": "Select video to pair",
              onChange: (e) => (ui.pairVideoId = e.target.value),
            },
            videoCandidates.map((v) =>
              h("option", { value: v.id, selected: v.id === (ui.pairVideoId || videoCandidates[0].id), text: `V: ${(v.title || v.url).slice(0, 32)}` })
            )
          ),
          h(
            "select",
            {
              class: "select-compact grow",
              "aria-label": "Select audio to pair",
              onChange: (e) => (ui.pairAudioId = e.target.value),
            },
            audioCandidates.map((a) =>
              h("option", { value: a.id, selected: a.id === (ui.pairAudioId || audioCandidates[0].id), text: `A: ${(a.title || a.url).slice(0, 32)}` })
            )
          ),
          h(
            "button",
            {
              class: "btn-primary",
              onClick: async () => {
                const vId = ui.pairVideoId || videoCandidates[0].id;
                const aId = ui.pairAudioId || audioCandidates[0].id;
                const res = await sendMsg(MSG.PAIR_MERGE_TRACKS, { videoItemId: vId, audioItemId: aId });
                showToast(res.ok ? "Merging selected A+V tracks" : res.error || "Merge failed");
                if (res.ok) {
                  ui.pairOpen = false;
                  await refreshState();
                }
              },
            },
            [icon("layers", 12), "Merge"]
          ),
        ])
      : null;

  return h("section", { class: "studio-col" }, [
    h("div", { class: "studio-col-head" }, [
      h("span", { text: `Media (${items.length})` }),
      h("div", { class: "inspector-actions" }, [
        items.length
          ? h("button", {
              class: "btn-ghost",
              style: "height:22px;padding:0 6px;font-size:10.5px;",
              title: "Copy all visible media URLs",
              onClick: () => copyText(items.map((it) => it.url).filter(Boolean).join("\n"), `Copied ${items.length} URL(s)`),
            }, [icon("copy", 11), "URLs"])
          : null,
        videoCandidates.length && audioCandidates.length
          ? h("button", {
              class: `btn-ghost ${ui.pairOpen ? "is-active" : ""}`,
              style: "height:22px;padding:0 6px;font-size:10.5px;",
              title: "Manually pair any video and audio stream",
              onClick: () => {
                ui.pairOpen = !ui.pairOpen;
                render();
              },
            }, [icon("layers", 11), "Pair"])
          : null,
        h("div", { class: "scope-toggle" }, [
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
        ]),
      ]),
    ]),
    ingestBar,
    pairBar,
    h("div", { class: "filter-bar" }, [
      h(
        "div",
        { class: "filter-row" },
        [
          ["all", "All"],
          ["video", "Video"],
          ["streams", "Streams"],
          ["audio", "Audio"],
          ["subtitles", "Subs"],
        ].map(([id, label]) =>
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
        h("div", { class: "search-wrap" }, [
          icon("search", 13),
          h("input", {
            type: "search",
            id: "sf-lib-search",
            class: "search-input",
            placeholder: "Search library...",
            value: ui.search,
            onInput: (e) => {
              ui.search = e.target.value;
              render();
            },
          }),
        ]),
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
      ]),
    ]),
    batchBar,
    h(
      "div",
      { class: "studio-col-body sf-left-col-body" },
      list.length
        ? list
        : [
            h("div", { class: "empty-state" }, [
              h("p", { class: "empty-title", text: "No streams yet" }),
              h("p", { class: "empty-desc", text: "Play media in any tab or paste a URL / curl command above." }),
            ]),
          ]
    ),
  ]);
}

function renderCenterColumn(item) {
  if (!item) {
    return h("section", { class: "studio-col" }, [
      h("div", { class: "studio-col-head" }, [h("span", { text: "Preview & Trim" })]),
      h("div", { class: "studio-col-body" }, [
        h("div", { class: "empty-state" }, [
          h("div", { class: "empty-icon" }, [icon("film", 22)]),
          h("p", { class: "empty-title", text: "Select a stream to inspect" }),
          h("p", {
            class: "empty-desc",
            text: "Preview a video, save a PNG frame, set trim points, or copy download commands.",
          }),
        ]),
      ]),
    ]);
  }

  const variants = getVariants(item);
  const activeVar = variants[Math.min(ui.variantIdx, Math.max(0, variants.length - 1))] || null;
  const audioTracks = item.manifest?.audioTracks || [];
  const defaultDashAudioIdx = () => {
    if (!audioTracks.length) return 0;
    if (activeVar?.audioGroupId) {
      const grp = audioTracks.findIndex((a) => a.groupId === activeVar.audioGroupId);
      if (grp >= 0) return grp;
    }
    const def = audioTracks.findIndex((a) => a.isDefault);
    return def >= 0 ? def : audioTracks.length - 1;
  };
  const safeAudioIdx = Math.min(
    Math.max(0, ui.audioIdx >= 0 ? ui.audioIdx : defaultDashAudioIdx()),
    Math.max(0, audioTracks.length - 1)
  );
  const activeAudio = audioTracks[safeAudioIdx] || null;
  const dur = Math.max(0, Number(item.duration) || 0);
  const trimInPct = dur > 0 ? Math.min(100, (ui.trimIn / dur) * 100) : 0;
  const trimOutPct = dur > 0 ? Math.min(100, ((ui.trimOut || dur) / dur) * 100) : 100;

  const isDirectPlayable =
    !item.isDrm &&
    (item.kind === "video" ||
      item.kind === "audio" ||
      /\.(mp4|webm|mov|m4a|mp3|ogg)(\?|$)/i.test(activeVar?.url || item.url));
  const isHlsStream =
    !item.isDrm &&
    (item.kind === "hls-master" ||
      item.kind === "hls-media" ||
      item.kind === "dash-mpd" ||
      /\.(m3u8|mpd)(\?|$)/i.test(activeVar?.url || item.url));
  const isSubtitle = item.kind === "subtitle";
  const hlsBlobUrl = ui.hlsPreviewUrls.get(item.id) || "";
  const videoId = "sf-studio-video";

  const formats = isSubtitle
    ? [
        { value: "vtt", label: "VTT" },
        { value: "srt", label: "SRT" },
        { value: "txt", label: "TXT (Transcript)" },
        { value: "ass", label: "ASS" },
      ]
    : getFormatList();
  const effectiveFormat = formats.some((f) => f.value === ui.format) ? ui.format : formats[0].value;
  const startCenterDownload = async (fmtOverride = null) => {
    const chosen = fmtOverride || (formats.some((f) => f.value === ui.format) ? ui.format : formats[0].value);
    if (fmtOverride) ui.format = chosen;
    const liveAudioIdx = Math.min(
      Math.max(0, ui.audioIdx >= 0 ? ui.audioIdx : defaultDashAudioIdx()),
      Math.max(0, audioTracks.length - 1)
    );
    const liveAudio = audioTracks[liveAudioIdx] || null;
    const hasTrim = !isSubtitle && dur > 0 && (ui.trimIn > 0 || (ui.trimOut > 0 && ui.trimOut < dur));
    const res = await sendMsg(MSG.START_DOWNLOAD, {
      item,
      variant: activeVar,
      variantUrl: activeVar?.url || item.url,
      audioTrack: liveAudio,
      subtitleTrack: isSubtitle ? { url: item.url, language: "sub" } : undefined,
      format: chosen,
      trimStart: hasTrim ? String(ui.trimIn) : "",
      trimEnd: hasTrim ? String(ui.trimOut) : "",
      preciseTrim: ui.preciseTrim,
      normalizeAudio: ui.normalizeAudio,
      subtitleOnly: isSubtitle,
      convertSubtitleToSrt: isSubtitle && chosen === "srt",
      targetSubtitleFormat: isSubtitle ? chosen : "",
    });
    if (!res.ok) {
      const errText = String(res.error || "Failed to start");
      if (errText.includes("COMPANION_REQUIRED")) {
        ui.companionModalReason = errText.replace(/^COMPANION_REQUIRED:\s*/, "");
        render();
        return;
      }
      showToast(errText);
      return;
    }
    showToast(`Added ${chosen.toUpperCase()} to queue`);
    await refreshState();
  };

  if (isSubtitle && ui.subtitlePreviewId !== item.id) {
    ui.subtitlePreviewId = item.id;
    ui.subtitlePreviewText = "Loading subtitle cues...";
    sendMsg(MSG.FETCH_SUBTITLE_PREVIEW, { url: item.url, headers: item.headers }).then((res) => {
      if (ui.subtitlePreviewId !== item.id) return;
      ui.subtitlePreviewText = res.ok ? res.text || "(Empty subtitle file)" : `Could not load preview: ${res.error || "blocked"}`;
      render();
    });
  }

  const stage = isSubtitle
    ? h("div", { class: "subtitle-reader", text: ui.subtitlePreviewText || "Loading..." })
    : isDirectPlayable || hlsBlobUrl
      ? h("video", {
          id: videoId,
          src: hlsBlobUrl || activeVar?.url || item.url,
          poster: item.poster || undefined,
          controls: true,
          preload: "metadata",
        })
      : h(
          "div",
          { style: "position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;" },
          [
            item.poster
              ? h("img", { src: item.poster, alt: item.title || "" })
              : icon(item.kind === "audio" ? "music" : "film", 42),
            isHlsStream
              ? h(
                  "button",
                  {
                    class: "preview-overlay-btn",
                    disabled: ui.hlsPreviewLoading,
                    onClick: async () => {
                      ui.hlsPreviewLoading = true;
                      render();
                      const res = await sendMsg(MSG.PREVIEW_HLS_CLIP, {
                        url: activeVar?.url || item.url,
                        headers: item.headers,
                      });
                      ui.hlsPreviewLoading = false;
                      if (res.ok && res.blobUrl) {
                        ui.hlsPreviewUrls.set(item.id, res.blobUrl);
                        showToast("Live HLS preview ready");
                      } else {
                        showToast(res.error || "Preview unavailable");
                      }
                      render();
                    },
                  },
                  [icon("play", 13), ui.hlsPreviewLoading ? "Remuxing preview..." : "Load live preview"]
                )
              : null,
          ]
        );

  const grabFramePng = () => {
    const vid = document.getElementById(videoId);
    if (!vid || !vid.videoWidth) {
      showToast("Play a direct video to grab a frame");
      return;
    }
    try {
      const c = document.createElement("canvas");
      c.width = vid.videoWidth;
      c.height = vid.videoHeight;
      c.getContext("2d").drawImage(vid, 0, 0);
      const a = document.createElement("a");
      a.href = c.toDataURL("image/png");
      a.download = `${(item.title || "frame").replace(/[^\w.-]+/g, "_")}_${Math.round(vid.currentTime)}s.png`;
      a.click();
      showToast("Saved PNG frame");
    } catch {
      showToast("Canvas tainted by cross-origin headers");
    }
  };

  return h("section", { class: "studio-col" }, [
    h("div", { class: "studio-col-head" }, [
      h("span", { text: "Preview & Trim" }),
      h("div", { class: "inspector-actions" }, [
        isDirectPlayable || hlsBlobUrl
          ? h("button", { class: "btn-ghost", onClick: grabFramePng }, [icon("camera", 12), "Snap PNG"])
          : null,
        isSubtitle && ui.subtitlePreviewText
          ? h("button", { class: "btn-ghost", onClick: () => copyText(ui.subtitlePreviewText, "Copied subtitles") }, [
              icon("copy", 12),
              "Copy text",
            ])
          : null,
        item.suggestedAudioId
          ? h(
              "button",
              {
                class: "btn-ghost",
                onClick: async () => {
                  const res = await sendMsg(MSG.PAIR_MERGE_TRACKS, {
                    videoItemId: item.id,
                    audioItemId: item.suggestedAudioId,
                  });
                  showToast(res.ok ? "Merging video + audio pair" : res.error || "Merge failed");
                  await refreshState();
                },
              },
              [icon("layers", 12), "Merge A+V Pair"]
            )
          : null,
      ]),
    ]),
    h("div", { class: "studio-col-body" }, [
      h("div", { class: "studio-monitor-card" }, [
        h("div", { class: "studio-video-stage" }, [stage]),
        h("div", { class: "studio-deck" }, [
          h("h2", { class: "studio-deck-title", text: item.title || "Untitled media" }),
          h("div", { class: "badge-row" }, [
            h("span", { class: "badge is-kind", text: (item.ext || item.kind).toUpperCase() }),
            (activeVar?.resolution || item.resolution)
              ? h("span", { class: "badge is-res", text: activeVar?.resolution || item.resolution })
              : null,
            (activeVar?.codecLabel || item.codecLabel)
              ? h("span", { class: "badge", text: activeVar?.codecLabel || item.codecLabel })
              : null,
            dur > 0 ? h("span", { class: "badge", text: formatDuration(dur) }) : null,
            item.isLive ? h("span", { class: "badge is-live", text: "LIVE" }) : null,
            item.isDrm ? h("span", { class: "badge is-drm", text: item.drmSchemes?.join(", ") || "DRM" }) : null,
          ]),

          // Draggable Dual-Handle Visual IN / OUT Trimmer
          !item.isDrm && !item.isLive && !isSubtitle && dur > 0
            ? h("div", { class: "trim-visual" }, [
                h("div", { class: "dual-range-wrap" }, [
                  h("div", { class: "trim-track" }, [
                    h("div", {
                      class: "trim-range-fill",
                      style: `left:${trimInPct}%;width:${Math.max(1, trimOutPct - trimInPct)}%`,
                    }),
                  ]),
                  h("input", {
                    type: "range",
                    class: "dual-range-input",
                    min: "0",
                    max: String(dur),
                    step: "0.5",
                    value: String(ui.trimIn),
                    "aria-label": "Trim IN handle",
                    onInput: (e) => {
                      const val = Number(e.target.value);
                      ui.trimIn = Math.min(val, Math.max(0, (ui.trimOut || dur) - 0.5));
                      render();
                    },
                  }),
                  h("input", {
                    type: "range",
                    class: "dual-range-input",
                    min: "0",
                    max: String(dur),
                    step: "0.5",
                    value: String(ui.trimOut || dur),
                    "aria-label": "Trim OUT handle",
                    onInput: (e) => {
                      const val = Number(e.target.value);
                      ui.trimOut = Math.max(val, Math.min(dur, ui.trimIn + 0.5));
                      render();
                    },
                  }),
                ]),
                h("div", { class: "trim-actions" }, [
                  h("div", { class: "inspector-actions" }, [
                    h("button", {
                      class: "btn-ghost",
                      style: "height:24px;padding:0 7px;font-size:11px;",
                      title: "Set IN point from current video time (Shortcut: I)",
                      text: "Set In [I]",
                      onClick: () => {
                        const vid = document.getElementById(videoId);
                        if (vid && Number.isFinite(vid.currentTime)) {
                          ui.trimIn = Math.min(vid.currentTime, Math.max(0, (ui.trimOut || dur) - 0.5));
                          render();
                        }
                      },
                    }),
                    h("button", {
                      class: "btn-ghost",
                      style: "height:24px;padding:0 7px;font-size:11px;",
                      title: "Set OUT point from current video time (Shortcut: O)",
                      text: "Set Out [O]",
                      onClick: () => {
                        const vid = document.getElementById(videoId);
                        if (vid && Number.isFinite(vid.currentTime)) {
                          ui.trimOut = Math.max(vid.currentTime, Math.min(dur, ui.trimIn + 0.5));
                          render();
                        }
                      },
                    }),
                    h("span", {
                      class: "mono-stat",
                      text: `${formatDuration(ui.trimIn) || "0:00"} → ${formatDuration(ui.trimOut || dur)} (${formatDuration(Math.max(0, (ui.trimOut || dur) - ui.trimIn))})`,
                    }),
                  ]),
                  h("button", {
                    class: "btn-ghost",
                    style: "height:24px;padding:0 7px;font-size:11px;",
                    text: "Reset",
                    onClick: () => {
                      ui.trimIn = 0;
                      ui.trimOut = dur;
                      render();
                    },
                  }),
                ]),
              ])
            : null,

          // Quality / Audio / Format / Download Row
          !item.isDrm
            ? h("div", { class: "inspector-actions" }, [
                variants.length > 0
                  ? h(
                      "select",
                      {
                        class: "select-compact grow",
                        onChange: (e) => {
                          ui.variantIdx = Number(e.target.value);
                          ui.audioIdx = -1;
                          render();
                        },
                      },
                      variants.map((v, idx) =>
                        h("option", {
                          value: String(idx),
                          selected: idx === ui.variantIdx,
                          text: `${v.resolution}${v.bandwidth ? ` · ${formatBitrate(v.bandwidth)}` : ""}`,
                        })
                      )
                    )
                  : null,
                audioTracks.length > 1
                  ? h(
                      "select",
                      {
                        class: "select-compact",
                        onChange: (e) => (ui.audioIdx = Number(e.target.value)),
                      },
                      audioTracks.map((a, idx) => {
                        const base = a.name || a.language || String(idx + 1);
                        const dup = audioTracks.filter((t) => (t.name || t.language || "") === (a.name || a.language || "")).length > 1;
                        const m = dup && a.groupId ? /(\d{4,7})/.exec(a.groupId) : null;
                        const label = m ? `${base} · ${Math.round(Number(m[1]) / 1000)} kbps` : dup && a.groupId ? `${base} (${a.groupId})` : base;
                        return h("option", {
                          value: String(idx),
                          selected: idx === safeAudioIdx,
                          text: `Audio: ${label}`,
                        });
                      })
                    )
                  : null,
                h(
                  "select",
                  {
                    class: "select-compact",
                    onChange: (e) => (ui.format = e.target.value),
                  },
                  formats.map((f) =>
                    h("option", { value: f.value, selected: f.value === effectiveFormat, text: f.label })
                  )
                ),
                h(
                  "button",
                  {
                    id: "sf-studio-dl-btn",
                    class: `btn-primary ${item.isLive ? "is-record" : ""}`,
                    onClick: () => startCenterDownload(),
                  },
                  [icon(item.isLive ? "record" : "download", 13), item.isLive ? "Record live" : "Download"]
                ),
                !item.isLive && !isSubtitle
                  ? h("div", { class: "preset-row", style: "width:100%;" }, [
                      h("span", { class: "preset-label", text: "Quick export:" }),
                      ...[
                        { id: "mp4", label: "MP4" },
                        { id: "mp3", label: "MP3" },
                        { id: "gif", label: "HQ GIF" },
                        { id: "flac", label: "FLAC" },
                      ].map((p) =>
                        h("button", {
                          class: "preset-chip",
                          text: p.label,
                          onClick: () => startCenterDownload(p.id),
                        })
                      ),
                    ])
                  : null,
                !item.isLive && !isSubtitle
                  ? h("div", { class: "inspector-actions", style: "width:100%;margin-top:4px;font-size:11.5px;color:var(--text-secondary);" }, [
                      h("label", {
                        style: "display:inline-flex;align-items:center;gap:5px;cursor:pointer;",
                        title: "Powered by built-in FFmpeg WASM or native FFmpeg companion",
                      }, [
                        h("input", {
                          type: "checkbox",
                          checked: ui.preciseTrim,
                          onChange: (e) => {
                            ui.preciseTrim = e.target.checked;
                          },
                        }),
                        "Frame-accurate trim",
                      ]),
                      h("label", {
                        style: "display:inline-flex;align-items:center;gap:5px;cursor:pointer;margin-left:8px;",
                        title: "Even out audio loudness on export (EBU R128)",
                      }, [
                        h("input", {
                          type: "checkbox",
                          checked: ui.normalizeAudio,
                          onChange: (e) => {
                            ui.normalizeAudio = e.target.checked;
                          },
                        }),
                        "Normalize volume",
                      ]),
                    ])
                  : null,
              ])
            : h("div", {
                class: "drm-note",
                style: "margin:0;",
                text: `Protected with ${item.drmSchemes?.join(", ") || "DRM"}. StreamForge detects DRM streams and never bypasses copy protection.`,
              }),
        ]),
      ]),

      // Manifest & CLI Export Drawer (POSIX / PowerShell + live trim/audio/loudnorm)
      (() => {
        const getLiveCliOpts = () => {
          const hasTrim = dur > 0 && (ui.trimIn > 0 || (ui.trimOut > 0 && ui.trimOut < dur));
          const liveAudioIdx = Math.min(
            Math.max(0, ui.audioIdx >= 0 ? ui.audioIdx : defaultDashAudioIdx()),
            Math.max(0, audioTracks.length - 1)
          );
          const liveAudio = audioTracks[liveAudioIdx] || null;
          return {
            shell: ui.cliShell,
            variantUrl: activeVar?.url,
            audioUrl: liveAudio?.url,
            format: ui.format,
            trimStart: hasTrim ? String(Math.round(ui.trimIn * 10) / 10) : "",
            trimEnd: hasTrim ? String(Math.round((ui.trimOut || dur) * 10) / 10) : "",
            normalizeAudio: ui.normalizeAudio,
          };
        };
        return h("div", { class: "settings-card", style: "padding:12px 14px;gap:10px;" }, [
          h("div", { class: "gallery-toolbar" }, [
            h("div", { class: "inspector-label", text: "Stream URL & CLI Commands" }),
            h("div", { class: "scope-toggle" }, [
              h("button", {
                class: `scope-btn ${ui.cliShell === "posix" ? "is-active" : ""}`,
                text: "Bash",
                onClick: () => {
                  ui.cliShell = "posix";
                  render();
                },
              }),
              h("button", {
                class: `scope-btn ${ui.cliShell === "powershell" ? "is-active" : ""}`,
                text: "PowerShell",
                onClick: () => {
                  ui.cliShell = "powershell";
                  render();
                },
              }),
            ]),
          ]),
          h("div", { class: "url-box", text: activeVar?.url || item.url }),
          h("div", { class: "inspector-actions" }, [
            h("button", { class: "btn-ghost", onClick: () => copyText(activeVar?.url || item.url, "Copied URL") }, [
              icon("copy", 12),
              "Copy URL",
            ]),
            h(
              "button",
              {
                class: "btn-ghost",
                onClick: () => copyText(buildFfmpegCommand(item, getLiveCliOpts()), `Copied ffmpeg (${ui.cliShell})`),
              },
              [icon("terminal", 12), "Copy ffmpeg"]
            ),
            h(
              "button",
              {
                class: "btn-ghost",
                onClick: () => copyText(buildYtDlpCommand(item, getLiveCliOpts()), `Copied yt-dlp (${ui.cliShell})`),
              },
              [icon("terminal", 12), "Copy yt-dlp"]
            ),
            h(
              "button",
              {
                class: "btn-ghost",
                onClick: () => copyText(buildCurlCommand(item, getLiveCliOpts()), `Copied curl (${ui.cliShell})`),
              },
              [icon("copy", 12), "Copy curl"]
            ),
          ]),
        ]);
      })(),
      !isSubtitle && !item.isDrm
        ? h("div", { class: "kbd-bar" }, [
            h("span", {}, [h("kbd", { class: "kbd", text: "Space" }), "Play"]),
            h("span", {}, [h("kbd", { class: "kbd", text: "I" }), "In"]),
            h("span", {}, [h("kbd", { class: "kbd", text: "O" }), "Out"]),
            h("span", {}, [h("kbd", { class: "kbd", text: "S" }), "Snap PNG"]),
            h("span", {}, [h("kbd", { class: "kbd", text: "D" }), "Download"]),
          ])
        : null,
    ]),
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
      class: "job-thumb is-compact",
      "data-thumb-id": canPlay ? thumbItem.id : undefined,
      onMouseenter: canPlay ? () => transferThumbPlayers.setHovered(thumbItem.id) : undefined,
      onMouseleave: canPlay ? () => transferThumbPlayers.setHovered(null) : undefined,
    },
    [
      entry.poster ? h("img", { src: entry.poster, alt: "", loading: "lazy" }) : icon(iconName, 14),
      canPlay ? h("div", { class: "thumb-progress" }, [h("span", { class: "thumb-progress-fill" })]) : null,
      isRec
        ? h("span", { class: "thumb-duration is-live", text: "LIVE" })
        : entry.duration > 0
          ? h("span", { class: "thumb-duration", text: formatDuration(entry.duration) })
          : null,
    ]
  );
}

function renderRightColumn() {
  const jobs = ui.state.downloads || [];
  const history = ui.state.history || [];
  const activeCount = jobs.filter((j) =>
    ["fetching", "muxing", "transcoding", "saving", "recording", "queued"].includes(j.status)
  ).length;
  const totalSpeed = jobs.reduce((acc, j) => acc + (j.status === "fetching" || j.status === "recording" ? j.speedBps || 0 : 0), 0);
  const hq = ui.historySearch.trim().toLowerCase();
  const filteredHistory = hq
    ? history.filter((e) => `${e.title || ""} ${e.filename || ""} ${e.format || ""}`.toLowerCase().includes(hq))
    : history;

  return h("section", { class: "studio-col studio-col-right" }, [
    h("div", { class: "studio-col-head" }, [
      h("div", { class: "scope-toggle" }, [
        h("button", {
          class: `scope-btn ${ui.rightTab === "queue" ? "is-active" : ""}`,
          text: `Queue (${activeCount})`,
          onClick: () => {
            ui.rightTab = "queue";
            render();
          },
        }),
        h("button", {
          class: `scope-btn ${ui.rightTab === "history" ? "is-active" : ""}`,
          text: `History (${history.length})`,
          onClick: () => {
            ui.rightTab = "history";
            render();
          },
        }),
      ]),
      ui.rightTab === "queue" && jobs.length
        ? h("button", {
            class: "btn-ghost",
            style: "height:24px;padding:0 7px;font-size:11px;",
            text: "Clear done",
            onClick: async () => {
              await sendMsg(MSG.CLEAR_FINISHED_DOWNLOADS);
              await refreshState();
            },
          })
        : null,
    ]),
    h("div", { class: "studio-col-body sf-right-col-body" }, [
      h("div", { class: "kpi-strip" }, [
        h("div", { class: "kpi-box" }, [
          h("div", { class: "kpi-label", text: "Active" }),
          h("div", { class: "kpi-value", text: String(activeCount) }),
        ]),
        h("div", { class: "kpi-box" }, [
          h("div", { class: "kpi-label", text: "Speed" }),
          h("div", { class: "kpi-value", text: totalSpeed > 0 ? `${formatBytes(totalSpeed)}/s` : "Idle" }),
        ]),
        h("div", { class: "kpi-box" }, [
          h("div", { class: "kpi-label", text: "Saved" }),
          h("div", { class: "kpi-value", text: String(history.length) }),
        ]),
      ]),
      ...(ui.rightTab === "history" && history.length > 3
        ? [
            h("input", {
              type: "text",
              id: "sf-history-search",
              class: "ingest-input",
              placeholder: "Search history...",
              value: ui.historySearch,
              onInput: (e) => {
                ui.historySearch = e.target.value;
                render();
              },
            }),
          ]
        : []),
      ...(ui.rightTab === "queue"
        ? jobs.map((job) =>
            h("div", { class: "job-card" }, [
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
                h("div", {
                  class: `progress-fill ${job.status === "completed" ? "is-done" : job.status === "recording" ? "is-live" : job.status === "error" ? "is-error" : ""}`,
                  style: job.status === "recording" ? "" : `width:${job.percent || 0}%`,
                }),
              ]),
              h("div", { class: "job-stats" }, [
                h("span", {
                  text:
                    job.status === "completed"
                      ? `Saved · ${formatBytes(job.totalBytes || job.downloadedBytes)}`
                      : job.status === "transcoding"
                        ? "Converting..."
                        : `${job.percent || 0}%${job.segmentsTotal ? ` (${job.segmentsDone}/${job.segmentsTotal})` : ""}`,
                }),
                h("span", { text: job.speedBps > 0 ? `${formatBytes(job.speedBps)}/s` : job.status }),
              ]),
              job.status === "error" && job.error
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
              h("div", { class: "job-actions" }, [
                job.status === "recording"
                  ? h("button", { class: "btn-primary is-record", onClick: () => sendMsg(MSG.STOP_LIVE_RECORDING, { jobId: job.id }) }, [
                      icon("stop", 11),
                      "Stop & save",
                    ])
                  : null,
                job.status === "fetching"
                  ? h("button", { class: "btn-ghost", onClick: () => sendMsg(MSG.PAUSE_DOWNLOAD, { jobId: job.id }) }, [
                      icon("pause", 11),
                      "Pause",
                    ])
                  : null,
                job.status === "paused"
                  ? h("button", { class: "btn-ghost", onClick: () => sendMsg(MSG.RESUME_DOWNLOAD, { jobId: job.id }) }, [
                      icon("play", 11),
                      "Resume",
                    ])
                  : null,
                job.status === "error" || job.status === "cancelled"
                  ? h("button", {
                      class: "btn-ghost",
                      onClick: async () => {
                        const res = await sendMsg(MSG.RETRY_DOWNLOAD, { jobId: job.id });
                        showToast(res.ok ? "Retrying download" : res.error || "Retry failed");
                        await refreshState();
                      },
                    }, [icon("refresh", 11), "Retry"])
                  : null,
                !["completed", "error", "cancelled"].includes(job.status)
                  ? h("button", { class: "btn-icon-sq", title: "Cancel", onClick: () => sendMsg(MSG.CANCEL_DOWNLOAD, { jobId: job.id }) }, [
                      icon("x", 12),
                    ])
                  : null,
                job.status === "completed"
                  ? h("button", { class: "btn-ghost", onClick: () => sendMsg(MSG.OPEN_DOWNLOAD_FOLDER, { entry: job }) }, [
                      icon("folder", 12),
                      "Show in folder",
                    ])
                  : null,
              ]),
            ])
          )
        : filteredHistory.map((entry) =>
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
                    h("span", { text: entry.engine === "companion" ? "desktop" : "local" }),
                  ]),
                ]),
              ]),
              h("div", { class: "job-actions" }, [
                entry.url
                  ? h("button", {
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
                        await refreshState();
                      },
                    }, [icon("refresh", 11), "Again"])
                  : null,
                h("button", { class: "btn-ghost", onClick: () => copyText(entry.url, "Copied URL") }, [
                  icon("copy", 11),
                  "URL",
                ]),
                h("button", { class: "btn-ghost", onClick: () => sendMsg(MSG.OPEN_DOWNLOAD_FOLDER, { entry }) }, [
                  icon("folder", 12),
                  "Folder",
                ]),
              ]),
            ])
          )),
    ]),
  ]);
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

let dashThumbRunning = 0;
const dashThumbQueue = [];

function drainDashThumbQueue() {
  while (dashThumbRunning < 2 && dashThumbQueue.length > 0) {
    const itemId = dashThumbQueue.shift();
    dashThumbRunning++;
    ui.thumbLoadingIds.add(itemId);
    sendMsg(MSG.GENERATE_THUMBNAIL, { itemId })
      .then((res) => {
        if (res?.ok && res.poster) {
          for (const arr of [ui.state.tabItems, ui.state.allItems]) {
            const target = (arr || []).find((i) => i.id === itemId);
            if (target) {
              target.poster = res.poster;
              target.posterSource = "frame";
              if (!target.width && res.width) target.width = res.width;
              if (!target.height && res.height) target.height = res.height;
            }
          }
        }
      })
      .finally(() => {
        dashThumbRunning--;
        ui.thumbLoadingIds.delete(itemId);
        render();
        drainDashThumbQueue();
      });
  }
}

function requestMissingThumbnails(items) {
  const videoCount = items.filter(
    (i) => !i.isRawSegment && ["video", "hls-master", "hls-media", "dash-mpd"].includes(i.kind)
  ).length;
  let queuedAny = false;
  for (const item of items.slice(0, 12)) {
    if (!item || item.isDrm || item.isRawSegment || item.kind === "audio" || item.kind === "subtitle") continue;
    if (item.poster && !(item.posterSource === "page-meta" && videoCount > 1)) continue;
    if (ui.thumbRequestedIds.has(item.id)) continue;
    ui.thumbRequestedIds.add(item.id);
    dashThumbQueue.push(item.id);
    queuedAny = true;
  }
  if (queuedAny) drainDashThumbQueue();
}

function render() {
  const libFocused = document.activeElement?.id === "sf-lib-search";
  const libSel = libFocused ? document.activeElement.selectionStart : 0;
  const histFocused = document.activeElement?.id === "sf-history-search";
  const histSel = histFocused ? document.activeElement.selectionStart : 0;
  const prevLeftScroll = root.querySelector(".sf-left-col-body")?.scrollTop || 0;
  const prevRightScroll = root.querySelector(".sf-right-col-body")?.scrollTop || 0;
  const items = getFilteredItems();
  const selected = getSelectedItem(items);
  requestMissingThumbnails(items);

  root.replaceChildren(
    renderTopbar(),
    h("div", { class: "studio-grid" }, [
      renderLeftColumn(items),
      renderCenterColumn(selected),
      renderRightColumn(),
    ]),
    ...(ui.companionModalReason ? [renderCompanionModal()] : [])
  );
  if (libFocused) {
    const inp = document.getElementById("sf-lib-search");
    if (inp) {
      inp.focus();
      try { inp.setSelectionRange(libSel, libSel); } catch { /* ignore */ }
    }
  }
  if (histFocused) {
    const inp = document.getElementById("sf-history-search");
    if (inp) {
      inp.focus();
      try { inp.setSelectionRange(histSel, histSel); } catch { /* ignore */ }
    }
  }
  const leftBody = root.querySelector(".sf-left-col-body") || root;
  if (prevLeftScroll > 0 && leftBody.classList?.contains("sf-left-col-body")) {
    leftBody.scrollTop = prevLeftScroll;
  }
  thumbPlayers.syncMounted(leftBody, items, ui.state.settings);

  const rightBody = root.querySelector(".sf-right-col-body");
  if (rightBody) {
    if (prevRightScroll > 0) rightBody.scrollTop = prevRightScroll;
    const hq = ui.historySearch.trim().toLowerCase();
    const rightSource =
      ui.rightTab === "queue"
        ? ui.state.downloads || []
        : hq
          ? (ui.state.history || []).filter((e) => `${e.title || ""} ${e.filename || ""} ${e.format || ""}`.toLowerCase().includes(hq))
          : ui.state.history || [];
    const rightPrefix = ui.rightTab === "queue" ? "job" : "hist";
    const rightThumbItems = rightSource.map((e) => buildTransferThumbItem(e, rightPrefix)).filter(Boolean);
    transferThumbPlayers.syncMounted(rightBody, rightThumbItems, ui.state.settings);
  }
}

window.addEventListener("unload", () => {
  thumbPlayers.destroy();
  transferThumbPlayers.destroy();
  for (const blobUrl of ui.hlsPreviewUrls.values()) {
    chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_RELEASE_BLOB, blobUrl }).catch(() => {});
  }
});

async function refreshState() {
  const res = await sendMsg(MSG.GET_STATE);
  if (res.ok && res.state) {
    ui.state = res.state;
    applyTheme(ui.state.settings?.theme || "dark");
    render();
  }
}

chrome.runtime.onMessage?.addListener((msg) => {
  if (msg?.type === MSG.STATE_UPDATED) refreshState();
});

// NLE-style keyboard shortcuts inside Broadcast Monitor (Space, I, O, S, Arrows, M, ?)
document.addEventListener("keydown", (ev) => {
  const tag = ev.target?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (ev.key === "?") {
    showToast("Shortcuts: Space Play · ←/→ ±5s · I/O Trim · M Mute · S Snap PNG · D Download");
    return;
  }
  if (ev.key === "d" || ev.key === "D") {
    const dlBtn = document.getElementById("sf-studio-dl-btn");
    if (dlBtn) {
      ev.preventDefault();
      dlBtn.click();
    }
    return;
  }
  const vid = document.getElementById("sf-studio-video");
  if (!vid) return;

  if (ev.code === "Space") {
    ev.preventDefault();
    if (vid.paused) vid.play().catch(() => {});
    else vid.pause();
  } else if (ev.key === "ArrowLeft") {
    ev.preventDefault();
    vid.currentTime = Math.max(0, vid.currentTime - (ev.shiftKey ? 1 : 5));
  } else if (ev.key === "ArrowRight") {
    ev.preventDefault();
    vid.currentTime = Math.min(vid.duration || Infinity, vid.currentTime + (ev.shiftKey ? 1 : 5));
  } else if (ev.key === "m" || ev.key === "M") {
    vid.muted = !vid.muted;
    showToast(vid.muted ? "Muted" : "Unmuted");
  } else if (ev.key === "i" || ev.key === "I") {
    const dur = Number(vid.duration) || ui.trimOut || 0;
    if (dur > 0) {
      ui.trimIn = Math.min(vid.currentTime, Math.max(0, (ui.trimOut || dur) - 0.5));
      showToast(`IN set to ${formatDuration(ui.trimIn)}`);
      render();
    }
  } else if (ev.key === "o" || ev.key === "O") {
    const dur = Number(vid.duration) || ui.trimOut || 0;
    if (dur > 0) {
      ui.trimOut = Math.max(vid.currentTime, Math.min(dur, ui.trimIn + 0.5));
      showToast(`OUT set to ${formatDuration(ui.trimOut)}`);
      render();
    }
  } else if ((ev.key === "s" || ev.key === "S") && vid.videoWidth) {
    try {
      const c = document.createElement("canvas");
      c.width = vid.videoWidth;
      c.height = vid.videoHeight;
      c.getContext("2d").drawImage(vid, 0, 0);
      const a = document.createElement("a");
      a.href = c.toDataURL("image/png");
      a.download = `streamforge_frame_${Math.round(vid.currentTime)}s.png`;
      a.click();
      showToast("Saved PNG frame");
    } catch {
      showToast("Cross-origin canvas blocked");
    }
  }
});

function applyHashFocus() {
  const m = /^#focus=(.+)$/.exec(location.hash || "");
  if (m?.[1]) {
    try {
      ui.selectedId = decodeURIComponent(m[1]);
    } catch {
      ui.selectedId = m[1];
    }
  }
}

window.addEventListener("hashchange", () => {
  applyHashFocus();
  render();
});

applyHashFocus();
refreshState();
