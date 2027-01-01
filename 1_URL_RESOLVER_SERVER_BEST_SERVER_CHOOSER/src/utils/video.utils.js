function parseVideoId(videoId) {
    videoId = videoId.toUpperCase();
    if (/^MV-\d+$/.test(videoId)) return { videoId, type: 'movie', baseId: videoId, episode: null };
    const series = videoId.match(/^(SE-\d+)E(?:P)?(\d+)$/);
    if (series && Number.isSafeInteger(Number(series[2])) && Number(series[2]) > 0) {
        return { videoId, type: 'series', baseId: series[1], episode: Number(series[2]) };
    }
    const error = new Error('Invalid video ID');
    error.status = 400;
    throw error;
}
module.exports = { parseVideoId };
