/**
 * Reference-counted scoped declarativeNetRequest session header rules.
 * Attaches Referer, Origin, and User-Agent ONLY to requests initiated by this extension.
 */

let nextRuleId = 50000;
const activeRules = new Map(); // token -> { ruleId, refs }

export async function acquireHeaderRule(targetUrl, headers = {}) {
  const referer = headers.referer || "";
  const origin = headers.origin || "";
  const userAgent = headers.userAgent || "";
  if (!referer && !origin && !userAgent) return null;

  let hostFilter;
  try {
    hostFilter = new URL(targetUrl).host;
  } catch {
    return null;
  }
  if (!hostFilter) return null;

  const key = `${hostFilter}|${referer}|${origin}|${userAgent}`;
  const existing = activeRules.get(key);
  if (existing) {
    existing.refs++;
    return key;
  }

  const ruleId = nextRuleId++;
  const requestHeaders = [];
  if (referer) requestHeaders.push({ header: "Referer", operation: "set", value: referer });
  if (origin) requestHeaders.push({ header: "Origin", operation: "set", value: origin });
  if (userAgent) requestHeaders.push({ header: "User-Agent", operation: "set", value: userAgent });

  const rule = {
    id: ruleId,
    priority: 1,
    action: {
      type: "modifyHeaders",
      requestHeaders,
    },
    condition: {
      initiatorDomains: [chrome.runtime.id],
      urlFilter: `*://${hostFilter}/*`,
      resourceTypes: ["xmlhttprequest", "media", "other"],
    },
  };

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [rule],
    });
    activeRules.set(key, { ruleId, refs: 1 });
    return key;
  } catch {
    return null;
  }
}

/**
 * Exact-URL session rule WITHOUT initiatorDomains so Chrome's native
 * chrome.downloads.download() pipeline also sends captured Referer/Origin/User-Agent.
 */
export async function acquireBrowserDownloadHeaderRule(exactUrl, headers = {}) {
  const referer = headers.referer || "";
  const origin = headers.origin || "";
  const userAgent = headers.userAgent || "";
  if (!referer && !origin && !userAgent) return null;
  if (!exactUrl || !/^https?:/i.test(exactUrl)) return null;

  const key = `dl|${exactUrl}|${referer}|${origin}|${userAgent}`;
  const existing = activeRules.get(key);
  if (existing) {
    existing.refs++;
    return key;
  }

  const ruleId = nextRuleId++;
  const requestHeaders = [];
  if (referer) requestHeaders.push({ header: "Referer", operation: "set", value: referer });
  if (origin) requestHeaders.push({ header: "Origin", operation: "set", value: origin });
  if (userAgent) requestHeaders.push({ header: "User-Agent", operation: "set", value: userAgent });

  const rule = {
    id: ruleId,
    priority: 2,
    action: {
      type: "modifyHeaders",
      requestHeaders,
    },
    condition: {
      urlFilter: exactUrl,
      resourceTypes: ["main_frame", "sub_frame", "other"],
    },
  };

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [rule],
    });
    activeRules.set(key, { ruleId, refs: 1 });
    return key;
  } catch {
    return null;
  }
}

export async function releaseHeaderRule(key) {
  if (!key) return;
  const entry = activeRules.get(key);
  if (!entry) return;
  entry.refs--;
  if (entry.refs <= 0) {
    activeRules.delete(key);
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [entry.ruleId],
      });
    } catch {
      // Ignore cleanup errors
    }
  }
}

export async function withHeaderRule(targetUrl, headers, fn) {
  const token = await acquireHeaderRule(targetUrl, headers);
  try {
    return await fn();
  } finally {
    await releaseHeaderRule(token);
  }
}

export function getActiveRuleCount() {
  return activeRules.size;
}

export async function clearOrphanedSessionRules() {
  try {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const validIds = new Set([...activeRules.values()].map((e) => e.ruleId));
    const staleIds = rules.map((r) => r.id).filter((id) => id >= 50000 && !validIds.has(id));
    if (staleIds.length) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: staleIds });
    }
    return staleIds.length;
  } catch {
    return 0;
  }
}
