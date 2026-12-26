# StreamForge Privacy Policy

**Effective date:** December 25, 2026  
**Product:** StreamForge — Video & Media Studio (Chrome Extension v4.6.1)

## Summary

StreamForge runs **100% locally inside your browser**. We do **not** operate remote servers, collect analytics, sell data, or transmit your browsing activity anywhere.

## Data Access & Local Processing

1. **Detected Media Metadata & Headers**: While you browse, StreamForge inspects HTTP media headers (`Content-Type`, `Content-Length`, `Referer`, `Origin`, `User-Agent`) solely in memory and temporary `chrome.storage.session` storage on your device so you can view and download media from the active tab. Closed tabs are pruned automatically.
2. **Download History & Preferences**: Your settings (theme, filename template, concurrency) and optional download history are stored exclusively in local `chrome.storage.local`. You can clear history or reset settings at any time inside **Settings**.
3. **Optional Local FFmpeg Companion**: Only if you explicitly grant the optional `nativeMessaging` permission and install the local companion script on your own computer does StreamForge communicate over Chrome's local `stdio` Native Messaging pipe to your own `ffmpeg` binary.
4. **DRM & Restricted Platforms**: StreamForge never bypasses DRM/EME copy protection and disables downloading from YouTube per Chrome Web Store policy.

## Third-Party Sharing

**None.** StreamForge never transmits personal information, cookies, URLs, or telemetry to any developer-controlled server or third party.

## Contact

For questions or bug reports, open an issue in the StreamForge open-source repository: https://github.com/eric-rolph/streamforge/issues
