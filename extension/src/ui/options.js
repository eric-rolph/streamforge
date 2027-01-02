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
    else if (k === "open") {
      if (v) el.open = true;
    } else el.setAttribute(k, String(v));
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
    onChange: (e) => onChange(e.target.checked, input),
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
  const version = diagnostics?.version || "4.6.2";

  root.replaceChildren(
    h("header", { class: "options-header" }, [
      h("div", { class: "options-brand" }, [
        h("img", { src: "../../icons/icon128.png", alt: "StreamForge icon" }),
        h("div", {}, [
          h("h1", { text: "StreamForge Settings" }),
          h("p", { text: `Version ${version} · Runs locally in Chrome` }),
        ]),
      ]),
      h(
        "span",
        { class: `engine-pill ${companion.available ? "is-turbo" : "is-browser"}` },
        [
          h("span", { class: "dot" }),
          companion.available ? `FFmpeg ${companion.ffmpegVersion || "Connected"}` : "Built-in FFmpeg",
        ]
      ),
    ]),

    // 1. General
    h("section", { class: "settings-card" }, [
      h("h2", { text: "General" }),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Theme" }),
        ]),
        h(
          "select",
          {
            class: "select-compact",
            "aria-label": "Theme",
            onChange: (e) => savePatch({ theme: e.target.value }),
          },
          [
            h("option", { value: "dark", selected: settings.theme === "dark", text: "Dark" }),
            h("option", { value: "light", selected: settings.theme === "light", text: "Light" }),
            h("option", { value: "system", selected: settings.theme === "system", text: "System" }),
          ]
        ),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Hover button on videos" }),
          h("span", { text: "Show a Save button when you hover over videos on a page." }),
        ]),
        makeToggle(settings.floatingOverlay !== false, (v) => savePatch({ floatingOverlay: v }), "Hover button on videos"),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Autoplay video previews" }),
          h("span", { text: "Play muted previews in Media, Queue, and History while open. Pauses off-screen." }),
        ]),
        makeToggle(settings.autoplayThumbnails !== false, (v) => savePatch({ autoplayThumbnails: v }), "Autoplay video previews"),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Follow videos while scrolling" }),
          h("span", { text: "Highlight and jump to the video in view in the Side Panel." }),
        ]),
        makeToggle(settings.followPageScroll !== false, (v) => savePatch({ followPageScroll: v }), "Follow videos while scrolling"),
      ]),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Download notifications" }),
          h("span", { text: "Notify when a download finishes." }),
        ]),
        makeToggle(
          Boolean(settings.notifications),
          async (v, inputEl) => {
            if (v && chrome.permissions?.request) {
              const granted = await chrome.permissions.request({ permissions: ["notifications"] }).catch(() => false);
              if (!granted) {
                inputEl.checked = false;
                toast("Notification permission not granted");
                render();
                return;
              }
            }
            await savePatch({ notifications: v });
            await refreshDiagnostics();
          },
          "Download notifications"
        ),
      ]),
    ]),

    // 2. Files & exports
    h("section", { class: "settings-card" }, [
      h("h2", { text: "Files & exports" }),
      h("div", { class: "setting-row-col" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Download subfolder" }),
          h("span", { text: "Folder inside Chrome Downloads. Leave blank to save directly to Downloads." }),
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
          h("span", { text: "Invalid filename characters are removed automatically." }),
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
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Normalize audio volume" }),
          h("span", { text: "Even out loud and quiet audio on export (EBU R128; re-encodes audio)." }),
        ]),
        makeToggle(Boolean(settings.normalizeAudio), (v) => savePatch({ normalizeAudio: v }), "Normalize audio volume"),
      ]),
    ]),

    // 3. Filters & sites
    h("section", { class: "settings-card" }, [
      h("h2", { text: "Filters & sites" }),
      h("div", { class: "setting-row" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Minimum direct video size" }),
          h("span", { text: "Ignore tiny preload clips and tracking videos below this size." }),
        ]),
        h(
          "select",
          {
            class: "select-compact",
            "aria-label": "Minimum direct video size",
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
          h("strong", { text: "Hide ad videos" }),
          h("span", { text: "Skip videos loaded from common ad servers." }),
        ]),
        makeToggle(settings.ignoreAdDomains, (v) => savePatch({ ignoreAdDomains: v }), "Hide ad videos"),
      ]),
      h("div", { class: "setting-row-col" }, [
        h("div", { class: "setting-copy" }, [
          h("strong", { text: "Blocked sites" }),
          h("span", { text: "Never detect media from these domains. One per line (example: ads.example.com)." }),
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
          h("strong", { text: "Sites with hover button hidden" }),
          h("span", { text: "Hide the hover Save button on these domains while keeping media detection active. One per line." }),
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

    // 4. Local FFmpeg companion (optional)
    h("details", { class: "settings-card settings-details", open: Boolean(companion.available) }, [
      h("summary", {}, [
        h("span", { text: "Local FFmpeg companion (optional)" }),
        h("span", { class: "summary-meta" }, [
          h("span", { text: companion.available ? "Connected" : "Not installed" }),
          h("span", { class: "summary-chevron" }, [icon("chevronDown", 14)]),
        ]),
      ]),
      h("div", { class: "settings-details-body" }, [
        h("div", { class: "setting-row" }, [
          h("div", { class: "setting-copy" }, [
            h("span", {
              text: companion.available
                ? `Connected: FFmpeg ${companion.ffmpegVersion || "detected"}${companion.hwEncoders?.length ? ` · GPU: ${companion.hwEncoders.join(", ")}` : ""}.`
                : "Chrome's built-in FFmpeg already handles conversions, trimming, and audio extraction. Install the desktop companion only if you need GPU encoding or files over 256 MB.",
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
        h("div", { class: "setting-row" }, [
          h("div", { class: "setting-copy" }, [
            h("strong", { text: "Download engine" }),
            h("span", { text: "Choose whether to use the local companion when connected." }),
          ]),
          h(
            "select",
            {
              class: "select-compact",
              "aria-label": "Download engine",
              onChange: (e) => savePatch({ preferredEngine: e.target.value }),
            },
            [
              h("option", { value: "auto", selected: settings.preferredEngine === "auto", text: "Automatic" }),
              h("option", { value: "browser", selected: settings.preferredEngine === "browser", text: "Browser only" }),
              h("option", { value: "companion", selected: settings.preferredEngine === "companion", text: "Native FFmpeg" }),
            ]
          ),
        ]),
        h("div", { class: "setting-row" }, [
          h("div", { class: "setting-copy" }, [
            h("strong", { text: "Use GPU encoding (NVENC / QSV / AMF)" }),
            h("span", { text: "Applies when converting or trimming through the desktop companion." }),
          ]),
          makeToggle(settings.preferHwAccel !== false, (v) => savePatch({ preferHwAccel: v }), "Use GPU encoding"),
        ]),
        h("div", { class: "setting-row-col" }, [
          h("div", { class: "setting-copy" }, [
            h("strong", { text: "Windows PowerShell setup (no admin required)" }),
            h("span", {}, [
              h("a", {
                class: "settings-link",
                href: "https://github.com/eric-rolph/streamforge/tree/main/companion",
                target: "_blank",
                rel: "noopener",
                text: "Download the companion folder from GitHub",
              }),
              ", then run:",
            ]),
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
                    toast("Copied command");
                  } catch {
                    toast("Could not copy command");
                  }
                },
              },
              [icon("copy", 13), "Copy command"]
            ),
          ]),
        ]),
      ]),
    ]),

    // 5. Advanced & diagnostics
    h("details", { class: "settings-card settings-details" }, [
      h("summary", {}, [
        h("span", { text: "Advanced & diagnostics" }),
        h("span", { class: "summary-meta" }, [
          h("span", { class: "summary-chevron" }, [icon("chevronDown", 14)]),
        ]),
      ]),
      h("div", { class: "settings-details-body" }, [
        h("div", { class: "setting-row" }, [
          h("div", { class: "setting-copy" }, [
            h("strong", { id: "sf-conc-label", text: `Stream parallel chunks: ${settings.concurrency}` }),
            h("span", { text: "Simultaneous segment downloads for HLS and DASH streams." }),
          ]),
          h("input", {
            type: "range",
            min: "1",
            max: "16",
            value: String(settings.concurrency),
            onInput: (e) => {
              const val = Number(e.target.value);
              settings.concurrency = val;
              document.getElementById("sf-conc-label").textContent = `Stream parallel chunks: ${val}`;
            },
            onChange: (e) => savePatch({ concurrency: Number(e.target.value) }),
          }),
        ]),
        h("div", { class: "setting-row" }, [
          h("div", { class: "setting-copy" }, [
            h("strong", { id: "sf-range-label", text: `Direct download connections: ${settings.httpRangeConnections || 4}` }),
            h("span", { text: "Parallel byte-range connections for direct video files." }),
          ]),
          h("input", {
            type: "range",
            min: "1",
            max: "8",
            value: String(settings.httpRangeConnections || 4),
            onInput: (e) => {
              const val = Number(e.target.value);
              settings.httpRangeConnections = val;
              document.getElementById("sf-range-label").textContent = `Direct download connections: ${val}`;
            },
            onChange: (e) => savePatch({ httpRangeConnections: Number(e.target.value) }),
          }),
        ]),
        h("div", { class: "setting-row" }, [
          h("div", { class: "setting-copy" }, [
            h("strong", { text: "Stream large downloads to disk" }),
            h("span", { text: "Write files over 48 MB directly to browser storage to keep memory usage low." }),
          ]),
          makeToggle(settings.useOpfsStreaming !== false, (v) => savePatch({ useOpfsStreaming: v }), "Stream large downloads to disk"),
        ]),
        h("div", { class: "setting-row" }, [
          h("div", { class: "setting-copy" }, [
            h("strong", { text: "Show raw stream segments" }),
            h("span", { text: "List individual .ts and .m4s chunks in Media for debugging." }),
          ]),
          makeToggle(settings.showRawSegments, (v) => savePatch({ showRawSegments: v }), "Show raw stream segments"),
        ]),
        h("div", { class: "diag-grid" }, [
          h("div", { class: "diag-cell" }, [
            h("div", { class: "k", text: "Version" }),
            h("div", { class: "v", text: version }),
          ]),
          h("div", { class: "diag-cell" }, [
            h("div", { class: "k", text: "Tracked tabs" }),
            h("div", { class: "v", text: String(diagnostics?.trackedTabs ?? 0) }),
          ]),
          h("div", { class: "diag-cell" }, [
            h("div", { class: "k", text: "Active header rules" }),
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
            text: "Export settings",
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
            text: "Import settings",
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
            text: "Reset defaults",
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
    ]),

    // 6. Shortcuts & privacy
    h("section", { class: "settings-card" }, [
      h("h2", { text: "Shortcuts & privacy" }),
      h("div", { class: "setting-row" }, [
        h("span", { text: "Open Side Panel / Download top video" }),
        h("span", {}, [h("span", { class: "kbd", text: "Alt+Shift+D" }), "  ", h("span", { class: "kbd", text: "Alt+Shift+S" })]),
      ]),
      h("div", { class: "setting-row" }, [
        h("span", { text: "Dashboard player: Play/Pause · In · Out · Snap PNG" }),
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
        text: "StreamForge runs locally in Chrome. No accounts, analytics, external servers, or DRM bypass.",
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