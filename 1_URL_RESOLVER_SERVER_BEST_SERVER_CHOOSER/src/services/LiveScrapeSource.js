// Register authorized scraper implementations here by stable DB server ID.
// Each handler accepts IdentityKey and parsed video context and returns a URL, { src, type }, an array of candidates, or null.
const scrapers = new Map();

async function LiveScrapeSource(server, video) {
    const scraper = scrapers.get(server.id);
    if (!scraper) return null;
    return scraper(server.IdentityKey, video);
}

LiveScrapeSource.register = (serverId, handler) => scrapers.set(serverId, handler);
module.exports = LiveScrapeSource;
