const getSourceFromDB = require('../services/GetVideoFromOwnDB');
const ChooseBestServer = require('../services/ChooseBestServer');
const { parseVideoId } = require('../utils/video.utils');

async function getVideo(req, res, next) {
    try {
        const video = parseVideoId(req.params.videoId);
        const { FSV = [] } = req.body || {};

        if (!Array.isArray(FSV) || !FSV.every(id => Number.isSafeInteger(id) && id > 0)) {
            return res.status(400).json({ success: false, message: 'FSV must be an array of positive integer IDs' });
        }

        const sources = await getSourceFromDB(req.params.videoId);
        const bestSource = await ChooseBestServer(sources, FSV, video);
        if (!bestSource) {
            return res.status(404).json({ success: false, message: 'No available video source' });
        }

        let result= { sourceId: bestSource.id, src: bestSource.src, type: bestSource.type }
        return res.json({ success: true, data: result });
    } catch (error) {
        next(error);
    }
}
module.exports = { getVideo };
