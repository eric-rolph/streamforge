export const APP_NAME = "StreamForge";
export const APP_VERSION = "4.6.2";
export const COMPANION_HOST_NAME = "com.streamforge.companion";

export const DEFAULT_SETTINGS = {
  theme: "dark", // "dark" | "light" | "system"
  preferredEngine: "auto", // "auto" | "browser" | "companion"
  concurrency: 6,
  maxParallelDownloads: 3,
  httpRangeConnections: 4,
  useOpfsStreaming: true,
  preferHwAccel: true,
  normalizeAudio: false,
  floatingOverlay: true,
  filenameTemplate: "{title} [{resolution}].{ext}",
  minMediaSizeBytes: 65536, // 64 KB
  minGalleryImagePx: 200,
  ignoreAdDomains: true,
  blacklistDomains: [],
  hiddenOverlayDomains: [],
  notifications: true,
  showRawSegments: false,
  autoplayThumbnails: true,
  followPageScroll: true,
  autoDownloadSubtitles: false,
  saveFolderPrefix: "StreamForge",
};

export const AD_DOMAIN_PATTERNS = [
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "google-analytics.com",
  "googletagmanager.com",
  "amazon-adsystem.com",
  "adnxs.com",
  "criteo.com",
  "pubmatic.com",
  "rubiconproject.com",
  "taboola.com",
  "outbrain.com",
  "scorecardresearch.com",
  "moatads.com",
  "quantserve.com",
  "advertising.com",
  "adsrvr.org",
  "casalemedia.com",
  "openx.net",
  "popads.net",
  "exoclick.com",
  "juicyads.com",
  "trafficjunky.net",
  "2mdn.net",
  "imasdk.googleapis.com",
  "fwmrm.net",
  "innovid.com",
  "spotxchange.com",
  "spotx.tv",
  "springserve.com",
  "extremereach.io",
  "serving-sys.com",
  "flashtalking.com",
  "teads.tv",
  "tremorhub.com",
  "vidoomy.com",
];

export const DRM_SYSTEM_UUIDS = {
  "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed": "Widevine",
  "9a04f079-9840-4286-ab92-e65be0885f95": "PlayReady",
  "94ce86fb-07ff-4f43-adb8-93d2fa968ca2": "FairPlay",
  "e2719d58-a985-b3c9-781a-b030af78d30e": "ClearKey",
  "1077efec-c0b2-4d02-ace3-3c1e52e2fb4b": "W3C ClearKey",
  "3d5e6d35-9b9a-41e8-b843-dd3c6e72c42c": "ChinaDRM",
  "69f908af-4816-46ea-910c-cd5dcccb0a3a": "Marlin",
  "f239e769-efa3-4850-9c16-a903c6932efb": "Adobe Primetime",
};

export const VIDEO_EXTENSIONS = new Set([
  "mp4", "m4v", "webm", "mkv", "mov", "avi", "flv", "wmv", "ogv", "3gp", "3g2", "asf", "f4v",
]);

export const AUDIO_EXTENSIONS = new Set([
  "mp3", "m4a", "aac", "ogg", "oga", "opus", "flac", "wav", "wma", "weba", "mka",
]);

export const SUBTITLE_EXTENSIONS = new Set(["vtt", "webvtt", "srt", "ass", "ssa", "ttml", "dfxp"]);

export const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp", "gif", "avif", "bmp", "svg", "ico"]);

export const SEGMENT_EXTENSIONS = new Set(["ts", "m4s", "m4f", "cmfv", "cmfa", "cmft", "fmp4"]);

export const MSG = {
  // UI <-> Service Worker
  GET_STATE: "sf:get-state",
  STATE_UPDATED: "sf:state-updated",
  SET_SETTINGS: "sf:set-settings",
  CLEAR_TAB_MEDIA: "sf:clear-tab-media",
  REMOVE_MEDIA_ITEM: "sf:remove-media-item",
  RESCAN_TAB: "sf:rescan-tab",
  RELOAD_TAB: "sf:reload-tab",
  PARSE_MANIFEST: "sf:parse-manifest",
  START_DOWNLOAD: "sf:start-download",
  PAUSE_DOWNLOAD: "sf:pause-download",
  RESUME_DOWNLOAD: "sf:resume-download",
  CANCEL_DOWNLOAD: "sf:cancel-download",
  RETRY_DOWNLOAD: "sf:retry-download",
  STOP_LIVE_RECORDING: "sf:stop-live-recording",
  CLEAR_FINISHED_DOWNLOADS: "sf:clear-finished-downloads",
  CLEAR_HISTORY: "sf:clear-history",
  REMOVE_HISTORY_ITEM: "sf:remove-history-item",
  OPEN_DOWNLOAD_FOLDER: "sf:open-download-folder",
  SCAN_GALLERY: "sf:scan-gallery",
  BATCH_DOWNLOAD_GALLERY: "sf:batch-download-gallery",
  CHECK_COMPANION: "sf:check-companion",
  PROBE_MEDIA: "sf:probe-media",
  TOGGLE_PAGE_RECORDER: "sf:toggle-page-recorder",
  GET_PAGE_RECORDER_STATE: "sf:get-page-recorder-state",
  ADD_MANUAL_URL: "sf:add-manual-url",
  PAIR_MERGE_TRACKS: "sf:pair-merge-tracks",
  BATCH_START_DOWNLOADS: "sf:batch-start-downloads",
  TOGGLE_MSE_CAPTURE: "sf:toggle-mse-capture",
  GET_MSE_CAPTURE_STATE: "sf:get-mse-capture-state",
  SAVE_MSE_CAPTURE: "sf:save-mse-capture",
  OPEN_DASHBOARD: "sf:open-dashboard",
  HIDE_OVERLAY_DOMAIN: "sf:hide-overlay-domain",
  GET_DIAGNOSTICS: "sf:get-diagnostics",
  RESET_SETTINGS: "sf:reset-settings",
  EXPORT_SETTINGS: "sf:export-settings",
  IMPORT_SETTINGS: "sf:import-settings",
  PREVIEW_HLS_CLIP: "sf:preview-hls-clip",
  GENERATE_THUMBNAIL: "sf:generate-thumbnail",
  THUMB_FETCH_BYTES: "sf:thumb-fetch-bytes",
  FETCH_SUBTITLE_PREVIEW: "sf:fetch-subtitle-preview",
  OFFSCREEN_CLEANUP_OPFS: "sf:offscreen-cleanup-opfs",

  // Content Script -> Service Worker
  CONTENT_PAGE_META: "sf:content-page-meta",
  CONTENT_MEDIA_ELEMENT: "sf:content-media-element",
  CONTENT_VIDEO_POSTERS: "sf:content-video-posters",
  CONTENT_FOCUSED_HINT: "sf:content-focused-hint",
  CONTENT_DETECTED_URL: "sf:content-detected-url",
  CONTENT_DRM_DETECTED: "sf:content-drm-detected",
  CONTENT_MSE_CODEC: "sf:content-mse-codec",
  CONTENT_MSE_STATUS: "sf:content-mse-status",
  CONTENT_MSE_EXPORT: "sf:content-mse-export",
  CONTENT_RECORDER_STATE: "sf:content-recorder-state",
  CONTENT_RECORDER_SAVE: "sf:content-recorder-save",

  // Service Worker <-> Offscreen Worker
  OFFSCREEN_START_JOB: "sf:offscreen-start-job",
  OFFSCREEN_HTTP_RANGE_JOB: "sf:offscreen-http-range-job",
  OFFSCREEN_PAIR_MERGE_JOB: "sf:offscreen-pair-merge-job",
  OFFSCREEN_PAUSE_JOB: "sf:offscreen-pause-job",
  OFFSCREEN_RESUME_JOB: "sf:offscreen-resume-job",
  OFFSCREEN_CANCEL_JOB: "sf:offscreen-cancel-job",
  OFFSCREEN_STOP_LIVE: "sf:offscreen-stop-live",
  OFFSCREEN_RELEASE_BLOB: "sf:offscreen-release-blob",
  OFFSCREEN_JOB_PROGRESS: "sf:offscreen-job-progress",
  OFFSCREEN_JOB_COMPLETE: "sf:offscreen-job-complete",
  OFFSCREEN_JOB_ERROR: "sf:offscreen-job-error",
  OFFSCREEN_FETCH_TEXT: "sf:offscreen-fetch-text",
  OFFSCREEN_PING: "sf:offscreen-ping",
};

export const COMPANION_FORMATS = [
  { value: "mp4", label: "MP4 (original)", kind: "video", ext: "mp4" },
  { value: "mkv", label: "MKV", kind: "video", ext: "mkv" },
  { value: "mov", label: "MOV", kind: "video", ext: "mov" },
  { value: "webm", label: "WebM (VP9)", kind: "video", ext: "webm" },
  { value: "gif", label: "GIF (animated)", kind: "video", ext: "gif" },
  { value: "m4a", label: "Audio M4A", kind: "audio", ext: "m4a" },
  { value: "mp3", label: "Audio MP3", kind: "audio", ext: "mp3" },
  { value: "flac", label: "Audio FLAC", kind: "audio", ext: "flac" },
  { value: "wav", label: "Audio WAV", kind: "audio", ext: "wav" },
  { value: "opus", label: "Audio Opus", kind: "audio", ext: "opus" },
];

export const BROWSER_FORMATS = [
  { value: "mp4", label: "MP4 (original)", kind: "video", ext: "mp4" },
  { value: "m4a", label: "Audio M4A", kind: "audio", ext: "m4a" },
];

export const COMPANION_HW_FORMATS = [
  { value: "mp4_nvenc", label: "MP4 (NVENC H.264)", kind: "video", ext: "mp4", encoder: "h264_nvenc" },
  { value: "hevc_nvenc", label: "MP4 (NVENC HEVC)", kind: "video", ext: "mp4", encoder: "hevc_nvenc" },
  { value: "av1_nvenc", label: "MKV (NVENC AV1)", kind: "video", ext: "mkv", encoder: "av1_nvenc" },
];
