const { checkSource } = require('../utils/hlsValidator.utils');
const getSourceMapping = require('../../config/sourceMapping');
const LiveScrapeSource = require('./LiveScrapeSource');
const { allowedTypes, resolveScrapedType } = require('../utils/sourceType.utils');

async function ChooseBestServer(sources, FSV = [], video, check, scrape = LiveScrapeSource) {
    console.log('Total DB Sources Found:', sources.length);

    const excluded = new Set(FSV);
    const candidates = sources.filter(s => s && Number.isSafeInteger(s.id) && s.id > 0 &&
        Number.isFinite(s.priority) && !excluded.has(s.id))
        .sort((a, b) => a.priority - b.priority || a.id - b.id);

    if (!candidates.length) return null;

    // Reuse the current process-local mapping cache. Keep a stable snapshot
    // throughout this resolution, including fallback and chunk checks.
    if (!check) {
        const mapping = await getSourceMapping();
        check = (src, type) => checkSource(src, type, { mapping });
    }

    // Direct sources always get the first chance.
    for (const server of candidates.filter(s => s.isScrapable === false)) {
        const allowed = allowedTypes(server.type);
        if (allowed.length === 1 && typeof server.src === 'string' && await check(server.src, allowed[0])) {
            return { ...server, type: allowed[0] };
        }
    }

    // Try configured scraper servers in database priority order.
    for (const server of candidates.filter(s => s.isScrapable === true)) {
        if (server.IdentityKey == null || server.IdentityKey === '') continue;
        try {
            const allowed = allowedTypes(server.type);
            if (!allowed.length) continue;
            const result = await scrape(server, video);
            for (const item of Array.isArray(result) ? result : [result]) {
                const candidate = resolveScrapedType(item, allowed);
                if (candidate && await check(candidate.src, candidate.type)) return { ...server, ...candidate };
            }
        } catch (error) {
            console.warn('Scraper failed for server', server.id);
        }
    }
    return null;
}
module.exports = ChooseBestServer;
