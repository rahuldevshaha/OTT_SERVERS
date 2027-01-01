import { installFacebookAuth } from "./src/services/facebook/facebook-auth.service.js";
import dotenv from "dotenv";
import express from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { registerRoutes } from "./src/routes/index.route.js";

// Resolve .env from the actual project root, even when Node is launched from
// a different working directory. Keep inherited environment variables intact.
const moduleRoot = path.dirname(fileURLToPath(import.meta.url));
const envCandidates = [path.join(moduleRoot, ".env"), path.resolve(process.cwd(), ".env")];
const envPath = envCandidates.find(candidate => fs.existsSync(candidate));
if (envPath) {
  const envResult = dotenv.config({ path: envPath, override: false });
  if (envResult.error) console.warn(`[ENV] Could not load ${envPath}: ${envResult.error.message}`);
  else {
    console.log(`[ENV] Loaded configuration from ${envPath}`);
    const seen = new Set();
    const contents = fs.readFileSync(envPath, "utf8");
    for (const [, key] of contents.matchAll(/^\s*(?:export\s+)?(FACEBOOK_[A-Z0-9_]+)\s*=/gm)) {
      if (seen.has(key)) console.warn("[ENV] Duplicate entry. Keep only one line for", key);
      seen.add(key);
    }
    for (const key of seen) {
      if (Object.hasOwn(envResult.parsed || {}, key) && envResult.parsed[key] !== process.env[key]) {
        console.warn("[ENV] An inherited setting overrides .env for", key);
      }
    }
  }
} else {
  console.warn(`[ENV] No .env found. Checked: ${envCandidates.join(" | ")}`);
}

// Resolve runtime files (public/, outputs/, tmp/) from the project root.
process.env.PROJECT_ROOT = moduleRoot;

const app = express();
installFacebookAuth(app,moduleRoot);
registerRoutes(app);

export default app;
