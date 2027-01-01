# TikTok Playback Cache & Stability Update

- Decoded MPEG-TS segments remain in an in-memory LRU cache; TikTok PNG carriers are not written to disk.
- Normal PCs use a 192 MiB decoded-segment RAM budget (96 MiB only when the browser reports <=4 GiB device memory), with up to 128 entries.
- The decode scheduler allows three total workers while reserving one background worker, preserving foreground capacity for playback and seeks.
- The service worker warms the next three segments in memory; foreground requests retain higher priority.
- Video.js forward/back buffer targets are increased to reduce stalls during normal network variation.
- A delayed play retry may occur during a prolonged wait; it does not reload the playlist or reset the current playhead.

The RAM cache is process/service-worker memory and may be cleared by the browser when it terminates the service worker or the browser is closed. First-time seeks still require CDN transfer and decode.
