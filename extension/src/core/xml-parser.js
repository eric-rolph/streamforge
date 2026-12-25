/**
 * Zero-dependency lightweight XML parser for MV3 Service Workers and Node.js.
 * Produces nodes of shape: { tag, rawTag, attrs, children, text }.
 */

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

export function decodeXmlEntities(str) {
  if (!str || !str.includes("&")) return str || "";
  return str.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, entity) => {
    if (entity[0] === "#") {
      const code =
        entity[1] === "x" || entity[1] === "X"
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity] ?? match;
  });
}

function stripNamespace(tag) {
  const idx = tag.indexOf(":");
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

function parseAttributes(attrText) {
  const attrs = {};
  const re = /([a-zA-Z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    const val = decodeXmlEntities(m[2] ?? m[3] ?? "");
    attrs[m[1]] = val;
    const local = stripNamespace(m[1]);
    if (!(local in attrs)) {
      attrs[local] = val;
    }
  }
  return attrs;
}

export function parseXml(xmlText) {
  const src = String(xmlText || "").replace(/^\uFEFF/, "");
  const root = { tag: "#document", rawTag: "#document", attrs: {}, children: [], text: "" };
  const stack = [root];
  let i = 0;
  const len = src.length;

  while (i < len) {
    const lt = src.indexOf("<", i);
    if (lt === -1) {
      const tail = src.slice(i);
      if (tail.trim()) {
        stack[stack.length - 1].text += decodeXmlEntities(tail);
      }
      break;
    }

    if (lt > i) {
      const chunk = src.slice(i, lt);
      if (chunk.trim()) {
        stack[stack.length - 1].text += decodeXmlEntities(chunk);
      }
    }

    // Comment <!-- ... -->
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      const data = end === -1 ? src.slice(lt + 9) : src.slice(lt + 9, end);
      stack[stack.length - 1].text += data;
      i = end === -1 ? len : end + 3;
      continue;
    }

    // XML declaration / processing instruction <? ... ?>
    if (src.startsWith("<?", lt)) {
      const end = src.indexOf("?>", lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    // DOCTYPE / other declarations <! ... >
    if (src.startsWith("<!", lt)) {
      const end = src.indexOf(">", lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Find tag close '>' ignoring quotes
    let gt = lt + 1;
    let inQuote = null;
    while (gt < len) {
      const ch = src[gt];
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === ">") {
        break;
      }
      gt++;
    }
    if (gt >= len) break;

    const tagContent = src.slice(lt + 1, gt).trim();
    i = gt + 1;

    if (!tagContent) continue;

    // Closing tag
    if (tagContent[0] === "/") {
      const closingRaw = tagContent.slice(1).trim();
      const closingLocal = stripNamespace(closingRaw);
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].rawTag === closingRaw || stack[s].tag === closingLocal) {
          stack.length = s;
          break;
        }
      }
      continue;
    }

    const selfClosing = tagContent.endsWith("/");
    const inner = selfClosing ? tagContent.slice(0, -1).trim() : tagContent;
    const wsIdx = inner.search(/\s/);
    const rawTag = wsIdx === -1 ? inner : inner.slice(0, wsIdx);
    const attrText = wsIdx === -1 ? "" : inner.slice(wsIdx + 1);

    const node = {
      tag: stripNamespace(rawTag),
      rawTag,
      attrs: attrText ? parseAttributes(attrText) : {},
      children: [],
      text: "",
    };

    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  for (const child of root.children) {
    trimTextRecursive(child);
  }
  return root.children[0] || root;
}

function trimTextRecursive(node) {
  if (node.text) node.text = node.text.trim();
  for (const c of node.children) trimTextRecursive(c);
}

export function findChild(node, tagName) {
  if (!node || !node.children) return null;
  const lower = tagName.toLowerCase();
  return node.children.find((c) => c.tag.toLowerCase() === lower) || null;
}

export function findChildren(node, tagName) {
  if (!node || !node.children) return [];
  const lower = tagName.toLowerCase();
  return node.children.filter((c) => c.tag.toLowerCase() === lower);
}
