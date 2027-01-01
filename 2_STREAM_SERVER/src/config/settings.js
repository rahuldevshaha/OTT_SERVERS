const port = Number(process.env.PORT || 7200);

function publicBaseUrl() {
  const raw = process.env.PUBLIC_BASE_URL || `http://localhost:${port}`;
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("PUBLIC_BASE_URL must be an HTTP(S) origin without a path");
  }
  return url.origin;
}

module.exports = { port, publicBaseUrl };
