import { DEFAULT_SETTINGS, MSG } from "../core/constants.js";
import { detectAudioVideoSiblings, hasMetaCdnSignature, normalizeMediaUrl } from "../core/media-classifier.js";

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
              videoPosters: [],
              contentConnected: false,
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
        videoPosters: [],
        focusedHint: null,
        lastRouteChangeAt: 0,
        contentConnected: false,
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

  updatePageMeta(tabId, meta = {}, { fromContent = false } = {}) {
    const tab = this.getTabState(tabId);
    if (fromContent) tab.contentConnected = true;
    const prevPageUrl = tab.pageMeta?.pageUrl || "";
    const nextPageUrl = meta.pageUrl || prevPageUrl;
    if (prevPageUrl && nextPageUrl && getOriginAndPath(prevPageUrl) !== getOriginAndPath(nextPageUrl)) {
      tab.lastRouteChangeAt = Date.now();
      if (tab.focusedHint && getOriginAndPath(tab.focusedHint.pageUrl || "") !== getOriginAndPath(nextPageUrl)) {
        tab.focusedHint = null;
      }
    }
    tab.pageMeta = { ...tab.pageMeta, ...meta };
    const videoItems = [...tab.items.values()].filter(
      (i) => !i.isRawSegment && ["video", "hls-master", "hls-media", "dash-mpd"].includes(i.kind)
    );
    const samePageVideoCount = videoItems.filter(
      (i) => !i.pageUrl || !meta.pageUrl || i.pageUrl === meta.pageUrl
    ).length;
    // Only backfill title/poster when a single video belongs to this route so SPA feeds never cross-contaminate titles
    for (const item of tab.items.values()) {
      const samePage = !item.pageUrl || !meta.pageUrl || item.pageUrl === meta.pageUrl;
      if (
        samePage &&
        samePageVideoCount <= 1 &&
        !item.domMatched &&
        (!item.title || item.title === "Untitled media" || item.title === item.fallbackTitle || item.titleSource === "page-meta") &&
        meta.title
      ) {
        item.title = meta.title;
        item.titleSource = "page-meta";
      }
      if (!item.poster && meta.poster && videoItems.length <= 1 && samePage) {
        item.poster = meta.poster;
        item.posterSource = "page-meta";
      }
      if (!item.pageUrl && meta.pageUrl) {
        item.pageUrl = meta.pageUrl;
      }
    }
    this.schedulePersistSession();
    this.scheduleBroadcast();
  }

  setFocusedHint(tabId, hint = {}) {
    const tab = this.getTabState(tabId);
    if (!hint || typeof hint !== "object") return;
    tab.contentConnected = true;
    const assetIds = [...new Set((Array.isArray(hint.assetIds) ? hint.assetIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
    const urls = [...new Set((Array.isArray(hint.urls) ? hint.urls : []).map((u) => String(u || "").trim()).filter(Boolean))];
    tab.focusedHint = {
      routeId: String(hint.routeId || ""),
      pageUrl: String(hint.pageUrl || tab.pageMeta?.pageUrl || ""),
      assetIds,
      urls,
      canonicalUrls: urls.map((u) => normalizeMediaUrl(u)),
      poster: String(hint.poster || ""),
      title: String(hint.title || ""),
      updatedAt: Date.now(),
    };
    const changed = this.reconcileActiveMatches(tab);
    if (changed) {
      this.schedulePersistSession();
      this.scheduleBroadcast();
    }
  }

  updateVideoPosters(tabId, entries = [], pageUrl = "") {
    const tab = this.getTabState(tabId);
    tab.contentConnected = true;
    const normalized = (Array.isArray(entries) ? entries : []).slice(0, 30).map((e) => ({
      src: String(e?.src || ""),
      poster: String(e?.poster || ""),
      title: String(e?.title || ""),
      width: Number(e?.width) || 0,
      height: Number(e?.height) || 0,
      duration: Number(e?.duration) || 0,
      visibleRatio: Number(e?.visibleRatio) || (e?.inViewport ? 1 : 0),
      inViewport: Boolean(e?.inViewport),
      isPlaying: Boolean(e?.isPlaying),
      isFocused: Boolean(e?.isFocused),
      routeId: String(e?.routeId || ""),
      pageUrl: String(e?.pageUrl || pageUrl || tab.pageMeta?.pageUrl || ""),
    }));
    tab.videoPosters = normalized;

    const changed = this.reconcileActiveMatches(tab);
    if (changed) {
      this.schedulePersistSession();
      this.scheduleBroadcast();
    }
  }

  reconcileActiveMatches(tab) {
    let changed = false;
    for (const item of tab.items.values()) {
      if (item.domActive || item.domPlaying || item.domVisibleRatio || item.domMatchKind === "active-stream" || item.domMatchKind === "focused-hint") {
        item.domActive = false;
        item.domPlaying = false;
        item.domVisibleRatio = 0;
        if (item.domMatchKind === "active-stream" || item.domMatchKind === "focused-hint") {
          item.domMatched = false;
          item.domMatchKind = "";
        }
        changed = true;
      }
    }
    for (const item of tab.items.values()) {
      if (this.applyDomPosterMatch(tab, item)) changed = true;
    }

    // Pass 2.5: When no direct src/token/hint match is domActive yet, match the focused/playing in-viewport
    // video element against candidate streams by aspect ratio, duration, route URL, and recent network activity.
    const hasActive = [...tab.items.values()].some((i) => i.domActive && !i.isRawSegment && !i.isAudioOnly);
    if (!hasActive && (tab.videoPosters || []).length > 0) {
      const activeEntry = pickPrimaryViewportEntry(tab.videoPosters);
      if (activeEntry) {
        const entryNums = [...extractIdTokens(activeEntry.poster)].filter((t) => /^\d{8,}$/.test(t));
        const now = Date.now();
        let bestItem = null;
        let bestScore = 0;
        for (const item of tab.items.values()) {
          if (item.isRawSegment || item.isDrm || item.isAudioOnly) continue;
          if (!["video", "hls-master", "hls-media", "dash-mpd"].includes(item.kind)) continue;
          const itemNums = [...extractIdTokens(item.url)].filter((t) => /^\d{8,}$/.test(t));
          if (itemNums.length > 0 && entryNums.length > 0 && !itemNums.some((n) => entryNums.includes(n))) continue;

          let score = 0;
          if (item.width > 0 && item.height > 0 && activeEntry.width > 0 && activeEntry.height > 0) {
            const ir = item.width / item.height;
            const er = activeEntry.width / activeEntry.height;
            const rel = Math.abs(ir - er) / Math.max(ir, er);
            if (rel <= 0.2) score += 35;
            else if ((ir > 1.25 && er < 0.8) || (ir < 0.8 && er > 1.25)) score -= 60;
          }
          if (item.duration > 0 && activeEntry.duration > 0) {
            const dd = Math.abs(item.duration - activeEntry.duration);
            if (dd <= 1.5) score += 45;
            else if (dd > 3) score -= 30;
          }
          if (item.pageUrl && activeEntry.pageUrl && getOriginAndPath(item.pageUrl) === getOriginAndPath(activeEntry.pageUrl)) {
            score += 40;
          }
          if (item.lastActiveFetchAt && now - item.lastActiveFetchAt <= 15000) {
            score += 35;
            score += Math.min(30, (item.fetchHitCount || 0) * 6);
            score += Math.max(0, 20 - Math.floor((now - item.lastActiveFetchAt) / 1000));
          }
          if (tab.lastRouteChangeAt && (item.createdAt || 0) >= tab.lastRouteChangeAt - 1500) {
            score += 20;
          }
          if (score > bestScore) {
            bestScore = score;
            bestItem = item;
          }
        }
        if (bestItem && bestScore >= 40) {
          bestItem.domMatched = true;
          bestItem.domActive = true;
          bestItem.domPlaying = Boolean(activeEntry.isPlaying);
          bestItem.domVisibleRatio = Number(activeEntry.visibleRatio) || 1;
          bestItem.domMatchKind = "active-stream";
          if (activeEntry.poster && (!bestItem.poster || bestItem.posterSource === "page-meta")) {
            bestItem.poster = activeEntry.poster;
            bestItem.posterSource = "dom-video";
          }
          if (
            activeEntry.title &&
            (!bestItem.title ||
              bestItem.title === "Untitled media" ||
              bestItem.title === bestItem.fallbackTitle ||
              bestItem.titleSource === "page-meta" ||
              looksLikeOpaqueId(bestItem.title))
          ) {
            bestItem.title = activeEntry.title;
            bestItem.titleSource = "dom-video";
          }
          changed = true;
        }
      }
    }
    return changed;
  }

  applyDomPosterMatch(tab, item) {
    if (!item || item.isRawSegment || item.kind === "audio" || item.kind === "subtitle") return false;
    const posters = tab.videoPosters || [];
    const hint = tab.focusedHint;
    const hintMatchesRoute =
      hint && (!tab.pageMeta?.pageUrl || !hint.pageUrl || getOriginAndPath(hint.pageUrl) === getOriginAndPath(tab.pageMeta.pageUrl));

    const itemTokens = extractIdTokens(item.url);
    let match = null;
    let matchKind = "";

    // Pass 0: Exact direct src match (direct progressive <video src="..."> elements)
    const itemUrlNoHash = String(item.url || "").split("#")[0];
    for (const entry of posters) {
      if (!entry.src) continue;
      if (entry.src.split("#")[0] === itemUrlNoHash || normalizeMediaUrl(entry.src) === item.canonicalKey) {
        match = entry;
        matchKind = "src";
        break;
      }
    }

    // Pass 1: Shared ID token match (handles X/Twitter amplify_video/<id> <-> amplify_video_thumb/<id> and slug stems)
    if (!match && itemTokens.size > 0) {
      for (const entry of posters) {
        if (!entry.poster) continue;
        const pTokens = extractIdTokens(entry.poster);
        let shared = false;
        for (const tok of itemTokens) {
          if (pTokens.has(tok)) {
            shared = true;
            break;
          }
        }
        if (shared) {
          match = entry;
          matchKind = "token";
          break;
        }
      }
    }

    // Pass 1.2: Focused SPA route hint match (Instagram/Facebook shortcode -> xpv_asset_id / URL in hydration JSON)
    if (!match && hintMatchesRoute) {
      const assetHit = Boolean(item.assetId && hint.assetIds?.includes(String(item.assetId)));
      const urlHit = Boolean(hint.canonicalUrls?.includes(item.canonicalKey));
      if (assetHit || urlHit) {
        const activeEntry = pickPrimaryViewportEntry(posters);
        match = {
          poster: hint.poster || activeEntry?.poster || "",
          title: hint.title || activeEntry?.title || "",
          width: activeEntry?.width || 0,
          height: activeEntry?.height || 0,
          duration: activeEntry?.duration || 0,
          visibleRatio: activeEntry?.visibleRatio || 1,
          inViewport: true,
          isPlaying: Boolean(activeEntry?.isPlaying),
        };
        matchKind = "focused-hint";
      }
    }

    // Pass 2: Strict single-video page fallback (zero duplicate plastering across multi-video feeds)
    if (!match && posters.length === 1) {
      const entry = posters[0];
      const itemNums = [...itemTokens].filter((t) => /^\d{8,}$/.test(t));
      const entryNums = [...extractIdTokens(entry.poster)].filter((t) => /^\d{8,}$/.test(t));
      const conflictingNumericIds =
        itemNums.length > 0 && entryNums.length > 0 && !itemNums.some((n) => entryNums.includes(n));
      if (!conflictingNumericIds) {
        const videoItems = [...tab.items.values()].filter(
          (i) => !i.isRawSegment && ["video", "hls-master", "hls-media", "dash-mpd"].includes(i.kind)
        );
        const alreadyClaimed =
          entry.poster &&
          videoItems.some((i) => i.id !== item.id && i.domMatched && i.poster === entry.poster);
        if (!alreadyClaimed) {
          if (videoItems.length <= 1) {
            match = entry;
            matchKind = "fallback";
          } else if (item.pageUrl && entry.pageUrl && item.pageUrl === entry.pageUrl) {
            const samePageVids = videoItems.filter((i) => i.pageUrl === entry.pageUrl);
            samePageVids.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            if (samePageVids[0]?.id === item.id) {
              match = entry;
              matchKind = "fallback";
            }
          }
        }
      }
    }

    if (!match) return false;

    let changed = false;
    // If an exact token match succeeds, revoke any earlier fallback claim on the same poster
    if (matchKind === "token" && match.poster) {
      for (const other of tab.items.values()) {
        if (other.id !== item.id && other.domMatchKind === "fallback" && other.poster === match.poster) {
          other.domMatched = false;
          other.domActive = false;
          other.domMatchKind = "";
          other.poster = "";
          other.posterSource = "";
          if (other.titleSource === "dom-video") {
            other.title = tab.pageMeta?.title || other.fallbackTitle || "Untitled media";
            other.titleSource = tab.pageMeta?.title ? "page-meta" : "fallback";
          }
          changed = true;
        }
      }
    }

    if (!item.domMatched) {
      item.domMatched = true;
      changed = true;
    }
    if (item.domMatchKind !== matchKind) {
      item.domMatchKind = matchKind;
      changed = true;
    }
    const nextActive = Boolean(match.inViewport || match.isPlaying);
    const nextPlaying = Boolean(match.isPlaying);
    const nextRatio = Number(match.visibleRatio) || (match.inViewport ? 1 : 0);
    if (item.domActive !== nextActive) {
      item.domActive = nextActive;
      changed = true;
    }
    if (Boolean(item.domPlaying) !== nextPlaying) {
      item.domPlaying = nextPlaying;
      changed = true;
    }
    if ((item.domVisibleRatio || 0) !== nextRatio) {
      item.domVisibleRatio = nextRatio;
      changed = true;
    }
    if (match.poster && (!item.poster || item.posterSource === "page-meta")) {
      item.poster = match.poster;
      item.posterSource = "dom-video";
      changed = true;
    }
    if (
      match.title &&
      (!item.title ||
        item.title === "Untitled media" ||
        item.title === item.fallbackTitle ||
        item.title === tab.pageMeta?.title ||
        item.titleSource === "page-meta" ||
        looksLikeOpaqueId(item.title))
    ) {
      item.title = match.title;
      item.titleSource = "dom-video";
      changed = true;
    }
    if (!item.width && match.width) {
      item.width = match.width;
      changed = true;
    }
    if (!item.height && match.height) {
      item.height = match.height;
      changed = true;
    }
    if (!item.duration && match.duration) {
      item.duration = match.duration;
      changed = true;
    }
    return changed;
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
    let id = incoming.id || `${tabId}:${canonical}`;
    const incomingKind = incoming.kind || "video";
    const incomingAudioOnly = Boolean(incoming.isAudioOnly);

    // Collapse multiple adaptive Meta xpv_asset_id renditions into a single card keeping the best quality
    if (
      incoming.assetId &&
      !incoming.forceTopLevel &&
      !incoming.isRawSegment &&
      (incomingKind === "video" || incomingKind === "audio")
    ) {
      for (const [eid, ex] of tab.items.entries()) {
        if (
          ex.assetId === incoming.assetId &&
          ex.kind === incomingKind &&
          Boolean(ex.isAudioOnly) === incomingAudioOnly &&
          !ex.isRawSegment
        ) {
          id = eid;
          const exScore = Number(ex.qualityScore) || 0;
          const inScore = Number(incoming.qualityScore) || 0;
          const exSigned = hasMetaCdnSignature(ex.url);
          const inSigned = hasMetaCdnSignature(incoming.url);
          const exNet = ex.source === "network";
          const inNet = incoming.source === "network";
          let upgrade = false;
          if (!exSigned && inSigned) {
            upgrade = true;
          } else if (exSigned && !inSigned) {
            upgrade = false;
          } else {
            upgrade =
              inScore > exScore ||
              (inScore === exScore && inNet && !exNet) ||
              (inScore === exScore && inNet === exNet && (Number(incoming.height) || 0) > (Number(ex.height) || 0)) ||
              (inScore === exScore &&
                inNet === exNet &&
                (Number(incoming.height) || 0) === (Number(ex.height) || 0) &&
                (Number(incoming.sizeBytes) || 0) > (Number(ex.sizeBytes) || 0));
          }
          const merged = {
            ...ex,
            id: eid,
            url: upgrade ? incoming.url : ex.url,
            canonicalKey: upgrade ? canonical : ex.canonicalKey,
            source: upgrade ? incoming.source || ex.source : ex.source,
            ext: upgrade ? incoming.ext || ex.ext : ex.ext,
            resolution: upgrade ? incoming.resolution || ex.resolution : ex.resolution || incoming.resolution,
            codecLabel: upgrade ? incoming.codecHint || incoming.codecLabel || ex.codecLabel : ex.codecLabel || incoming.codecHint || incoming.codecLabel,
            title: ex.title && ex.title !== ex.fallbackTitle ? ex.title : incoming.title || ex.title,
            poster: ex.poster || incoming.poster || "",
            qualityScore: Math.max(exScore, inScore),
            width: Math.max(ex.width || 0, incoming.width || 0),
            height: Math.max(ex.height || 0, incoming.height || 0),
            sizeBytes: upgrade ? incoming.sizeBytes || ex.sizeBytes : Math.max(ex.sizeBytes || 0, incoming.sizeBytes || 0),
            duration: incoming.duration || ex.duration || 0,
            headers: upgrade ? { ...(ex.headers || {}), ...(incoming.headers || {}) } : ex.headers,
            lastActiveFetchAt: incoming.source === "network" ? Date.now() : ex.lastActiveFetchAt || 0,
            fetchHitCount: (ex.fetchHitCount || 1) + (incoming.source === "network" ? 1 : 0),
            updatedAt: Date.now(),
          };
          tab.items.set(eid, merged);
          this.reconcileActiveMatches(tab);
          this.schedulePersistSession();
          this.scheduleBroadcast();
          this._notifyBadge(tabId);
          return merged;
        }
      }
    }

    // Skip if already represented as a child variant URL inside a parsed master playlist
    if (!incoming.forceTopLevel) {
      for (const existing of tab.items.values()) {
        if (existing.manifest?.kind === "master" && isXChildRenditionOf(incoming.url, existing.url)) {
          if (incoming.headers && !existing.headersBare) {
            existing.headers = { ...existing.headers, ...incoming.headers };
          }
          return existing;
        }
        if (existing.manifest?.variants?.some((v) => isSameHlsVariantPath(v.url, incoming.url))) {
          if (incoming.headers && !existing.headersBare) {
            existing.headers = { ...existing.headers, ...incoming.headers };
          }
          return existing;
        }
        if (existing.manifest?.audioTracks?.some((a) => isSameHlsVariantPath(a.url, incoming.url))) {
          return existing;
        }
      }
    }

    const existing = tab.items.get(id);
    if (existing) {
      const hasStrongExistingPoster = existing.posterSource === "dom-video" || existing.posterSource === "frame";
      const useIncomingPoster = Boolean(incoming.poster && (incoming.posterSource || !hasStrongExistingPoster));
      const merged = {
        ...existing,
        ...incoming,
        id,
        canonicalKey: canonical,
        kind: existing.kind === "hls-master" && incoming.kind === "hls-media" ? "hls-master" : incoming.kind || existing.kind,
        ext:
          existing.manifest &&
          (incoming.ext === "m3u8" || incoming.ext === "mpd") &&
          existing.ext !== "m3u8" &&
          existing.ext !== "mpd"
            ? existing.ext
            : incoming.ext || existing.ext,
        title: incoming.title || existing.title || tab.pageMeta.title || existing.fallbackTitle || "Untitled media",
        poster: useIncomingPoster ? incoming.poster : existing.poster || "",
        posterSource: useIncomingPoster ? incoming.posterSource || "" : existing.posterSource || "",
        pageUrl: incoming.pageUrl || existing.pageUrl || tab.pageMeta.pageUrl || "",
        headers: existing.headersBare && !incoming.forceTopLevel
          ? {}
          : incoming.replaceHeaders
            ? { ...(incoming.headers || {}) }
            : { ...(existing.headers || {}), ...(incoming.headers || {}) },
        headersBare: Boolean(incoming.replaceHeaders || existing.headersBare),
        sizeBytes: Math.max(existing.sizeBytes || 0, incoming.sizeBytes || 0),
        duration: incoming.duration || existing.duration || 0,
        width: incoming.width || existing.width || 0,
        height: incoming.height || existing.height || 0,
        resolution: incoming.resolution || existing.resolution || "",
        codecLabel: incoming.codecLabel || incoming.codecHint || existing.codecLabel || "",
        assetId: incoming.assetId || existing.assetId || "",
        qualityScore: Math.max(existing.qualityScore || 0, incoming.qualityScore || 0),
        lastActiveFetchAt: incoming.source === "network" ? Date.now() : existing.lastActiveFetchAt || 0,
        fetchHitCount: (existing.fetchHitCount || 1) + (incoming.source === "network" ? 1 : 0),
        isAudioOnly: Boolean(incoming.isAudioOnly ?? existing.isAudioOnly),
        isDrm: Boolean(existing.isDrm || incoming.isDrm),
        drmSchemes: [...new Set([...(existing.drmSchemes || []), ...(incoming.drmSchemes || [])])],
        updatedAt: Date.now(),
      };
      if (incoming.manifest) merged.manifest = incoming.manifest;
      if (existing.manifest && !incoming.manifest) merged.manifest = existing.manifest;
      tab.items.set(id, merged);
      this.reconcileActiveMatches(tab);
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

    const allowPageMetaPoster = !incoming.poster && tab.items.size === 0 && Boolean(tab.pageMeta.poster);
    const hasDifferentAssetHint = Boolean(
      tab.focusedHint?.assetIds?.length && incoming.assetId && !tab.focusedHint.assetIds.includes(String(incoming.assetId))
    );
    const allowPageMetaTitle =
      !incoming.title &&
      Boolean(tab.pageMeta.title) &&
      !hasDifferentAssetHint &&
      (tab.items.size === 0 || !incoming.assetId || Boolean(tab.focusedHint?.assetIds?.includes(String(incoming.assetId))));

    const item = {
      id,
      tabId,
      canonicalKey: canonical,
      url: incoming.url,
      kind: incomingKind,
      container: incoming.container || incoming.ext || "mp4",
      ext: incoming.ext || "mp4",
      title: incoming.title || (allowPageMetaTitle ? tab.pageMeta.title : "") || incoming.fallbackTitle || deriveTitleFromUrl(incoming.url),
      titleSource: incoming.title ? incoming.titleSource || "explicit" : allowPageMetaTitle ? "page-meta" : "fallback",
      fallbackTitle: incoming.fallbackTitle || deriveTitleFromUrl(incoming.url),
      poster: incoming.poster || (allowPageMetaPoster ? tab.pageMeta.poster : ""),
      posterSource: incoming.poster ? incoming.posterSource || "" : allowPageMetaPoster ? "page-meta" : "",
      domMatched: Boolean(incoming.domMatched),
      domActive: Boolean(incoming.domActive),
      pageUrl: incoming.pageUrl || tab.pageMeta.pageUrl || "",
      assetId: incoming.assetId || "",
      qualityScore: Number(incoming.qualityScore) || 0,
      lastActiveFetchAt: incoming.source === "network" ? Date.now() : 0,
      fetchHitCount: incoming.source === "network" ? 1 : 0,
      mimeType: incoming.mimeType || "",
      sizeBytes: incoming.sizeBytes || 0,
      duration: incoming.duration || 0,
      width: incoming.width || 0,
      height: incoming.height || 0,
      resolution: incoming.resolution || "",
      codecLabel: incoming.codecLabel || incoming.codecHint || "",
      isRawSegment: Boolean(incoming.isRawSegment),
      isAudioOnly: incomingAudioOnly,
      isLive: Boolean(incoming.isLive),
      isEncrypted: Boolean(incoming.isEncrypted),
      isDrm: Boolean(incoming.isDrm),
      drmSchemes: incoming.drmSchemes || [],
      drmChecked: Boolean(incoming.drmChecked),
      headers: incoming.headers || {},
      headersBare: Boolean(incoming.replaceHeaders),
      manifest: incoming.manifest || null,
      source: incoming.source || "network",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    tab.items.set(id, item);
    this.reconcileActiveMatches(tab);
    this.schedulePersistSession();
    this.scheduleBroadcast();
    this._notifyBadge(tabId);
    return item;
  }

  hideSubordinateVariant(tabId, variantUrl, parentUrl = "") {
    const tab = this.tabs.get(tabId);
    if (!tab || !variantUrl) return;
    let removed = false;
    for (const [id, item] of tab.items.entries()) {
      if (parentUrl && item.url === parentUrl) continue;
      if (isSameHlsVariantPath(item.url, variantUrl) || (parentUrl && isXChildRenditionOf(item.url, parentUrl))) {
        const isParsedMaster = item.manifest?.kind === "master" || item.kind === "dash-mpd";
        if (!isParsedMaster) {
          tab.items.delete(id);
          removed = true;
        }
      }
    }
    if (removed) {
      this.schedulePersistSession();
      this.scheduleBroadcast();
      this._notifyBadge(tabId);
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
    const rawPoster = entry.poster || "";
    const safePoster = rawPoster.startsWith("data:") && rawPoster.length > 24000 ? "" : rawPoster;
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
      poster: safePoster,
      kind: entry.kind || "video",
      previewUrl: entry.previewUrl || "",
      previewKind: entry.previewKind || "",
      duration: Number(entry.duration) || 0,
      isAudioOnly: Boolean(entry.isAudioOnly),
      headers: entry.headers || {},
    };
    this.history.unshift(record);
    if (this.history.length > MAX_HISTORY_ITEMS) {
      this.history.length = MAX_HISTORY_ITEMS;
    }
    try {
      const toStore = this.history.map((h, idx) =>
        idx >= 40 && h.poster && h.poster.startsWith("data:") ? { ...h, poster: "" } : h
      );
      await chrome.storage.local.set({ [LOCAL_HISTORY_KEY]: toStore });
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

  buildSnapshot(activeTabId = null, extra = {}) {
    const tabObj = activeTabId !== null ? this.tabs.get(activeTabId) : null;
    const curPageUrl = tabObj?.pageMeta?.pageUrl || "";
    const curRouteKey = getOriginAndPath(curPageUrl);
    const now = Date.now();
    const sortItems = (arr, useRoutePriority = false) =>
      arr.sort((a, b) => {
        if (Boolean(b.domActive) !== Boolean(a.domActive)) return b.domActive ? 1 : -1;
        if (Boolean(b.domPlaying) !== Boolean(a.domPlaying)) return b.domPlaying ? 1 : -1;
        if (a.domActive && b.domActive && (b.domVisibleRatio || 0) !== (a.domVisibleRatio || 0)) {
          return (b.domVisibleRatio || 0) - (a.domVisibleRatio || 0);
        }
        if (Boolean(b.domMatched) !== Boolean(a.domMatched)) return b.domMatched ? 1 : -1;
        if (useRoutePriority && curRouteKey) {
          const aSame = Boolean(a.pageUrl && getOriginAndPath(a.pageUrl) === curRouteKey);
          const bSame = Boolean(b.pageUrl && getOriginAndPath(b.pageUrl) === curRouteKey);
          if (bSame !== aSame) return bSame ? 1 : -1;
        }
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
        const aRecent = Boolean(a.lastActiveFetchAt && now - a.lastActiveFetchAt <= 20000);
        const bRecent = Boolean(b.lastActiveFetchAt && now - b.lastActiveFetchAt <= 20000);
        if (bRecent !== aRecent) return bRecent ? 1 : -1;
        if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });

    const rawTabItems = tabObj ? sortItems([...tabObj.items.values()], true) : [];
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

    const activeViewportItem = tabItems.find(
      (it) => it.domActive && !it.isRawSegment && !it.isDrm && it.kind !== "subtitle"
    );

    return {
      activeTabId,
      activeViewportItemId: activeViewportItem?.id || "",
      pageMeta: tabObj?.pageMeta || {},
      contentConnected: Boolean(tabObj?.contentConnected),
      needsPageReload: Boolean(extra.needsPageReload),
      restrictedReason: extra.restrictedReason || "",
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
        const rawItems = [...tab.items.values()].slice(0, MAX_ITEMS_PER_TAB);
        const safeItems = rawItems.map((it, idx) => {
          if (it.poster && it.poster.startsWith("data:") && (it.poster.length > 24000 || idx >= 25)) {
            return { ...it, poster: "", posterSource: "" };
          }
          return it;
        });
        serialized[tabId] = {
          pageMeta: tab.pageMeta,
          drmDetected: tab.drmDetected,
          mseCodecs: tab.mseCodecs,
          items: safeItems,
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

function getXPlPrefix(urlStr) {
  try {
    const u = new URL(urlStr);
    const m = /^(\/(?:amplify_video|ext_tw_video)\/\d+\/pl\/)/i.exec(u.pathname);
    return m ? `${u.origin}${m[1].toLowerCase()}` : "";
  } catch {
    return "";
  }
}

function isXChildRenditionOf(childUrl, masterUrl) {
  const cPre = getXPlPrefix(childUrl);
  const mPre = getXPlPrefix(masterUrl);
  if (!cPre || !mPre || cPre !== mPre) return false;
  return /\/pl\/(?:avc1|hvc1|mp4a)\//i.test(childUrl) && !/\/pl\/(?:avc1|hvc1|mp4a)\//i.test(masterUrl);
}

function isSameHlsVariantPath(urlA, urlB) {
  if (!urlA || !urlB) return false;
  if (urlA === urlB) return true;
  if (normalizeMediaUrl(urlA) === normalizeMediaUrl(urlB)) return true;
  if (isXChildRenditionOf(urlA, urlB) || isXChildRenditionOf(urlB, urlA)) return true;
  try {
    const a = new URL(urlA);
    const b = new URL(urlB);
    if (a.origin !== b.origin || a.pathname !== b.pathname) return false;
    const pLower = a.pathname.toLowerCase();
    const isHlsPath = pLower.includes(".m3u8") || pLower.includes("format=m3u8");
    const segCount = a.pathname.split("/").filter(Boolean).length;
    if (!isHlsPath || segCount < 2) return false;
    const idParams = ["id", "vid", "video", "asset", "clip", "media", "stream", "file"];
    for (const k of idParams) {
      const va = a.searchParams.get(k);
      const vb = b.searchParams.get(k);
      if (va !== null && vb !== null && va !== vb) return false;
      if ((va !== null) !== (vb !== null)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getOriginAndPath(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return "";
  try {
    const u = new URL(urlStr);
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return urlStr.split("?")[0].split("#")[0].replace(/\/+$/, "");
  }
}

function pickPrimaryViewportEntry(entries = []) {
  if (!Array.isArray(entries) || !entries.length) return null;
  const focused = entries.find((e) => e.isFocused && e.inViewport);
  if (focused) return focused;
  const playing = entries
    .filter((e) => e.isPlaying && e.inViewport)
    .sort((a, b) => (b.visibleRatio || 0) - (a.visibleRatio || 0))[0];
  if (playing) return playing;
  const visible = entries
    .filter((e) => (e.visibleRatio || 0) >= 0.35 || e.inViewport)
    .sort((a, b) => (b.visibleRatio || 0) - (a.visibleRatio || 0))[0];
  return visible || null;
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

const GENERIC_ID_STOPWORDS = new Set([
  "playlist", "master", "manifest", "index", "index_0", "video", "stream", "media",
  "chunk", "segment", "segments", "m3u8", "mp4", "webm", "default", "public",
  "static", "assets", "images", "thumbs", "thumb", "poster", "preview", "format",
  "medium", "large", "small", "original", "amplify", "amplify_video", "amplify_video_thumb",
  "ext_tw_video", "ext_tw_video_thumb", "tweet_video", "twimg", "avc1", "mp4a",
]);

function extractIdTokens(str) {
  const tokens = new Set();
  if (!str || typeof str !== "string" || str.startsWith("data:")) return tokens;
  let pathname = str;
  let search = "";
  try {
    const u = new URL(str);
    pathname = u.pathname;
    search = u.search;
  } catch {
    // treat as raw path
  }
  const addToken = (raw) => {
    const tok = String(raw || "").trim();
    if (tok.length < 6) return;
    if (GENERIC_ID_STOPWORDS.has(tok.toLowerCase())) return;
    if (/^\d{8,}$/.test(tok) || /^[a-z0-9_]{6,}$/i.test(tok)) {
      tokens.add(tok.toLowerCase());
    }
  };
  for (const seg of pathname.split("/")) {
    if (!seg) continue;
    const stem = decodeURIComponent(seg).replace(/\.(m3u8|mpd|mp4|m4s|m4v|webm|mov|jpg|jpeg|png|webp|avif|gif)$/i, "");
    addToken(stem);
    for (const part of stem.split(/[-_/.,?&=#]+/)) {
      addToken(part);
    }
  }
  if (search) {
    try {
      const sp = new URLSearchParams(search);
      for (const [, val] of sp.entries()) {
        if (/^\d{8,}$/.test(val)) addToken(val);
      }
    } catch {
      // ignore
    }
  }
  return tokens;
}

function looksLikeOpaqueId(title) {
  const t = String(title || "").trim();
  if (!t || t === "Untitled media") return true;
  if (/^[a-z0-9_-]{10,}$/i.test(t) && (/[0-9]/.test(t) || (/[a-z]/.test(t) && /[A-Z]/.test(t)))) {
    return true;
  }
  const words = t.split(/\s+/);
  if (words.length <= 3 && words.every((w) => /^[a-z0-9]{2,18}$/i.test(w))) {
    const hasMixedOrDigit = words.some((w) => /[0-9]/.test(w) || (/[a-z]/.test(w) && /[A-Z]/.test(w)));
    if (hasMixedOrDigit) return true;
  }
  return false;
}
