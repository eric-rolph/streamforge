import { COMPANION_HOST_NAME } from "../core/constants.js";

/**
 * Lazy Chrome Native Messaging bridge to optional local FFmpeg Companion.
 * Gracefully degrades to standalone in-browser mode when uninstalled.
 */
export class CompanionBridge {
  constructor() {
    this.port = null;
    this.available = false;
    this.lastStatus = {
      available: false,
      ffmpegVersion: "",
      ffprobeAvailable: false,
      hostVersion: "",
    };
    this.pendingRequests = new Map();
    this.jobListeners = new Map(); // jobId -> { onProgress, onComplete, onError }
    this._reqCounter = 1;
  }

  async _hasPermission() {
    if (!chrome.permissions?.contains) return true;
    try {
      return await chrome.permissions.contains({ permissions: ["nativeMessaging"] });
    } catch {
      return false;
    }
  }

  _ensurePort() {
    if (this.port) return this.port;
    if (!chrome.runtime?.connectNative) return null;

    try {
      const port = chrome.runtime.connectNative(COMPANION_HOST_NAME);
      port.onMessage.addListener((msg) => this._handleMessage(msg));
      port.onDisconnect.addListener(() => {
        // Consume lastError silently so uninstalled companion never spams console
        void chrome.runtime.lastError;
        this.port = null;
        this.available = false;
        this.lastStatus = {
          available: false,
          ffmpegVersion: "",
          ffprobeAvailable: false,
          hostVersion: "",
        };
        for (const { reject, timer } of this.pendingRequests.values()) {
          clearTimeout(timer);
          reject(new Error("Companion disconnected"));
        }
        this.pendingRequests.clear();
        for (const listener of this.jobListeners.values()) {
          listener.onError?.("Companion host disconnected");
        }
        this.jobListeners.clear();
      });
      this.port = port;
      return port;
    } catch {
      return null;
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.requestId && this.pendingRequests.has(msg.requestId)) {
      const pending = this.pendingRequests.get(msg.requestId);
      this.pendingRequests.delete(msg.requestId);
      clearTimeout(pending.timer);
      if (msg.ok === false) pending.reject(new Error(msg.error || "Companion request failed"));
      else pending.resolve(msg);
      return;
    }

    if (msg.event === "progress" && msg.jobId) {
      this.jobListeners.get(msg.jobId)?.onProgress?.(msg);
    } else if (msg.event === "complete" && msg.jobId) {
      const listener = this.jobListeners.get(msg.jobId);
      this.jobListeners.delete(msg.jobId);
      listener?.onComplete?.(msg);
    } else if (msg.event === "error" && msg.jobId) {
      const listener = this.jobListeners.get(msg.jobId);
      this.jobListeners.delete(msg.jobId);
      listener?.onError?.(msg.error || "FFmpeg failed");
    }
  }

  _sendRequest(payload, timeoutMs = 6000) {
    const port = this._ensurePort();
    if (!port) return Promise.reject(new Error("Native Messaging unavailable"));

    const requestId = `req_${this._reqCounter++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error("Companion request timed out"));
      }, timeoutMs);
      this.pendingRequests.set(requestId, { resolve, reject, timer });
      try {
        port.postMessage({ ...payload, requestId });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        reject(err);
      }
    });
  }

  async checkStatus() {
    const granted = await this._hasPermission();
    if (!granted) {
      this.available = false;
      this.lastStatus = {
        available: false,
        permissionMissing: true,
        ffmpegAvailable: false,
        ffmpegVersion: "",
        ffprobeAvailable: false,
        hostVersion: "",
        hwEncoders: [],
        ytDlpAvailable: false,
        ytDlpVersion: "",
      };
      return this.lastStatus;
    }
    try {
      const res = await this._sendRequest({ action: "ping" }, 3500);
      this.available = Boolean(res.ok && res.ffmpegAvailable);
      this.lastStatus = {
        available: this.available,
        ffmpegAvailable: Boolean(res.ffmpegAvailable),
        ffmpegVersion: res.ffmpegVersion || "",
        ffprobeAvailable: Boolean(res.ffprobeAvailable),
        hostVersion: res.hostVersion || "",
        downloadsDir: res.downloadsDir || "",
        hwEncoders: Array.isArray(res.hwEncoders) ? res.hwEncoders : [],
        ytDlpAvailable: Boolean(res.ytDlpAvailable),
        ytDlpVersion: res.ytDlpVersion || "",
      };
      return this.lastStatus;
    } catch {
      this.available = false;
      this.lastStatus = {
        available: false,
        ffmpegAvailable: false,
        ffmpegVersion: "",
        ffprobeAvailable: false,
        hostVersion: "",
      };
      return this.lastStatus;
    }
  }

  async probeMedia(url, headers = {}) {
    return this._sendRequest({ action: "probe", url, headers }, 15000);
  }

  async startDownload(jobPayload, listeners = {}) {
    const port = this._ensurePort();
    if (!port) throw new Error("Companion not connected");
    this.jobListeners.set(jobPayload.jobId, listeners);
    try {
      const ack = await this._sendRequest({ action: "download", ...jobPayload }, 8000);
      return ack;
    } catch (err) {
      this.jobListeners.delete(jobPayload.jobId);
      throw err;
    }
  }

  async cancelDownload(jobId) {
    this.jobListeners.delete(jobId);
    try {
      await this._sendRequest({ action: "cancel", jobId }, 4000);
    } catch {
      // ignore
    }
  }

  async openInFolder(filePath) {
    return this._sendRequest({ action: "open_folder", filePath }, 4000);
  }
}
