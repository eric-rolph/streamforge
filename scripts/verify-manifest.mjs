import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const EXT_DIR = join(ROOT, "extension");

const errors = [];
function fail(msg) {
  errors.push(msg);
  console.error("FAIL:", msg);
}

function readPngSize(filePath) {
  const buf = readFileSync(filePath);
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) {
    fail(`Invalid PNG signature: ${filePath}`);
    return null;
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), colorType: buf[25] };
}

// 1. Validate manifest.json & CWS hard limits
const manifestPath = join(EXT_DIR, "manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

if (manifest.manifest_version !== 3) fail("manifest_version must be 3");
if (!manifest.version || !/^\d+\.\d+\.\d+$/.test(manifest.version)) fail("Invalid semver version");
if (manifest.short_name && manifest.short_name.length > 12) {
  fail(`short_name exceeds 12 chars: ${manifest.short_name}`);
}
if (!manifest.default_locale) fail("Missing default_locale for i18n");
if (!manifest.minimum_chrome_version) fail("Missing minimum_chrome_version");

// Validate all _locales/*/messages.json lengths
const localesDir = join(EXT_DIR, "_locales");
let localeCount = 0;
if (!existsSync(localesDir)) {
  fail("Missing _locales directory");
} else {
  for (const loc of readdirSync(localesDir)) {
    const msgPath = join(localesDir, loc, "messages.json");
    if (!existsSync(msgPath)) {
      fail(`Missing messages.json in _locales/${loc}`);
      continue;
    }
    localeCount++;
    const msgs = JSON.parse(readFileSync(msgPath, "utf8"));
    const nameLen = [...(msgs.extName?.message || "")].length;
    const descLen = [...(msgs.extDesc?.message || "")].length;
    if (nameLen === 0 || nameLen > 45) fail(`_locales/${loc} extName length ${nameLen} out of [1, 45]`);
    if (descLen === 0 || descLen > 132) fail(`_locales/${loc} extDesc length ${descLen} exceeds CWS 132-char limit`);
  }
}

// Validate required files and exact PNG icon dimensions
const requiredFiles = [
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  manifest.side_panel?.default_path,
  manifest.options_page,
  ...Object.values(manifest.icons || {}),
  ...Object.values(manifest.action?.default_icon || {}),
  ...(manifest.content_scripts || []).flatMap((cs) => cs.js || []),
].filter(Boolean);

for (const rel of requiredFiles) {
  if (!existsSync(join(EXT_DIR, rel))) fail(`Missing file referenced in manifest: ${rel}`);
}

for (const [sizeStr, rel] of Object.entries(manifest.icons || {})) {
  const expected = Number(sizeStr);
  const dim = readPngSize(join(EXT_DIR, rel));
  if (dim && (dim.width !== expected || dim.height !== expected)) {
    fail(`Icon ${rel} is ${dim.width}x${dim.height}, expected ${expected}x${expected}`);
  }
}

if (!existsSync(join(EXT_DIR, "src/offscreen/offscreen.html"))) fail("Missing src/offscreen/offscreen.html");
if (!existsSync(join(EXT_DIR, "src/ui/dashboard.html"))) fail("Missing src/ui/dashboard.html");

// 2. Walk all source files for CSP safety, syntax check & permission usage audit
function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const srcFiles = walk(join(EXT_DIR, "src"));
const files = [...srcFiles, join(ROOT, "companion/host.mjs")];
let allSrcText = "";
let jsChecked = 0;
let htmlChecked = 0;

for (const f of files) {
  const text = readFileSync(f, "utf8");
  if (f.startsWith(EXT_DIR)) allSrcText += "\n" + text;
  const rel = f.slice(ROOT.length + 1);

  if (f.endsWith(".html")) {
    htmlChecked++;
    const scriptTags = text.match(/<script\b[^>]*>/gi) || [];
    for (const tag of scriptTags) {
      if (!/\bsrc\s*=/i.test(tag)) fail(`Inline <script> detected in ${rel}: ${tag}`);
    }
    if (/\bon[a-z]+\s*=/i.test(text)) fail(`Inline event handler detected in ${rel}`);
  } else if (f.endsWith(".js") || f.endsWith(".mjs")) {
    jsChecked++;
    if (/\beval\s*\(/.test(text)) fail(`eval() usage detected in ${rel}`);
    if (/\bnew\s+Function\s*\(/.test(text)) fail(`new Function() usage detected in ${rel}`);
    if (/\.innerHTML\s*=/.test(text)) fail(`innerHTML assignment detected in ${rel}`);

    const check = spawnSync(process.execPath, ["--check", f], { encoding: "utf8" });
    if (check.status !== 0) {
      fail(`Syntax error in ${rel}:\n${check.stderr || check.stdout}`);
    }
  }
}

// Verify every declared permission & optional permission is actively used
const permApiMap = {
  declarativeNetRequestWithHostAccess: "declarativeNetRequest",
  nativeMessaging: "connectNative",
};
for (const perm of [...(manifest.permissions || []), ...(manifest.optional_permissions || [])]) {
  const needle = permApiMap[perm] || perm;
  if (!allSrcText.includes(needle)) {
    fail(`Unused permission declared in manifest.json: ${perm} (expected "${needle}" in src)`);
  }
}

if (errors.length) {
  console.error(`\nVerification FAILED with ${errors.length} error(s).`);
  process.exit(1);
}

console.log(
  `PASS: CWS Manifest MV3 v${manifest.version} valid (${localeCount} locales ≤132ch, exact icon sizes, 0 unused perms), ` +
    `${jsChecked} JS/MJS modules syntax-clean, ${htmlChecked} HTML pages CSP-clean.`
);
