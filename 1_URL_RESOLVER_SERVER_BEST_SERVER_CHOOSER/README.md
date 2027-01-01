# Video URL Resolver & Best Server Chooser

An Express.js service that selects the best available video source from a Main Backend. It uses database-defined priorities, per-request failover exclusions, source-specific HTTP headers, and configurable HLS validation. The resolver returns one source to the calling service; it does not host, transcode, proxy, or mask video streams.

## 1. What this server does

| Feature | Current implementation |
|---|---|
| Movie and series resolution | Accepts movie IDs and series episode IDs; calls the Main Backend with the base ID and optional episode query. |
| Priority-based selection | Lower numeric priority wins within each phase; numeric source ID breaks ties. |
| Direct sources | Tries all eligible `isScrapable: false` sources before the scraper phase. |
| Live scraper fallback | Dispatcher and registry are implemented; provider-specific scraper files are placeholders and must be implemented and registered. |
| Stateless playback failover | Excludes numeric source IDs supplied in the `FSV` array for the current request only. |
| Source type | Returns one of `hls`, `dFile`, `embed`, or `dash`. |
| Source availability | Checks HTTP responses for direct and scraped URLs; can inspect all HLS playlists and segments. |
| Dynamic headers | Loads origin/path-specific header configuration from a remote Source Mapping API. |
| Mapping cache | In-memory cache with scheduled refresh, configurable interval, and authenticated immediate refresh API. |

## 2. Architecture and complete request flow

```mermaid
flowchart TD
    C["Client / Sub Stream Server"] --> R["POST /api/video/:videoId"]
    R --> I{"Valid video ID and FSV?"}
    I -- No --> E400["400 Bad Request"]
    I -- Yes --> B["GET Main Backend /api/videos/:baseId"]
    B -- "Upstream error other than 404" --> E502["502 Bad Gateway"]
    B -- "Source list or empty list" --> F["Normalize fields, exclude FSV, sort by priority"]
    F --> A{"Eligible candidates?"}
    A -- No --> E404["404 No available video source"]
    A -- Yes --> M["Get source mapping from RAM cache or Mapping API"]
    M -- "Mapping unavailable" --> E502
    M --> D["Try direct sources in priority order"]
    D --> V["Validate source with matching headers"]
    V -- Pass --> OUT["200: sourceId, src, type"]
    V -- Fail --> N{"More direct sources?"}
    N -- Yes --> D
    N -- No --> S["Try registered scrapable sources in priority order"]
    D -- "No direct sources" --> S
    S --> X{"Scraper returns an allowed source type?"}
    X -- Yes --> H["Validate scraped source"]
    H -- Pass --> OUT
    H -- Fail --> Y{"More candidates or scrapers?"}
    X -- No --> Y
    Y -- Yes --> S
    Y -- No --> E404
    OUT --> P["Calling service processes source; player attempts playback"]
    P -- "Playback failed" --> Q["Append sourceId to FSV and retry same endpoint"]
    Q --> R
```

### Resolution steps

1. **Receive a request:** validate the video ID and optional `FSV` array.
2. **Fetch backend data:** for a movie, retrieve the movie's sources; for a series, send the base series ID and `?ep=<number>`.
3. **Normalize and order:** map backend field names to internal fields, discard invalid numeric IDs and priorities, remove excluded source IDs, sort ascending by priority and source ID.
4. **Load headers:** obtain a stable snapshot of the current Source Mapping cache. When there are no eligible candidates, return 404 without fetching mapping for that resolution.
5. **Try direct servers:** require a single supported DB type and a valid source URL; validate one candidate at a time. The first passing direct source wins.
6. **Try scraper servers:** only if no direct source passes. Use the DB's `IdentityKey` and registered scraper handler. Filter its output against DB-allowed types, then validate. Continue until a candidate passes or all candidates are exhausted.
7. **Respond:** return one source ID, URL and type. If none pass, return 404. On client playback failure, the caller submits the same endpoint with an updated `FSV` list.

**Important:** The direct phase has precedence over the scraper phase even if a scraper entry has a numerically better priority. A completely empty DB list cannot trigger a provider scraper by itself, because there is no configured server ID or `IdentityKey`.

## 3. Installation and environment

Requires Node.js 18+.

```bash
npm ci
```

Create `.env` from `.env.example`. On Windows CMD, use `copy .env.example .env`; in Git Bash, use `cp .env.example .env`.

```bash
npm run dev
# or
npm start
```

Default local resolver base URL: **http://localhost:5000**

### Full .env.example

```env
PORT=5000
NODE_ENV=development

# Main Backend API
BACKEND_URL=https://temp-backend-for-reseolver-and-source.onrender.com/api/videos
BACKEND_TIMEOUT=10000

# Source Mapping API
SOURCE_MAPPING_API_URL=https://temp-backend-for-reseolver-and-source.onrender.com/api/source-mapping
SOURCE_MAPPING_API_TIMEOUT=10000

# Cache Configuration
SOURCE_MAPPING_REFRESH_MS=300000
CACHE_REFRESH_TOKEN=

# Video Source Validation
SOURCE_TIMEOUT=5000

# HLS Validation Options
QUALITYCHECK=TRUE
CHUNKCHECK=FALSE

# HLS Validation Limits
HLS_CHECK_CONCURRENCY=8
HLS_VALIDATION_TIMEOUT=120000
HLS_MAX_REQUESTS=20000
HLS_MAX_PLAYLIST_BYTES=8388608

# Debug Configuration
SOURCE_DEBUG=false
```

| Variable | Meaning |
|---|---|
| `PORT` | Resolver HTTP port. |
| `NODE_ENV` | Runtime environment label. |
| `BACKEND_URL` | Base URL of the backend video-source endpoint, without the video ID. |
| `BACKEND_TIMEOUT` | Backend API request timeout (ms). |
| `SOURCE_MAPPING_API_URL` | Full GET endpoint for the Source Mapping API. |
| `SOURCE_MAPPING_API_TIMEOUT` | Mapping API timeout (ms), positive integer up to 300000. |
| `SOURCE_MAPPING_REFRESH_MS` | Refresh interval (ms). 0 disables time-based refresh; 300000 = 5 minutes. |
| `CACHE_REFRESH_TOKEN` | Private bearer token required by the manual refresh API. Blank disables that API. |
| `SOURCE_TIMEOUT` | Per-media-request timeout (ms). |
| `QUALITYCHECK` | Check all listed HLS quality/rendition playlists when TRUE. |
| `CHUNKCHECK` | Check all listed HLS chunks and referenced media resources when TRUE. |
| `HLS_CHECK_CONCURRENCY` | Parallel resource checks per validation; capped at 32. |
| `HLS_VALIDATION_TIMEOUT` | Total time budget (ms) per source validation. |
| `HLS_MAX_REQUESTS` | Maximum HTTP requests per source validation, including redirects. |
| `HLS_MAX_PLAYLIST_BYTES` | Maximum downloaded size of each HLS playlist. |
| `SOURCE_DEBUG` | Exact value `true` enables concise validation-failure logs. |

All time values are in milliseconds. Restart the resolver after changing .env. Use a strong, private `CACHE_REFRESH_TOKEN`; do not commit .env, API keys, cookies, or signed URLs.

## 4. Resolver API documentation

**Base URL:** `http://localhost:5000`

| Method | Endpoint | Request body | Authentication |
|---|---|---|---|
| GET | `/` | None | None |
| POST | `/api/video/:videoId` | Optional JSON `FSV` array | None implemented |
| POST | `/api/cache/refresh` | None | Bearer token |

### 4.1 Server status

```http
GET http://localhost:5000/
```

**200 OK**

```json
{
  "success": true,
  "message": "Video Resolver API is running"
}
```

This confirms the Express server is running, not that upstream APIs or video sources are healthy.

### 4.2 Resolve a video

```http
POST http://localhost:5000/api/video/MV-002
Content-Type: application/json
```

**Path parameter**

| Video ID | Meaning | Backend GET request |
|---|---|---|
| `MV-002` | Movie | `/api/videos/MV-002` |
| `SE-98EP23` | Series 98, episode 23 | `/api/videos/SE-98?ep=23` |
| `SE-001EP05` | Series 001, episode 5 | `/api/videos/SE-001?ep=5` |

IDs are case-insensitive. Movie format is `MV-<digits>`; the supported complete series format is `SE-<digits>EP<positive episode number>`. Episode numbers are converted to numeric query values (05 becomes 5).

**Compatibility note:** the parser in video.utils.js recognizes `E` as well as `EP`, but the upstream service currently accepts only `EP`. Use `EP` for all series API calls; `SE-98E23` is rejected by the current full resolution path.

**Initial request body** (optional):

```json
{
  "FSV": []
}
```

An empty JSON object `{}` or no body is also accepted.

**Playback failover request**

```http
POST http://localhost:5000/api/video/MV-002
Content-Type: application/json
```

```json
{
  "FSV": [1, 2]
}
```

`FSV` = Failover Server. It must be an array of positive safe integer source IDs. Strings such as `"1"`, null, objects and negative numbers are invalid. The resolver excludes all supplied IDs from both selection phases. The calling service/player maintains its own failed-ID list for the current playback session. There is no separate failover route or global failed-server list.

**200 OK**

```json
{
  "success": true,
  "data": {
    "sourceId": 3,
    "src": "https://media.example/video/master.m3u8",
    "type": "hls"
  }
}
```

| Response field | Meaning |
|---|---|
| `success` | Whether the request succeeded. |
| `data.sourceId` | Selected numeric source ID from the backend; send it in FSV if playback fails. |
| `data.src` | Selected original source URL, not a masked/proxied URL. |
| `data.type` | One of hls, dFile, embed, dash. |

**Error examples**

```json
{"success":false,"message":"Invalid video ID"}
```

```json
{"success":false,"message":"FSV must be an array of positive integer IDs"}
```

```json
{"success":false,"message":"No available video source"}
```

| Status | Reason |
|---|---|
| 400 | Invalid video ID, invalid FSV, or malformed JSON. |
| 404 | No valid candidate remains: empty list, FSV excludes all, unsupported/failed sources, or no registered scraper succeeds. A backend 404 is treated as an empty source list. |
| 502 | Main Backend request failure or Source Mapping API failure/invalid data. |
| 500 | Unexpected internal error. |

### 4.3 Refresh Source Mapping cache (notify API)

Call after the Main Backend commits a mapping change.

```http
POST http://localhost:5000/api/cache/refresh
Authorization: Bearer YOUR_CACHE_REFRESH_TOKEN
```

No request body is required. In Postman, choose Bearer Token under Authorization, and enter the same secret configured in the resolver's .env.

**200 OK**

```json
{
  "success": true,
  "message": "Source mapping cache refreshed",
  "entries": 26,
  "refreshedAt": "2026-12-17T00:00:00.000Z"
}
```

The entry count and timestamp are illustrative. The endpoint returns metadata only, not mapping contents or secret headers.

| Status | Reason |
|---|---|
| 200 | A fresh mapping was fetched and the cache was updated. |
| 401 | Missing or incorrect bearer token. |
| 503 | CACHE_REFRESH_TOKEN is empty/unconfigured. |
| 502 | Mapping API unavailable, invalid payload, missing mapping endpoint or invalid refresh configuration. |

### 4.4 Postman quick test

1. Start the resolver and Main Backend.
2. GET `http://localhost:5000/`.
3. POST `http://localhost:5000/api/video/MV-002` with raw JSON `{"FSV":[]}`.
4. Note the returned numeric sourceId. Retry with `{"FSV":[3]}` if the returned ID was 3 (use the actual integer).
5. Test series with `POST http://localhost:5000/api/video/SE-98EP23`.
6. Update the test mapping upstream, then call the cache refresh API with the configured bearer token.

## 5. Upstream contracts

These endpoints are hosted by the Main Backend, not by the resolver. The current temporary backend is configured in .env.example.

### 5.1 Main Backend video sources

```http
GET {BACKEND_URL}/MV-002
GET {BACKEND_URL}/SE-98?ep=23
```

Example expected JSON:

```json
{
  "sources": [
    {
      "sourceId": 1,
      "Priority": 1,
      "serverType": "hls",
      "isScrapable": false,
      "IdentityKey": "",
      "masterUrl": "https://media.example/movie/master.m3u8"
    },
    {
      "sourceId": 2,
      "Priority": 2,
      "serverType": "hls/dFile",
      "isScrapable": true,
      "IdentityKey": "demo-key",
      "masterUrl": ""
    }
  ]
}
```

| Backend field | Internal field / rule |
|---|---|
| `sourceId` or `id` | id: positive safe integer, stable across retries |
| `Priority` or `priority` | priority: finite number; lower wins |
| `serverType` or `type` | type: allowed source type(s) |
| `masterUrl`, `embedUrl` or `src` | src: first non-empty value in this order |
| `isScrapable` | Must be the boolean false (direct) or true (scraper) |
| `IdentityKey` | Required and non-empty for live scraper dispatch |

Extra backend fields are retained internally but not returned in the resolver's success payload. The selection code does not currently enforce visibility, premium, language or quality restrictions; those must be enforced by the upstream or calling service as appropriate.

Supported types:

- **hls:** HLS/M3U8.
- **dash:** DASH/MPD (initial URL availability only).
- **dFile:** Direct video file.
- **embed:** Embedded player URL.

Direct sources must have exactly one allowed type. Scraper definitions may use slash-separated types such as `hls/dFile` or an array. The scraper output's type is inferred from a known URL extension or explicitly declared; contradictory types are rejected. Extensionless URLs and embed URLs need a trusted explicit type. This is type classification, not proof of actual file contents.

### 5.2 Source Mapping API

```http
GET {SOURCE_MAPPING_API_URL}
```

Example expected raw JSON object:

```json
{
  "iDen-001": {
    "baseUrl": "https://media.example",
    "Referer": "https://media.example/",
    "Origin": "https://media.example",
    "Cookie": "",
    "x-api-key": "example",
    "x-code": "example"
  }
}
```

Also accepts common wrappers: `{"success":true,"data":{...}}`, `{"sourceMapping":{...}}`, and `{"success":true,"data":{"sourceMapping":{...}}}`.

**Header selection rules**

- Match the request's exact HTTP(S) origin and, when specified, base path. The longest matching base path wins; equal matches preserve JSON order.
- `baseUrl` is metadata only and is never sent as a header.
- Every other non-empty scalar field is dynamically used as an HTTP header. Empty strings, whitespace-only strings and null are omitted; numeric and boolean values become strings.
- Invalid HTTP header names/values or invalid mapping entries reject the mapping payload. An unmatched media URL receives no custom headers.
- Every master, variant, segment, key, initialization resource and redirect destination is matched independently. Credentials from one origin are not inherited by a different origin.
- Mapping data is obtained from the API; there is no local sourceMapping.json fallback.

## 6. Mapping cache flow

```mermaid
flowchart TD
    ST["Server start"] --> T{"Refresh interval > 0?"}
    T -- Yes --> L["Fetch mapping immediately"]
    T -- No --> W["Wait for first resolution or authenticated notification"]
    R["Resolution needs mapping"] --> C{"Fresh cache available?"}
    C -- Yes --> REUSE["Read current snapshot"]
    C -- No --> J["Join in-flight fetch or fetch mapping"]
    W --> J
    J --> L
    N["POST /api/cache/refresh + valid token"] --> L
    L --> V{"Valid API response?"}
    V -- Yes --> U["Atomically replace RAM mapping"]
    U --> REUSE
    U --> I{"Interval > 0?"}
    I -- Yes --> S["Schedule next refresh after interval"]
    S --> L
    I -- No --> W
    V -- No --> E["Invalidate cache; return 502 on failed resolution or notification"]
    E --> RETRY["Retry on next request; scheduled retry if interval > 0"]
```

| SOURCE_MAPPING_REFRESH_MS | Behavior |
|---:|---|
| 0 | No scheduled refresh or time-based expiration. First resolution loads cache; notify forces new data, as does restarting the process and resolving again. |
| 60000 | Automatic refresh every 1 minute. |
| 300000 | Automatic refresh every 5 minutes (default). |
| 3600000 | Automatic refresh every 1 hour. |

The interval is scheduled after completion of the previous refresh; manual refresh resets the schedule. Concurrent cold/expired resolutions share the same in-flight fetch. The refresh API always starts a new upstream request and prevents older overlapping responses from replacing newer data. In-progress video resolutions may finish with their already captured snapshot; new resolutions use the refreshed cache. Failed refresh invalidates the cache instead of reusing potentially revoked headers.

No Redis, database or persistent cache is used. Each process/replica has an independent cache; notify every replica if deploying multiple instances.

## 7. Video validation flow

```mermaid
flowchart TD
    U["Selected candidate URL + type"] --> Q["Build headers from current mapping"]
    Q --> H{"HLS?"}
    H -- No --> S["Streaming GET; require HTTP 200"]
    H -- Yes --> M["Fetch initial playlist; require valid M3U8"]
    M --> P{"QUALITYCHECK or CHUNKCHECK enabled?"}
    P -- No --> PASS["Source passes enabled checks"]
    P -- Yes --> V["Fetch and parse all referenced quality/rendition playlists"]
    V --> C{"CHUNKCHECK enabled?"}
    C -- No --> PASS
    C -- Yes --> K["Validate distinct segments, byte ranges, keys, init and listed parts"]
    K --> PASS
    S --> PASS
    M -. Invalid or HTTP failure .-> F["Reject source and try next eligible candidate"]
    V -. Failure .-> F
    K -. Failure .-> F
    S -. Failure .-> F
```

| QUALITYCHECK | CHUNKCHECK | What is requested |
|---|---|---|
| FALSE | FALSE | Initial/master playlist only (fastest). |
| TRUE | FALSE | Master and all quality/rendition playlists (recommended for quicker response). |
| FALSE | TRUE | Master, necessary quality playlists, all referenced chunks and resources. |
| TRUE | TRUE | Full HLS validation. |

Chunk URLs can only be discovered by fetching their playlists, so CHUNKCHECK=TRUE necessarily traverses the playlists even if QUALITYCHECK=FALSE. The flags are case-insensitive TRUE/FALSE; missing/empty values default to TRUE. No segment, key or initialization-resource HTTP requests are made when CHUNKCHECK=FALSE.

Full HLS validation handles relative URLs, alternate audio/subtitles, I-frame and image playlists, encryption keys, init sections, byte ranges and listed low-latency parts. It uses bounded concurrent streaming GET requests for distinct resources. Ordinary resources require HTTP 200; byte ranges require HTTP 206 and the expected Content-Range. Up to three redirects are followed with fresh header matching at each destination. Streams are closed after response validation rather than downloading entire videos. Playlist size, depth, request count, concurrency and deadline are bounded. A failure in an enabled check rejects that candidate.

DASH, dFile and embed currently use an HTTP 200 availability check only; DASH segment traversal is not implemented. Live playlists cover their currently listed snapshot, not future segments or preload hints. Unsupported constructs and unresolved variables encountered by the HLS parser can cause rejection.

## 8. Project structure

```text
.
├── config/
│   └── sourceMapping.js               # Fetch, cache, automatic and forced refresh
├── src/
│   ├── app.js                         # Express app and registered APIs
│   ├── controllers/
│   │   ├── video.controller.js        # Resolve request / FSV / response
│   │   └── cache.controller.js        # Authenticate and refresh mapping
│   ├── routes/
│   │   ├── video.routes.js
│   │   └── cache.routes.js
│   ├── services/
│   │   ├── GetVideoFromOwnDB.js       # Main Backend API and normalization
│   │   ├── ChooseBestServer.js        # FSV, priority, direct/scraper phases
│   │   ├── LiveScrapeSource.js        # Scraper registry
│   │   └── Scarpers/                  # Provider placeholders (existing spelling)
│   ├── utils/
│   │   ├── video.utils.js            # Video ID parsing
│   │   ├── sourceType.utils.js       # Allowed type classification
│   │   ├── headers.utils.js          # Dynamic URL/header mapping
│   │   └── hlsValidator.utils.js     # URL, playlist and resource checks
│   └── middlewares/error.middleware.js
├── tests/
│   ├── hls-validation.test.js
│   └── sourceMapping.test.js
├── server.js                          # Start server and cache schedule
├── .env.example
├── package.json
└── README.md
```

## 9. Testing and operational notes

```bash
npm test
```

The included tests use local mock HTTP servers and cover dynamic headers, all four HLS validation modes, failure/fallback, byte-range and resource checks, cache reuse, zero/positive refresh modes, authenticated notification and overlapping refresh protection.

**Current limitations and production considerations**

- Provider-specific live scrapers are empty placeholders. The registry exists but no providers are registered at startup, so actual live scraping is not implemented.
- HTTP status, manifest and resource checks are not guarantees of decoding, DRM compatibility, browser CORS, user-specific network access, or playback. Client-side FSV remains necessary.
- Full chunk validation may take considerable time; adjust the configured request budget, timeouts and calling service's resolver timeout accordingly.
- Source and header mappings may contain credentials. Keep mapping endpoints private; use HTTPS, access controls, and secret management. The resolver's video endpoint currently has no authentication/rate limiting; protect it before public deployment. Allowlist authorized upstream/media destinations and enforce outbound network restrictions to prevent SSRF. The source mapping API client currently sends no auth token.
- The resolver returns source URLs, not media or masking instructions. Downstream streaming/proxy and player-specific handling are separate responsibilities.
- Keep the Main Backend, Resolver Server and Sub Stream Server configuration separate. This README documents the latest supplied resolver code; it does not change any runtime behavior.
