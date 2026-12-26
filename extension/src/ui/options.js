import { DEFAULT_SETTINGS, MSG } from "../core/constants.js";
import { renderFilename } from "../core/filename-template.js";
import { icon } from "./icons.js";

const root = document.getElementById("options-root");
let settings = { ...DEFAULT_SETTINGS };
let companion = { available: false, ffmpegVersion: "", ffprobeAvailable: false, hostVersion: "" };
let diagnostics = null;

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
        if (chrome.runtime.lastError) resolve({ ok: false });
        else resolve(res || { ok: false });
      });
    } catch {
      resolve({ ok: false });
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

let toastTimer = null;
function toast(text) {
  let el = document.getElementById("sf-toast");
  if (!el) {
    el = h("div", { id: "sf-toast", class: "toast", role: "status" });
    document.body.appendChild(el);
  }
  el.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 2200);
}

function sanitizeImportedSettings(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, def] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(k in raw)) continue;
    const val = raw[k];
    if (Array.isArray(def)) {
      if (Array.isArray(val)) out[k] = val.map((x) => String(x || "").trim()).filter(Boolean);
    } else if (typeof def === "boolean") {
      if (typeof val === "boolean") out[k] = val;
    } else if (typeof def === "number") {
      if (typeof val === "number" && Number.isFinite(val)) out[k] = val;
    } else if (typeof def === "string") {
      if (typeof val === "string") out[k] = val;
    }
  }
  return out;
}

async function savePatch(patch) {
  settings = { ...settings, ...patch };
  applyTheme(settings.theme);
  await sendMsg(MSG.SET_SETTINGS, { settings: patch });
  toast("Saved");
}

function makeToggle(checked, onChange, ariaLabel) {
  const input = h("input", {
    type: "checkbox",
    checked,
    "aria-label": ariaLabel,
    onChange: (e) => onChange(e.target.checked),
  });
  return h("label", { class: "switch" }, [input, h("span", { class: "switch-slider" })]);
}

function updatePreview() {
  const preview = document.getElementById("sf-template-preview");
  if (!preview) return;
  preview.textContent = renderFilename(settings.filenameTemplate, {
    title: "Alpine Sunrise Documentary",
    domain: "example.org",
    resolution: "1080p",
    width: 1920,
    height: 1080,
    codec: "H.264",
    ext: "mp4",
    folder: settings.saveFolderPrefix,
  });
}

function render() {
  const extId = chrome.runtime?.id || "<YOUR_EXTENSION_ID>";
  const installCmd = `.\\companion\\install-windows.ps1 -ExtensionId ${extId}`;
  const tokens = ["{title}", "{domain}", "{resolution}", "{codec}", "{date}", "{time}", "{ext}"];

  root.replaceChildren(
    h("header", { class: "options-header" }, [
      h("div", { class: "options-brand" }, [
        h("img", { src: "../../icons/icon128.png", alt: "StreamForge icon" }),
        h("div", {}, [
          h("h1", { text: "StreamForge Settings" }),
          h("p", { text: "Free, local-first media downloader — no account, no watermarks, no cooldowns." }),
        ]),
      ]),
      h(
        "span",
        { class: `engine-pill ${companion.available ? "is-turbo" : "is-browser"}` },
        [
          h("span", { class: "dot" }),
          companion.available ? `FFmpeg ${companion.ffmpegVersion || "Connected"}` : "In-Browser Mode",
        ]
      ),
    ]),

    // General & Appearance
    h("section", { class: "settings-card" }, [
      h("h2", { text: "General & appearance" }),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Theme" }),
          h("span", { text: "Match your workstation lighting." }),
        ]),
        h(
          "select",
          {
            class: "select-compact",
            onChange: (e) => savePatch({ theme: e.target.value }),
          },
          [
            h("option", { value: "dark", selected: settings.theme === "dark", text: "Dark Studio" }),
            h("option", { value: "light", selected: settings.theme === "light", text: "Light Desk" }),
            h("option", { value: "system", selected: settings.theme === "system", text: "Follow system" }),
          ]
        ),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Download engine" }),
          h("span", { text: "Auto uses FFmpeg Turbo for streams when connected, otherwise runs in-browser." }),
        ]),
        h(
          "select",
          {
            class: "select-compact",
            onChange: (e) => savePatch({ preferredEngine: e.target.value }),
          },
          [
            h("option", { value: "auto", selected: settings.preferredEngine === "auto", text: "Auto (recommended)" }),
            h("option", { value: "browser", selected: settings.preferredEngine === "browser", text: "Always in-browser" }),
            h("option", { value: "companion", selected: settings.preferredEngine === "companion", text: "Prefer FFmpeg" }),
          ]
        ),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Completion notifications" }),
          h("span", { text: "Show a subtle browser notification when downloads finish." }),
        ]),
        makeToggle(settings.notifications, (v) => savePatch({ notifications: v }), "Completion notifications"),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Show raw segments" }),
          h("span", { text: "Display individual .ts and .m4s chunks in the Media list for debugging." }),
        ]),
        makeToggle(settings.showRawSegments, (v) => savePatch({ showRawSegments: v }), "Show raw segments"),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Floating video quick-grab button" }),
          h("span", { text: "Show a discreet Save / Studio pill when hovering videos on web pages." }),
        ]),
        makeToggle(settings.floatingOverlay !== false, (v) => savePatch({ floatingOverlay: v }), "Floating video button"),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Autoplay video mini-thumbnails" }),
          h("span", { text: "Stream muted low-bitrate previews inside thumbnails while the list is open (pauses off-screen to save CPU)." }),
        ]),
        makeToggle(settings.autoplayThumbnails !== false, (v) => savePatch({ autoplayThumbnails: v }), "Autoplay video mini-thumbnails"),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Follow page scroll in Side Panel" }),
          h("span", { text: "Highlight and scroll to the video you are currently viewing as you browse feeds." }),
        ]),
        makeToggle(settings.followPageScroll !== false, (v) => savePatch({ followPageScroll: v }), "Follow page scroll"),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "OPFS zero-RAM streaming" }),
          h("span", { text: "Spill large downloads (>48 MB) to origin-private disk to keep browser memory low." }),
        ]),
        makeToggle(settings.useOpfsStreaming !== false, (v) => savePatch({ useOpfsStreaming: v }), "OPFS streaming"),
      ]),
    ]),

    // Filenames & folders
    h("section", { class: "settings-card" }, [
      h("h2", { text: "Filenames & folders" }),
      h("div", { class: "setting-row-col" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Subfolder inside Downloads" }),
          h("span", { text: "Leave blank to save directly into Chrome's default Downloads folder." }),
        ]),
        h("input", {
          type: "text",
          class: "text-input",
          value: settings.saveFolderPrefix || "",
          onInput: (e) => {
            settings.saveFolderPrefix = e.target.value.trim();
            updatePreview();
          },
          onChange: (e) => savePatch({ saveFolderPrefix: e.target.value.trim() }),
        }),
      ]),
      h("div", { class: "setting-row-col" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Filename template" }),
          h("span", { text: "Illegal characters and Windows reserved names are sanitized automatically." }),
        ]),
        h("input", {
          type: "text",
          id: "sf-template-input",
          class: "text-input",
          value: settings.filenameTemplate || "",
          onInput: (e) => {
            settings.filenameTemplate = e.target.value;
            updatePreview();
          },
          onChange: (e) => savePatch({ filenameTemplate: e.target.value }),
        }),
        h(
          "div",
          { class: "token-row" },
          tokens.map((tok) =>
            h("button", {
              class: "chip",
              text: tok,
              onClick: () => {
                const inp = document.getElementById("sf-template-input");
                if (!inp) return;
                inp.value = `${inp.value} ${tok}`.trim();
                settings.filenameTemplate = inp.value;
                updatePreview();
                savePatch({ filenameTemplate: inp.value });
              },
            })
          )
        ),
        h("div", { id: "sf-template-preview", class: "preview-box" }),
      ]),
    ]),

    // Performance & Filters
    h("section", { class: "settings-card" }, [
      h("h2", { text: "Performance & noise filters" }),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { id: "sf-conc-label", text: `Stream segment threads: ${settings.concurrency}` }),
          h("span", { text: "Parallel HLS/DASH chunk downloads in standalone browser mode (1–16)." }),
        ]),
        h("input", {
          type: "range",
          min: "1",
          max: "16",
          value: String(settings.concurrency),
          onInput: (e) => {
            const val = Number(e.target.value);
            settings.concurrency = val;
            document.getElementById("sf-conc-label").textContent = `Stream segment threads: ${val}`;
          },
          onChange: (e) => savePatch({ concurrency: Number(e.target.value) }),
        }),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { id: "sf-range-label", text: `HTTP Range Turbo connections: ${settings.httpRangeConnections || 4}` }),
          h("span", { text: "Parallel byte-range connections for direct MP4/MKV/ZIP downloads (1–8)." }),
        ]),
        h("input", {
          type: "range",
          min: "1",
          max: "8",
          value: String(settings.httpRangeConnections || 4),
          onInput: (e) => {
            const val = Number(e.target.value);
            settings.httpRangeConnections = val;
            document.getElementById("sf-range-label").textContent = `HTTP Range Turbo connections: ${val}`;
          },
          onChange: (e) => savePatch({ httpRangeConnections: Number(e.target.value) }),
        }),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Prefer GPU hardware acceleration (NVENC / QSV / AMF)" }),
          h("span", { text: "Use GPU encoders when transcoding or precise-trimming via the FFmpeg Companion." }),
        ]),
        makeToggle(settings.preferHwAccel !== false, (v) => savePatch({ preferHwAccel: v }), "Hardware acceleration"),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "EBU R128 loudness normalization" }),
          h("span", { text: "Apply FFmpeg loudnorm filter to level audio volume consistently on export." }),
        ]),
        makeToggle(Boolean(settings.normalizeAudio), (v) => savePatch({ normalizeAudio: v }), "Loudness normalization"),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Minimum direct video size" }),
          h("span", { text: "Ignore tiny preload clips and tracking videos below this size." }),
        ]),
        h(
          "select",
          {
            class: "select-compact",
            onChange: (e) => savePatch({ minMediaSizeBytes: Number(e.target.value) }),
          },
          [
            h("option", { value: "0", selected: settings.minMediaSizeBytes === 0, text: "No minimum" }),
            h("option", { value: "65536", selected: settings.minMediaSizeBytes === 65536, text: "64 KB" }),
            h("option", { value: "262144", selected: settings.minMediaSizeBytes === 262144, text: "256 KB" }),
            h("option", { value: "1048576", selected: settings.minMediaSizeBytes === 1048576, text: "1 MB" }),
          ]
        ),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Ignore ad & tracker domains" }),
          h("span", { text: "Keeps your media list clean by filtering known advertising video servers." }),
        ]),
        makeToggle(settings.ignoreAdDomains, (v) => savePatch({ ignoreAdDomains: v }), "Ignore ad domains"),
      ]),
      h("div", { class: "setting-row-col" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Custom blocked domains" }),
          h("span", { text: "One hostname per line (for example: ads.example.com)." }),
        ]),
        h("textarea", {
          class: "textarea-input",
          value: (settings.blacklistDomains || []).join("\n"),
          placeholder: "tracker.example.com",
          onChange: (e) => {
            const list = e.target.value
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            savePatch({ blacklistDomains: list });
          },
        }),
      ]),
      h("div", { class: "setting-row-col" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Hidden hover-pill sites" }),
          h("span", { text: "Sites where the floating Quick-Grab pill is hidden (media detection stays active)." }),
        ]),
        h("textarea", {
          class: "textarea-input",
          id: "sf-hidden-overlay-domains",
          value: (settings.hiddenOverlayDomains || []).join("\n"),
          placeholder: "example.com",
          onChange: (e) => {
            const list = e.target.value
              .split(/\r?\n/)
              .map((s) => s.trim().toLowerCase())
              .filter(Boolean);
            savePatch({ hiddenOverlayDomains: list });
          },
        }),
      ]),
    ]),

    // Optional FFmpeg Native Companion
    h("section", { class: "settings-card" }, [
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("h2", { text: "Optional FFmpeg Companion (100% free)" }),
          h("span", {
            text: companion.available
              ? `Connected — FFmpeg ${companion.ffmpegVersion || "detected"}${companion.hwEncoders?.length ? ` · GPU: ${companion.hwEncoders.join(", ")}` : ""}${companion.ytDlpAvailable ? ` · yt-dlp ${companion.ytDlpVersion}` : ""}.`
              : "Not installed yet. Built-in pure-JS remuxing + bundled ffmpeg.wasm already handle MP4, M4A, MKV, MOV, WebM, GIF, MP3, FLAC, WAV, Opus, trimming, and loudnorm with zero install! Add the optional free native companion to unlock NVIDIA NVENC GPU encoding and files over 256 MB.",
          }),
        ]),
        h(
          "button",
          {
            class: "btn-ghost",
            onClick: async () => {
              if (chrome.permissions?.request) {
                await chrome.permissions.request({ permissions: ["nativeMessaging"] }).catch(() => {});
              }
              const res = await sendMsg(MSG.CHECK_COMPANION);
              if (res.companion) companion = res.companion;
              toast(companion.available ? "Companion connected" : "Companion not found");
              render();
            },
          },
          [icon("refresh", 12), companion.permissionMissing ? "Enable & test" : "Re-test"]
        ),
      ]),
      h("div", { class: "setting-row-col" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Windows PowerShell installer (no admin required)" }),
          h("span", { text: "Run inside the streamforge-extension folder:" }),
        ]),
        h("div", { class: "code-cmd", text: installCmd }),
        h("div", { class: "inspector-actions" }, [
          h(
            "button",
            {
              class: "btn-primary",
              onClick: async () => {
                try {
                  await navigator.clipboard.writeText(installCmd);
                  toast("Copied installer command");
                } catch {
                  toast("Could not copy command");
                }
              },
            },
            [icon("copy", 13), "Copy install command"]
          ),
        ]),
      ]),
    ]),

    // Optional Permissions, Backup & Diagnostics
    h("section", { class: "settings-card" }, [
      h("h2", { text: "Optional permissions, backup & diagnostics" }),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Desktop notifications permission" }),
          h("span", {
            text: diagnostics?.optionalPermissions?.notifications
              ? "Granted — completion alerts active."
              : "Not granted (requested only when you opt in).",
          }),
        ]),
        h("button", {
          class: "btn-ghost",
          text: diagnostics?.optionalPermissions?.notifications ? "Granted" : "Allow alerts",
          onClick: async () => {
            if (chrome.permissions?.request) {
              await chrome.permissions.request({ permissions: ["notifications"] }).catch(() => {});
              await refreshDiagnostics();
              render();
            }
          },
        }),
      ]),
      h("div", { class: "diag-grid" }, [
        h("div", { class: "diag-cell" }, [
          h("div", { class: "k", text: "Version" }),
          h("div", { class: "v", text: diagnostics?.version || "4.6.0" }),
        ]),
        h("div", { class: "diag-cell" }, [
          h("div", { class: "k", text: "Tracked tabs" }),
          h("div", { class: "v", text: String(diagnostics?.trackedTabs ?? 0) }),
        ]),
        h("div", { class: "diag-cell" }, [
          h("div", { class: "k", text: "Active DNR rules" }),
          h("div", { class: "v", text: String(diagnostics?.activeDnrRules ?? 0) }),
        ]),
        h("div", { class: "diag-cell" }, [
          h("div", { class: "k", text: "Storage used" }),
          h("div", { class: "v", text: `${((diagnostics?.storageBytes || 0) / 1024).toFixed(1)} KB` }),
        ]),
      ]),
      h("div", { class: "inspector-actions" }, [
        h("button", {
          class: "btn-ghost",
          text: "Export settings JSON",
          onClick: () => {
            const blob = new Blob([JSON.stringify(settings, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = "streamforge-settings.json";
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            toast("Exported settings");
          },
        }),
        h("button", {
          class: "btn-ghost",
          text: "Import settings JSON",
          onClick: () => {
            const inp = document.createElement("input");
            inp.type = "file";
            inp.accept = ".json,application/json";
            inp.addEventListener("change", async () => {
              const f = inp.files?.[0];
              if (!f) return;
              try {
                const parsed = JSON.parse(await f.text());
                const clean = sanitizeImportedSettings(parsed);
                if (!clean) {
                  toast("Invalid settings JSON object");
                  return;
                }
                settings = { ...DEFAULT_SETTINGS, ...settings, ...clean };
                await savePatch(clean);
                render();
              } catch {
                toast("Invalid JSON file");
              }
            });
            inp.click();
          },
        }),
        h("button", {
          class: "btn-ghost",
          text: "Reset to defaults",
          onClick: async () => {
            const res = await sendMsg(MSG.RESET_SETTINGS);
            if (res.ok && res.settings) {
              settings = res.settings;
              applyTheme(settings.theme);
              toast("Settings reset");
              render();
            }
          },
        }),
      ]),
    ]),

    // Keyboard shortcuts & privacy
    h("section", { class: "settings-card" }, [
      h("h2", { text: "Keyboard shortcuts & privacy" }),
      h("div", { class: "setting-row" }, [
        h("span", { text: "Open Side Panel / Quick-download top stream" }),
        h("span", {}, [h("span", { class: "kbd", text: "Alt+Shift+D" }), "  ", h("span", { class: "kbd", text: "Alt+Shift+S" })]),
      ]),
      h("div", { class: "setting-row" }, [
        h("span", { text: "Studio Monitor: Play/Pause · Set In · Set Out · Snap PNG" }),
        h("span", {}, [
          h("span", { class: "kbd", text: "Space" }),
          " ",
          h("span", { class: "kbd", text: "I" }),
          " ",
          h("span", { class: "kbd", text: "O" }),
          " ",
          h("span", { class: "kbd", text: "S" }),
        ]),
      ]),
      h("p", {
        style: "margin:0;font-size:12px;color:var(--text-secondary);",
        text: "Privacy guarantee: StreamForge runs 100% locally in your browser with zero analytics, zero tracking, zero external servers, and zero DRM bypass.",
      }),
    ])
  );

  updatePreview();
}

async function refreshDiagnostics() {
  const res = await sendMsg(MSG.GET_DIAGNOSTICS);
  if (res.ok && res.diagnostics) diagnostics = res.diagnostics;
}

(async () => {
  const res = await sendMsg(MSG.GET_STATE);
  if (res.ok && res.state) {
    settings = { ...DEFAULT_SETTINGS, ...res.state.settings };
    companion = res.state.companion || companion;
    applyTheme(settings.theme);
  }
  await refreshDiagnostics();
  render();
})();
