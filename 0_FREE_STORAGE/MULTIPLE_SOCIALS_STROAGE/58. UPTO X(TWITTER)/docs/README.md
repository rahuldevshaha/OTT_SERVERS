# Local HLS Image-Carrier Video Player

See [Step 58 · X (Twitter) MP4](X.md) for account setup, temporary uploads and custom playback. X is disabled by default.

See [Facebook Login setup](FACEBOOK_AUTH.md) to connect your Page for Direct MP4 and PNG uploads.


This project converts an uploaded video into HLS segments, encrypts each segment with AES-256-GCM, and embeds the encrypted segment bytes in PNG pixel data. The Service Worker decodes the image pixels, verifies/decrypts the payload, and serves the original MPEG-TS segment to the HLS player.

## Storage modes

- **Lossless**: raw payload bytes are stored in RGB pixels. Exact recovery requires the carrier pixels to remain unchanged.
- **Robust**: encrypted payloads are encoded as quantized RGB symbols, repeated spatial cells, interleaved, and protected with Reed-Solomon.
- **Crop-protected robust carriers**: small and medium chunks are encoded into a 512px tile and replicated in a 4x4 grid (16 copies), with a synchronization marker per tile. Large HLS chunks automatically switch to one 2048px-wide Reed-Solomon carrier to keep PNG dimensions browser-safe; this large-payload fallback retains error correction but not 4x4 crop redundancy.
- **Adaptive parity**: the codec supports RS parity profiles 128, 112, 96, 80, and 64. The crop-protected carrier uses RS-128 to leave more correction margin after marker stamping and image processing.

Each newly generated segment is wrapped in an `HVC1` envelope containing the HLS chunk index and SHA-256 digest. The envelope is encrypted with AES-256-GCM. The Service Worker verifies both the GCM authentication tag and SHA-256 digest before returning the segment. The chunk index and SHA-256 are embedded in each encrypted chunk; new jobs do not require a separate manifest JSON for playback.

## 12 feature implementation map

| # | Feature | Implementation in this build |
|---|---|---|
| 1 | Robust Steganography | Robust pixel-domain carrier for encrypted HLS video chunks |
| 2 | Adaptive Redundancy | Payload-aware RS parity profiles; crop carriers use stronger RS-128 |
| 3 | Multi-Layer Encoding | RGB symbol channels, 2x2 spatial cells, interleaving, and tiled replicas |
| 4 | Reed-Solomon Error Correction | RS-128 / RS-112 / RS-96 / RS-80 / RS-64 encoder/decoder |
| 5 | JPEG/WebP/AVIF Compression Resistance | Quantized symbol encoding; local FFmpeg tests cover PNG, JPEG, WebP, and AVIF settings |
| 6 | Resize & Crop Recovery | Tested 50% proportional area resize, complete tile crops, and an offset crop that retains a complete marked tile |
| 7 | Synchronization & Robust Watermarking | 4x4 high-contrast sync marker per tile and marker-based candidate search; rotation/perspective registration is not supported |
| 8 | Automatic Image Format Detection | Service Worker sniffs PNG/JPEG/WebP/AVIF/BMP/TIFF signatures before browser image decode |
| 9 | Multiple Recovery Channels | 16 independent copies of the encoded robust tile; decoder can use a surviving tile |
| 10 | Payload Integrity Check (SHA-256) | Per-chunk SHA-256 is verified after AES-GCM decryption |
| 11 | Automatic Video Chunk Reassembly | HLS playlist order, embedded chunk index, and per-job manifest; HLS player requests chunks in playlist order |
| 12 | Platform Compression Simulation & Testing | FFmpeg simulation covers PNG re-encode, JPEG, WebP, AVIF, and 50% area resize |

## Run

Requirements: Node.js 20+ and FFmpeg (PATH, `bin/ffmpeg.exe`, or `FFMPEG_PATH`).

```bash
npm install
npm start
```

Open `http://localhost:3000`.

## Tests

```bash
npm test
npm run test:compression
```

`npm test` covers lossless/robust codec round trips, adaptive parity profiles, correction of up to 48 deliberately damaged symbols in a single RS-128 codeword, cell-aligned resize, 4x4 tile recovery, 50% resized tile recovery, offset crop recovery, damaged-replica recovery, large-payload browser-safe fallback, encrypted chunk index/SHA-256, and HLS manifest generation.

`npm run test:compression` generates a 1 KB sample carrier by default and runs local FFmpeg PNG, JPEG/WebP/AVIF quality stress profiles and 50% area-resize simulation. Set `SIM_PAYLOAD_BYTES` to test a larger sample, for example `SIM_PAYLOAD_BYTES=8192 npm run test:compression`.

## Important limitations

- Lossless mode cannot survive lossy re-encoding.
- Robust recovery remains probabilistic and depends on image dimensions, resampling kernel, compression quality, and transformations.
- Crop recovery is bounded: a crop must retain at least one complete synchronization-marked tile. Tiny crops, crops that remove all tile markers, severe aspect-ratio changes, rotation, perspective warping, or heavy downscaling may fail.
- The sync marker supports candidate alignment search; it is not a full affine/projective image-registration system.
- 4x4 replication increases carrier image size and reduces payload efficiency. Large chunks use a single wide carrier instead; the encoder rejects a single carrier if either dimension would exceed 16,000 pixels, so unusually large HLS segments should be split into shorter segments.
- Local FFmpeg results do not prove TikTok, Facebook, or ImgBB compatibility. Actual platform upload/download validation remains manual.
- No recovery percentage or 100% recovery is guaranteed. Lossy transforms can irreversibly remove hidden information.
- The application stores each job's decryption key locally in `outputs/<job-id>/key.bin`; protect the outputs directory accordingly.

## Optional TikTok image round-trip test service

A separate, removable test service is included in `tiktok-test-service/`. It uploads PNG carrier images to the TikTok Business material library, resolves the CDN image URL, and creates the original TikTok CDN image-URL M3U8 without saving the CDN PNG locally. It does not alter the core encoder/decoder or player. See `tiktok-test-service/README.md`. Delete that folder to remove the integration.


## Optional TikTok image round-trip test

The main `app.js` configures the Express app and `server.js` starts the HTTP server. To enable the optional post-encode test, set `TIKTOK_TEST_ENABLED=true` and provide `TIKTOK_ORG_ID` plus a fresh `TIKTOK_COOKIE` in the root `.env` file. TikTok credentials are read only from environment variables; no JSON credentials file is used. The app uploads each generated PNG, registers it in the material library, resolves its CDN URL, and writes the durable mapping to `outputs/<jobId>/tiktok-roundtrip/upload.json`. TikTok playback keeps the exact TikTok CDN image_url entries in tiktok-source.m3u8; the app Service Worker fetches and decodes them in memory. No CDN PNG download or report file is created. This uses TikTok Business web endpoints and may stop working if TikTok changes them; it is not an official stable API. Never commit or share `.env` or session cookies.

For Windows CMD before `npm start`: `set TIKTOK_TEST_ENABLED=true`. 


## Optional TikTok round-trip auto-upload

Copy `.env.example` to `.env`, set `TIKTOK_TEST_ENABLED=true`, and provide `TIKTOK_ORG_ID` and `TIKTOK_COOKIE` locally. The main `server.js` automatically invokes the separate `tiktok-test-service` after PNG generation. Upload/download failures are logged but do not remove local output. The service uses TikTok Business web-app material endpoints from the supplied sample; these are not a guaranteed public API and can change or reject requests. Do not commit `.env` or share session cookies.


## TikTok CDN direct-playback test

After all uploaded PNGs are downloaded and verified byte-identical, the completion
page provides **Play using TikTok CDN image_url playlist**. The generated M3U8
keeps the original HLS segment order and durations and maps each segment to its
verified TikTok Material List image_url record.

The playlist uses same-origin `/tiktok-hls/...` segment addresses rather than
placing PNG URLs directly in a TS playlist: HLS expects MPEG-TS, but TikTok serves
PNG carriers. The Service Worker fetches the corresponding signed TikTok image_url
through `/tiktok-carrier/...`, decodes the PNG, authenticates/decrypts AES-256-GCM,
verifies the HVC1 chunk index and SHA-256, then returns MPEG-TS to the player. The
bridge avoids browser CORS and does not publish a TikTok post or upload a video.

Manual URL: `http://localhost:3002/pages/player.html?key=JOB_UUID&source=tiktok`
Signed CDN URLs can expire; rerun Material List URL resolution when needed.

## FFmpeg long-video conversion settings

The FFmpeg watchdog monitors both stdout and stderr activity. This is important because normal FFmpeg encoding statistics are written to stderr; the previous stdout-only watchdog could incorrectly kill a healthy 4K conversion after five minutes. Defaults are a 10-minute inactivity timeout and a 6-hour absolute safety limit. Re-encoding defaults to `libx264 -preset medium -crf 18` to avoid the extremely slow `slow` + CRF 12 settings. Override locally in `.env` if needed:

```env
FFMPEG_IDLE_TIMEOUT_MS=600000
FFMPEG_MAX_RUNTIME_MS=21600000
FFMPEG_PRESET=medium
FFMPEG_CRF=18
```

For higher quality at the cost of slower encoding, use a lower CRF (for example 16); for faster/smaller test runs, use `veryfast` and CRF 20–23. A running FFmpeg process is not killed merely because the encoding takes longer than five minutes.


## Video output quality controls

The upload page supports Source resolution or fixed output sizes from 144p through 8K (4320p). Selecting a fixed size scales and pads the video to that output canvas while preserving aspect ratio. Upscaling cannot recreate source detail that was never present.

- **Bitrate:** Optional manual video bitrate, e.g. `2500k`, `5M`, or `8000000`. If provided, bitrate mode is used and CRF is ignored.
- **CRF:** Used when manual bitrate is blank; lower values generally retain more visual detail. Default is 18.
- **Preset:** Choose faster or slower x264 encoding. Slower presets take more processing time; they do not automatically increase quality at a fixed CRF.
- **Playlist label:** The local M3U8, TikTok CDN source M3U8, and TikTok playable M3U8 include a `# QUALITY:` line describing the selected output resolution, bitrate/CRF, and preset where applicable.

8K processing can require very substantial CPU, RAM, disk space, and encoding time. This update configures CPU-based libx264 encoding; it does not add GPU hardware encoding.

### TikTok upload retry reliability

TikTok PNG uploads now rebuild the multipart `FormData` and file stream for every retry. A failed/consumed stream is never reused, preventing repeated `ECONNRESET` failures and `MaxListenersExceededWarning`. Upload timeout and retry count can be configured with `TIKTOK_UPLOAD_TIMEOUT_MS` (default 240000) and `TIKTOK_RETRIES` (default 8). Large carrier files are uploaded sequentially; upstream TikTok 504 responses may still require a later retry if TikTok's service is unavailable.

## TikTok playback without saving CDN images locally

TikTok Material Library uploads are resolved into `tiktok-roundtrip/upload.json`. The `tiktok-source.m3u8` retains the original TikTok CDN `image_url` list in segment order and preserves quality metadata. The app Service Worker fetches each PNG on demand, decodes/decrypts it in memory, and returns MPEG-TS to the app player. CDN PNGs are not saved locally. `upload.json` is an internal mapping used for CORS fallback; the M3U8 itself remains the source playlist. This is the original app-specific carrier workflow, not a generic PNG-aware third-party HLS playlist.


## Premium dashboard updates

- The upload page uses a responsive dark studio dashboard layout.
- Video bitrate can be selected from presets or entered manually; Auto keeps CRF-based encoding.
- The upload page no longer embeds a video player. Playback opens in the dedicated player page.
- The Uploaded Videos panel reads completed and in-progress jobs from `outputs/` through `GET /api/videos`, showing local and TikTok playlist/player links when available.
- Job metadata and selected quality details are stored per output folder in `job.json`; a separate `quality.json` is not generated or required. New jobs embed the AES-GCM decoder key in the app-specific M3U8 tag `#EXT-X-APP-KEY` and do not create `key.bin`; legacy jobs can still fall back to an existing `key.bin`. The embedded Base64 key is not secret from anyone who can read the playlist, so protect playlist access. This custom tag is for this app's Service Worker and is not a standard HLS encryption tag. Original TS files are temporary; `master.m3u8` remains the local app-specific carrier playlist. No extra `standard.m3u8` is generated.

### TikTok playback performance update

The TikTok Service Worker keeps decoded MPEG-TS in a bounded, adaptive in-memory LRU cache and warms only the next two segments. It deliberately does not queue the entire playlist, avoiding unnecessary network, CPU, and RAM pressure. CDN PNG carriers are not written to disk or CacheStorage. Video.js/VHS uses a 30-second target forward buffer, 60-second maximum buffer, and 30-second back buffer. First-time seeks to an uncached segment still require fetching and decoding that carrier from TikTok.


## TikTok smart seek performance

TikTok CDN playback uses a priority-aware Service Worker pipeline. User playback/seek requests take priority over speculative warmup, and a queued warmup for the requested segment is promoted rather than duplicated. One background slot is reserved for prefetch so it cannot occupy the whole decode pipeline. Nearby playlist segments are warmed first. Decoded MPEG-TS stays in an adaptive, memory-only LRU cache; TikTok PNG carriers are not persisted to disk, CacheStorage, or IndexedDB. A first-time seek still needs the CDN transfer and image decode, so exact zero-latency cannot be guaranteed.



### TikTok upload parsing and resume fix

- Multipart image uploads now send an explicit `Content-Length` (computed from a fresh `FormData` instance) instead of relying on chunked transfer encoding, which can trigger TikTok's intermittent `HTTP 400: Error when parsing request` response for large carrier PNGs.
- Each retry creates a new file stream and multipart body. The specific multipart parse 400 is retried with a short backoff; unrelated 400 responses are not blindly retried.
- Uploads are paced by `TIKTOK_UPLOAD_INTERVAL_MS` (default 1200 ms).
- Successful upload + registration results are checkpointed in `tiktok-roundtrip/upload-progress.json`. If a job stops part-way through, the next run resumes completed entries instead of uploading them again. On the first resumed run after upgrading, the app also checks TikTok Material Library by exact unique PNG filename to recover already-uploaded materials from the previous interrupted job. The checkpoint is removed after the TikTok M3U8 is successfully created.
- Keep the local `.env` file private; do not include it in ZIPs or share session cookies. If a cookie was previously pasted into source code or shared, invalidate that TikTok session and create a fresh one.

## MVC project layout

The application bootstrap is `server.js`; request orchestration is under `src/controllers/`; route registration is under `src/routes/`; job metadata helpers are under `src/models/`; and integrations are grouped under `src/services/`. TikTok upload, API client, playlist, and playback decoding are separate service modules under `src/services/tiktok/`. All runtime configuration is loaded from the single project-root `.env`. See `ARCHITECTURE_MVC.md`.

## Docker deployment

Requirements: Docker Engine/Desktop with the Compose plugin. Copy `.env.example` to `.env` and add TikTok credentials only if TikTok uploads are enabled. Build and start with `docker compose up -d --build`; view logs with `docker compose logs -f app`; stop with `docker compose down`. The container installs FFmpeg, listens on port 3002, and persists generated jobs in the host `outputs/` and `tmp/` folders. Keep `.env` private; it is excluded from the Docker build context.
