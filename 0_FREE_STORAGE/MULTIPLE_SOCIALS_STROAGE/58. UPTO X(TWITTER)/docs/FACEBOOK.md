# Facebook Page photos

For automatic Page token setup, follow [Facebook Login](FACEBOOK_AUTH.md). Skip manual token entry when using a connected Page.

## Manual setup

Use Node 24, FFmpeg and the same startup command as version 45. Keep the existing root .env. Append the lines from facebook.env.example once. Restart the server after changes. For a new installation copy .env.example to .env and run npm ci.

Set FACEBOOK_PAGE_ID and FACEBOOK_PAGE_ACCESS_TOKEN locally with a fresh Page token authorized to publish and read photos. Never paste credentials into logs or share a playlist. The playlist contains the decryption key.

## Published Page test

Use only a test Page and material you can publish. Each photo can appear as a separate post. Large videos can create many posts. Start with a few seconds in Robust mode.

```dotenv
FACEBOOK_UPLOAD_ENABLED=true
FACEBOOK_PUBLISH=true
FACEBOOK_PREFER_PRIVATE=true
FACEBOOK_ALLOW_PUBLIC_FALLBACK=true
FACEBOOK_MIN_AGE=18
FACEBOOK_COUNTRIES=BD
FACEBOOK_PLAY_ENABLED=true
```

Only Me for published Page photos is unverified. With these flags the service goes straight to audience-targeted Page publication. People in the audience may see the images. There is no private attempt. With PREFER_PRIVATE=true and ALLOW_PUBLIC_FALLBACK=false it blocks publishing. PREFER_PRIVATE=false explicitly requests ordinary Page publication. PUBLISH=false creates unpublished photos, which can disappear after about 24 hours. Publication does not guarantee retention or URL stability. Do not expose this local upload app to untrusted users.

Countries and excluded countries are comma-separated ISO codes. Leave a filter blank to omit it. Locale values are Meta locale IDs. Allowed minimum ages are 13, 15, 18, 21 and 25. Additional Page targeting fields can be set in FACEBOOK_TARGETING_JSON. The service never retries with targeting removed. Graph can reject unsupported settings. See https://developers.facebook.com/docs/graph-api/reference/page/photos/

## Playback

Select Play Facebook in Uploaded Videos. The service generates outputs/<job>/facebook/facebook-source.m3u8 and upload.json. The playlist points to same-origin Facebook routes, like private R2. Keep the server, master.m3u8, Facebook folder, token and service worker. Use the included player on localhost or HTTPS. A generic player cannot decode these carriers. Cached photo URLs can be refreshed from photo IDs. Disabling uploads does not disable existing playback.

The Facebook path takes Robust 2048-wide PNGs only. It splits tall images into strips, reconstructs them on the server with FFmpeg and uses the existing AES-GCM, segment index and SHA-256 checks. Lossless mode remains available for other services. The dashboard indicates playlist creation. Playback still depends on Facebook retaining sufficient image detail.

After an interrupted upload, wait for the old process to finish, then run from the root:
```
node --env-file=.env tools/facebook-upload.mjs JOB_UUID
```
This resumes recorded IDs using the same job and audience. Check the Page first if a POST timed out before returning an ID, as a retry may duplicate that photo. No automatic deletion of posts. Keep local copies.

## v48 playback update
Keep existing outputs and .env. For v47 installations copy the src/services/facebook/ folder and restart Node. No new upload is needed to try an existing job. Reload the dashboard and select Play Facebook. The server maps the original playlist to /facebook-ts/ routes at request time, so old and new jobs share the same decoder. The server reads the key from facebook-source.m3u8 and the photo IDs from upload.json. The local PNG and Telegram files are never used by this path. The original on-disk playlist still uses the v47 carrier routes. Use the dashboard link.
Check the terminal for [FACEBOOK:FETCH], [FACEBOOK:VERIFIED] and [FACEBOOK:ERROR]. A 502 now reports the failing stage. If Facebook re-encoded images too aggressively, recovery can still fail. Never share tokens, signed URLs, or playlist keys.
