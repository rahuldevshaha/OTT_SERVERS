# Internet Archive PNG Carrier Upload

Internet Archive is integrated as an independent provider in the existing parallel upload pipeline.

## Environment

```env
INTERNET_ARCHIVE_UPLOAD_ENABLED=true
IA_ACCESS_KEY=your_ia_s3_access_key
IA_SECRET_KEY=your_ia_s3_secret_key
IA_MEDIATYPE=movies
IA_S3_ENDPOINT=https://s3.us.archive.org
IA_FRONTEND_URL=https://archive.org
IA_IDENTIFIER_PREFIX=png-hls
IA_RETRIES=4
IA_UPLOAD_TIMEOUT_MS=300000
IA_UPLOAD_CONCURRENCY=2
IA_QUEUE_DERIVE=false
```

Never commit real keys or share them in chat. IA-S3 credentials are available from the Internet Archive account S3 keys page.

## Upload flow

1. Creates a unique item identifier: `png-hls-<job UUID>`.
2. Uploads the first PNG with IA-S3 `Authorization: LOW ACCESS:SECRET`, `x-archive-auto-make-bucket: 1`, and item metadata headers.
3. Uploads remaining PNGs with bounded concurrency (default 2), retries, and a per-job checkpoint.
4. Saves ordered URLs to `outputs/<jobId>/internet-archive/upload.json`.
5. Generates `internet-archive/internet-archive-source.m3u8` using the exact segment durations, order, quality metadata, and embedded app key from the local master playlist.
6. The player uses `source=internet-archive`; the Service Worker fetches the archive.org PNGs, falls back to a same-origin in-memory proxy if CORS blocks direct fetch, then decodes/decrypts each carrier into MPEG-TS.

## Routes

- `GET /internet-archive-source/:jobId.m3u8`
- `GET /api/internet-archive/:jobId`
- `GET /api/internet-archive/lookup?jobId=...&url=...`
- `GET /api/internet-archive/image?jobId=...&url=...`

## Notes

- Archive.org file URLs are generated as `https://archive.org/download/<identifier>/<filename>`; IA may take a short time to make newly uploaded files publicly downloadable.
- Upload completion means IA-S3 accepted the PUT requests; public CDN propagation/playback must still be verified with a real account and uploaded item.
- The default `IA_QUEUE_DERIVE=false` avoids unnecessary derive jobs for PNG carrier files.
- `IA_UPLOAD_CONCURRENCY` is capped at 4; default 2 is intentionally conservative.
