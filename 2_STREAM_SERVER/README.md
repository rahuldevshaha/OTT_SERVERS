# Sub Stream Server (Clean)

One Express service for video source resolution, HLS/DASH manifest rewriting, and media proxying. Uses the Resolver API for video sources and the Main Backend API for source mapping. No local sourceMapping.json or videos.json is required.

## Start

```bash
npm install
cp .env.example .env
npm start
```

Requires Node.js 20+. On Windows, use `copy .env.example .env` in Command Prompt. Do not commit `.env`. For Render, use a Node Web Service with build command `npm install`, start command `npm start`, and health check path `/health`. Set PUBLIC_BASE_URL to the **Sub Stream Server's** public origin (without a path or trailing /play). Render supplies PORT.

## Request flow

1. Client sends GET /video/:videoId or POST /video/:videoId with optional JSON FSV.
2. Sub Stream Server calls POST RESOLVER_URL/:videoId with FSV.
3. Source Mapping API returns the mapping; the shared in-memory cache avoids fetching mapping on every chunk.
4. Match the source origin and longest configured base path to its identifier.
5. Return a player URL pointing to this Sub Stream Server.
6. Manifest requests fetch and rewrite HLS or DASH URLs. Media requests stream mapped chunks/files with Range support.
7. Both use the same mapping cache and its non-empty configured headers (excluding baseUrl and unsafe transport headers). Player User-Agent is a fallback. Empty values are omitted.

## APIs

| Method | Path | Use |
|---|---|---|
| GET | /health | Service health |
| GET | /video/:videoId | Resolve a video |
| POST | /video/:videoId | Resolve a video with optional JSON FSV |
| GET | /api/manifest/<original-path>/<identifier>/<master\|quality\|mpd> | Fetch and rewrite manifest |
| GET | /<original-path>/<identifier>/<master\|quality\|mpd> | Legacy root manifest URL |
| GET | /play/<relative-path>/<identifier>/<seg\|dFile> | Stream media |
| POST | /api/cache/refresh | Refresh mapping immediately; protected with bearer token |

Example:

```http
POST /video/MV-001
Content-Type: application/json

{"FSV":[1,2]}
```

Example response:

```json
{
  "success": true,
  "videoId": "MV-001",
  "sourceId": 3,
  "srcType": "hls",
  "url": "http://localhost:7200/api/manifest/videos/master.m3u8/iDen-001/master"
}
```

Supported source types: hls, dash, dFile (legacy handling does not support embed).

## Source Mapping API

Expected GET response, e.g.:

```json
{
  "iDen-001": {
    "baseUrl": "https://example.com/",
    "Referer": "https://example.com",
    "Origin": "https://example.com",
    "Cookie": "",
    "x-example-header": "sample"
  }
}
```

Any valid non-empty header field except baseUrl and unsafe transport headers is included. Redirected requests must match a configured source and get the destination's own headers. Maximum five redirects. Mapping values must already be resolved header values; legacy dynamic placeholders are not expanded.

`SOURCE_MAPPING_REFRESH_MS=300000` refreshes every five minutes. Value `0` disables automatic refresh; first request populates the cache. An authenticated refresh notification fetches a new mapping immediately:

```http
POST /api/cache/refresh
Authorization: Bearer YOUR_PRIVATE_CACHE_REFRESH_TOKEN
```

Set CACHE_REFRESH_TOKEN privately to enable this endpoint. Failed refreshes clear the old mapping; requests retry rather than serving potentially revoked credentials.

## Clean ENV

- PUBLIC_BASE_URL replaces separate MASKER_BASE_URL and STREAM_SERVER_BASE_URL.
- REQUEST_TIMEOUT_MS covers both manifest fetches and initial media response; an active media transfer is streamed without this deadline.
- DYNAMIC_COOKIE, DYNAMIC_REFERER, DYNAMIC_ORIGIN and local mapping JSON removed.
- SOURCE_MAPPING_API_URL and RESOLVER_URL point to backend services.
- Mapping cache refresh, API timeout and notification token remain configurable.

## Testing and deployment

```bash
npm test
```

Tests use local HTTP fixtures (no real streaming credentials) to check resolution, FSV, HLS variants/chunks, DASH manifest rewriting, direct file range behavior, shared mapping headers, and cache refresh. Remote Render services are not tested by the suite.

Use only media that you own or are authorized to stream. For production, protect server-to-server endpoints and restrict access to these proxy routes; do not expose actual source header secrets through a public mapping endpoint. Configure CORS for your frontend. Existing public video/stream endpoints do not implement user authentication or rate limits.
