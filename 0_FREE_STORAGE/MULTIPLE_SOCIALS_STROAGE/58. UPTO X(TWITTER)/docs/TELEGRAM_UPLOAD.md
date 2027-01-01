# Telegram private channel upload and playback

This build extends the Backblaze B2 baseline with a separate Telegram provider. It uses the hosted Telegram Bot API (`sendDocument` for original PNG bytes, `getFile` and an authenticated server-side download for playback). No browser CORS configuration is necessary. Existing upload flags and providers remain independent.

## Setup

1. Extract over a COPY of the working Backblaze project. The ZIP excludes the actual `.env`, binaries, dependencies and existing output data. Preserve the working `.env`, static Windows FFmpeg/FFprobe binaries, `outputs` and `tmp` directory contents. If extracting into an empty folder, copy the existing `.env` and `bin` from the old project before starting.
2. Append `telegram.env.example` to your existing `.env` once. Do not replace the existing `.env` with the template. Create a dedicated bot via BotFather and a private channel; make the bot an administrator with permission to post messages. Put the bot token into `.env` locally, never into browser JavaScript or a public URL.
3. Post a NEW text message in the private channel. Run `node tools/telegram-chat-id.js`. Copy the desired channel's `-100...` ID into `TELEGRAM_CHAT_ID`. The helper requests `channel_post` updates; it is for a dedicated bot, not one that is already used for polling or webhooks elsewhere. If no updates appear, run the helper first, post a new message, and run it again. Do not delete an existing webhook unless you know it is unused.
4. Set `TELEGRAM_ENABLED=true`. For a Telegram-only test, disable `TIKTOK_TEST_ENABLED`, `IMGBB_UPLOAD_ENABLED`, `CUSTOM_API_UPLOAD_ENABLED`, `CUSTOM_SERVER_UPLOAD_ENABLED` (if present), `INTERNET_ARCHIVE_UPLOAD_ENABLED`, and `BACKBLAZE_ENABLED`.
5. Run `npm install` if needed, then `npm test`, `npx nodemon`. Upload a short clip and check `[TG:FILE]` and `[TG:DONE]` (resume tool) or `Telegram upload workflow finished` (server). Verify documents in the private channel and choose **Play Telegram**, not **Play local**. Check seek/reload as well.

## Limits and implementation

- Official hosted Bot API: https://core.telegram.org/bots/api#senddocument and https://core.telegram.org/bots/api#getfile. This implementation rejects any PNG carrier over 20,000,000 bytes before uploading the job because the hosted download API has a 20 MB limit. Use shorter segments or a lower bitrate if needed. The 50 MB sendDocument upload limit does not override the playback limit. This is not a local Bot API server implementation.
- Sends are sequential (concurrency fixed at 1) per bot/channel in one process, with a default minimum 1,100 ms interval. HTTP 429 honors `retry_after`; network/temporary server errors retry. Other providers still run concurrently. No attempt is made to bypass provider limits. Follow Telegram's terms and use only authorized content. Uploads are not guaranteed permanent storage.
- `outputs/<job>/telegram/upload-progress.json` stores acknowledged files and SHA-256 hashes. `upload.json` stores completed mappings; `telegram-source.m3u8` preserves the job's metadata and order with `/telegram-hls/<job>/<file>` proxy paths. The bot token is not stored in these mappings or sent to the browser. Each playback request resolves a fresh `getFile` path so expired download URLs do not persist in playlists.
- A private channel does not authenticate viewers in this application: anyone who can reach the server and has the job URL can play. Do not expose the app publicly without viewer authentication. Playback consumes server bandwidth; preserve job metadata, playlists and valid bot access. Do not delete the channel or its documents. A replacement bot cannot reuse another bot's file IDs.
- `node tools/telegram-resume.js <job UUID>` resumes a failed job from retained PNGs. Stop concurrent uploads/resume for the same job first. Already acknowledged files with matching hashes are skipped; remote deletion is not detected on resume. Ambiguous network failures can cause duplicate Telegram messages. If remote files are lost, remove the Telegram checkpoint/manifest and regenerate the upload.

## Verification

The three Telegram mock tests verify document bytes, retry_after, fresh download path, checkpoint resume, playlist order, oversized-file rejection and token-safe errors. The full baseline plus Telegram test suite passed 25/25. Real Telegram account upload, actual server start with installed dependencies, and browser playback/seek remain to be verified on the target machine.
