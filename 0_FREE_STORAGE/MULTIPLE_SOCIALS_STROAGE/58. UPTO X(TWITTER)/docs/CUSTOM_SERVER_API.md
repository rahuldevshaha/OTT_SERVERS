# Custom Server API integration

The Custom Server is an independent upload target. It runs alongside TikTok and ImgBB when enabled and does not replace either service.

## Environment

Add these values to the root `.env` file:

```env
CUSTOM_API_UPLOAD_ENABLED=true
CUSTOM_API_SINGLE_URL=https://demo-upload-server.onrender.com/api/upload
CUSTOM_API_BATCH_URL=https://demo-upload-server.onrender.com/api/upload/batch
CUSTOM_API_USE_BATCH=true
CUSTOM_API_SINGLE_FIELD=file
CUSTOM_API_BATCH_FIELD=files
CUSTOM_API_BATCH_SIZE=10
CUSTOM_API_RETRIES=3
CUSTOM_API_TIMEOUT_MS=180000
CUSTOM_API_INTERVAL_MS=300
CUSTOM_API_PUBLIC_BASE_URL=
```

`CUSTOM_API_BATCH_FIELD=files` is the default multipart field assumption for the batch endpoint. If the API expects another field name, change it here. Set `CUSTOM_API_USE_BATCH=false` to use the known single-upload endpoint once per PNG instead.

The single-upload response parser reads `file.url` and supports the sample shape:

```json
{
  "success": true,
  "file": {
    "originalName": "carrier.png",
    "fileName": "carrier-unique.png",
    "folder": "image/test",
    "mimeType": "image/png",
    "size": 161142,
    "url": "https://your-upload-host/uploads/image/test/carrier-unique.png"
  }
}
```

For batch responses, the parser accepts URL-bearing objects nested under common array keys (`files`, `data`, `results`, `uploadedFiles`, `items`) and matches `originalName` to the uploaded carrier name. If no original name is returned, response order is used; the API must preserve upload order in that case.

## Public URL requirement

The uploaded image URL must be reachable by the playback device. If the API returns an internal `localhost` URL, the integration rewrites its origin to the upload API host automatically. If the API uses a different public CDN/domain, set `CUSTOM_API_PUBLIC_BASE_URL` to that public origin.

## Carrier integrity requirement

The API must preserve PNG bytes exactly. Do not convert PNG carriers to WebP/JPEG or apply lossy optimization. The integration rejects explicit WebP/JPEG/GIF response MIME types; the Service Worker also verifies the downloaded PNG signature before decoding.

## Playback

After all URLs are received, `custom-server/custom-source.m3u8` is generated in source segment order with original EXTINF durations, quality metadata and the per-job decoder key. Open:

- `/pages/player.html?key=<jobId>&source=custom`
- `/custom-source/<jobId>.m3u8`

The Service Worker resolves each CDN URL against that job's upload manifest, fetches the PNG in memory (with a same-origin streaming proxy fallback), decodes/decrypts it and returns MPEG-TS to the HLS player. No carrier PNG is written to disk during playback.
