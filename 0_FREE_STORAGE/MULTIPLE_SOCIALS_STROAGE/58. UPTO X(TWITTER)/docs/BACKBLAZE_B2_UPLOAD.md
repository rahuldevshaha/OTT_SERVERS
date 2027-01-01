# Backblaze B2: private bucket without CORS

The Backblaze service uses B2 Native API v4, a separate bucket-scoped application key with readFiles and writeFiles permissions, and an existing private bucket. Public access and browser CORS are not required. The S3 endpoint and region are recorded in .env for reference, but the Native API obtains its endpoints from the authorize response. The default bucket encryption can remain enabled.

## Setup and test

- The supplied .env retains the original platform flags and includes Backblaze configuration. Keep it private; replace exposed application keys and revoke the old keys. Set BACKBLAZE_ENABLED=true to enable uploads, and false to stop new uploads. Existing B2-backed videos still need valid read access.
- Default B2 concurrency is 3 (range 1-8); retries default to 4. Existing platforms run independently in parallel if enabled. To test only B2, temporarily disable the four other upload flags. Re-enable them as needed.
- Run `npm install` if dependencies are absent, then `npm test` and `npx nodemon`. Requires Node.js 20+ and the baseline FFmpeg setup.
- Upload a short clip, verify `[B2:FILE]` logs, then open the Backblaze B2 player and test playback and seeking. Verify the uploaded files appear under the job UUID prefix in the bucket.
- Player URLs are same-origin `/backblaze-hls/<job UUID>/<carrier filename>`. The server checks the saved upload manifest, authenticates to B2, and streams PNG bytes without creating a local download file. The existing service worker decodes the PNG into TS. The local job metadata, master playlist and embedded key must remain available. No presigned URL is stored in the M3U8.
- A private bucket does not make the application private: as with existing sources, the project has no viewer authentication. Anyone allowed to reach the app with the job URL can play it. Add app authorization before internet exposure. Proxy mode uses Node server bandwidth for every segment read; B2 charges/quotas may apply. Direct CDN playback would require a separate configuration with CORS.

## Resume a partially uploaded job

Stop any concurrent upload for that job. Keep the original output directory and carriers. Run `node tools/backblaze-resume.js <job UUID>` from the project directory. Completed files are skipped if their stored hashes still match; a failed request is retried with a new upload URL. After a completed upload the command regenerates the B2 playlist, visible in the library after refresh. Resuming does not verify that previously uploaded objects still exist remotely; if they were deleted or changed outside this app, remove the job's Backblaze checkpoint/manifest and rerun. B2 may retain old versions if an upload is repeated after an ambiguous network failure; review bucket lifecycle settings.

## Verification

`node --test tests/backblaze.test.js` covers mocked Native API authentication, retry, private download, checkpoint resume, playlist mapping, and invalid path rejection. Live B2 upload, real browser playback/seek and server startup with installed dependencies must be checked on the target computer.
