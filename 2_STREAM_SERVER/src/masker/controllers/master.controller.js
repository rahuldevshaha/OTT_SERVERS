const { getSourceMapping } = require("../../config/sourceMapping");
const { createMask, sourceToMask } = require("../services/mask.service");

// POST /api/fetch/uri/mask  (URL Masker API 1)
async function maskMaster(req, res) {
  try {
    const result = createMask(sourceToMask({ ...(req.body || {}), mappings: await getSourceMapping() }));
    return res.json({ success: true, ...result });
  } catch (e) {
    return res.status(e.status || 400).json({ success: false, message: e.message });
  }
}
module.exports = { maskMaster };
