const { makeMaskedUrl, segmentUrl } = require("./url.service");

const SRC_ACTIONS = {
  hls: { action: "master", type: "manifest" },
  dash: { action: "mpd", type: "manifest" },
  dFile: { action: "dFile", type: "direct-resource" }
};

// Use dynamic video source
function sourceToMask(requested) {
  return requested;
}

function createMask({ originalUrl, srcType, mappings }) {
  if (typeof originalUrl !== "string" || !originalUrl.trim()) {
    throw new Error("originalUrl is required");
  }

  if (typeof srcType !== "string" || !SRC_ACTIONS[srcType]) {
    throw new Error("srcType must be hls, dash, or dFile");
  }

  const url = originalUrl.trim();
  const { action, type } = SRC_ACTIONS[srcType];

  const maskedUrl = srcType === "dFile"
      ? segmentUrl(url, action, mappings)
      : makeMaskedUrl(url, action, mappings);

  const identifier =
      maskedUrl.match(/\/([^/?]+)\/(?:master|mpd|dFile)(?:[?#]|$)/)?.[1] ||
      maskedUrl.match(/\/([^/?]+)\/dFile(?:[?#]|$)/)?.[1] ||
      null;

  return {
    maskedUrl,
    identifier,
    srcType,
    type
  };
}

module.exports = { createMask, sourceToMask };