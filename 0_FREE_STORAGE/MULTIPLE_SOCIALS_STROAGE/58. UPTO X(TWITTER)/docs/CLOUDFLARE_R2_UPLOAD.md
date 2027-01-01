# Cloudflare R2 private bucket integration

This build adds R2 to the Telegram baseline without changing the existing provider services. It uses the R2 S3-compatible API (path-style PUT and GET, AWS Signature V4, region `auto`) and streams private PNG objects through the existing Node.js server. No browser CORS or public bucket is required. The R2 implementation adds no npm dependencies.

## Setup

1. Extract this ZIP over a **backup copy** of the working Telegram project, or into a fresh directory and copy the working `.env`, `bin` (static FFmpeg/FFprobe), and `outputs` folders. The package does not include credentials, FFmpeg binaries, dependencies, or existing videos. Do not replace your actual `.env` with `.env.example`.
2. In https://dash.cloudflare.com/ select Storage & databases > R2 > Overview. Activate the R2 subscription (Cloudflare requires checkout; free monthly usage is subject to its pricing and limits). Create a **Standard** storage bucket, e.g. `png-hls-storage`. Leave public access disabled.
3. Under R2 API Tokens, create an account or user R2 API token with **Object Read & Write**, scoped only to this bucket. Copy the **Access Key ID**, **Secret Access Key**, and exact S3 endpoint (not the ordinary Cloudflare API token or public development URL). For ordinary buckets the endpoint is `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`; jurisdiction-specific endpoints must be copied exactly. The region is fixed to `auto` in code.
4. Append `r2.env.example` once to the existing `.env`. Fill in bucket and credentials and either `R2_ACCOUNT_ID` or `R2_ENDPOINT`; if both are set they must match. Set `R2_ENABLED=true`. No key should be sent to the browser or placed in public files.
5. For an R2-only test temporarily set `TIKTOK_TEST_ENABLED`, `IMGBB_UPLOAD_ENABLED`, `CUSTOM_API_UPLOAD_ENABLED`, `CUSTOM_SERVER_UPLOAD_ENABLED` (if present), `INTERNET_ARCHIVE_UPLOAD_ENABLED`, `BACKBLAZE_ENABLED`, and `TELEGRAM_ENABLED` to `false`. Run `npm install` if dependencies are missing, `npm test`, then `npx nodemon`. Upload a short video. Look for `[R2:FILE]` and `R2 upload workflow finished`, verify PNG objects in your bucket, then select **Play Cloudflare R2**, not Play local. Check reload and seeking. Restore desired flags after testing.

## Implementation and limitations

- `src/services/r2.service.js` signs full PNG bytes with SHA-256 and SigV4. Uses the native Node.js `fetch` API. Keep system clock synchronized. R2-specific region and HTTPS endpoint validation are enforced. Only the known Cloudflare R2 endpoint is accepted; redirects are not followed. No credentials are written to job manifests or displayed in errors.
- Independent parallel upload with bounded concurrency (default 3, 1–8), retry on temporary network/HTTP failures, per-request timeout (default 120 seconds). Object keys are `<job UUID>/<carrier filename>`; retrying PUT uses the same object key.
- Completed objects and SHA-256 hashes are written to `outputs/<job>/r2/upload-progress.json` and `upload.json`. Resume using `node tools/r2-resume.js <job UUID>` while retaining the local PNGs/master playlist. Do not concurrently resume the same job from separate processes. Resume skips files with unchanged local hashes and acknowledged uploads; it does not remotely verify objects deleted or changed outside the app. If remote files are lost, remove the provider's checkpoint and upload manifest before reuploading.
- `r2-source.m3u8` preserves local playlist order, durations, and decoder metadata. `/r2-hls/<job>/<file>` validates filenames and checks manifest membership before server-side authenticated download; the service worker decodes the PNG. The dashboard and player offer a separate R2 source.
- The private bucket does **not** authenticate viewers of this application. Anyone with server access and the playback URL can access these routes. Add application authorization before exposing the server publicly. Server bandwidth is consumed by proxy playback even though R2 itself does not charge egress fees; R2 storage and request charges can apply above included usage. No lifecycle rules or remote object deletion are added.

## Verification

All 29 automated tests passed in Node.js 22.16.0 in the build environment. Four R2 tests cover configuration, independent botocore-generated SigV4 fixtures, mock PUT/GET, retries, credential-safe errors, checkpoint resume, changed-file reupload, playlist mapping, and manifest-restricted download. Controller, service worker, resume tool and inline browser JavaScript syntax were checked. Live R2 account access, actual Express server with installed npm dependencies, and browser playback/seek have not been verified in this environment.

References: https://developers.cloudflare.com/r2/get-started/s3/ ; https://developers.cloudflare.com/r2/api/tokens/ ; https://developers.cloudflare.com/r2/pricing/ .
