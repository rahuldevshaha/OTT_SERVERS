# Facebook Direct MP4

For automatic Page token setup, follow [Facebook Login](FACEBOOK_AUTH.md). Skip manual token entry when using a connected Page.

## v57 Facebook Direct play button

**Upload complete** means Facebook accepted the MP4. In **Uploaded videos**, the **Play Facebook Direct** button stays disabled until the [Facebook video status](https://developers.facebook.com/docs/graph-api/reference/video-status/) is `ready` and the server has a valid media URL. If Facebook reports progress or individual phases, progress must reach 100% and the reported upload and processing phases must finish. Published videos also wait for the publishing phase when reported.

Visible cards check the server automatically while the tab is open. A green **Facebook MP4 ready** badge appears when the link is available. The checks request metadata only. A failed processing step or an unavailable status leaves the button disabled. Check Page access if the status stays unavailable. Use **Refresh** to check the library again.

Existing uploads are checked again after a server restart. A saved CDN template cannot unlock playback. The same checks apply when opening a player URL directly. In Both mode, local playback and the other providers keep their own controls.

## v56 quality and masked CDN reference

Update the application files together. Keep the `.env` file and the `.private`, `bin` and `outputs` folders. Restart Node and reload the player. No new settings or packages are required.

Direct and Both send the original MP4 bytes to Facebook. Standard processing settings affect only the separate HLS output. If Facebook reports that processing is underway, the player waits and the server skips any preview URL. Facebook controls the final encoding, bitrate and resolution. A ready source can still have a lower resolution than the input.

The player shows **Playing** using the video dimensions reported by the browser. For new uploads, **Original** comes from a local `ffprobe` check and is stored in `job.json`. The server uses `FFPROBE_PATH` if configured. Otherwise it uses the bundled binary under `bin` if present or the system executable. If probing fails, upload continues and only **Playing** appears. A smaller video opens at native size when space allows. Select **Fit** to enlarge it or **Native size** to switch back. Resizing has no effect on the file.

The server writes `outputs/<job>/facebook-direct/upload.json` when Facebook accepts an upload. An example after processing is shown below.

```json
{
  "page": "123456789",
  "videoId": "987654321",
  "published": true,
  "streamUrl": "https://scontent.example.fbcdn.net/o1/v/t2/f2/m366/{SIGNED_TOKEN}.mp4",
  "urlStructure": "https://{domain}/{path}?{temporary_signed_query}",
  "uploadedAt": "2026-12-24T22:44:18.721Z"
}
```

While the source is pending, `streamUrl` is empty. The running server checks Graph metadata in the background for up to two hours, stopping on permanent errors or repeated failures. A successful check saves the HTTPS origin and encoded directory path. It replaces the complete filename with the literal label `{SIGNED_TOKEN}.mp4` and drops the query and fragment. The label does not identify a specific signing parameter. The terminal reports `[FB DIRECT:REFERENCE] Saved masked CDN template`. Different videos can share a template. Use `videoId` to distinguish them. The `urlStructure` string describes the format using placeholders.

Use **Play Facebook Direct** for playback. The server looks up a signed source by video ID and handles byte ranges. The saved template is for display only. It cannot play a video. Opening an older video updates its record on the next successful source lookup without another upload. If the server restarts, opening the library resumes pending checks for recent uploads.

## Manual setup

Preserve your existing root .env and append facebook-direct.env.example once. Use a fresh Page access token with permission to publish and read that Page's videos. The direct settings are independent of the PNG settings. Do not expose the server to untrusted users. The upload form can publish to your Page and users with access to the server can stream the Page videos.

Set FACEBOOK_DIRECT_ENABLED=true, fill in FACEBOOK_DIRECT_PAGE_ID and FACEBOOK_DIRECT_PAGE_ACCESS_TOKEN, then restart Node. For the first test use a short H.264/AAC MP4 you own. No extra packages are needed. The service defaults to unpublished. Set FACEBOOK_DIRECT_PUBLISH=true to publish a Page post. This can make the video public. The separate FACEBOOK_DIRECT_TARGETING_JSON={} has no restrictions by default. For example use {"geo_locations":{"countries":["BD"]},"age_min":18} to request restrictions. Photo settings never carry over.

Select the upload method on the dashboard or use FACEBOOK_DIRECT_DEFAULT.

- standard keeps v48 processing and all enabled upload platforms, including FACEBOOK_UPLOAD_ENABLED for Facebook image carriers.
- direct sends one unmodified MP4 to the Page videos endpoint. The server temporarily stores the incoming file on disk. There is no FFmpeg conversion, HLS, image generation or parallel provider upload. No automatic retry after an ambiguous POST. Check the Page before resubmitting.
- both uses the standard pipeline and adds MP4 to the parallel provider uploads after local encoding. To also publish images, enable the original Facebook service separately. Standard encoding must succeed first.

The local direct-only default limit of 16384 MiB is configurable. Standard and Both retain the original 4 GiB input limit. The timeout applies to each outbound request. Meta, network proxies and browsers may impose additional limits. A 400-minute video has not been tested. A failed single request cannot resume.

Play Facebook Direct uses the saved video ID in outputs/<job>/facebook-direct/upload.json to request a Facebook source URL on demand. Node streams the MP4 through a same-origin route using the existing player controls. The Page token and signed CDN URL stay on the server. The player polls processing for about ten minutes and refreshes the URL once after a playback error. Reopen later if still processing. Facebook may re-encode, withhold the playable source, expire links or reject the video. There is no local fallback. FACEBOOK_DIRECT_PLAY_ENABLED controls the direct playback endpoint independently of new uploads.

Do not share tokens or signed URLs. Test files and credentials are excluded from this distribution.

## v50 manual configuration check

Keep one entry per setting in the root .env. Restart Node and reload the dashboard after any edits. In manual mode the server checks local format only. A successful check does not establish Meta permissions, token validity or video availability.

For a Page already configured for photo uploads, set FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS=true. In manual mode Direct reads FACEBOOK_PAGE_ID and FACEBOOK_PAGE_ACCESS_TOKEN as a pair even if FACEBOOK_UPLOAD_ENABLED=false. The separate Direct ID and token are ignored. Direct publishing, targeting and version stay independent. Set FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS=false or omit it to use the separate FACEBOOK_DIRECT_PAGE_ID and FACEBOOK_DIRECT_PAGE_ACCESS_TOKEN as in v49. Use a numeric Page ID, the actual new Page token (without a Bearer prefix), and a version such as v27.0. Never paste real tokens into chat.

When local checks fail, Direct only stops before file transfer and shows affected field names. Standard still works. Both retains its independent Standard pipeline. The terminal also warns about duplicate Facebook entries and inherited settings overriding .env. The status endpoint /api/facebook-direct/options returns configError without credentials.


## v51 MP4 playback update

Keep the original root .env and outputs folder. Existing Facebook Direct jobs need no re-upload. Keep only one FACEBOOK_PAGE_ACCESS_TOKEN entry if sharing Page credentials.

The /api/facebook-direct/:id/source response now points to /api/facebook-direct/:id/video.mp4. The Node server looks up the saved Facebook video ID, follows only validated media hosts, and streams the media with backpressure. Browser playback uses the same origin as the player. Each viewer uses the server's network bandwidth. There are no PNGs, local MP4 copies, HLS segments or transcoding during Direct playback.

A successful terminal entry begins with [FB DIRECT:STREAM]. Normal responses include HTTP 200 for full media and 206 for supported byte ranges. A seek can use buffered data without a network request. The server retains signed URLs briefly in memory and requests a fresh URL once for a 401, 403, 404 or 410 from the CDN. If Page access expires, use Reconnect for browser login or update manual credentials before retrying. Do not post signed URLs or secrets in diagnostic logs.

## v53 large MP4 uploads

Keep your root .env, outputs and bin directory. Restart the server after updating. Select Facebook Direct with Standard processing off for one original MP4. The same transport also handles the original MP4 when you select Both.

The default works with an existing .env. These optional keys allow you to adjust it.

- `FACEBOOK_DIRECT_UPLOAD_MODE=auto` sends small files as one request and uses a Facebook Page video upload session for larger files. A single request explicitly rejected with HTTP 413 also switches to a session once. Set `resumable` to use sessions for all MP4s, or `single` for the previous single-request transport without fallback.
- `FACEBOOK_DIRECT_RESUMABLE_THRESHOLD_MB=64` sets the local switching point in MiB. It does not change Facebook's own limits.
- `FACEBOOK_DIRECT_TRANSFER_RETRIES=3` sets extra attempts for a transient failure within the current session. Set 0 to disable, up to 8 to increase it.

The Node server reads the byte ranges requested by Facebook directly from the temporary MP4. It produces no extra media files. Each transfer uses the same upload session. The finish request uses the configured publication and audience settings. Only an accepted upload creates a playback record. Look for `[FB DIRECT:ACCEPTED]` in the terminal. A START entry alone does not confirm publication or playback.

Retries work while the server is running. Restarting Node does not restore an interrupted upload. An interrupted finish may already have succeeded. Check your Page before starting another upload. For an HTTP 413 during a session, the terminal reports which phase was rejected. Increasing the local MP4 size limit will not change an upstream limit.

See the [Page Videos API reference](https://developers.facebook.com/docs/graph-api/reference/page/videos/) for the upload phases and fields.
