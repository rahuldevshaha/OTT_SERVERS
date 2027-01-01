const { getSourceMapping } = require("../../config/sourceMapping");
const { fetchMapped } = require("../../stream/services/http.service");
const { resolveMaskedPath } = require("./url.service");
const { originHeaders } = require("../config/mapping");
const { rewriteHls, rewriteDash } = require("./manifest.service");

/**
 * Logic of the old URL Masker "API 2", returned as data instead of written to `res`.
 * Result is either { status, json } or { status: 200, contentType, body }.
 */
async function fetchAndMaskManifest(parts, search, clientUserAgent) {
  try {
    const mappings = await getSourceMapping();
    const { targetUrl, mapping, action } = resolveMaskedPath(parts, search, mappings);

    const signal = AbortSignal.timeout(Number(process.env.REQUEST_TIMEOUT_MS || 30000));
    const upstream = await fetchMapped(targetUrl, mapping, mappings,
      record => originHeaders(record, clientUserAgent), signal);
    if (!upstream.ok) {
      await upstream.body?.cancel();
      console.error(`[${action}] origin returned HTTP ${upstream.status}`);
      return { status: upstream.status, json: { success: false, message: `Origin returned HTTP ${upstream.status}` } };
    }
    const body = await upstream.text();
    const finalUrl = upstream.url || targetUrl;
    const pathname = new URL(finalUrl).pathname.toLowerCase();
    const type = upstream.headers.get("content-type") || "";
    let rewritten, contentType;

    // A playlist can use any filename suffix; require the actual HLS marker.
    const isHls = /^#EXTM3U(?:[ \t]*\r?\n|[ \t]*$)/.test(body.trimStart());
    if (action !== "mpd" && isHls) {
      rewritten = rewriteHls(body, finalUrl, action, mappings);
      contentType = "application/vnd.apple.mpegurl";
    } else if (pathname.endsWith(".mpd") || type.includes("dash+xml") || body.trimStart().startsWith("<MPD") || body.trimStart().startsWith("<?xml")) {
      rewritten = rewriteDash(body, finalUrl, mappings);
      contentType = "application/dash+xml";
    } else {
      return { status: 415, json: { success: false, message: "URL did not return an HLS or DASH manifest" } };
    }
    return { status: 200, contentType, body: rewritten };
  } catch (e) {
    if (e.url) console.error(`[masker] HINT: no mapping for ${new URL(e.url).origin} (found in a playlist) - add it to the Source Mapping API`);
    console.error("[masker] fetch failed:", e.message, e.cause ? `| cause: ${e.cause.code || e.cause.message}` : "");
    return { status: e.status || 502, json: { success: false, message: e.message } };
  }
}

module.exports = { fetchAndMaskManifest };
