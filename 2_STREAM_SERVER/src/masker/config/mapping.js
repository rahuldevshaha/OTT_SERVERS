function normalizeBase(mapping, id) {
  if (!mapping || typeof mapping.baseUrl !== "string") throw new Error(`Missing baseUrl for ${id}`);
  const base = new URL(mapping.baseUrl);
  if (!["http:", "https:"].includes(base.protocol)) throw new Error(`Invalid baseUrl protocol for ${id}`);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  return base;
}

function findMapping(originalUrl, mappings) {
  const target = new URL(originalUrl);
  const matches = Object.entries(mappings)
    .map(([id, mapping]) => ({ id, mapping, base: normalizeBase(mapping, id) }))
    .filter(x => x.base.origin === target.origin && target.pathname.startsWith(x.base.pathname))
    .sort((a, b) => b.base.pathname.length - a.base.pathname.length);
  if (!matches.length) { const err = new Error("No matching source mapping baseUrl"); err.url = originalUrl; throw err; }
  return matches[0];
}

function getMapping(id, mappings) {
  const mapping = Object.hasOwn(mappings, id) ? mappings[id] : null;
  if (!mapping) { const error = new Error(`Unknown source identifier: ${id}`); error.status = 404; throw error; }
  return { id, mapping, base: normalizeBase(mapping, id) };
}

// Every non-empty configured HTTP header is shared by manifest and media requests.
// baseUrl is routing metadata, not an HTTP header.
function originHeaders(mapping, clientUserAgent) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(mapping)) {
    if (name !== "baseUrl" && value != null && String(value).trim()) headers.set(name, String(value));
  }
  if (!headers.has("user-agent") && clientUserAgent) headers.set("user-agent", clientUserAgent);
  return headers;
}

module.exports = { findMapping, getMapping, originHeaders };
