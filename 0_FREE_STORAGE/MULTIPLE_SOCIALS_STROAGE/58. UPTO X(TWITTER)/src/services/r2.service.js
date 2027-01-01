import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function validR2Carrier(jobId, name) {
  return typeof jobId === 'string' && typeof name === 'string' && uuidPattern.test(jobId) && name.startsWith(`${jobId}-`) && /^seg_\d{5}\.png$/i.test(name.slice(jobId.length + 1));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const bounded = (raw, fallback, min, max) => Math.min(max, Math.max(min, Number.isFinite(Number(raw)) && String(raw ?? '').trim() ? Math.floor(Number(raw)) : fallback));
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => crypto.createHmac('sha256', key).update(value).digest();
const encodePath = value => value.split('/').map(part => encodeURIComponent(part).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/');
const log = (step, text) => console.log(`[R2:${step}] ${text}`);
export function r2Config(env = process.env) {
  const accountId = String(env.R2_ACCOUNT_ID || '').trim().toLowerCase();
  const rawEndpoint = String(env.R2_ENDPOINT || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '')).trim();
  let endpoint;
  try { endpoint = new URL(rawEndpoint); } catch { throw new Error('R2 configuration missing or invalid: S3 endpoint'); }
  const hostMatch = /^([a-f0-9]{32})(?:\.(?:eu|fedramp|us))?\.r2\.cloudflarestorage\.com$/.exec(endpoint.hostname);
  if (endpoint.protocol !== 'https:' || !hostMatch || endpoint.port || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash || (accountId && accountId !== hostMatch[1])) throw new Error('R2 endpoint must be the Cloudflare HTTPS S3 endpoint for the configured account');
  const config = {
    accessKeyId: String(env.R2_ACCESS_KEY_ID || '').trim(),
    secretAccessKey: String(env.R2_SECRET_ACCESS_KEY || '').trim(),
    bucketName: String(env.R2_BUCKET_NAME || '').trim(),
    endpoint: endpoint.origin,
    region: 'auto',
    concurrency: bounded(env.R2_UPLOAD_CONCURRENCY, 3, 1, 8),
    retries: bounded(env.R2_RETRIES, 4, 1, 8),
    timeout: bounded(env.R2_TIMEOUT_MS, 120000, 5000, 600000),
  };
  if (!config.accessKeyId || !config.secretAccessKey || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(config.bucketName)) throw new Error('R2 configuration missing: access key ID, secret access key or valid bucket name');
  return config;
}

// Narrow SigV4 implementation for path-style S3 PUT/GET, with no query string.
// We sign only headers we control; never expose the Authorization header to browsers.
export function signR2Request(config, method, objectKey, bytes, now = new Date()) {
  if (!['PUT', 'GET'].includes(method) || (method === 'PUT' && !Buffer.isBuffer(bytes)) || (method === 'GET' && bytes !== undefined)) throw new Error('Invalid R2 signing request');
  const canonicalUri = `/${encodePath(config.bucketName)}/${encodePath(objectKey)}`;
  const host = new URL(config.endpoint).host;
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const payloadHash = sha256(bytes ?? '');
  const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  if (method === 'PUT') headers['content-type'] = 'image/png';
  const keys = Object.keys(headers).sort();
  const signedHeaders = keys.join(';');
  const canonicalHeaders = keys.map(key => `${key}:${headers[key]}\n`).join('');
  const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${date}/${config.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${config.secretAccessKey}`, date), config.region), 's3'), 'aws4_request');
  const signature = hmac(signingKey, stringToSign).toString('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url: `${config.endpoint}${canonicalUri}`, headers };
}
class R2Error extends Error {
  constructor(operation, status) { super(`Cloudflare R2 ${operation} failed (HTTP ${status})`); this.status = status; }
}
export function createR2Client(config, fetcher = globalThis.fetch, wait = sleep, clock = () => new Date()) {
  async function request(method, key, bytes) {
    const operation = method === 'PUT' ? 'upload' : 'download';
    for (let attempt = 1; attempt <= config.retries; attempt++) {
      try {
        const { url, headers } = signR2Request(config, method, key, bytes, clock());
        const response = await fetcher(url, { method, headers, ...(bytes === undefined ? {} : { body: bytes }), redirect: 'error', signal: AbortSignal.timeout(config.timeout) });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new R2Error(operation, response.status);
        }
        if (method === 'GET') {
          if (!response.body) throw new Error('missing response body');
          return response;
        }
        const etag = response.headers.get('etag');
        await response.body?.cancel().catch(() => {});
        if (!etag) throw new Error('missing ETag in upload response');
        return etag;
      } catch (error) {
        const retryable = error.status === 408 || error.status === 429 || error.status >= 500 || error instanceof TypeError || ['TimeoutError', 'AbortError'].includes(error.name);
        if (!retryable || attempt === config.retries) {
          if (error instanceof R2Error) throw error;
          // Do not expose raw request details or credentials on errors.
          throw new Error(`Cloudflare R2 ${operation} failed (${error.name === 'TimeoutError' ? 'timeout' : error instanceof TypeError ? 'network error' : 'invalid response'})`);
        }
        log('RETRY', `${operation}; attempt ${attempt}/${config.retries}`);
        await wait(Math.min(10000, 500 * 2 ** (attempt - 1)));
      }
    }
  }
  return { upload: (key, bytes) => request('PUT', key, bytes), download: key => request('GET', key) };
}
let sharedClient;
let sharedConfig;
function getClient(config) {
  const signature = JSON.stringify(config);
  if (sharedConfig !== signature) { sharedClient = createR2Client(config); sharedConfig = signature; }
  return sharedClient;
}
async function readJSON(file, fallback) { try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } }
async function atomicJSON(file, data) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try { await fsp.writeFile(tmp, JSON.stringify(data, null, 2)); await fsp.rename(tmp, file); }
  finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}
const activeJobs = new Set();
export async function runR2Upload(jobDir, names, onProgress = () => {}, options = {}) {
  const config = options.config || r2Config();
  const client = options.client || getClient(config);
  const jobId = path.basename(jobDir);
  if (!names.length || new Set(names).size !== names.length || names.some(name => !validR2Carrier(jobId, name))) throw new Error('Invalid R2 carrier list');
  const folder = path.join(jobDir, 'r2');
  if (activeJobs.has(folder)) throw new Error('R2 upload already running for this job');
  activeJobs.add(folder);
  try {
    await fsp.mkdir(folder, { recursive: true });
    const checkpointPath = path.join(folder, 'upload-progress.json');
    const manifestPath = path.join(folder, 'upload.json');
    const previous = await readJSON(checkpointPath, null) || await readJSON(manifestPath, null);
    const done = new Map();
    if (previous?.endpoint === config.endpoint && previous.bucketName === config.bucketName && Array.isArray(previous.uploads)) {
      for (const row of previous.uploads) if (names.includes(row.name) && row.objectKey === `${jobId}/${row.name}` && row.etag && row.sha256) done.set(row.name, row);
    }
    const snapshot = () => ({ endpoint: config.endpoint, bucketName: config.bucketName, uploads: names.filter(n => done.has(n)).map(n => done.get(n)) });
    // Recheck completed file hashes before resuming; changed carriers must be reuploaded.
    for (const [name, row] of done) {
      const hash = crypto.createHash('sha256').update(await fsp.readFile(path.join(jobDir, name))).digest('hex');
      if (hash !== row.sha256) done.delete(name);
    }
    const pending = names.filter(n => !done.has(n));
    if (pending.length) await fsp.rm(path.join(folder, 'r2-source.m3u8'), { force: true });
    let writeQueue = Promise.resolve();
    let cursor = 0;
    let failed = false;
    const persist = () => { const state = snapshot(); writeQueue = writeQueue.then(() => atomicJSON(checkpointPath, state)); return writeQueue; };
    log('START', `${pending.length}/${names.length} pending, concurrency=${config.concurrency}`);
    onProgress(done.size, names.length);
    const workers = Array.from({ length: Math.min(config.concurrency, pending.length) }, async () => {
      while (!failed && cursor < pending.length) {
        const name = pending[cursor++];
        try {
          const bytes = await fsp.readFile(path.join(jobDir, name));
          const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
          const objectKey = `${jobId}/${name}`;
          const etag = await client.upload(objectKey, bytes);
          done.set(name, { name, objectKey, etag, sha256, size: bytes.length, url: `/r2-hls/${jobId}/${name}` });
          await persist();
          onProgress(done.size, names.length);
          log('FILE', `${done.size}/${names.length} uploaded`);
        } catch (error) { failed = true; throw error; }
      }
    });
    const results = await Promise.allSettled(workers);
    await writeQueue;
    const rejection = results.find(r => r.status === 'rejected');
    if (rejection) throw rejection.reason;
    if (done.size !== names.length) throw new Error('R2 upload incomplete');
    const manifest = snapshot();
    await atomicJSON(manifestPath, manifest);
    await fsp.rm(checkpointPath, { force: true });
    return manifest;
  } finally { activeJobs.delete(folder); }
}
export async function createR2Playlist(jobDir, result) {
  const jobId = path.basename(jobDir);
  const byName = new Map((result.uploads || []).map(row => [row.name, row]));
  const source = await fsp.readFile(path.join(jobDir, 'master.m3u8'), 'utf8');
  const names = new Set();
  const lines = source.split(/\r?\n/).map(line => {
    const uri = line.trim();
    if (!uri || uri.startsWith('#')) return line;
    const name = uri.split('/').pop();
    const row = byName.get(name);
    if (!validR2Carrier(jobId, name) || !row || row.objectKey !== `${jobId}/${name}` || names.has(name)) throw new Error('R2 playlist has missing or invalid carrier');
    names.add(name);
    return `/r2-hls/${jobId}/${name}`;
  });
  if (!names.size || names.size !== byName.size || names.size !== lines.filter(l => l.startsWith('#EXTINF:')).length) throw new Error('R2 playlist is incomplete');
  const folder = path.join(jobDir, 'r2');
  await fsp.mkdir(folder, { recursive: true });
  const playlist = lines.join('\n');
  const target = path.join(folder, 'r2-source.m3u8');
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  try { await fsp.writeFile(tmp, playlist); await fsp.rename(tmp, target); }
  finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
  return playlist;
}
export async function downloadR2Carrier(jobDir, name, options = {}) {
  const jobId = path.basename(jobDir);
  if (!validR2Carrier(jobId, name)) throw new Error('Invalid R2 carrier path');
  const config = options.config || r2Config();
  const manifest = await readJSON(path.join(jobDir, 'r2', 'upload.json'), null);
  if (!manifest || manifest.endpoint !== config.endpoint || manifest.bucketName !== config.bucketName || !manifest.uploads?.some(row => row.name === name && row.objectKey === `${jobId}/${name}`)) return null;
  return (options.client || getClient(config)).download(`${jobId}/${name}`);
}
