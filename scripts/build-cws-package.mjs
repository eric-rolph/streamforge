/**
 * Zero-dependency pure-Node ZIP builder for Chrome Web Store submission.
 * Packages ONLY extension/ contents with manifest.json at the archive root,
 * using POSIX `/` entry paths and STORE/DEFLATE compression.
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const EXT_DIR = join(ROOT, "extension");
const DIST_DIR = join(ROOT, "dist");
const ARTIFACT_UPLOAD_DIR =
  "C:\\Users\\ericr\\.gemini\\antigravity\\brain\\923210d4-4d95-4d8b-827e-a9b7ec01c68a\\browser_sandbox\\uploads";

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || name === "node_modules" || name === "test-artifacts") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const raw = e.data;
    const crc = crc32(raw);
    const compressed = deflateRawSync(raw, { level: 9 });
    const useDeflate = compressed.length < raw.length;
    const body = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0x5421, 12); // mod date
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(body.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, body);

    // Central directory header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(body.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

const manifest = JSON.parse(readFileSync(join(EXT_DIR, "manifest.json"), "utf8"));
const version = manifest.version;
const zipName = `streamforge-v${version}-cws.zip`;

const files = walk(EXT_DIR).sort();
let rawTotal = 0;
const entries = files.map((abs) => {
  const rel = relative(EXT_DIR, abs).replace(/\\/g, "/");
  if (rel.includes("\\") || rel.startsWith("..") || rel.includes("node_modules")) {
    throw new Error(`Unsafe zip entry path: ${rel}`);
  }
  const data = readFileSync(abs);
  rawTotal += data.length;
  return { name: rel, data };
});

if (!entries.some((e) => e.name === "manifest.json")) {
  throw new Error("manifest.json missing at zip root!");
}

mkdirSync(DIST_DIR, { recursive: true });
const outZip = join(DIST_DIR, zipName);
const zipBuf = buildZip(entries);
writeFileSync(outZip, zipBuf);

// Stage into browser_sandbox/uploads for immediate Chrome Web Store upload
mkdirSync(ARTIFACT_UPLOAD_DIR, { recursive: true });
const stagedZip = join(ARTIFACT_UPLOAD_DIR, zipName);
copyFileSync(outZip, stagedZip);

console.log(`PASS: Built ${outZip}`);
console.log(`  Entries      : ${entries.length} files (manifest.json at root, POSIX paths)`);
console.log(`  Uncompressed : ${(rawTotal / 1024).toFixed(1)} KB`);
console.log(`  ZIP size     : ${(zipBuf.length / 1024).toFixed(1)} KB`);
console.log(`  Staged       : ${stagedZip}`);
