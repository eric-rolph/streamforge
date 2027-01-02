/**
 * Safe cross-platform filename template renderer.
 * Handles illegal characters, Windows reserved device names, and length caps.
 */

const RESERVED_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

export function cleanSocialTitle(value) {
  let s = String(value ?? "");
  try {
    s = s.normalize("NFKC");
  } catch {
    // ignore
  }
  return s
    .replace(/\s+on\s+(?:Instagram|X|Twitter|TikTok|Facebook|Reddit|Threads):\s*["“”]?/gi, " - ")
    .replace(/["“”]/g, "")
    .replace(/\s*-\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeSegment(value, fallback = "media") {
  let s = String(value ?? "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "");

  if (!s) s = fallback;
  const stem = s.split(".")[0].toUpperCase();
  if (RESERVED_NAMES.has(stem)) {
    s = `_${s}`;
  }
  return s;
}

export function sanitizeFilename(name, maxLen = 140) {
  let cleaned = sanitizeSegment(name, "streamforge_media");
  if (cleaned.length <= maxLen) return cleaned;

  const dot = cleaned.lastIndexOf(".");
  if (dot > 0 && cleaned.length - dot <= 8) {
    const ext = cleaned.slice(dot);
    const stem = cleaned.slice(0, maxLen - ext.length).replace(/[\s._-]+$/g, "");
    return (stem || "streamforge_media") + ext;
  }
  return cleaned.slice(0, maxLen).replace(/[\s._-]+$/g, "");
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function renderFilename(template, meta = {}) {
  const now = meta.now instanceof Date ? meta.now : new Date();
  const date = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const time = `${pad2(now.getHours())}-${pad2(now.getMinutes())}-${pad2(now.getSeconds())}`;
  const timestamp = String(Math.floor(now.getTime() / 1000));

  let domain = meta.domain || "";
  if (!domain && meta.pageUrl) {
    try {
      domain = new URL(meta.pageUrl).hostname.replace(/^www\./, "");
    } catch {
      domain = "";
    }
  }

  const ext = String(meta.ext || "mp4").replace(/^\./, "").toLowerCase();
  const tokens = {
    title: sanitizeSegment(cleanSocialTitle(meta.title || "video"), "video").slice(0, 96),
    domain: sanitizeSegment(domain || "web", "web"),
    resolution: sanitizeSegment(meta.resolution || (meta.height ? `${meta.height}p` : ""), ""),
    height: meta.height ? String(meta.height) : "",
    width: meta.width ? String(meta.width) : "",
    codec: sanitizeSegment(meta.codec || "", ""),
    ext,
    date,
    time,
    timestamp,
    index: meta.index !== undefined ? String(meta.index) : "",
    type: sanitizeSegment(meta.type || "", ""),
    lang: sanitizeSegment(meta.lang || "", ""),
  };

  let out = String(template || "{title} [{resolution}].{ext}").replace(
    /\{([a-zA-Z0-9_]+)\}/g,
    (_, key) => (key in tokens ? tokens[key] : "")
  );

  // Clean up empty brackets / double separators created by missing optional tokens
  out = out
    .replace(/\[\s*\]/g, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+\./g, ".")
    .replace(/[-_]\s*\./g, ".")
    .trim();

  if (!out || out === `.${ext}`) {
    out = `${tokens.title}.${ext}`;
  }
  if (!out.toLowerCase().endsWith(`.${ext}`)) {
    out = `${out}.${ext}`;
  }

  // Handle optional subfolder prefix cleanly
  const folder = meta.folder ? sanitizeSegment(meta.folder, "") : "";
  const file = sanitizeFilename(out, 140);
  return folder ? `${folder}/${file}` : file;
}
