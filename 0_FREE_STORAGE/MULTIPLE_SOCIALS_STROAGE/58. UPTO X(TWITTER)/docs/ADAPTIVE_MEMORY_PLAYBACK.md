# Adaptive memory playback

The Service Worker uses a conservative device profile based on `navigator.deviceMemory` and `navigator.hardwareConcurrency`.

| Device profile | Decoded TS cache | Decode concurrency | Background decode | Forward prefetch |
|---|---:|---:|---:|---:|
| <=2 GiB reported RAM or <=2 CPU threads | 24 MiB / 12 segments | 1 | 0 | 0 (foreground only) |
| <=4 GiB reported RAM or <=4 CPU threads | 48 MiB / 24 segments | 2 | 1 | 2 segments |
| Higher reported capacity | 96 MiB / 48 segments | 3 | 1 | 3 segments |

When browser memory information is unavailable, the app assumes the 4 GiB profile. A seek removes stale queued background work for that job so foreground playback can take priority.

Video.js/VHS buffer limits are also reduced by device profile:
- Low: goal 6s, max 12s, back buffer 4s
- Moderate: goal 10s, max 20s, back buffer 8s
- Higher: goal 18s, max 36s, back buffer 15s

These limits control the app's decoded-segment cache and configured media buffer, not total device RAM. Browser/decoder internals and temporary PNG decode buffers still use additional memory. Real-device benchmarking is required to confirm performance on each phone/browser.
