
importScripts("/js/codec.js");

// Hosts and exact URLs are learned from this job's same-origin custom M3U8.
const customServerHosts = new Map();
const customServerUrls = new Set();
const internetArchiveUrls = new Set();
const internetArchiveHosts = new Map();

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const customPlaylistMatch = url.origin === self.location.origin && /^\/custom-source\/[a-f0-9-]{36}\.m3u8$/i.test(url.pathname);
  const isCustomServerCdn = customServerUrls.has(url.href) || (customServerHosts.has(url.hostname) && url.origin !== self.location.origin);
  const internetArchivePlaylistMatch = url.origin === self.location.origin && /^\/internet-archive-source\/[a-f0-9-]{36}\.m3u8$/i.test(url.pathname);
  const isInternetArchiveCdn = internetArchiveUrls.has(url.href);
  const isLocalCarrier = url.origin === self.location.origin &&
    /^\/(?:hls|backblaze-hls|telegram-hls|r2-hls)\/[a-f0-9-]{36}\/[a-f0-9-]{36}-seg_\d{5}\.png$/i.test(url.pathname);
  const isTikTokCdn = url.origin !== self.location.origin && /(tiktokcdn|ibyteimg|byteimg)\./i.test(url.hostname);
  const isImgBBCdn = url.origin !== self.location.origin && url.hostname === "i.ibb.co";
  if (url.origin === self.location.origin && /^\/facebook-hls\/[a-f0-9-]{36}\/[a-f0-9-]{36}-seg_\d{5}\.png$/i.test(url.pathname) && !url.searchParams.has('part')) {
    event.respondWith(facebookSegment(url).catch(error => {
      console.warn('[Facebook]', error.message);
      return new Response('Facebook segment failed verification or download', {status:502, headers:{'Cache-Control':'no-store'}});
    }));
  } else if (customPlaylistMatch) {
    event.respondWith(handleCustomPlaylistRequest(event.request));
  } else if (internetArchivePlaylistMatch) {
    event.respondWith(handleInternetArchivePlaylistRequest(event.request));
  } else if (isLocalCarrier) {
    event.respondWith(handleSegmentSafe(event.request));
  } else if (isTikTokCdn) {
    const playback = handleTikTokPlaylistSegment(event.request, event.clientId);
    event.respondWith(playback.then(result => result.response));
    event.waitUntil(playback.then(({ jobId }) => { if (jobId) return warmTikTokPlaylist(jobId); }).catch(() => {}));
  } else if (isImgBBCdn) {
    const playback = handleImgBBPlaylistSegment(event.request, event.clientId);
    event.respondWith(playback.then(result => result.response));
    event.waitUntil(playback.then(({ jobId }) => { if (jobId) return warmImgBBPlaylist(jobId); }).catch(() => {}));
  } else if (isCustomServerCdn) {
    const playback = handleCustomServerPlaylistSegment(event.request, event.clientId);
    event.respondWith(playback.then(result => result.response));
    event.waitUntil(playback.then(({ jobId }) => { if (jobId) return warmCustomServerPlaylist(jobId); }).catch(() => {}));
  } else if (isInternetArchiveCdn) {
    const playback = handleInternetArchivePlaylistSegment(event.request, event.clientId);
    event.respondWith(playback.then(result => result.response));
    event.waitUntil(playback.then(({ jobId }) => { if (jobId) return warmInternetArchivePlaylist(jobId); }).catch(() => {}));
  }
});

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (e) =>
    e.waitUntil(self.clients.claim())
);

async function handleSegmentSafe(req) {
  try {
    console.log("[SW] handleSegmentSafe");
    return await handleSegment(req);
  } catch (e) {
    console.error("[SW] handleSegmentSafe error:", e);
    return Response.error();
  }
}

async function handleSegment(req) {
  // TikTok CDN carriers are resolved by the server-side bridge using the
  // signed image_url saved in upload.json. Local mode fetches the PNG directly.
  const requestUrl = new URL(req.url);
  const isTikTok = requestUrl.pathname.startsWith("/tiktok-hls/");
  const pathParts = requestUrl.pathname.split("/");
  const jobId = pathParts[2];
  const fileName = isTikTok ? pathParts[3].replace(/\.ts$/i, ".png") : pathParts[3];
  const carrierUrl = isTikTok ? `/tiktok-carrier/${jobId}/${fileName}` : req.url;
  const urls = [carrierUrl];

  // Fetch the carrier once. Never return a Response after consuming its body.
  // A decoded segment is always returned as a fresh MPEG-TS Response.
  let lastStatus = 502;
  let lastError = "Unable to decode carrier image";

  // Try direct URL, then local proxy
  const attempts = [];

  for (const u of urls) {
    attempts.push({ u, fetchUrl: u });
  }

  for (const { u, fetchUrl } of attempts) {
    try {
      const r = await fetch(fetchUrl, {
        credentials: "same-origin"
      });

      if (!r.ok) {
        lastStatus = r.status;
        lastError = `Carrier request failed: HTTP ${r.status}`;
        console.warn("[SW] fetch status", r.status, fetchUrl);
        continue;
      }

      const buf = new Uint8Array(await r.arrayBuffer());

      console.log(
          "[SW] got",
          buf.length,
          "bytes",
          r.headers.get("content-type"),
          u
      );

      const decodeName = isTikTok ? fileName : pathParts[3];
      const ts = await decodeSegment(buf, jobId, decodeName);

      console.log("[SW] OK TS size", ts.length, u);

      return new Response(ts, {
        status: 200,
        headers: {
          "Content-Type": "video/mp2t",
          "Cache-Control": "no-store"
        }
      });

    } catch (e) {
      lastError = e && (e.message || String(e)) || "Unknown decode error";
      console.warn(
          "[SW] failed for",
          fetchUrl,
          lastError
      );
    }
  }

  return new Response(`HLS carrier decode failed: ${lastError}`, {
    status: lastStatus >= 400 ? lastStatus : 502,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-HLS-Decode-Error": "carrier-decode-failed"
    }
  });
}

/* ========= TikTok CDN M3U8 segment interception =========
   M3U8 segment URIs remain the exact TikTok image_url values. The SW attempts
   direct CDN retrieval first; if browser CORS blocks it, it uses a same-origin
   in-memory streaming proxy. No CDN PNG is persisted on the PC.
   It then decodes/decrypts the carrier and returns MPEG-TS to the HLS player.
*/
// Keep a small in-memory LRU of decoded MPEG-TS segments. HLS may request the
// same segment again after a stall or seek; returning decoded bytes avoids
// repeated CDN transfer + image decode + AES-GCM operation.
const decodedTikTokCache = new Map();
const tikTokInflight = new Map();
const tikTokPlaylistCache = new Map();
// Memory-aware profile. deviceMemory is deliberately treated conservatively
// when the browser does not expose it (common on Firefox): assume a 4 GiB device.
// This bounds decoded TS retained by the SW; transient decode buffers still exist
// briefly while a segment is being fetched/decoded.
const DEVICE_MEMORY_GB = (typeof navigator !== "undefined" && Number(navigator.deviceMemory)) || 4;
const HARDWARE_THREADS = (typeof navigator !== "undefined" && Number(navigator.hardwareConcurrency)) || 2;
const MEMORY_PROFILE = DEVICE_MEMORY_GB <= 2 || HARDWARE_THREADS <= 2
  ? { cacheBytes: 24 * 1024 * 1024, cacheItems: 12, decodeConcurrency: 1, backgroundConcurrency: 0, prefetchSegments: 1 }
  : DEVICE_MEMORY_GB <= 4 || HARDWARE_THREADS <= 4
    ? { cacheBytes: 48 * 1024 * 1024, cacheItems: 24, decodeConcurrency: 2, backgroundConcurrency: 1, prefetchSegments: 2 }
    : { cacheBytes: 96 * 1024 * 1024, cacheItems: 48, decodeConcurrency: 3, backgroundConcurrency: 1, prefetchSegments: 3 };
const TIKTOK_CACHE_LIMIT = MEMORY_PROFILE.cacheItems;
const TIKTOK_CACHE_BYTES_LIMIT = MEMORY_PROFILE.cacheBytes;
let decodedTikTokCacheBytes = 0;

function rememberDecodedTikTok(key, bytes) {
  const previous = decodedTikTokCache.get(key);
  if (previous) decodedTikTokCacheBytes -= previous.byteLength;
  decodedTikTokCache.delete(key);
  decodedTikTokCache.set(key, bytes);
  decodedTikTokCacheBytes += bytes.byteLength;
  while (decodedTikTokCache.size > TIKTOK_CACHE_LIMIT || decodedTikTokCacheBytes > TIKTOK_CACHE_BYTES_LIMIT) {
    const oldestKey = decodedTikTokCache.keys().next().value;
    const oldest = decodedTikTokCache.get(oldestKey);
    decodedTikTokCacheBytes -= oldest ? oldest.byteLength : 0;
    decodedTikTokCache.delete(oldestKey);
  }
}

async function fetchWithRetry(url, options = {}, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      if (response.ok) return response;
      lastError = new Error(`HTTP ${response.status} from ${url}`);
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) break;
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timeout);
    }
    if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 350 * (2 ** attempt)));
  }
  throw lastError || new Error(`Request failed: ${url}`);
}

// Priority-aware decode scheduler. Playback/seek requests always outrank
// speculative warmup. One background slot is reserved so prefetch cannot
// occupy the entire pipeline and block a user seek.
const tikTokDecodeQueue = [];
const tikTokJobCursors = new Map();
let tikTokActiveForeground = 0;
let tikTokActiveBackground = 0;
let tikTokQueueSequence = 0;
const TIKTOK_DECODE_CONCURRENCY = MEMORY_PROFILE.decodeConcurrency;
const TIKTOK_BACKGROUND_CONCURRENCY = MEMORY_PROFILE.backgroundConcurrency;

function pumpTikTokDecodeQueue() {
  while (tikTokActiveForeground + tikTokActiveBackground < TIKTOK_DECODE_CONCURRENCY) {
    tikTokDecodeQueue.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence);
    const foregroundIndex = tikTokDecodeQueue.findIndex(item => !item.background);
    let index = foregroundIndex;
    if (index < 0 && tikTokActiveBackground < TIKTOK_BACKGROUND_CONCURRENCY) {
      index = tikTokDecodeQueue.findIndex(item => item.background);
    }
    if (index < 0) return;

    const [item] = tikTokDecodeQueue.splice(index, 1);
    if (item.background) tikTokActiveBackground++;
    else tikTokActiveForeground++;

    item.run().then(item.resolve, item.reject).finally(() => {
      if (item.background) tikTokActiveBackground--;
      else tikTokActiveForeground--;
      pumpTikTokDecodeQueue();
    });
  }
}

function enqueueTikTokDecode(cacheKey, run, { priority = 100, background = false, jobId = "", cdnUrl = "" } = {}) {
  const existing = tikTokInflight.get(cacheKey);
  if (existing) {
    const queued = tikTokDecodeQueue.find(item => item.cacheKey === cacheKey);
    if (queued && priority > queued.priority) {
      queued.priority = priority;
      queued.background = background;
      pumpTikTokDecodeQueue();
    }
    return existing;
  }

  let resolveTask;
  let rejectTask;
  const promise = new Promise((resolve, reject) => {
    resolveTask = resolve;
    rejectTask = reject;
  });
  tikTokInflight.set(cacheKey, promise);
  tikTokDecodeQueue.push({
    cacheKey, run, priority, background, jobId, cdnUrl, sequence: tikTokQueueSequence++,
    resolve: resolveTask, reject: rejectTask
  });
  pumpTikTokDecodeQueue();
  return promise;
}

function prioritizeTikTokJob(jobId, cdnUrl) {
  const playlist = tikTokPlaylistCache.get(jobId)?.urls;
  if (!playlist) return;
  const index = playlist.indexOf(cdnUrl);
  if (index < 0) return;
  tikTokJobCursors.set(jobId, index);
  for (let q = tikTokDecodeQueue.length - 1; q >= 0; q--) {
    const queued = tikTokDecodeQueue[q];
    if (queued.background && queued.jobId === jobId && queued.cdnUrl !== cdnUrl) {
      tikTokDecodeQueue.splice(q, 1);
      tikTokInflight.delete(queued.cacheKey);
      queued.resolve(null);
    }
  }
  for (const item of tikTokDecodeQueue) {
    if (!item.background || item.jobId !== jobId) continue;
    const itemIndex = playlist.indexOf(item.cdnUrl);
    if (itemIndex >= 0) item.priority = 10 - Math.abs(itemIndex - index) * 0.01;
  }
  pumpTikTokDecodeQueue();
}

function decodeTikTokCdnSegment(cdnUrl, jobId, options = {}) {
  const cacheKey = `${jobId}|${cdnUrl}`;
  if (!options.background) prioritizeTikTokJob(jobId, cdnUrl);
  const cached = decodedTikTokCache.get(cacheKey);
  if (cached) {
    decodedTikTokCache.delete(cacheKey);
    decodedTikTokCache.set(cacheKey, cached);
    return Promise.resolve(cached);
  }

  return enqueueTikTokDecode(cacheKey, async () => {
    // Recheck after waiting in the queue; another request may have populated it.
    const nowCached = decodedTikTokCache.get(cacheKey);
    if (nowCached) return nowCached;

    const lookupUrl = `/api/tiktok/lookup?jobId=${encodeURIComponent(jobId)}&url=${encodeURIComponent(cdnUrl)}`;
    const mapResponse = await fetchWithRetry(lookupUrl, { cache: "no-store", credentials: "same-origin" }, 3);
    const mapping = await mapResponse.json();
    const fileName = mapping.fileName;
    if (!/^[a-f0-9-]{36}-seg_\d{5}\.png$/i.test(fileName || "")) {
      throw new Error("Invalid mapped carrier filename");
    }

    let imageBytes = null;
    try {
      const direct = await fetchWithRetry(cdnUrl, { mode: "cors", credentials: "omit", cache: "no-store" }, 1);
      imageBytes = new Uint8Array(await direct.arrayBuffer());
    } catch (error) {
      console.warn("[SW] Direct TikTok CDN fetch failed; retrying through in-memory proxy:", error.message);
      const proxyUrl = `/api/tiktok/image?jobId=${encodeURIComponent(jobId)}&url=${encodeURIComponent(cdnUrl)}`;
      const proxied = await fetchWithRetry(proxyUrl, { cache: "no-store", credentials: "same-origin" }, 2);
      imageBytes = new Uint8Array(await proxied.arrayBuffer());
    }
    if (!(imageBytes.length > 8 && imageBytes[0] === 137 && imageBytes[1] === 80 && imageBytes[2] === 78 && imageBytes[3] === 71)) {
      throw new Error("TikTok CDN response is not a valid PNG carrier");
    }

    const ts = await decodeSegment(imageBytes, jobId, fileName);
    const stableBytes = ts.slice();
    rememberDecodedTikTok(cacheKey, stableBytes);
    return stableBytes;
  }, { ...options, jobId, cdnUrl }).finally(() => {
    tikTokInflight.delete(cacheKey);
  });
}

async function handleTikTokPlaylistSegment(request, clientId) {
  try {
    let client = clientId ? await self.clients.get(clientId) : null;
    if (!client) {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      client = all.find(c => new URL(c.url).searchParams.get("source") === "tiktok") || all[0];
    }
    if (!client) throw new Error("Cannot identify player tab for TikTok playlist");
    const pageUrl = new URL(client.url);
    const jobId = pageUrl.searchParams.get("key");
    if (!jobId || !/^[a-f0-9-]{36}$/i.test(jobId)) throw new Error("Player URL is missing a valid job key");

    const ts = await decodeTikTokCdnSegment(request.url, jobId, { priority: 100, background: false });
    return {
      jobId,
      segmentUrl: request.url,
      response: new Response(ts, {
        status: 200,
        headers: {
          "Content-Type": "video/mp2t",
          // The SW owns decoded caching; don't let the browser retain stale TS.
          "Cache-Control": "no-store",
          "X-HLS-Source": "tiktok-image-url-m3u8"
        }
      })
    };
  } catch (e) {
    console.error("[SW] TikTok M3U8 segment failed:", e);
    return { response: new Response(`TikTok M3U8 decode failed: ${e.message}`, {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-HLS-Retryable": "1" }
    }) };
  }
}

async function getTikTokPlaylistUrls(jobId) {
  const cached = tikTokPlaylistCache.get(jobId);
  if (cached && cached.expiresAt > Date.now()) return cached.urls;
  const response = await fetchWithRetry(`/tiktok-source/${jobId}.m3u8`, {
    cache: "no-store", credentials: "same-origin"
  }, 2);
  const body = await response.text();
  const urls = body.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith("#"))
    .map(line => new URL(line, self.location.origin).href);
  tikTokPlaylistCache.set(jobId, { urls, expiresAt: Date.now() + 60000 });
  return urls;
}

const playlistWarmups = new Map();

async function warmTikTokPlaylist(jobId) {
  if (!jobId || MEMORY_PROFILE.prefetchSegments < 1 || MEMORY_PROFILE.backgroundConcurrency < 1) return;
  if (playlistWarmups.has(jobId)) return playlistWarmups.get(jobId);

  const warmup = (async () => {
    try {
      const urls = await getTikTokPlaylistUrls(jobId);
      const cursor = tikTokJobCursors.get(jobId) ?? 0;
      // Warm a short forward window in RAM. One background slot is reserved,
      // so foreground playback/seek requests always retain processing capacity.
      const next = Array.from({ length: MEMORY_PROFILE.prefetchSegments }, (_, offset) => cursor + offset + 1).filter(i => i < urls.length);
      const tasks = next.map(i => {
        const url = urls[i];
        const key = `${jobId}|${url}`;
        if (decodedTikTokCache.has(key)) return Promise.resolve(null);
        return decodeTikTokCdnSegment(url, jobId, {
          priority: 30 - (i - cursor),
          background: true
        });
      });
      await Promise.allSettled(tasks);
    } catch (error) {
      console.debug("[SW] next-segment warmup skipped:", error.message);
    } finally {
      playlistWarmups.delete(jobId);
    }
  })();

  playlistWarmups.set(jobId, warmup);
  return warmup;
}

const imgbbPlaylistCache = new Map();
const imgbbJobCursors = new Map();
const imgbbPlaylistWarmups = new Map();

function prioritizeImgBBJob(jobId, cdnUrl) {
  const playlist = imgbbPlaylistCache.get(jobId)?.urls;
  if (!playlist) return;
  const index = playlist.indexOf(cdnUrl);
  if (index < 0) return;
  imgbbJobCursors.set(jobId, index);
  for (let q = tikTokDecodeQueue.length - 1; q >= 0; q--) {
    const queued = tikTokDecodeQueue[q];
    if (queued.background && queued.jobId === jobId && queued.cdnUrl !== cdnUrl) {
      tikTokDecodeQueue.splice(q, 1);
      tikTokInflight.delete(queued.cacheKey);
      queued.resolve(null);
    }
  }
  for (const item of tikTokDecodeQueue) {
    if (!item.background || item.jobId !== jobId) continue;
    const itemIndex = playlist.indexOf(item.cdnUrl);
    if (itemIndex >= 0) item.priority = 10 - Math.abs(itemIndex - index) * 0.01;
  }
  pumpTikTokDecodeQueue();
}

function decodeImgBBCdnSegment(cdnUrl, jobId, options = {}) {
  const cacheKey = `${jobId}|${cdnUrl}`;
  if (!options.background) prioritizeImgBBJob(jobId, cdnUrl);
  const cached = decodedTikTokCache.get(cacheKey);
  if (cached) {
    decodedTikTokCache.delete(cacheKey);
    decodedTikTokCache.set(cacheKey, cached);
    return Promise.resolve(cached);
  }

  return enqueueTikTokDecode(cacheKey, async () => {
    // Recheck after waiting in the queue; another request may have populated it.
    const nowCached = decodedTikTokCache.get(cacheKey);
    if (nowCached) return nowCached;

    const lookupUrl = `/api/imgbb/lookup?jobId=${encodeURIComponent(jobId)}&url=${encodeURIComponent(cdnUrl)}`;
    const mapResponse = await fetchWithRetry(lookupUrl, { cache: "no-store", credentials: "same-origin" }, 3);
    const mapping = await mapResponse.json();
    const fileName = mapping.fileName;
    if (!/^[a-f0-9-]{36}-seg_\d{5}\.png$/i.test(fileName || "")) {
      throw new Error("Invalid mapped carrier filename");
    }

    let imageBytes = null;
    try {
      const direct = await fetchWithRetry(cdnUrl, { mode: "cors", credentials: "omit", cache: "no-store" }, 1);
      imageBytes = new Uint8Array(await direct.arrayBuffer());
    } catch (error) {
      console.warn("[SW] Direct ImgBB CDN fetch failed; retrying through in-memory proxy:", error.message);
      const proxyUrl = `/api/imgbb/image?jobId=${encodeURIComponent(jobId)}&url=${encodeURIComponent(cdnUrl)}`;
      const proxied = await fetchWithRetry(proxyUrl, { cache: "no-store", credentials: "same-origin" }, 2);
      imageBytes = new Uint8Array(await proxied.arrayBuffer());
    }
    if (!(imageBytes.length > 8 && imageBytes[0] === 137 && imageBytes[1] === 80 && imageBytes[2] === 78 && imageBytes[3] === 71)) {
      throw new Error("ImgBB CDN response is not a valid PNG carrier");
    }

    const ts = await decodeSegment(imageBytes, jobId, fileName);
    const stableBytes = ts.slice();
    rememberDecodedTikTok(cacheKey, stableBytes);
    return stableBytes;
  }, { ...options, jobId, cdnUrl }).finally(() => {
    tikTokInflight.delete(cacheKey);
  });
}

async function handleImgBBPlaylistSegment(request, clientId) {
  try {
    let client = clientId ? await self.clients.get(clientId) : null;
    if (!client) {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      client = all.find(c => new URL(c.url).searchParams.get("source") === "imgbb") || all[0];
    }
    if (!client) throw new Error("Cannot identify player tab for ImgBB playlist");
    const pageUrl = new URL(client.url);
    const jobId = pageUrl.searchParams.get("key");
    if (!jobId || !/^[a-f0-9-]{36}$/i.test(jobId)) throw new Error("Player URL is missing a valid job key");

    const ts = await decodeImgBBCdnSegment(request.url, jobId, { priority: 100, background: false });
    return {
      jobId,
      segmentUrl: request.url,
      response: new Response(ts, {
        status: 200,
        headers: {
          "Content-Type": "video/mp2t",
          // The SW owns decoded caching; don't let the browser retain stale TS.
          "Cache-Control": "no-store",
          "X-HLS-Source": "imgbb-image-url-m3u8"
        }
      })
    };
  } catch (e) {
    console.error("[SW] ImgBB M3U8 segment failed:", e);
    return { response: new Response(`ImgBB M3U8 decode failed: ${e.message}`, {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-HLS-Retryable": "1" }
    }) };
  }
}

async function getImgBBPlaylistUrls(jobId) {
  const cached = imgbbPlaylistCache.get(jobId);
  if (cached && cached.expiresAt > Date.now()) return cached.urls;
  const response = await fetchWithRetry(`/imgbb-source/${jobId}.m3u8`, {
    cache: "no-store", credentials: "same-origin"
  }, 2);
  const body = await response.text();
  const urls = body.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith("#"))
    .map(line => new URL(line, self.location.origin).href);
  imgbbPlaylistCache.set(jobId, { urls, expiresAt: Date.now() + 60000 });
  return urls;
}

const customPlaylistCache = new Map();
const customJobCursors = new Map();
const customPlaylistWarmups = new Map();

async function handleCustomPlaylistRequest(request) {
  const response = await fetch(request);
  if (!response.ok) return response;
  try {
    const match = /\/custom-source\/([a-f0-9-]{36})\.m3u8$/i.exec(new URL(request.url).pathname);
    if (match) {
      const jobId = match[1];
      const body = await response.clone().text();
      const urls = body.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"))
        .map(line => new URL(line, self.location.origin).href);
      customPlaylistCache.set(jobId, { urls, expiresAt: Date.now() + 60000 });
      for (const value of urls) {
        const parsed = new URL(value);
        customServerHosts.set(parsed.hostname, jobId);
        customServerUrls.add(parsed.href);
      }
    }
  } catch (error) { console.warn("[SW] Internet Archive playlist host registration failed:", error.message); }
  return response;
}

function prioritizeCustomJob(jobId, cdnUrl) {
  const playlist = customPlaylistCache.get(jobId)?.urls;
  if (!playlist) return;
  const index = playlist.indexOf(cdnUrl);
  if (index < 0) return;
  customJobCursors.set(jobId, index);
  for (let q = tikTokDecodeQueue.length - 1; q >= 0; q--) {
    const queued = tikTokDecodeQueue[q];
    if (queued.background && queued.jobId === jobId && queued.cdnUrl !== cdnUrl) {
      tikTokDecodeQueue.splice(q, 1);
      tikTokInflight.delete(queued.cacheKey);
      queued.resolve(null);
    }
  }
  for (const item of tikTokDecodeQueue) {
    if (!item.background || item.jobId !== jobId) continue;
    const itemIndex = playlist.indexOf(item.cdnUrl);
    if (itemIndex >= 0) item.priority = 10 - Math.abs(itemIndex - index) * 0.01;
  }
  pumpTikTokDecodeQueue();
}

function decodeCustomServerSegment(cdnUrl, jobId, options = {}) {
  const cacheKey = `${jobId}|${cdnUrl}`;
  if (!options.background) prioritizeCustomJob(jobId, cdnUrl);
  const cached = decodedTikTokCache.get(cacheKey);
  if (cached) { decodedTikTokCache.delete(cacheKey); decodedTikTokCache.set(cacheKey, cached); return Promise.resolve(cached); }
  return enqueueTikTokDecode(cacheKey, async () => {
    const nowCached = decodedTikTokCache.get(cacheKey);
    if (nowCached) return nowCached;
    const lookupUrl = `/api/custom-server/lookup?jobId=${encodeURIComponent(jobId)}&url=${encodeURIComponent(cdnUrl)}`;
    const mapResponse = await fetchWithRetry(lookupUrl, { cache: "no-store", credentials: "same-origin" }, 3);
    const mapping = await mapResponse.json();
    const fileName = mapping.fileName;
    if (!/^[a-f0-9-]{36}-seg_\d{5}\.png$/i.test(fileName || "")) throw new Error("Invalid mapped Internet Archive carrier filename");
    let imageBytes;
    try {
      const direct = await fetchWithRetry(cdnUrl, { mode: "cors", credentials: "omit", cache: "no-store" }, 1);
      imageBytes = new Uint8Array(await direct.arrayBuffer());
    } catch (error) {
      console.warn("[SW] Direct Internet Archive CDN fetch failed; using in-memory proxy:", error.message);
      const proxyUrl = `/api/custom-server/image?jobId=${encodeURIComponent(jobId)}&url=${encodeURIComponent(cdnUrl)}`;
      const proxied = await fetchWithRetry(proxyUrl, { cache: "no-store", credentials: "same-origin" }, 2);
      imageBytes = new Uint8Array(await proxied.arrayBuffer());
    }
    if (!(imageBytes.length > 8 && imageBytes[0] === 137 && imageBytes[1] === 80 && imageBytes[2] === 78 && imageBytes[3] === 71)) {
      throw new Error("Custom server response is not a valid PNG carrier");
    }
    const ts = await decodeSegment(imageBytes, jobId, fileName);
    const stableBytes = ts.slice();
    rememberDecodedTikTok(cacheKey, stableBytes);
    return stableBytes;
  }, { ...options, jobId, cdnUrl }).finally(() => tikTokInflight.delete(cacheKey));
}

async function handleCustomServerPlaylistSegment(request, clientId) {
  try {
    let client = clientId ? await self.clients.get(clientId) : null;
    if (!client) {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      client = all.find(c => new URL(c.url).searchParams.get("source") === "custom") || all[0];
    }
    if (!client) throw new Error("Cannot identify player tab for custom server playlist");
    const pageUrl = new URL(client.url);
    const jobId = pageUrl.searchParams.get("key");
    if (!jobId || !/^[a-f0-9-]{36}$/i.test(jobId)) throw new Error("Player URL is missing a valid job key");
    const ts = await decodeCustomServerSegment(request.url, jobId, { priority: 100, background: false });
    return { jobId, response: new Response(ts, { status: 200, headers: { "Content-Type": "video/mp2t", "Cache-Control": "no-store", "X-HLS-Source": "custom-server-image-url-m3u8" } }) };
  } catch (error) {
    console.error("[SW] Custom Server M3U8 segment failed:", error);
    return { response: new Response(`Custom Server M3U8 decode failed: ${error.message}`, { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-HLS-Retryable": "1" } }) };
  }
}

async function getCustomPlaylistUrls(jobId) {
  const cached = customPlaylistCache.get(jobId);
  if (cached && cached.expiresAt > Date.now()) return cached.urls;
  const response = await fetchWithRetry(`/custom-source/${jobId}.m3u8`, { cache: "no-store", credentials: "same-origin" }, 2);
  const body = await response.text();
  const urls = body.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"))
    .map(line => new URL(line, self.location.origin).href);
  customPlaylistCache.set(jobId, { urls, expiresAt: Date.now() + 60000 });
  for (const value of urls) { const parsed = new URL(value); customServerHosts.set(parsed.hostname, jobId); customServerUrls.add(parsed.href); }
  return urls;
}

async function warmCustomServerPlaylist(jobId) {
  if (!jobId || MEMORY_PROFILE.prefetchSegments < 1 || MEMORY_PROFILE.backgroundConcurrency < 1) return;
  if (customPlaylistWarmups.has(jobId)) return customPlaylistWarmups.get(jobId);
  const warmup = (async () => {
    try {
      const urls = await getCustomPlaylistUrls(jobId);
      const cursor = customJobCursors.get(jobId) ?? 0;
      const next = Array.from({ length: MEMORY_PROFILE.prefetchSegments }, (_, offset) => cursor + offset + 1).filter(index => index < urls.length);
      await Promise.allSettled(next.map(index => decodeCustomServerSegment(urls[index], jobId, { priority: 30 - (index - cursor), background: true })));
    } catch (error) { console.debug("[SW] custom server warmup skipped:", error.message); }
    finally { customPlaylistWarmups.delete(jobId); }
  })();
  customPlaylistWarmups.set(jobId, warmup);
  return warmup;
}



async function warmImgBBPlaylist(jobId) {
  if (!jobId || MEMORY_PROFILE.prefetchSegments < 1 || MEMORY_PROFILE.backgroundConcurrency < 1) return;
  if (imgbbPlaylistWarmups.has(jobId)) return imgbbPlaylistWarmups.get(jobId);

  const warmup = (async () => {
    try {
      const urls = await getImgBBPlaylistUrls(jobId);
      const cursor = imgbbJobCursors.get(jobId) ?? 0;
      // Warm a short forward window in RAM. One background slot is reserved,
      // so foreground playback/seek requests always retain processing capacity.
      const next = Array.from({ length: MEMORY_PROFILE.prefetchSegments }, (_, offset) => cursor + offset + 1).filter(i => i < urls.length);
      const tasks = next.map(i => {
        const url = urls[i];
        const key = `${jobId}|${url}`;
        if (decodedTikTokCache.has(key)) return Promise.resolve(null);
        return decodeImgBBCdnSegment(url, jobId, {
          priority: 30 - (i - cursor),
          background: true
        });
      });
      await Promise.allSettled(tasks);
    } catch (error) {
      console.debug("[SW] next-segment warmup skipped:", error.message);
    } finally {
      imgbbPlaylistWarmups.delete(jobId);
    }
  })();

  imgbbPlaylistWarmups.set(jobId, warmup);
  return warmup;
}

const internetArchivePlaylistCache = new Map();
const internetArchiveJobCursors = new Map();
const internetArchivePlaylistWarmups = new Map();

async function handleInternetArchivePlaylistRequest(request) {
  const response = await fetch(request);
  if (!response.ok) return response;
  try {
    const match = /\/internet-archive-source\/([a-f0-9-]{36})\.m3u8$/i.exec(new URL(request.url).pathname);
    if (match) {
      const jobId = match[1];
      const body = await response.clone().text();
      const urls = body.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"))
        .map(line => new URL(line, self.location.origin).href);
      internetArchivePlaylistCache.set(jobId, { urls, expiresAt: Date.now() + 60000 });
      for (const value of urls) {
        const parsed = new URL(value);
        internetArchiveHosts.set(parsed.hostname, jobId);
        internetArchiveUrls.add(parsed.href);
      }
    }
  } catch (error) { console.warn("[SW] Internet Archive playlist host registration failed:", error.message); }
  return response;
}

function prioritizeInternetArchiveJob(jobId, cdnUrl) {
  const playlist = internetArchivePlaylistCache.get(jobId)?.urls;
  if (!playlist) return;
  const index = playlist.indexOf(cdnUrl);
  if (index < 0) return;
  internetArchiveJobCursors.set(jobId, index);
  for (let q = tikTokDecodeQueue.length - 1; q >= 0; q--) {
    const queued = tikTokDecodeQueue[q];
    if (queued.background && queued.jobId === jobId && playlist.includes(queued.cdnUrl) && queued.cdnUrl !== cdnUrl) {
      tikTokDecodeQueue.splice(q, 1);
      tikTokInflight.delete(queued.cacheKey);
      queued.resolve(null);
    }
  }
  for (const item of tikTokDecodeQueue) {
    if (!item.background || item.jobId !== jobId) continue;
    const itemIndex = playlist.indexOf(item.cdnUrl);
    if (itemIndex >= 0) item.priority = 10 - Math.abs(itemIndex - index) * 0.01;
  }
  pumpTikTokDecodeQueue();
}

function decodeInternetArchiveSegment(cdnUrl, jobId, options = {}) {
  const cacheKey = `${jobId}|${cdnUrl}`;
  if (!options.background) prioritizeInternetArchiveJob(jobId, cdnUrl);
  const cached = decodedTikTokCache.get(cacheKey);
  if (cached) { decodedTikTokCache.delete(cacheKey); decodedTikTokCache.set(cacheKey, cached); return Promise.resolve(cached); }
  return enqueueTikTokDecode(cacheKey, async () => {
    const nowCached = decodedTikTokCache.get(cacheKey);
    if (nowCached) return nowCached;
    const lookupUrl = `/api/internet-archive/lookup?jobId=${encodeURIComponent(jobId)}&url=${encodeURIComponent(cdnUrl)}`;
    const mapResponse = await fetchWithRetry(lookupUrl, { cache: "no-store", credentials: "same-origin" }, 3);
    const mapping = await mapResponse.json();
    const fileName = mapping.fileName;
    if (!/^[a-f0-9-]{36}-seg_\d{5}\.png$/i.test(fileName || "")) throw new Error("Invalid mapped Internet Archive carrier filename");
    let imageBytes;
    try {
      const direct = await fetchWithRetry(cdnUrl, { mode: "cors", credentials: "omit", cache: "no-store" }, 1);
      imageBytes = new Uint8Array(await direct.arrayBuffer());
    } catch (error) {
      console.warn("[SW] Direct Internet Archive CDN fetch failed; using in-memory proxy:", error.message);
      const proxyUrl = `/api/internet-archive/image?jobId=${encodeURIComponent(jobId)}&url=${encodeURIComponent(cdnUrl)}`;
      const proxied = await fetchWithRetry(proxyUrl, { cache: "no-store", credentials: "same-origin" }, 2);
      imageBytes = new Uint8Array(await proxied.arrayBuffer());
    }
    if (!(imageBytes.length > 8 && imageBytes[0] === 137 && imageBytes[1] === 80 && imageBytes[2] === 78 && imageBytes[3] === 71)) {
      throw new Error("Internet Archive response is not a valid PNG carrier");
    }
    const ts = await decodeSegment(imageBytes, jobId, fileName);
    const stableBytes = ts.slice();
    rememberDecodedTikTok(cacheKey, stableBytes);
    return stableBytes;
  }, { ...options, jobId, cdnUrl }).finally(() => tikTokInflight.delete(cacheKey));
}

async function handleInternetArchivePlaylistSegment(request, clientId) {
  try {
    let client = clientId ? await self.clients.get(clientId) : null;
    if (!client) {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      client = all.find(c => new URL(c.url).searchParams.get("source") === "internet-archive") || all[0];
    }
    if (!client) throw new Error("Cannot identify player tab for Internet Archive playlist");
    const pageUrl = new URL(client.url);
    const jobId = pageUrl.searchParams.get("key");
    if (!jobId || !/^[a-f0-9-]{36}$/i.test(jobId)) throw new Error("Player URL is missing a valid job key");
    const ts = await decodeInternetArchiveSegment(request.url, jobId, { priority: 100, background: false });
    return { jobId, response: new Response(ts, { status: 200, headers: { "Content-Type": "video/mp2t", "Cache-Control": "no-store", "X-HLS-Source": "internet-archive-image-url-m3u8" } }) };
  } catch (error) {
    console.error("[SW] Internet Archive M3U8 segment failed:", error);
    return { response: new Response(`Internet Archive M3U8 decode failed: ${error.message}`, { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-HLS-Retryable": "1" } }) };
  }
}

async function getInternetArchivePlaylistUrls(jobId) {
  const cached = internetArchivePlaylistCache.get(jobId);
  if (cached && cached.expiresAt > Date.now()) return cached.urls;
  const response = await fetchWithRetry(`/internet-archive-source/${jobId}.m3u8`, { cache: "no-store", credentials: "same-origin" }, 2);
  const body = await response.text();
  const urls = body.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"))
    .map(line => new URL(line, self.location.origin).href);
  internetArchivePlaylistCache.set(jobId, { urls, expiresAt: Date.now() + 60000 });
  for (const value of urls) { const parsed = new URL(value); internetArchiveHosts.set(parsed.hostname, jobId); internetArchiveUrls.add(parsed.href); }
  return urls;
}

async function warmInternetArchivePlaylist(jobId) {
  if (!jobId || MEMORY_PROFILE.prefetchSegments < 1 || MEMORY_PROFILE.backgroundConcurrency < 1) return;
  if (internetArchivePlaylistWarmups.has(jobId)) return internetArchivePlaylistWarmups.get(jobId);
  const warmup = (async () => {
    try {
      const urls = await getInternetArchivePlaylistUrls(jobId);
      const cursor = internetArchiveJobCursors.get(jobId) ?? 0;
      const next = Array.from({ length: MEMORY_PROFILE.prefetchSegments }, (_, offset) => cursor + offset + 1).filter(index => index < urls.length);
      await Promise.allSettled(next.map(index => decodeInternetArchiveSegment(urls[index], jobId, { priority: 30 - (index - cursor), background: true })));
    } catch (error) { console.debug("[SW] Internet Archive warmup skipped:", error.message); }
    finally { internetArchivePlaylistWarmups.delete(jobId); }
  })();
  internetArchivePlaylistWarmups.set(jobId, warmup);
  return warmup;
}



/* ========= HLP1 decode (pixels -> AES-GCM decrypt) ========= */

const keyCache = new Map();
async function getKey(jobId) {
  if (!keyCache.has(jobId)) {
    keyCache.set(jobId, (async () => {
      const r = await fetch("/key/" + jobId, { cache: "no-store" });
      if (!r.ok) throw new Error("key fetch failed " + r.status);
      return crypto.subtle.importKey("raw", await r.arrayBuffer(), "AES-GCM", false, ["decrypt"]);
    })());
    keyCache.get(jobId).catch(() => keyCache.delete(jobId));
  }
  return keyCache.get(jobId);
}

function detectImageFormat(bytes) {
  const b = bytes;
  if (b.length >= 8 && b[0] === 137 && b[1] === 80 && b[2] === 78 && b[3] === 71) return "png";
  if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255) return "jpeg";
  if (b.length >= 12 && readAscii(b, 0, 4) === "RIFF" && readAscii(b, 8, 12) === "WEBP") return "webp";
  if (b.length >= 12 && readAscii(b, 4, 8) === "ftyp") return "avif/heif";
  if (b.length >= 2 && b[0] === 66 && b[1] === 77) return "bmp";
  if (b.length >= 4 && readAscii(b, 0, 4) === "II*\u0000") return "tiff";
  if (b.length >= 4 && readAscii(b, 0, 4) === "MM\u0000*") return "tiff";
  return "unknown";
}

async function facebookSegment(url) {
  const [, , jobId, fileName] = url.pathname.split('/');
  const height = Number(url.searchParams.get('height'));
  if (!Number.isInteger(height) || height < 1 || height > 16384) throw new Error('Invalid dimensions');
  const rows = 8 * Math.ceil(height / Math.ceil(height / 2048) / 8);
  const canvas = new OffscreenCanvas(2048, height);
  const ctx = canvas.getContext('2d');
  for (let y=0, part=0; y<height; y+=rows, part++) {
    const response = await fetch(url.pathname + '?part=' + part, {cache:'no-store'});
    if (!response.ok) throw new Error('Facebook photo HTTP ' + response.status);
    const strip = await createImageBitmap(await response.blob(), {colorSpaceConversion:'none',premultiplyAlpha:'none'});
    try {
      ctx.drawImage(strip,0,y,2048,Math.min(rows,height-y));
    } finally { strip.close(); }
  }
  const bytes = await decodeBitmap(canvas.transferToImageBitmap(),jobId,fileName);
  return new Response(bytes,{headers:{'Content-Type':'video/mp2t','Cache-Control':'no-store'}});
}

async function decodeSegment(buf, jobId, fileName = "") {
  // Legacy files (iTXt metadata, unencrypted)
  try { return await extractITXtAll(buf, "payload-"); } catch (_) { /* continue */ }

  const format = detectImageFormat(buf);
  console.info("[SW] image format:", format);
  const bmp = await createImageBitmap(new Blob([buf]), {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
  });
  return decodeBitmap(bmp,jobId,fileName);
}

async function decodeBitmap(bmp,jobId,fileName) {
  try {
    const attempts = [];
    attempts.push({ width: bmp.width, height: bmp.height, label: "crop-protected-original", cropProtected: true });
    attempts.push({ width: bmp.width, height: bmp.height, label: "original" });
    // Robust carriers are authored at 2048px width with 2x2 cells. Platforms
    // sometimes round the resized height; scan nearby even heights to restore
    // the original cell grid. This handles proportional resize, not arbitrary crop.
    if (bmp.width > 0) {
      const estimated = Math.max(2, Math.round((bmp.height * 2048 / bmp.width) / 2) * 2);
      for (let delta = 0; delta <= 20; delta += 2) {
        for (const sign of delta === 0 ? [1] : [-1, 1]) {
          const h = estimated + delta * sign;
          if (h >= 2 && !attempts.some(a => a.width === 2048 && a.height === h)) {
            attempts.push({ width: 2048, height: h, label: `resize-grid-${h}` });
          }
        }
      }
    }

    let lastError;
    for (const attempt of attempts) {
      try {
        const oc = new OffscreenCanvas(attempt.width, attempt.height);
        const ctx = oc.getContext("2d", { willReadFrequently: true, colorSpace: "srgb" });
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(bmp, 0, 0, attempt.width, attempt.height);
        const img = ctx.getImageData(0, 0, attempt.width, attempt.height);
        const payload = attempt.cropProtected
          ? self.HLPCodec.decodeCropProtected(img.data, img.width, img.height, 4)
          : self.HLPCodec.decode(img.data, img.width, img.height, 4);
        const mode = detectMode(img.data);
        const aad = new Uint8Array(9);
        aad.set(self.HLPCodec.MAGIC, 0);
        aad[4] = mode;
        new DataView(aad.buffer).setUint32(5, payload.length, false);
        const key = await getKey(jobId);
        const decrypted = new Uint8Array(await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: payload.subarray(0, 12), additionalData: aad },
          key,
          payload.subarray(12)
        ));

        // HVC1 envelope: chunk index + SHA-256 + original TS bytes.
        // Older project outputs without HVC1 remain supported.
        if (decrypted.length >= 40 && readAscii(decrypted, 0, 4) === "HVC1") {
          const chunkIndex = new DataView(decrypted.buffer, decrypted.byteOffset, decrypted.byteLength).getUint32(4, false);
          const expectedHash = decrypted.subarray(8, 40);
          const chunk = decrypted.subarray(40);
          const actualHash = new Uint8Array(await crypto.subtle.digest("SHA-256", chunk));
          if (!eq8(expectedHash, actualHash)) throw new Error("Payload SHA-256 mismatch");
          const match = /-seg_(\d{5})\.png$/i.exec(fileName);
          if (match && Number(match[1]) !== chunkIndex) throw new Error("Video chunk index mismatch");
          console.info("[SW] verified chunk", chunkIndex, "via", attempt.label);
          return chunk;
        }
        return decrypted;
      } catch (e) { lastError = e; }
    }
    throw lastError || new Error("Unable to decode image payload");
  } finally {
    bmp.close();
  }
}

function detectMode(rgba) {
  // lossless images carry the raw header in the first pixels (mode byte = 0)
  const M = self.HLPCodec.MAGIC;
  const h = [rgba[0], rgba[1], rgba[2], rgba[4], rgba[5], rgba[6], rgba[8], rgba[9], rgba[10]];
  return h[0] === M[0] && h[1] === M[1] && h[2] === M[2] && h[3] === M[3] && h[4] === 0 ? 0 : 1;
}

/* ========= Helpers ========= */

// Inflate zlib/deflate
async function inflateZlib(u8) {
  try {
    return await inflateWith(u8, "deflate");
  } catch (e1) {
    console.warn("[SW] deflate failed → try deflate-raw", e1);
    return await inflateWith(u8, "deflate-raw");
  }
}

async function inflateWith(u8, algo) {
  const ds = new DecompressionStream(algo);
  const blob = new Blob([u8]);

  const out = await new Response(
      blob.stream().pipeThrough(ds)
  ).arrayBuffer();

  return new Uint8Array(out);
}

// Utils
function eq8(a, b) {
  if (a.length !== b.length) return false;

  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }

  return true;
}

function readAscii(u8, start, end) {
  return new TextDecoder("latin1").decode(
      u8.subarray(start, end)
  );
}

function findZero(u8, from, end) {
  for (let i = from; i < end; i++) {
    if (u8[i] === 0) return i;
  }

  return -1;
}

function atobToU8(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);

  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }

  return out;
}

async function extractITXtAll(pngU8, prefix = "payload-") {
  const PNG_SIG = new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10
  ]);

  if (
      pngU8.length < 8 ||
      !eq8(pngU8.subarray(0, 8), PNG_SIG)
  ) {
    throw new Error("PNG signature invalid");
  }

  const dv = new DataView(
      pngU8.buffer,
      pngU8.byteOffset,
      pngU8.byteLength
  );

  let off = 8;
  const parts = [];

  while (off + 12 <= pngU8.length) {
    const len = dv.getUint32(off, false);
    const type = readAscii(pngU8, off + 4, off + 8);

    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    const crcEnd = dataEnd + 4;

    if (crcEnd > pngU8.length) break;

    if (type === "iTXt") {
      let p = dataStart;
      const end = dataEnd;

      const kwEnd = findZero(pngU8, p, end);

      if (kwEnd === -1) {
        off = crcEnd;
        continue;
      }

      const keyword = readAscii(pngU8, p, kwEnd);
      p = kwEnd + 1;

      const compFlag = pngU8[p++];
      const compMethod = pngU8[p++];

      const langEnd = findZero(pngU8, p, end);

      if (langEnd === -1) {
        off = crcEnd;
        continue;
      }

      p = langEnd + 1;

      const transEnd = findZero(pngU8, p, end);

      if (transEnd === -1) {
        off = crcEnd;
        continue;
      }

      p = transEnd + 1;

      const textData = pngU8.subarray(p, end);

      if (keyword.startsWith(prefix)) {
        const idx = parseInt(
            keyword.slice(prefix.length),
            10
        );

        let utf8Bytes;

        if (compFlag === 1) {
          if (compMethod !== 0) {
            throw new Error("Unsupported iTXt compression method");
          }

          utf8Bytes = await inflateZlib(textData);
        } else {
          utf8Bytes = textData;
        }

        parts.push({ idx, utf8Bytes });
      }
    }

    off = crcEnd;
  }

  if (parts.length === 0) {
    throw new Error(
        `Not found iTXt with prefix "${prefix}"`
    );
  }

  parts.sort((a, b) => a.idx - b.idx);

  const decoder = new TextDecoder("utf-8");

  const b64 = parts
      .map((p) => decoder.decode(p.utf8Bytes))
      .join("");

  const b64Clean = b64.replace(/\s+/g, "");

  return atobToU8(b64Clean);
}
