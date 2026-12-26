import { decodeXmlEntities, parseXml } from "./xml-parser.js";

const EXTRA_HTML_ENTITIES = {
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
};

function decodeSubtitleEntities(str) {
  if (!str || !str.includes("&")) return str || "";
  const extraDecoded = str.replace(/&([a-zA-Z]+);/g, (m, name) => EXTRA_HTML_ENTITIES[name] ?? m);
  return decodeXmlEntities(extraDecoded);
}

/**
 * Zero-dependency universal subtitle converter & merger.
 * Supports WebVTT, SRT, TTML/DFXP (XML), and ASS/SSA, plus plain-text extraction.
 */

function formatMsToSrt(totalMs) {
  const clamped = Math.max(0, Math.round(totalMs));
  const h = Math.floor(clamped / 3600000);
  const m = Math.floor((clamped % 3600000) / 60000);
  const s = Math.floor((clamped % 60000) / 1000);
  const ms = clamped % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

function formatMsToVtt(totalMs) {
  return formatMsToSrt(totalMs).replace(",", ".");
}

function formatMsToAss(totalMs) {
  const clamped = Math.max(0, Math.round(totalMs));
  const h = Math.floor(clamped / 3600000);
  const m = Math.floor((clamped % 3600000) / 60000);
  const s = Math.floor((clamped % 60000) / 1000);
  const cs = Math.floor((clamped % 1000) / 10);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function formatCuesAsAss(cues) {
  const header = [
    "[Script Info]",
    "Title: StreamForge Export",
    "ScriptType: v4.00+",
    "WrapStyle: 0",
    "PlayResX: 1920",
    "PlayResY: 1080",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,40,40,40,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ].join("\n");
  const lines = cues.map((cue) => {
    const start = formatMsToAss(cue.startMs ?? parseTimestampToMs(cue.start));
    const end = formatMsToAss(cue.endMs ?? parseTimestampToMs(cue.end));
    const body = decodeSubtitleEntities(cue.body.replace(/<[^>]+>/g, ""))
      .replace(/\r?\n/g, "\\N")
      .trim();
    return `Dialogue: 0,${start},${end},Default,,0,0,0,,${body}`;
  });
  return `${header}\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

function parseTimestampToMs(ts) {
  const clean = String(ts || "").trim().split(/\s+/)[0].replace(",", ".");
  if (!clean) return 0;

  // Offset times like "12.5s" or "1500ms" or "2m"
  if (/^\d+(?:\.\d+)?ms$/i.test(clean)) return parseFloat(clean);
  if (/^\d+(?:\.\d+)?s$/i.test(clean)) return parseFloat(clean) * 1000;
  if (/^\d+(?:\.\d+)?m$/i.test(clean)) return parseFloat(clean) * 60000;
  if (/^\d+(?:\.\d+)?h$/i.test(clean)) return parseFloat(clean) * 3600000;

  const parts = clean.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
  if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
  return parts[0] * 1000;
}

function normalizeTimeToSrt(ts) {
  const clean = String(ts || "").trim().split(/\s+/)[0];
  const parts = clean.split(":");
  if (parts.length === 2) return `00:${parts[0].padStart(2, "0")}:${parts[1].replace(".", ",")}`;
  if (parts.length === 3) return `${parts[0].padStart(2, "0")}:${parts[1].padStart(2, "0")}:${parts[2].replace(".", ",")}`;
  return formatMsToSrt(parseTimestampToMs(clean));
}

function normalizeTimeToVtt(ts) {
  const clean = String(ts || "").trim().split(/\s+/)[0].replace(",", ".");
  const parts = clean.split(":");
  if (parts.length === 2) return `00:${parts[0].padStart(2, "0")}:${parts[1]}`;
  if (parts.length === 3) return `${parts[0].padStart(2, "0")}:${parts[1].padStart(2, "0")}:${parts[2]}`;
  return formatMsToVtt(parseTimestampToMs(clean));
}

export function detectSubtitleFormat(text) {
  const sample = String(text || "").replace(/^\uFEFF/, "").trimStart();
  if (!sample) return "unknown";
  if (sample.startsWith("WEBVTT")) return "vtt";
  if (/^<\?xml|^<tt\b/i.test(sample) || /<p\b[^>]*\bbegin=/i.test(sample)) return "ttml";
  if (/^\[Script Info\]/i.test(sample) || /^Dialogue:/im.test(sample)) return "ass";
  if (/\d{2}:\d{2}:\d{2},\d{3}\s*-->/.test(sample)) return "srt";
  if (/-->/.test(sample)) return "vtt";
  return "text";
}

function parseVttOrSrtCues(text) {
  const normalized = String(text || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trimEnd());
    const timingIdx = lines.findIndex((l) => l.includes("-->"));
    if (timingIdx === -1) continue;
    const [rawStart, rawEndRest] = lines[timingIdx].split("-->");
    if (!rawStart || !rawEndRest) continue;
    const start = rawStart.trim();
    const end = rawEndRest.trim().split(/\s+/)[0];
    const body = lines.slice(timingIdx + 1).join("\n").trim();
    if (!body) continue;
    cues.push({ startMs: parseTimestampToMs(start), endMs: parseTimestampToMs(end), start, end, body });
  }
  return cues;
}

function extractTtmlNodeText(node) {
  if (!node) return "";
  if (node.tag?.toLowerCase() === "br") return "\n";
  let out = node.text || "";
  for (const child of node.children || []) {
    out += extractTtmlNodeText(child);
  }
  return out;
}

function collectTtmlParagraphs(node, out = []) {
  if (!node) return out;
  if (node.tag?.toLowerCase() === "p" && (node.attrs?.begin || node.attrs?.end)) {
    const startMs = parseTimestampToMs(node.attrs.begin || "0s");
    const endMs = node.attrs.end
      ? parseTimestampToMs(node.attrs.end)
      : startMs + (node.attrs.dur ? parseTimestampToMs(node.attrs.dur) : 2500);
    const body = extractTtmlNodeText(node).replace(/[ \t]+\n/g, "\n").replace(/\n{2,}/g, "\n").trim();
    if (body) {
      out.push({ startMs, endMs, start: formatMsToVtt(startMs), end: formatMsToVtt(endMs), body });
    }
    return out;
  }
  for (const child of node.children || []) collectTtmlParagraphs(child, out);
  return out;
}

export function parseTtmlCues(ttmlText) {
  const root = parseXml(ttmlText);
  return collectTtmlParagraphs(root, []).sort((a, b) => a.startMs - b.startMs);
}

export function parseAssCues(assText) {
  const lines = String(assText || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const cues = [];
  for (const line of lines) {
    if (!/^Dialogue:\s*/i.test(line)) continue;
    const body = line.replace(/^Dialogue:\s*/i, "");
    // Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text (10 fields; Text may contain commas)
    const parts = [];
    let cursor = 0;
    for (let i = 0; i < 9; i++) {
      const comma = body.indexOf(",", cursor);
      if (comma === -1) break;
      parts.push(body.slice(cursor, comma).trim());
      cursor = comma + 1;
    }
    if (parts.length < 9) continue;
    const rawText = body.slice(cursor);
    const cleanBody = rawText
      .replace(/\{[^}]*\}/g, "") // strip override tags like {\an8} {\pos(...)}
      .replace(/\\N/g, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\\h/g, " ")
      .trim();
    if (!cleanBody) continue;
    const startMs = parseTimestampToMs(parts[1]);
    const endMs = parseTimestampToMs(parts[2]);
    cues.push({ startMs, endMs, start: formatMsToVtt(startMs), end: formatMsToVtt(endMs), body: cleanBody });
  }
  return cues.sort((a, b) => a.startMs - b.startMs);
}

function parseAnyCues(text) {
  const fmt = detectSubtitleFormat(text);
  if (fmt === "ttml") return parseTtmlCues(text);
  if (fmt === "ass") return parseAssCues(text);
  return parseVttOrSrtCues(text);
}

function formatCuesAsSrt(cues) {
  return (
    cues
      .map((cue, idx) => {
        const s = normalizeTimeToSrt(cue.start);
        const e = normalizeTimeToSrt(cue.end);
        // Preserve basic italic/bold/underline tags; strip VTT voice/class tags; decode entities
        const cleanBody = decodeSubtitleEntities(cue.body.replace(/<(?!\/?(i|b|u)\b)[^>]+>/gi, ""));
        return `${idx + 1}\n${s} --> ${e}\n${cleanBody}`;
      })
      .join("\n\n") + (cues.length ? "\n" : "")
  );
}

function formatCuesAsVtt(cues) {
  const body = cues
    .map((cue) => `${normalizeTimeToVtt(cue.start)} --> ${normalizeTimeToVtt(cue.end)}\n${cue.body}`)
    .join("\n\n");
  return `WEBVTT\n\n${body}${cues.length ? "\n" : ""}`;
}

export function vttToSrt(vttText) {
  return formatCuesAsSrt(parseVttOrSrtCues(vttText));
}

export function srtToVtt(srtText) {
  return formatCuesAsVtt(parseVttOrSrtCues(srtText));
}

export function ttmlToVtt(ttmlText) {
  return formatCuesAsVtt(parseTtmlCues(ttmlText));
}

export function ttmlToSrt(ttmlText) {
  return formatCuesAsSrt(parseTtmlCues(ttmlText));
}

export function assToVtt(assText) {
  return formatCuesAsVtt(parseAssCues(assText));
}

export function assToSrt(assText) {
  return formatCuesAsSrt(parseAssCues(assText));
}

export function convertSubtitle(text, targetFormat = "srt") {
  const cues = parseAnyCues(text);
  const fmt = String(targetFormat || "srt").toLowerCase();
  if (fmt === "vtt") return formatCuesAsVtt(cues);
  if (fmt === "ass" || fmt === "ssa") return formatCuesAsAss(cues);
  if (fmt === "txt" || fmt === "text") return extractSubtitlePlainText(text);
  return formatCuesAsSrt(cues);
}

export function extractSubtitlePlainText(text) {
  const cues = parseAnyCues(text);
  const lines = [];
  for (const cue of cues) {
    const clean = decodeSubtitleEntities(cue.body.replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) continue;
    if (lines[lines.length - 1] !== clean) lines.push(clean);
  }
  return lines.join("\n");
}

export function mergeVttSegments(vttChunks) {
  const seen = new Set();
  const mergedCues = [];

  for (const chunk of vttChunks) {
    const cues = parseAnyCues(chunk);
    for (const cue of cues) {
      const key = `${normalizeTimeToVtt(cue.start)}|${normalizeTimeToVtt(cue.end)}|${cue.body}`;
      if (seen.has(key)) continue;
      seen.add(key);
      mergedCues.push({
        startMs: cue.startMs,
        start: normalizeTimeToVtt(cue.start),
        end: normalizeTimeToVtt(cue.end),
        body: cue.body,
      });
    }
  }

  mergedCues.sort((a, b) => a.startMs - b.startMs);
  return formatCuesAsVtt(mergedCues);
}
