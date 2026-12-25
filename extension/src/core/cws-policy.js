/**
 * Chrome Web Store compliance & platform restriction policy.
 * Enforces honest disabling on YouTube (per CWS policy) and Chrome internal pages.
 */

const RESTRICTED_HOST_SUFFIXES = [
  "youtube.com",
  "youtu.be",
  "googlevideo.com",
  "youtube-nocookie.com",
  "chromewebstore.google.com",
];

const RESTRICTED_EXACT_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "about:",
  "devtools://",
  "https://chrome.google.com/webstore",
];

export function isRestrictedPlatformUrl(url) {
  if (!url || typeof url !== "string") return false;
  const lower = url.trim().toLowerCase();
  for (const prefix of RESTRICTED_EXACT_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  try {
    const host = new URL(lower).hostname;
    for (const suffix of RESTRICTED_HOST_SUFFIXES) {
      if (host === suffix || host.endsWith("." + suffix)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function getRestrictionReason(url) {
  if (!url || typeof url !== "string") return "";
  const lower = url.trim().toLowerCase();
  try {
    const host = new URL(lower).hostname;
    if (
      host === "youtube.com" ||
      host.endsWith(".youtube.com") ||
      host === "youtu.be" ||
      host.endsWith(".youtu.be") ||
      host === "googlevideo.com" ||
      host.endsWith(".googlevideo.com") ||
      host === "youtube-nocookie.com" ||
      host.endsWith(".youtube-nocookie.com")
    ) {
      return "YouTube downloads are disabled per Chrome Web Store policy.";
    }
    if (host === "chromewebstore.google.com" || lower.startsWith("https://chrome.google.com/webstore")) {
      return "Disabled on the Chrome Web Store.";
    }
  } catch {
    // ignore
  }
  for (const prefix of RESTRICTED_EXACT_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return "Disabled on browser internal pages.";
    }
  }
  return "";
}
