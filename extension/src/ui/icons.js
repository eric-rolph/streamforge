/**
 * Crisp 16px SVG icon builders using DOM namespaces (100% MV3 CSP-safe).
 */

const SVG_NS = "http://www.w3.org/2000/svg";

const PATHS = {
  download: [
    ["path", { d: "M12 3v11" }],
    ["path", { d: "M7.5 9.5 12 14l4.5-4.5" }],
    ["path", { d: "M5 19h14" }],
  ],
  record: [
    ["circle", { cx: "12", cy: "12", r: "6", fill: "currentColor", stroke: "none" }],
  ],
  stop: [
    ["rect", { x: "6.5", y: "6.5", width: "11", height: "11", rx: "2", fill: "currentColor", stroke: "none" }],
  ],
  pause: [
    ["rect", { x: "6.5", y: "5.5", width: "3.5", height: "13", rx: "1", fill: "currentColor", stroke: "none" }],
    ["rect", { x: "14", y: "5.5", width: "3.5", height: "13", rx: "1", fill: "currentColor", stroke: "none" }],
  ],
  play: [
    ["path", { d: "M7.5 5.5 18 12l-10.5 6.5z", fill: "currentColor", stroke: "none" }],
  ],
  sidepanel: [
    ["rect", { x: "3", y: "4", width: "18", height: "16", rx: "2.5" }],
    ["path", { d: "M14.5 4v16" }],
  ],
  refresh: [
    ["path", { d: "M20 12a8 8 0 1 1-2.34-5.66" }],
    ["path", { d: "M20 4v5h-5" }],
  ],
  settings: [
    ["circle", { cx: "12", cy: "12", r: "3" }],
    ["path", { d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" }],
  ],
  sun: [
    ["circle", { cx: "12", cy: "12", r: "4" }],
    ["path", { d: "M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" }],
  ],
  moon: [
    ["path", { d: "M21 12.8A8.5 8.5 0 1 1 11.2 3a6.5 6.5 0 0 0 9.8 9.8z" }],
  ],
  chevronDown: [
    ["path", { d: "m6 9 6 6 6-6" }],
  ],
  chevronUp: [
    ["path", { d: "m18 15-6-6-6 6" }],
  ],
  copy: [
    ["rect", { x: "9", y: "9", width: "11", height: "11", rx: "2" }],
    ["path", { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" }],
  ],
  check: [
    ["path", { d: "m5 12 4.5 4.5L19 7" }],
  ],
  folder: [
    ["path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }],
  ],
  trash: [
    ["path", { d: "M4 7h16" }],
    ["path", { d: "M9 7V4h6v3" }],
    ["path", { d: "M6 7l1 13h10l1-13" }],
  ],
  x: [
    ["path", { d: "M6 6l12 12M18 6 6 18" }],
  ],
  lock: [
    ["rect", { x: "5", y: "11", width: "14", height: "10", rx: "2" }],
    ["path", { d: "M8 11V8a4 4 0 0 1 8 0v3" }],
  ],
  scissors: [
    ["circle", { cx: "6", cy: "6", r: "2.5" }],
    ["circle", { cx: "6", cy: "18", r: "2.5" }],
    ["path", { d: "M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12" }],
  ],
  terminal: [
    ["path", { d: "m5 7 5 5-5 5" }],
    ["path", { d: "M12 17h7" }],
  ],
  film: [
    ["rect", { x: "3", y: "4", width: "18", height: "16", rx: "2" }],
    ["path", { d: "M7 4v16M17 4v16M3 10h4M3 14h4M17 10h4M17 14h4" }],
  ],
  music: [
    ["path", { d: "M9 18V6l11-2v12" }],
    ["circle", { cx: "6.5", cy: "18", r: "2.5" }],
    ["circle", { cx: "17.5", cy: "16", r: "2.5" }],
  ],
  subtitles: [
    ["rect", { x: "3", y: "5", width: "18", height: "14", rx: "2" }],
    ["path", { d: "M7 12h4M13 12h4M7 15h6" }],
  ],
  image: [
    ["rect", { x: "3", y: "4", width: "18", height: "16", rx: "2" }],
    ["circle", { cx: "8.5", cy: "9", r: "1.5" }],
    ["path", { d: "m21 15-5-5L5 20" }],
  ],
  search: [
    ["circle", { cx: "11", cy: "11", r: "7" }],
    ["path", { d: "m20 20-3.5-3.5" }],
  ],
  external: [
    ["path", { d: "M14 4h6v6" }],
    ["path", { d: "M10 14 20 4" }],
    ["path", { d: "M20 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h5" }],
  ],
  maximize: [
    ["path", { d: "M15 3h6v6" }],
    ["path", { d: "M9 21H3v-6" }],
    ["path", { d: "M21 3l-7 7" }],
    ["path", { d: "M3 21l7-7" }],
  ],
  plus: [
    ["path", { d: "M12 5v14" }],
    ["path", { d: "M5 12h14" }],
  ],
  layers: [
    ["path", { d: "m12 2 9 5-9 5-9-5 9-5z" }],
    ["path", { d: "m3 12 9 5 9-5" }],
    ["path", { d: "m3 17 9 5 9-5" }],
  ],
  camera: [
    ["path", { d: "M4 8h3l2-3h6l2 3h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z" }],
    ["circle", { cx: "12", cy: "14", r: "3.5" }],
  ],
  cpu: [
    ["rect", { x: "6", y: "6", width: "12", height: "12", rx: "2" }],
    ["rect", { x: "9.5", y: "9.5", width: "5", height: "5" }],
    ["path", { d: "M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" }],
  ],
  checkSquare: [
    ["rect", { x: "3", y: "3", width: "18", height: "18", rx: "3" }],
    ["path", { d: "m7.5 12 3 3 6-6" }],
  ],
  zap: [
    ["path", { d: "M13 2 4 14h7l-1 8 10-12h-7l0-8z" }],
  ],
  eye: [
    ["path", { d: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" }],
    ["circle", { cx: "12", cy: "12", r: "3" }],
  ],
};

export function icon(name, size = 15, className = "") {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.9");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (className) svg.setAttribute("class", className);

  const spec = PATHS[name] || PATHS.film;
  for (const [tag, attrs] of spec) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }
  return svg;
}
