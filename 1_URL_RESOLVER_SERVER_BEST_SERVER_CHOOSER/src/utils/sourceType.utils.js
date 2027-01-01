const types = new Map(['hls', 'dFile', 'embed', 'dash'].map(t => [t.toLowerCase(), t]));
function normalizeType(value) {
    return typeof value === 'string' ? types.get(value.trim().toLowerCase()) : undefined;
}
function allowedTypes(value) {
    return (Array.isArray(value) ? value : String(value ?? '').split('/')).map(normalizeType).filter(Boolean);
}
function inferType(src) {
    try {
        const path = new URL(src).pathname.toLowerCase();
        if (path.endsWith('.m3u8')) return 'hls';
        if (path.endsWith('.mpd')) return 'dash';
        if (/\.(mp4|webm|ogv|mov|m4v)$/.test(path)) return 'dFile';
    } catch {}
    return undefined;
}
function resolveScrapedType(candidate, allowed) {
    const src = typeof candidate === 'string' ? candidate : candidate?.src;
    if (typeof src !== 'string' || !src) return null;
    const declared = normalizeType(candidate?.type);
    const inferred = inferType(src);
    if (candidate?.type != null && !declared) return null;
    if (declared && inferred && declared !== inferred) return null;
    const type = inferred || declared;
    return type && allowed.includes(type) ? { src, type } : null;
}
module.exports = { allowedTypes, resolveScrapedType };
