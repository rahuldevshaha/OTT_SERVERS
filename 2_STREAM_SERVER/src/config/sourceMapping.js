const { validateHeaderName, validateHeaderValue } = require("node:http");

const BLOCKED = new Set([
  "host", "connection", "content-length", "transfer-encoding", "upgrade",
  "proxy-authorization", "proxy-authenticate", "keep-alive", "te", "trailer", "expect"
]);

function normalize(payload) {
  if (payload?.success === false) throw new Error("Mapping API reported failure");
  if (payload && Object.hasOwn(payload, "data") && typeof payload.data?.baseUrl !== "string") payload = payload.data;
  if (payload && Object.hasOwn(payload, "sourceMapping") && typeof payload.sourceMapping?.baseUrl !== "string") payload = payload.sourceMapping;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid mapping");
  const map = Object.create(null);
  for (const [id, entry] of Object.entries(payload)) {
    if (!/^[A-Za-z0-9_-]+$/.test(id) || !entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.baseUrl !== "string") throw new Error("Invalid mapping entry");
    const url = new URL(entry.baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Invalid mapping baseUrl");
    const record = Object.create(null);
    record.baseUrl = url.toString();
    for (const [field, value] of Object.entries(entry)) {
      if (field === "baseUrl" || value == null || (typeof value === "string" && !value.trim())) continue;
      if (BLOCKED.has(field.toLowerCase())) continue;
      if (!["string", "number", "boolean"].includes(typeof value)) throw new Error("Invalid mapping header");
      validateHeaderName(field);
      validateHeaderValue(field, String(value));
      record[field] = String(value);
    }
    map[id] = Object.freeze(record);
  }
  return Object.freeze(map);
}

function refreshInterval() {
  const value = Number(process.env.SOURCE_MAPPING_REFRESH_MS ?? 300000);
  if (!Number.isSafeInteger(value) || value < 0 || value > 2147483647) throw new Error("Invalid SOURCE_MAPPING_REFRESH_MS");
  return value;
}

async function fetchMapping() {
  try {
    const endpoint = new URL(process.env.SOURCE_MAPPING_API_URL);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error("Invalid API URL");
    const response = await fetch(endpoint, {
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(Number(process.env.SOURCE_MAPPING_API_TIMEOUT || 10000)),
      redirect: "error"
    });
    if (!response.ok) throw new Error("Mapping API error");
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) throw new Error("Mapping too large");
      chunks.push(chunk);
    }
    return normalize(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    const error = new Error("Source Mapping API request failed or returned invalid data");
    error.status = 502;
    throw error;
  }
}

let cached = null;
let expiresAt = 0;
let inFlight = null;
let latestAttempt = null;
let timer = null;
let generation = 0;
let active = false;

function schedule() {
  clearTimeout(timer);
  timer = null;
  const interval = refreshInterval();
  if (active && interval > 0) {
    timer = setTimeout(() => refreshSourceMapping().catch(() => console.warn("Source mapping refresh failed")), interval);
    timer.unref();
  }
}

function refreshSourceMapping() {
  const interval = refreshInterval();
  clearTimeout(timer);
  const current = ++generation;
  cached = null;
  expiresAt = 0;
  const request = fetchMapping().then(mapping => {
    if (current !== generation) return latestAttempt;
    cached = mapping;
    expiresAt = interval === 0 ? Infinity : Date.now() + interval;
    return mapping;
  }, error => {
    if (current !== generation) return latestAttempt;
    throw error;
  }).finally(() => {
    if (current === generation) {
      inFlight = null;
      schedule();
    }
  });
  latestAttempt = request;
  inFlight = request;
  return request;
}

function getSourceMapping() {
  if (inFlight) return inFlight;
  if (cached && Date.now() < expiresAt) return Promise.resolve(cached);
  return refreshSourceMapping();
}

function startAutomaticRefresh() {
  active = true;
  if (refreshInterval() > 0) {
    if (cached) schedule();
    else getSourceMapping().catch(() => console.warn("Initial source mapping fetch failed"));
  }
}
function stopAutomaticRefresh() {
  active = false;
  clearTimeout(timer);
}

module.exports = { getSourceMapping, refreshSourceMapping, startAutomaticRefresh, stopAutomaticRefresh };
