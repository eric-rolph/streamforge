import { DEFAULT_SETTINGS, MSG } from "../core/constants.js";
import { detectAudioVideoSiblings, normalizeMediaUrl } from "../core/media-classifier.js";

const SESSION_MEDIA_KEY = "sf_session_tabs_v1";
const LOCAL_SETTINGS_KEY = "sf_settings_v1";
const LOCAL_HISTORY_KEY = "sf_history_v1";
const MAX_HISTORY_ITEMS = 250;
const MAX_ITEMS_PER_TAB = 120;

export class StateStore {
  constructor() {
    this.hydrated = false;
    this.hydrating = null;
    this.settings = { ...DEFAULT_SETTINGS };
    /** @type {Map<number, { pageMeta: object, items: Map<string, object>, drmDetected: boolean, mseCodecs: string[], mseCapture: object }>} */
    this.tabs = new Map();
    /** @type {Map<string, object>} */
    this.downloads = new Map();
    /** @type {Array<object>} */
    this.history = [];
    this.companionStatus = {
      available: false,
      checked: false,
      ffmpegVersion: "",
      ffprobeAvailable: false,
      hostVersion: "",
      hwEncoders: [],
      ytDlpAvailable: false,
      ytDlpVersion: "",
    };
    this._persistTimer = null;
    this._broadcastTimer = null;
    this._onBadgeChange = null;
  }

  onBadgeChange(fn) {
    this._onBadgeChange = fn;
  }

  async ensureHydrated() {
    if (this.hydrated) return;
    if (this.hydrating) return this.hydrating;
    this.hydrating = (async () => {
      try {
        const localData = await chrome.storage.local.get([LOCAL_SETTINGS_KEY, LOCAL_HISTORY_KEY]);
        if (localData[LOCAL_SETTINGS_KEY]) {
          this.settings = { ...DEFAULT_SETTINGS, ...localData[LOCAL_SETTINGS_KEY] };
        }
        if (Array.isArray(localData[LOCAL_HISTORY_KEY])) {
          this.history = localData[LOCAL_HISTORY_KEY].slice(0, MAX_HISTORY_ITEMS);
        }
      } catch {
        // Ignore storage errors during bootstrap
      }
      try {
        const sessionData = await chrome.storage.session.get([SESSION_MEDIA_KEY]);
        const savedTabs = sessionData[SESSION_MEDIA_KEY];
        if (savedTabs && typeof savedTabs === "object") {
          for (const [tabIdStr, tabObj] of Object.entries(savedTabs)) {
            const tabId = Number(tabIdStr);
            if (!Number.isFinite(tabId) || tabId < 0) continue;
            const itemsMap = new Map();
            for (const item of tabObj.items || []) {
              if (item?.id) itemsMap.set(item.id, item);
            }
            this.tabs.set(tabId, {
              pageMeta: tabObj.pageMeta || {},
              items: itemsMap,
              drmDetected: Boolean(tabObj.drmDetected),
              mseCodecs: Array.isArray(tabObj.mseCodecs) ? tabObj.mseCodecs : [],
            });
          }
        }
      } catch {
        // session storage may not exist in mock tests
      }
      this.hydrated = true;
      this.hydrating = null;
    })();
    return this.hydrating;
  }

  getTabState(tabId) {
    let entry = this.tabs.get(tabId);
    if (!entry) {
      entry = {
        pageMeta: {},
        items: new Map(),
        drmDetected: false,
        mseCodecs: [],
        mseCapture: { armed: false, videoBytes: 0, audioBytes: 0, chunks: 0, blockedByDrm: false },
      };
      this.tabs.set(tabId, entry);
    }
    return entry;
  }

  updateMseCaptureStatus(tabId, status = {}) {
    const tab = this.getTabState(tabId);
    tab.mseCapture = { ...(tab.mseCapture || {}), ...status };
    this.scheduleBroadcast();
  }

  updatePageMeta(tabId, meta = {}) {
    const tab = this.getTabState(tabId);
    tab.pageMeta = { ...tab.pageMeta, ...meta };
    // Backfill title/poster onto items that don't have custom values yet
    for (const item of tab.items.values()) {
      if ((!item.title || item.title === "Untitled media" || item.title === item.fallbackTitle) && meta.title) {
        item.title = meta.title;
      }
      if (!item.poster && meta.poster) {
        item.poster = meta.poster;
      }
      if (!item.pageUrl && meta.pageUrl) {
        item.pageUrl = meta.pageUrl;
      }
    }
    this.schedulePersistSession();
    this.scheduleBroadcast();
  }

  markDrmDetected(tabId, detail = "EME DRM") {
    const tab = this.getTabState(tabId);
    tab.drmDetected = true;
    for (const item of tab.items.values()) {
      if (item.kind === "hls-master" || item.kind === "hls-media" || item.kind === "dash-mpd") {
        if (!item.drmChecked) {
          item.isDrm = true;
          item.drmSchemes = [...new Set([...(item.drmSchemes || []), detail])];
        }
      }
    }
    this.schedulePersistSession();
    this.scheduleBroadcast();
  }

  recordMseCodec(tabId, mimeCodec) {
    const tab = this.getTabState(tabId);
    if (!mimeCodec) return;
    if (!tab.mseCodecs.includes(mimeCodec)) {
      tab.mseCodecs.push(mimeCodec);
      if (tab.mseCodecs.length > 16) tab.mseCodecs.shift();
      this.schedulePersistSession();
    }
  }

  upsertMediaItem(tabId, incoming) {
    const tab = this.getTabState(tabId);
    const canonical = incoming.canonicalKey || normalizeMediaUrl(incoming.url);
    const id = incoming.id || `${tabId}:${canonical}`;

    // Skip if already represented as a child variant URL inside a parsed master playlist
    if (!incoming.forceTopLevel) {
      for (const existing of tab.items.values()) {
        if (existing.manifest?.variants?.some((v) => v.url === incoming.url)) {
          // Still merge headers if richer
          if (incoming.headers) {
            existing.headers = { ...existing.headers, ...incoming.headers };
          }
          return existing;
        }
        if (existing.manifest?.audioTracks?.some((a) => a.url === incoming.url)) {
          return existing;
        }
      }
    }

    const existing = tab.items.get(id);
    if (existing) {
      const merged = {
        ...existing,
        ...incoming,
        id,
        canonicalKey: canonical,
        title: incoming.title || existing.title || tab.pageMeta.title || existing.fallbackTitle || "Untitled media",
        poster: incoming.poster || existing.poster || tab.pageMeta.poster || "",
        pageUrl: incoming.pageUrl || existing.pageUrl || tab.pageMeta.pageUrl || "",
        headers: { ...(existing.headers || {}), ...(incoming.headers || {}) },
        sizeBytes: Math.max(existing.sizeBytes || 0, incoming.sizeBytes || 0),
        duration: incoming.duration || existing.duration || 0,
        width: incoming.width || existing.width || 0,
        height: incoming.height || existing.height || 0,
        isDrm: Boolean(existing.isDrm || incoming.isDrm),
        drmSchemes: [...new Set([...(existing.drmSchemes || []), ...(incoming.drmSchemes || [])])],
        updatedAt: Date.now(),
      };
      if (incoming.manifest) merged.manifest = incoming.manifest;
      if (existing.manifest && !incoming.manifest) merged.manifest = existing.manifest;
      tab.items.set(id, merged);
      this.schedulePersistSession();
      this.scheduleBroadcast();
      this._notifyBadge(tabId);
      return merged;
    }

    // Enforce per-tab item cap by evicting oldest raw segments first, then oldest items
    if (tab.items.size >= MAX_ITEMS_PER_TAB) {
      let evictKey = null;
      for (const [k, v] of tab.items.entries()) {
        if (v.isRawSegment) {
          evictKey = k;
          break;
        }
      }
      if (!evictKey) evictKey = tab.items.keys().next().value;
      if (evictKey) tab.items.delete(evictKey);
    }

    const item = {
      id,
      tabId,
      canonicalKey: canonical,
      url: incoming.url,
      kind: incoming.kind || "video",
      container: incoming.container || incoming.ext || "mp4",
      ext: incoming.ext || "mp4",
      title: incoming.title || tab.pageMeta.title || incoming.fallbackTitle || deriveTitleFromUrl(incoming.url),
      fallbackTitle: incoming.fallbackTitle || deriveTitleFromUrl(incoming.url),
      poster: incoming.poster || tab.pageMeta.poster || "",
      pageUrl: incoming.pageUrl || tab.pageMeta.pageUrl || "",
      mimeType: incoming.mimeType || "",
      sizeBytes: incoming.sizeBytes || 0,
      duration: incoming.duration || 0,
      width: incoming.width || 0,
      height: incoming.height || 0,
      resolution: incoming.resolution || "",
      codecLabel: incoming.codecLabel || "",
      isRawSegment: Boolean(incoming.isRawSegment),
      isLive: Boolean(incoming.isLive),
      isEncrypted: Boolean(incoming.isEncrypted),
      isDrm: Boolean(incoming.isDrm),
      drmSchemes: incoming.drmSchemes || [],
      drmChecked: Boolean(incoming.drmChecked),
      headers: incoming.headers || {},
      manifest: incoming.manifest || null,
      source: incoming.source || "network",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    tab.items.set(id, item);
    this.schedulePersistSession();
    this.scheduleBroadcast();
    this._notifyBadge(tabId);
    return item;
  }

  hideSubordinateVariant(tabId, variantUrl) {
    const tab = this.tabs.get(tabId);
    if (!tab || !variantUrl) return;
    const norm = normalizeMediaUrl(variantUrl);
    for (const [id, item] of tab.items.entries()) {
      if (item.canonicalKey === norm || item.url === variantUrl) {
        if (item.kind !== "hls-master" && item.kind !== "dash-mpd") {
          tab.items.delete(id);
        }
      }
    }
  }

  getItemById(itemId) {
    for (const tab of this.tabs.values()) {
      if (tab.items.has(itemId)) return tab.items.get(itemId);
    }
    return null;
  }

  removeItem(itemId) {
    for (const [tabId, tab] of this.tabs.entries()) {
      if (tab.items.delete(itemId)) {
        this.schedulePersistSession();
        this.scheduleBroadcast();
        this._notifyBadge(tabId);
        return true;
      }
    }
    return false;
  }

  clearTab(tabId) {
    this.tabs.delete(tabId);
    this.schedulePersistSession();
    this.scheduleBroadcast();
    this._notifyBadge(tabId);
  }

  clearTabMediaOnly(tabId) {
    const tab = this.tabs.get(tabId);
    if (tab) {
      tab.items.clear();
      this.schedulePersistSession();
      this.scheduleBroadcast();
      this._notifyBadge(tabId);
    }
  }

  getTabVisibleCount(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab) return 0;
    let count = 0;
    for (const item of tab.items.values()) {
      if (!item.isRawSegment || this.settings.showRawSegments) count++;
    }
    return count;
  }

  async updateSettings(patch = {}) {
    this.settings = { ...this.settings, ...patch };
    try {
      await chrome.storage.local.set({ [LOCAL_SETTINGS_KEY]: this.settings });
    } catch {
      // ignore
    }
    this.scheduleBroadcast();
    return this.settings;
  }

  async addHistoryEntry(entry) {
    const record = {
      id: entry.id || `hist_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      title: entry.title || "Downloaded media",
      url: entry.url || "",
      pageUrl: entry.pageUrl || "",
      filename: entry.filename || "",
      localPath: entry.localPath || "",
      chromeDownloadId: entry.chromeDownloadId || null,
      format: entry.format || "mp4",
      resolution: entry.resolution || "",
      sizeBytes: entry.sizeBytes || 0,
      engine: entry.engine || "browser",
      completedAt: Date.now(),
      poster: entry.poster || "",
      kind: entry.kind || "video",
      headers: entry.headers || {},
    };
    this.history.unshift(record);
    if (this.history.length > MAX_HISTORY_ITEMS) {
      this.history.length = MAX_HISTORY_ITEMS;
    }
    try {
      await chrome.storage.local.set({ [LOCAL_HISTORY_KEY]: this.history });
    } catch {
      // ignore
    }
    this.scheduleBroadcast();
    return record;
  }

  async removeHistoryEntry(id) {
    this.history = this.history.filter((h) => h.id !== id);
    try {
      await chrome.storage.local.set({ [LOCAL_HISTORY_KEY]: this.history });
    } catch {
      // ignore
    }
    this.scheduleBroadcast();
  }

  async clearHistory() {
    this.history = [];
    try {
      await chrome.storage.local.set({ [LOCAL_HISTORY_KEY]: [] });
    } catch {
      // ignore
    }
    this.scheduleBroadcast();
  }

  setCompanionStatus(status) {
    this.companionStatus = { ...this.companionStatus, ...status, checked: true };
    this.scheduleBroadcast();
  }

  buildSnapshot(activeTabId = null) {
    const sortItems = (arr) =>
      arr.sort((a, b) => {
        const rank = (it) => {
          if (it.kind === "hls-master" || it.kind === "dash-mpd") return 0;
          if (it.kind === "hls-media") return 1;
          if (it.kind === "video") return 2;
          if (it.kind === "audio") return 3;
          if (it.kind === "subtitle") return 4;
          return 5;
        };
        const dr = rank(a) - rank(b);
        if (dr !== 0) return dr;
        if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });

    const tabObj = activeTabId !== null ? this.tabs.get(activeTabId) : null;
    const rawTabItems = tabObj ? sortItems([...tabObj.items.values()]) : [];
    const tabPairs = detectAudioVideoSiblings(rawTabItems);
    const tabItems = rawTabItems.map((it) => {
      const sib = tabPairs.get(it.id);
      return sib ? { ...it, suggestedAudioId: sib.id, suggestedAudioTitle: sib.title || "Audio track" } : it;
    });

    const allItemsRaw = [];
    for (const [tid, t] of this.tabs.entries()) {
      for (const item of t.items.values()) {
        allItemsRaw.push({ ...item, tabTitle: t.pageMeta?.title || "", tabId: tid });
      }
    }
    sortItems(allItemsRaw);
    const allPairs = detectAudioVideoSiblings(allItemsRaw);
    const allItems = allItemsRaw.map((it) => {
      const sib = allPairs.get(it.id);
      return sib ? { ...it, suggestedAudioId: sib.id, suggestedAudioTitle: sib.title || "Audio track" } : it;
    });

    return {
      activeTabId,
      pageMeta: tabObj?.pageMeta || {},
      drmDetectedOnTab: Boolean(tabObj?.drmDetected),
      mseCapture: tabObj?.mseCapture || { armed: false, videoBytes: 0, audioBytes: 0, chunks: 0, blockedByDrm: false },
      tabItems,
      allItems,
      downloads: [...this.downloads.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
      history: this.history,
      settings: this.settings,
      companion: this.companionStatus,
    };
  }

  schedulePersistSession(immediate = false) {
    const flush = () => {
      this._persistTimer = null;
      const serialized = {};
      for (const [tabId, tab] of this.tabs.entries()) {
        serialized[tabId] = {
          pageMeta: tab.pageMeta,
          drmDetected: tab.drmDetected,
          mseCodecs: tab.mseCodecs,
          items: [...tab.items.values()].slice(0, MAX_ITEMS_PER_TAB),
        };
      }
      chrome.storage.session?.set?.({ [SESSION_MEDIA_KEY]: serialized }).catch(() => {});
    };
    if (immediate) {
      if (this._persistTimer) clearTimeout(this._persistTimer);
      flush();
      return;
    }
    if (!this._persistTimer) {
      this._persistTimer = setTimeout(flush, 350);
    }
  }

  scheduleBroadcast() {
    if (this._broadcastTimer) return;
    this._broadcastTimer = setTimeout(() => {
      this._broadcastTimer = null;
      chrome.runtime.sendMessage({ type: MSG.STATE_UPDATED }).catch(() => {
        // No UI open — totally normal
      });
    }, 100);
  }

  _notifyBadge(tabId) {
    if (this._onBadgeChange) {
      this._onBadgeChange(tabId);
    }
  }
}

function deriveTitleFromUrl(url) {
  try {
    const u = new URL(url);
    const seg = u.pathname.split("/").filter(Boolean).pop() || u.hostname;
    const clean = decodeURIComponent(seg).replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[-_]+/g, " ").trim();
    return clean || u.hostname;
  } catch {
    return "Untitled media";
  }
}
