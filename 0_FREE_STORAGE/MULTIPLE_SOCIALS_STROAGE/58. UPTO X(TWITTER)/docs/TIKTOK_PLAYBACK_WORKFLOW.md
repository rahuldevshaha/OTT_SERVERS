# TikTok CDN M3U8 workflow

- `outputs/<job>/tiktok-roundtrip/tiktok-source.m3u8` keeps the original TikTok CDN `image_url` for each segment, in original segment order, with quality metadata preserved.
- `outputs/<job>/tiktok-roundtrip/upload.json` stores the resolved TikTok material mapping used by the server for lookup and CORS fallback.
- The app Service Worker fetches the PNG carriers on demand, decodes/decrypts them in memory, and supplies MPEG-TS bytes to the app HLS player. CDN PNGs are not downloaded to disk.
- `job.json` remains for job details. No separate `standard.m3u8` is generated.
- Temporary upload/resolve metadata (`report.json`, `resolved-materials.json`, and legacy `uploads.json`) is removed after `upload.json` and `tiktok-source.m3u8` are safely written.

This is the original TikTok CDN image-URL playlist workflow. A generic third-party HLS player cannot decode PNG carriers by itself; it needs a compatible decoder/delivery layer.
