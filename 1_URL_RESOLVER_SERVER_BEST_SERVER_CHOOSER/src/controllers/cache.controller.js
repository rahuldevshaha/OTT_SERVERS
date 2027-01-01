const { timingSafeEqual } = require('node:crypto');
const { refreshSourceMapping } = require('../../config/sourceMapping');

function tokenMatches(actual, expected) {
    if (typeof actual !== 'string') return false;
    const a = Buffer.from(actual);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}

async function refreshCache(req, res, next) {
    const expected = process.env.CACHE_REFRESH_TOKEN?.trim();
    if (!expected) {
        return res.status(503).json({
            success: false, message: 'Cache refresh notification is not configured'
        });
    }
    const auth = req.get('Authorization') || '';
    const match = /^Bearer (.+)$/i.exec(auth);
    if (!match || !tokenMatches(match[1], expected)) {
        return res.status(401).json({
            success: false, message: 'Unauthorized cache refresh'
        });
    }
    try {
        const mapping = await refreshSourceMapping();
        return res.json({
            success: true,
            message: 'Source mapping cache refreshed',
            entries: mapping.length,
            refreshedAt: new Date().toISOString()
        });
    } catch (error) {
        next(error);
    }
}

module.exports = { refreshCache };
