const { publicBaseUrl } = require("../../config/settings");
const { findMapping, getMapping } = require("../config/mapping");

function isManifest(url) {
  const p = new URL(url).pathname.toLowerCase();
  return p.endsWith(".m3u8") || p.endsWith(".m3u") || p.endsWith(".mpd");
}
function encodePath(pathname) {
  return pathname.split("/").map(part => {
    if (!part) return "";
    if (/^\$[^/]+\$$/.test(part)) return part;
    try { return encodeURIComponent(decodeURIComponent(part)); }
    catch { return encodeURIComponent(part); }
  }).join("/");
}
function makeMaskedUrl(originalUrl, action, mappings) {
  const source = new URL(originalUrl);
  const match = findMapping(source.toString(), mappings);
  const masker = new URL(publicBaseUrl());
  const path = `${masker.pathname.replace(/\/$/, "")}/${encodePath(source.pathname)}/${match.id}/${action}`.replace(/\/{2,}/g, "/");
  const out = new URL(path, masker.origin);
  out.search = source.search;
  return out.toString();
}
function resolveMaskedPath(pathParts, search, mappings) {
  if (pathParts.length < 3) throw new Error("Expected /<original-path>/<identifier>/<master|quality>");
  const action = pathParts.at(-1);
  const id = pathParts.at(-2);
  if (!["master", "mpd", "quality"].includes(action)) throw new Error("Action must be master, mpd or quality");
  const { mapping, base } = getMapping(id, mappings);
  const originalParts = pathParts.slice(0, -2);
  if (originalParts.some(p => /^(\.|%2e){1,2}$/i.test(p))) throw new Error("Invalid path");
  const originalPath = "/" + originalParts.join("/");
  if (!originalPath.startsWith(base.pathname)) throw new Error("Path is outside the mapping baseUrl");
  const target = new URL("./" + originalPath.slice(base.pathname.length), base);
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) throw new Error("Path is outside the mapping baseUrl");
  target.search = search || "";
  return { targetUrl: target.toString(), mapping, action };
}
function segmentUrl(originalUrl, action = "seg", mappings) {
  const source = new URL(originalUrl);
  const match = findMapping(source.toString(), mappings);
  const relative = source.pathname.slice(match.base.pathname.length); // raw, keeps original %XX
  const stream = new URL("/play", publicBaseUrl());
  const path = `${stream.pathname.replace(/\/$/, "")}/${action === "dFile" ? relative.replace(/[?#]/g, encodeURIComponent) : encodePath(relative)}/${match.id}/${action}`.replace(/\/{2,}/g, "/");
  const out = new URL(path, stream.origin);
  out.search = source.search;
  return out.toString();
}
module.exports = { isManifest, makeMaskedUrl, resolveMaskedPath, segmentUrl };