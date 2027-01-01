# TikTok playback performance update

Changes are limited to playback buffering and the service-worker in-memory segment cache.

- Increased decoded segment LRU from 6 entries to 10, with a 96 MiB hard memory budget.
- Added one-segment look-ahead prefetch after a successful TikTok segment decode.
- Prefetch is memory-only; it does not use CacheStorage, IndexedDB, or filesystem writes. TikTok PNG images are not saved to the PC.
- Increased VHS forward buffer target to 30 seconds, max buffer to 60 seconds, and back buffer to 30 seconds.
- Existing player source URL, seek position handling, CDN M3U8, quality metadata, upload pipeline, and UI remain unchanged.

A cold seek to a never-fetched segment still needs network transfer and image decoding. This update reduces repeated fetch/decode and prepares the next segment; it cannot make every arbitrary first-time seek literally instant.

Validation: `node --check public/sw.js`; `node --check server.js`; `node --test tests/*.test.js` (16/16 passed). Live TikTok CDN playback was not available for testing in this environment.
