# TikTok instant-seek warmup update

- After the first TikTok segment is decoded, the Service Worker warms the remaining playlist sequentially in memory.
- Decoded MPEG-TS segments are kept in a 192 MiB / 64-entry LRU cache.
- Warmup is one segment at a time with a short yield between decodes to reduce CPU/network contention with active playback.
- Duplicate requests share the same in-flight decode promise.
- No TikTok PNG is written to disk, CacheStorage, or IndexedDB.
- Once the playlist is warmed and fits the RAM cache, seeking to any cached point avoids CDN fetch and PNG decode. A cold seek before warmup finishes still requires network/decode time; playlists larger than the RAM cap use LRU eviction.

Validation: `node --check public/sw.js`, `node --check server.js`, `node --test tests/*.test.js`.
Live TikTok CDN testing is not available in this environment.
