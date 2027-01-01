# Smart TikTok seek-priority and RAM prefetch update

- TikTok CDN M3U8 segment requests initiated by playback or a user seek use foreground priority.
- Speculative playlist warmup runs at low priority and is limited to one background decode slot; a second slot remains available for active playback/seek.
- If a user requests a segment already queued for warmup, that queued task is promoted to foreground instead of downloading/decoding it twice.
- Playlist warmup queues segments near the current playback/seek position first, then continues through the playlist.
- Decoded MPEG-TS is cached only in Service Worker RAM. The LRU cache is capped at 64 entries and adapts its byte budget to reported device memory (96 MiB for <=4 GB, 144 MiB for <=8 GB, 192 MiB otherwise; 8 GB fallback when unavailable).
- No TikTok PNG is written to disk, CacheStorage, or IndexedDB. Existing CDN M3U8 URLs, quality metadata, upload flow, Premium UI, bitrate controls, and playback recovery remain unchanged.

Validation: `node --check public/sw.js`, `node --check public/pages/player.html` is not applicable (HTML), `node --check server.js`, and `node --test tests/*.test.js` (16/16 passed). Live TikTok CDN latency/playback was not testable in this environment. A first-ever seek still depends on CDN transfer and decode time; this update prioritizes it and reduces contention rather than guaranteeing zero latency.
