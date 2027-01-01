const { DOMParser, XMLSerializer } = require("@xmldom/xmldom");
const { makeMaskedUrl, segmentUrl, isManifest } = require("./url.service");

// Signed CDNs (e=expiry, s=signature, ...) put the token on the playlist URL only;
// relative segment/variant URIs carry no query, so inherit it from the parent
// URL (same origin only, and never override a query the URI already has).
function inheritQuery(absolute, parentUrl) {
  const u = new URL(absolute);
  const parent = new URL(parentUrl);
  if (!u.search && parent.search && u.origin === parent.origin) u.search = parent.search;
  return u.toString();
}

// A URI's role in an HLS manifest is defined by its tag, not by its filename.
// In particular, variants/renditions may be .txt, .jpg, .woff2, or extensionless.
const HLS_PLAYLIST_URI_TAGS = new Set([
  "#EXT-X-MEDIA",
  "#EXT-X-I-FRAME-STREAM-INF",
  "#EXT-X-IMAGE-STREAM-INF",
  "#EXT-X-RENDITION-REPORT"
]);
const HLS_RESOURCE_URI_TAGS = new Set([
  "#EXT-X-KEY",
  "#EXT-X-SESSION-KEY",
  "#EXT-X-MAP",
  "#EXT-X-PART",
  "#EXT-X-PRELOAD-HINT",
  "#EXT-X-SESSION-DATA"
]);

function rewriteHls(text, playlistUrl, action, mappings) {
  let pendingUriRole = null;
  const rewriteUri = (uri, role) => {
    const absolute = inheritQuery(new URL(uri, playlistUrl).toString(), playlistUrl);
    // Keep the legacy extension fallback only for unclassified/unknown tags.
    // A declared media resource never becomes a playlist just because of its suffix.
    return role === "playlist" || (role == null && isManifest(absolute))
      ? makeMaskedUrl(absolute, "quality", mappings)
      : segmentUrl(absolute, "seg", mappings);
  };

  return text.split(/\r?\n/).map(line => {
    const value = line.trim();
    if (!value) return line;
    if (value.startsWith("#")) {
      const tag = value.split(":", 1)[0];
      if (tag === "#EXT-X-STREAM-INF") pendingUriRole = "playlist";
      else if (tag === "#EXTINF") pendingUriRole = "resource";

      const attributeRole = HLS_PLAYLIST_URI_TAGS.has(tag) ? "playlist"
        : HLS_RESOURCE_URI_TAGS.has(tag) ? "resource" : null;
      return line.replace(/URI="([^"]+)"/g, (_m, uri) =>
        `URI="${rewriteUri(uri, attributeRole)}"`);
    }
    const role = pendingUriRole;
    pendingUriRole = null;
    return rewriteUri(value, role);
  }).join("\n");
}

function rewriteDash(xml, mpdUrl, mappings) {
  const errors = [];
  const doc = new DOMParser({ errorHandler: {
      warning: () => {}, error: e => errors.push(e), fatalError: e => errors.push(e)
    }}).parseFromString(xml, "application/xml");
  if (errors.length || !doc.documentElement || doc.documentElement.localName !== "MPD") {
    throw new Error("Invalid DASH MPD manifest");
  }
  function walk(el, inheritedBase) {
    let effectiveBase = inheritedBase;
    for (let c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 1 && c.localName === "BaseURL" && c.textContent.trim()) {
        const absolute = inheritQuery(new URL(c.textContent.trim(), inheritedBase).toString(), mpdUrl);
        const masked = isManifest(absolute) ? makeMaskedUrl(absolute, "quality", mappings) : segmentUrl(absolute, "seg", mappings);
        while (c.firstChild) c.removeChild(c.firstChild);
        c.appendChild(doc.createTextNode(masked));
        effectiveBase = absolute;
      }
    }
    for (const attr of ["media", "initialization", "sourceURL", "href"]) {
      if (el.hasAttribute(attr)) {
        const raw = el.getAttribute(attr);
        if (raw && !raw.startsWith("data:")) {
          const absolute = inheritQuery(new URL(raw, effectiveBase).toString(), mpdUrl);
          el.setAttribute(attr, segmentUrl(absolute, "seg", mappings));
        }
      }
    }
    for (let c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) walk(c, effectiveBase);
  }
  walk(doc.documentElement, mpdUrl);
  return new XMLSerializer().serializeToString(doc);
}
module.exports = { rewriteHls, rewriteDash };