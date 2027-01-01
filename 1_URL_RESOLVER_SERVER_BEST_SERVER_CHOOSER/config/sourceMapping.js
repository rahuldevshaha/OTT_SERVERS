const axios = require('axios');
const { normalizeSourceMapping } = require('../src/utils/headers.utils');

function mappingError(message, status = 502) {
    const error = new Error(message);
    error.status = status;
    return error;
}

// A raw object of iDen entries is the default API contract. Also accept
// common data/sourceMapping envelope shapes without changing header fields.
function unwrapMapping(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Expected a source mapping object');
    }
    if (payload.success === false) throw new Error('Source mapping API reported failure');
    if (Object.hasOwn(payload, 'data') && typeof payload.data?.baseUrl !== 'string') {
        payload = payload.data;
    }
    if (payload && Object.hasOwn(payload, 'sourceMapping') &&
        typeof payload.sourceMapping?.baseUrl !== 'string') {
        payload = payload.sourceMapping;
    }
    return payload;
}

async function fetchSourceMapping() {
    const endpoint = process.env.SOURCE_MAPPING_API_URL?.trim();
    if (!endpoint) throw mappingError('SOURCE_MAPPING_API_URL is not configured');

    try {
        const url = new URL(endpoint);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
            throw new Error('Invalid source mapping API URL');
        }
        const timeout = Number(process.env.SOURCE_MAPPING_API_TIMEOUT || 10000);
        if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 300000) {
            throw new Error('Invalid source mapping API timeout');
        }
        const response = await axios.get(url.href, {
            timeout,
            signal: AbortSignal.timeout(timeout),
            maxContentLength: 2 * 1024 * 1024,
            maxRedirects: 0,
            responseType: 'json',
            transitional: { silentJSONParsing: false },
            headers: {
                Accept: 'application/json',
                'Cache-Control': 'no-store, no-cache'
            }
        });
        // console.log(response.data)
        return normalizeSourceMapping(unwrapMapping(response.data));
    } catch {
        // Do not expose endpoint URLs or mapping header secrets in logs.
        throw mappingError('Source Mapping API request failed or returned invalid data');
    }
}

// One in-memory cache per resolver process. Each resolution gets a stable
// snapshot; the cache is replaced atomically rather than mutated.
let cached = null;
let expiresAt = 0;
let inFlight = null;
let latestAttempt = null;
let generation = 0;
let automaticEnabled = false;
let timer = null;

function refreshInterval() {
    const raw = process.env.SOURCE_MAPPING_REFRESH_MS;
    const ms = Number(raw == null || raw.trim() === '' ? 300000 : raw);
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2147483647) {
        throw mappingError('SOURCE_MAPPING_REFRESH_MS must be a non-negative integer in milliseconds');
    }
    return ms;
}

function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
}

function logAutomaticFailure(error) {
    // Only a safe application error message; never print mapping credentials.
    console.warn('Automatic source mapping refresh failed:', error.message);
}

function scheduleNext(interval) {
    clearTimer();
    if (!automaticEnabled || interval === 0) return;
    timer = setTimeout(() => {
        timer = null;
        refreshSourceMapping().catch(logAutomaticFailure);
    }, interval);
    timer.unref();
}

// A forced refresh always starts a NEW request, even when an earlier refresh
// is in-flight. The generation check stops an older response from overwriting
// the newer cache. Superseded callers await the latest attempt.
async function refreshSourceMapping() {
    const interval = refreshInterval();
    clearTimer();
    const current = ++generation;
    cached = null;
    expiresAt = 0;

    const attempt = fetchSourceMapping().then(
        mapping => {
            if (current !== generation) return latestAttempt;
            cached = mapping;
            expiresAt = interval === 0 ? Infinity : Date.now() + interval;
            return mapping;
        },
        error => {
            if (current !== generation) return latestAttempt;
            // Fail closed: do not keep potentially revoked headers after a
            // refresh failure. A subsequent request can retry.
            cached = null;
            expiresAt = 0;
            throw error;
        }
    ).finally(() => {
        if (current === generation) {
            inFlight = null;
            scheduleNext(interval);
        }
    });

    latestAttempt = attempt;
    inFlight = attempt;
    return attempt;
}

async function getSourceMapping() {
    if (inFlight) return inFlight;
    if (cached !== null && Date.now() < expiresAt) return cached;
    return refreshSourceMapping();
}

function startAutomaticRefresh() {
    if (automaticEnabled) return;
    automaticEnabled = true;
    try {
        const interval = refreshInterval();
        // Zero: no polling and no time-based expiry. Load lazily on demand
        // (or when the authenticated refresh notification arrives).
        if (interval === 0 || inFlight) return;
        if (cached !== null && Date.now() < expiresAt && Number.isFinite(expiresAt)) {
            scheduleNext(Math.max(1, expiresAt - Date.now()));
        } else {
            refreshSourceMapping().catch(logAutomaticFailure);
        }
    } catch (error) {
        logAutomaticFailure(error);
    }
}

function stopAutomaticRefresh() {
    automaticEnabled = false;
    clearTimer();
}

module.exports = getSourceMapping;
module.exports.refreshSourceMapping = refreshSourceMapping;
module.exports.startAutomaticRefresh = startAutomaticRefresh;
module.exports.stopAutomaticRefresh = stopAutomaticRefresh;
