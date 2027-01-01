require("dotenv").config();
const app = require("./app");
const { port, publicBaseUrl } = require("./config/settings");
const { startAutomaticRefresh, stopAutomaticRefresh } = require("./config/sourceMapping");

try {
  publicBaseUrl();
  for (const key of ["RESOLVER_URL", "SOURCE_MAPPING_API_URL"]) {
    const url = new URL(process.env[key]);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error(`Invalid ${key}`);
  }
} catch {
  console.error("Check PUBLIC_BASE_URL, RESOLVER_URL and SOURCE_MAPPING_API_URL in environment");
  process.exit(1);
}

const server = app.listen(port, "0.0.0.0", () => {
  console.log(`Sub Stream Server running on port ${port}`);
  startAutomaticRefresh();
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  stopAutomaticRefresh();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, shutdown);
