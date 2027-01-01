const { getSourceMapping } = require("../../config/sourceMapping");
const { publicBaseUrl } = require("../../config/settings");
const {
  resolveVideoSource
} = require("../services/video-source.service");

const {
  createMask,
  sourceToMask
} = require("../../masker/services/mask.service");

async function resolveVideo(req, res) {
  try {
    const { videoId } = req.params;
    const { FSV = [] } = req.body || {};

    // Validate FSV
    if (!Array.isArray(FSV) ||
        !FSV.every(id => Number.isSafeInteger(id) && id > 0)) {
      return res.status(400).json({
        success: false,
        message: "Invalid FSV"
      });
    }

    // Call Resolver API
    const video = await resolveVideoSource(videoId, FSV);

    if (!video) {
      return res.status(404).json({
        success: false,
        message: "No available video source"
      });
    }

    const mappings = await getSourceMapping();
    // Mask video source
    let data;

    try {
      data = createMask(sourceToMask({
        originalUrl: video.originalUrl,
        srcType: video.srcType,
        mappings
      }));

    } catch (error) {
      return res.status(400).json({
        success: false,
        message: error.message
      });
    }

    const publicBase = publicBaseUrl();

    const masked = new URL(data.maskedUrl);

    let playerUrl;

    if (data.srcType === "dFile") {
      const playPath = masked.pathname.startsWith("/play/")
          ? masked.pathname
          : `/play${masked.pathname}`;

      playerUrl = `${publicBase}${playPath}${masked.search}`;

    } else {
      playerUrl = `${publicBase}/api/manifest${masked.pathname}${masked.search}`;
    }

    return res.json({
      success: true,
      videoId,
      sourceId: video.sourceId,
      srcType: data.srcType,
      url: playerUrl
    });

  } catch (error) {
    return res.status(502).json({
      success: false,
      message: error.message || "Video resolver failed"
    });
  }
}

module.exports = { resolveVideo };