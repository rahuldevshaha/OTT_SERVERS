# Step 58 · X (Twitter) MP4

This version starts from Facebook Direct v57. X is optional and off by default. It only handles media you upload through this server. It never creates a post, requests post-writing access or embeds a timeline. API calls can consume X credits. Review [X API pricing](https://docs.x.com/x-api/getting-started/pricing) and set an appropriate spending limit before connecting.

## Setup

1. Extract into a fresh directory. Keep your v57 `.env`, `.private`, `outputs` and `bin`. Copy those into the new app directory privately. Use Node.js 20 or newer and the same FFmpeg installation. Run `npm ci` if dependencies are missing. No dependency changes are needed.
2. In the [X Developer Console](https://console.x.com/), create or select an app. Configure OAuth 2.0 user authentication for a confidential Web App. Set the callback to `http://127.0.0.1:3002/auth/x/callback`. If you use a different port, match the dashboard exactly. When using a separate localhost origin for Facebook, register that exact X callback too if supported.
3. Append the settings from `x.env.example` to the root `.env` once. Set `X_ENABLED=true` and fill in the OAuth 2.0 `X_CLIENT_ID` and `X_CLIENT_SECRET` locally. Leave `X_SAVE_TO_LIBRARY=false` for the first test. Keep credentials out of chat, logs and source control.
4. Run `npm start` and open [the local dashboard](http://127.0.0.1:3002/). Select **Connect X**, confirm the intended account, then authorize. Use the same browser and host throughout. Check the returned @username before uploading.
5. Choose **X (Twitter) · MP4 only** or **Standard + X (Twitter)**. Try a short MP4 you own, preferably H.264 with AAC audio. The dashboard shows local transfer, X chunk progress, processing and playback availability.

## What the two modes do

| Upload method | X media | Local HLS and enabled Standard providers |
| --- | --- | --- |
| Standard | Off | Yes |
| Facebook Direct | Off | Unchanged from v57 |
| X (Twitter) · MP4 only | Original bytes | No |
| Standard + X (Twitter) | Original bytes after local processing | Yes |

Direct mode temporarily uses disk for the incoming file. It leaves an upload record and removes the temporary input. Standard + X keeps independent HLS playback and the usual configured Standard providers, including Facebook image uploads if enabled. The Standard pipeline must succeed first. Its encoding controls do not affect the MP4 sent to X. Selecting Standard alone never sends anything to X.

**Keep your original file.** X may expire unattached media, restrict playback or return no MP4 even after processing succeeds. A temporary card shows the reported expiry in its tooltip. **Play X** uses the best bitrate MP4 returned at the last successful media lookup. Opening the player can recheck the source. Select **Check X** to recheck pending or unavailable media. **Play local** on a combined job plays the independently generated local HLS copy.

The server uses the official [chunked upload endpoints](https://docs.x.com/x-api/media/quickstart/media-upload-chunked) and [media lookup by key](https://docs.x.com/x-api/media/get-media-by-media-key). It sends at most 4,000,000 original bytes per chunk and does not retry ambiguous uploads. Processing checks respect the provider's delay with up to ten automatic checks within a 90-second scheduling window. Manual checks, OAuth account verification, source lookups and uploads can be billable. Reloading the library reads local X records without polling X.

The player streams authorized media from the connected account through a same-origin endpoint with byte ranges and a short-lived URL cache. Playback uses server bandwidth. No signed CDN link, cookie or X access token is sent to the player. This is an owner preview for your own uploads. Do not use it as a public video hosting service.

## Settings and recovery

- `X_MAX_MB=512` sets the local MP4 limit in MiB, adjustable from 1 to 16384. Standard + X is also capped at 4 GiB. Check [X video requirements](https://docs.x.com/x-api/media/quickstart/best-practices) for your account's effective duration, size and codec limits.
- `X_SAVE_TO_LIBRARY=true` requests a private [X Media Library save](https://docs.x.com/x-api/media/add-media-to-library) for new uploads. Requires library access. Restart and reconnect after enabling it. A confirmed library save does not guarantee permanent playback. An unconfirmed save is never retried automatically. Check X before sending the same file again.
- Login uses [OAuth 2.0 and PKCE](https://docs.x.com/fundamentals/authentication/oauth-2-0/user-access-token) with `users.read tweet.read media offline.access` and optionally `media.library.write`. Refresh is automatic. Encrypted credentials are bound to the app ID and secret in `.private/x/login.enc`. Keep this directory writable and private. Use one server instance per credential store. **Disconnect** removes the local login. Revoke the grant in your X connected apps settings to remove access at X.
- By default X accepts only native loopback requests on this machine. Running in Docker or remotely requires an authenticated HTTPS reverse proxy, the exact `X_AUTH_ORIGIN` value (no trailing slash), a matching callback and forwarded original Host. Persist a writable `/app/.private` volume if using Docker. The origin setting does not authenticate visitors. Never expose the dashboard or endpoints to untrusted users.
- If authorization fails, verify the OAuth client ID, secret, exact callback, permissions and API credits. An HTTP 402 indicates billing issues. For 429, let the rate limit reset. If a transfer or finalize request times out, check X before retrying. Interrupted file transfers cannot be resumed across restarts.
- The app stores `outputs/<job>/x/upload.json` with media identifiers, status, library outcome and expiry. The saved media must match the current X account. Pending work can be rechecked after a server restart.

## Local API

| Request | Purpose |
| --- | --- |
| `GET /api/x/options` | Safe connection and configuration summary |
| `POST /auth/x/connect` | Begin the browser login |
| `GET /auth/x/callback` | Handle the one-time OAuth callback |
| `POST /auth/x/disconnect` | Remove the saved local login |
| `POST /upload?workflow=x` | Multipart field `video`, optional UUID `jobId`, X only |
| `POST /upload?workflow=x-both` | Multipart MP4 plus Standard settings |
| `GET /api/progress/:id` | Current job progress |
| `GET /api/x/:id/status` | Last recorded status |
| `POST /api/x/:id/check` | Continue checking an accepted upload |
| `GET /api/x/:id/source` | Same-origin player URL and original dimensions when known |
| `GET /api/x/:id/video.mp4` | Stream the MP4 with byte-range support |

## Verification

Run `npm test` for the existing tests and X test suite. X API responses, OAuth and CDN traffic are simulated. Tests use real HTTP requests to the local Express app and FFmpeg for the combined workflow. A separate Chromium smoke test exercised the dashboard and custom player using a silent test MP4 with simulated X responses. No live X account or billing test was performed.
