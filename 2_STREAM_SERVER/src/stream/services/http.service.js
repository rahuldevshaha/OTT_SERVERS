const { Readable } = require("stream");
const { findMapping } = require("../../masker/config/mapping");

// Only follow redirects to a source in the trusted mapping snapshot. Rebuild
// headers for the new destination instead of forwarding credentials across hosts.
async function fetchMapped(url, mapping, mappings, headerBuilder, signal) {
  let target = url;
  let record = mapping;
  for (let redirects = 0; ; redirects++) {
    const upstream = await fetch(target, {
      headers: headerBuilder(record),
      signal,
      redirect: "manual"
    });
    const location = upstream.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(upstream.status) || !location) return upstream;
    await upstream.body?.cancel();
    if (redirects >= 5) throw new Error("Too many origin redirects");
    const destination = new URL(location, target);
    if (destination.username || destination.password) throw new Error("Invalid origin redirect");
    record = findMapping(destination.toString(), mappings).mapping;
    target = destination.toString();
  }
}

async function fetchWithTimeout(url, mapping, mappings, headerBuilder, signal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, Number(process.env.REQUEST_TIMEOUT_MS || 30000));
  try {
    return await fetchMapped(url, mapping, mappings, headerBuilder, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function pipeWebBody(upstream, res) {
  if (!upstream.body) return res.end();
  const nodeStream = Readable.fromWeb(upstream.body);
  nodeStream.on("error", () => {
    if (!res.headersSent) res.status(502);
    res.destroy();
  });
  res.on("close", () => nodeStream.destroy());
  nodeStream.pipe(res);
}

module.exports = { fetchMapped, fetchWithTimeout, pipeWebBody };
