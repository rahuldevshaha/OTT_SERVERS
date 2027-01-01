const axios = require('axios');

async function getSourceFromDB(videoId) {
    videoId = videoId.toUpperCase();

    let baseId = videoId;
    let episode = null;

    const series = videoId.match(/^(SE-\d+)EP(\d+)$/);

    if (series) {
        baseId = series[1];
        episode = Number(series[2]);
    } else if (!/^MV-\d+$/.test(videoId)) {
        const error = new Error('Invalid video ID');
        error.status = 400;
        throw error;
    }

    let url = `${process.env.BACKEND_URL.replace(/\/$/, '')}/${baseId}`;

    if (episode !== null) {
        url += `?ep=${episode}`;
    }

    try {
        const response = await axios.get(url, {
            timeout: Number(process.env.BACKEND_TIMEOUT || 10000)
        });

        const sources = response.data?.sources;

        return Array.isArray(sources) ? sources.map(s => ({
            ...s,
            id: s.sourceId ?? s.id,
            priority: s.Priority ?? s.priority,
            src: s.masterUrl || s.embedUrl || s.src,
            type: s.serverType ?? s.type
        })) : [];

    } catch (error) {
        if (error.response?.status === 404) return [];

        const err = new Error('Main backend request failed');
        err.status = 502;
        throw err;
    }
}

module.exports = getSourceFromDB;