const axios = require('axios');
const { getHeaders } = require('./headers.utils');
const getSourceMapping = require('../../config/sourceMapping');

function positiveInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

function httpUrl(value, base) {
    if (typeof value !== 'string' || !value.trim() || /\{\$[^}]+\}/.test(value)) {
        throw new Error('Invalid or unresolved media URI');
    }
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('Unsupported media URL');
    }
    url.hash = '';
    return url.href;
}

// One validation run owns its deadline and request budget. Redirect requests
// rematch headers instead of forwarding cookies/keys to a different origin.
function createRequester(mapping) {
    const timeout = positiveInt(process.env.SOURCE_TIMEOUT, 5000, 300000);
    const signal = AbortSignal.timeout(positiveInt(process.env.HLS_VALIDATION_TIMEOUT, 120000, 3600000));
    const maxRequests = positiveInt(process.env.HLS_MAX_REQUESTS, 20000);
    let count = 0;

    return async function request(url, range, allowPartial = false) {
        let current = httpUrl(url);
        for (let redirects = 0; redirects <= 3; redirects++) {
            if (signal.aborted || ++count > maxRequests) {
                throw new Error('Source validation budget exceeded');
            }
            const headers = getHeaders(current, mapping);
            if (range) {
                // A byte-range playlist must validate the actual referenced range.
                for (const key of Object.keys(headers)) {
                    if (key.toLowerCase() === 'range') delete headers[key];
                }
                headers.Range = 'bytes=' + range.start + '-' + range.end;
            }
            const response = await axios.get(current, {
                headers,
                timeout,
                signal,
                responseType: 'stream',
                maxRedirects: 0,
                validateStatus: () => true
            });
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                response.data.destroy();
                if (!response.headers.location || redirects === 3) {
                    throw new Error('Invalid media redirect');
                }
                current = httpUrl(response.headers.location, current);
                continue;
            }

            if (range) {
                const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(
                    response.headers['content-range'] || '');
                if (response.status !== 206 || !match ||
                    Number(match[1]) !== range.start || Number(match[2]) !== range.end) {
                    response.data.destroy();
                    throw new Error('Invalid media byte-range response');
                }
            } else if (response.status === 206 && allowPartial) {
                // Direct files can legitimately be served as partial content.
                // Accept only a well-formed, non-empty byte range.
                const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(
                    response.headers['content-range'] || '');
                const start = match ? Number(match[1]) : NaN;
                const end = match ? Number(match[2]) : NaN;
                const total = match && match[3] !== '*' ? Number(match[3]) : null;
                if (!match || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
                    start < 0 || end < start ||
                    (total !== null && (!Number.isSafeInteger(total) || total <= end))) {
                    response.data.destroy();
                    throw new Error('Invalid direct file Content-Range');
                }
            } else if (response.status !== 200) {
                response.data.destroy();
                throw new Error('Media HTTP ' + response.status);
            }
            return { response, url: current };
        }
        throw new Error('Too many media redirects');
    };
}

async function readPlaylist(request, url) {
    const { response, url: finalUrl } = await request(url);
    const maxBytes = positiveInt(process.env.HLS_MAX_PLAYLIST_BYTES, 8 * 1024 * 1024);
    const chunks = [];
    let size = 0;
    try {
        for await (const chunk of response.data) {
            size += chunk.length;
            if (size > maxBytes) throw new Error('Playlist size limit exceeded');
            chunks.push(chunk);
        }
        return { text: Buffer.concat(chunks).toString('utf8'), url: finalUrl };
    } finally {
        response.data.destroy();
    }
}

function attributes(line) {
    const value = line.slice(line.indexOf(':') + 1);
    const result = Object.create(null);
    // Quoted attribute values may contain commas (e.g. CODECS or URI).
    const pattern = /(?:^|,)\s*([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
    let match;
    while ((match = pattern.exec(value))) {
        result[match[1]] = match[3] === undefined ? match[2].trim() : match[3];
    }
    return result;
}

function parsePlaylist(text, base) {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (lines.shift() !== '#EXTM3U') throw new Error('Not a valid M3U8 playlist');

    const playlists = [];
    const resources = [];
    let expectVariant = false;
    let expectSegment = false;
    let pendingRange = null;
    let lastRange = null;
    let lastMapRange = null;
    let lastPartRange = null;
    let segments = 0;

    function addPlaylist(uri) {
        playlists.push(httpUrl(uri, base));
    }

    function addResource(uri, rangeSpec, kind = 'segment') {
        const url = httpUrl(uri, base);
        let range = null;
        const previous = kind === 'map' ? lastMapRange : kind === 'part' ? lastPartRange : lastRange;
        if (rangeSpec != null) {
            const match = /^(\d+)(?:@(\d+))?$/.exec(rangeSpec);
            if (!match) throw new Error('Invalid byte range');
            const length = Number(match[1]);
            const start = match[2] !== undefined ? Number(match[2]) :
                previous && previous.url === url ? previous.end + 1 : NaN;
            const end = start + length - 1;
            if (!Number.isSafeInteger(length) || length < 1 ||
                !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end)) {
                throw new Error('Invalid byte-range offset');
            }
            range = { start, end };
        }
        const nextPrevious = range ? { url, ...range } : null;
        if (kind === 'map') lastMapRange = nextPrevious;
        else if (kind === 'part') lastPartRange = nextPrevious;
        else if (kind === 'segment') lastRange = nextPrevious;
        resources.push({ url, range });
    }

    for (const line of lines) {
        if (!line.startsWith('#')) {
            if (expectVariant) {
                addPlaylist(line);
                expectVariant = false;
            } else if (expectSegment) {
                addResource(line, pendingRange);
                pendingRange = null;
                expectSegment = false;
                segments++;
            } else {
                throw new Error('Unexpected M3U8 URI');
            }
        } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
            if (expectVariant || expectSegment) throw new Error('Missing playlist URI');
            expectVariant = true;
        } else if (line.startsWith('#EXTINF:')) {
            if (expectVariant || expectSegment) throw new Error('Missing segment URI');
            expectSegment = true;
        } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
            pendingRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
        } else if (line.startsWith('#EXT-X-MEDIA:')) {
            const a = attributes(line);
            if (a.URI) addPlaylist(a.URI); // alternate audio, video, subtitles
        } else if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF:') ||
            line.startsWith('#EXT-X-IMAGE-STREAM-INF:')) {
            addPlaylist(attributes(line).URI);
        } else if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
            const a = attributes(line);
            if (a.METHOD !== 'NONE') addResource(a.URI, null, 'key');
        } else if (line.startsWith('#EXT-X-MAP:')) {
            const a = attributes(line);
            addResource(a.URI, a.BYTERANGE, 'map');
        } else if (line.startsWith('#EXT-X-PART:')) {
            const a = attributes(line);
            addResource(a.URI, a.BYTERANGE, 'part');
            segments++;
        } else if (line.startsWith('#EXT-X-GAP') || line.startsWith('#EXT-X-SKIP:') ||
            line.startsWith('#EXT-X-CONTENT-STEERING:')) {
            // A gap or delta/steering playlist cannot establish full coverage.
            throw new Error('Incomplete or unsupported HLS playlist');
        }
        // PRELOAD-HINT refers to unpublished future data, not a current segment.
    }

    if (expectVariant || expectSegment || pendingRange !== null ||
        (!playlists.length && !segments) || (playlists.length && segments)) {
        throw new Error('Incomplete or mixed HLS playlist');
    }
    return { playlists, resources };
}

// Missing flags preserve the previous full-validation behavior.
function enabled(name) {
    const value = process.env[name]?.trim().toLowerCase();
    if (value == null || value === '') return true;
    if (value === 'true') return true;
    if (value === 'false') return false;
    throw new Error(name + ' must be TRUE or FALSE');
}

async function validateHls(src, request, qualityCheck, chunkCheck) {
    const seen = new Set();
    const visiting = new Set();
    const assets = new Map();

    async function walk(url, depth = 0) {
        if (depth > 12 || visiting.has(url)) throw new Error('HLS playlist cycle or nesting limit');
        if (seen.has(url)) return;
        visiting.add(url);
        try {
            const playlist = await readPlaylist(request, url);
            const parsed = parsePlaylist(playlist.text, playlist.url);
            if (chunkCheck) {
                for (const asset of parsed.resources) {
                    const key = asset.url + (asset.range ? '\n' + asset.range.start + '-' + asset.range.end : '');
                    assets.set(key, asset);
                }
            }
            // Chunk discovery needs variant playlists even if QUALITYCHECK is disabled.
            if (qualityCheck || chunkCheck) {
                for (const child of parsed.playlists) await walk(child, depth + 1);
            }
            seen.add(url);
        } finally {
            visiting.delete(url);
        }
    }

    // Always validate the initial HLS playlist. If chunk checks are disabled,
    // do not make requests to media segments, keys or initialization resources.
    await walk(httpUrl(src));
    if (!chunkCheck) return;
    if (!assets.size) throw new Error('No HLS media resources');

    // Check every distinct URI/range; do not sample. Bounded parallel requests
    // avoid creating thousands of simultaneous sockets for long movies.
    const queue = [...assets.values()];
    const concurrency = positiveInt(process.env.HLS_CHECK_CONCURRENCY, 8, 32);
    let next = 0;
    let failure;
    async function worker() {
        while (!failure && next < queue.length) {
            const asset = queue[next++];
            try {
                const { response } = await request(asset.url, asset.range);
                response.data.destroy();
            } catch (err) {
                failure ||= err;
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
    if (failure) throw failure;
}

async function checkSource(src, type, options = {}) {
    try {
        const request = createRequester(options.mapping ?? await getSourceMapping());
        if (type === 'hls') {
            await validateHls(src, request, enabled('QUALITYCHECK'), enabled('CHUNKCHECK'));
        } else {
            const { response } = await request(src, undefined, type === 'dFile');
            response.data.destroy();
        }
        console.log('Source validation successful:', type);
        return true;
    } catch (error) {
        if (process.env.SOURCE_DEBUG === 'true') {
            console.warn('Source validation failed:', error.code || error.message);
        }
        return false;
    }
}

module.exports = { checkSource, parsePlaylist };
