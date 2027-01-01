# MVC Architecture

- `server.js` — starts the HTTP server.
- `app.js` — configures Express and registers routes.
- `src/controllers/` — request handling and orchestration.
- `src/models/` — job and data models.
- `src/routes/` — HTTP route registration.
- `src/config/` — application path/configuration helpers.
- `src/utils/` — shared utility functions.
- `src/services/media/` — media pipeline services: carrier embedding, cryptography, FFmpeg, HLS, playback metadata, and storage metadata.
- `src/services/tiktok/` — TikTok integration: API client, upload/material roundtrip, CDN playlist generation, and carrier decoding.
- `public/` — browser UI; `public/pages/` contains secondary HTML pages, `public/css/` stylesheets, and `public/sw.js` remains at the public root so it can control the whole site. These paths remain stable for browser URL/cache compatibility.
- `tests/` — automated tests.
- `tools/` — development/diagnostic scripts.
- `docs/` — project documentation.

## Docker files

- `Dockerfile` builds the Node.js runtime and installs FFmpeg.
- `docker-compose.yml` starts the app, publishes port 3002, reads the root `.env`, and persists `outputs/` and `tmp/`.
- `.dockerignore` excludes secrets, generated data, and local dependencies from the image build context.
