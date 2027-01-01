import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function validBackblazeCarrier(jobId, name) {
  return uuidPattern.test(jobId) && name.startsWith(`${jobId}-`) && /^seg_\d{5}\.png$/i.test(name.slice(jobId.length + 1));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const bounded = (raw, fallback, min, max) => Math.min(max, Math.max(min, Number.isFinite(Number(raw)) && String(raw ?? '').trim() ? Math.floor(Number(raw)) : fallback));
export function backblazeConfig(env = process.env) {
  const config = {
    keyId: String(env.BACKBLAZE_KEY_ID || '').trim(),
    key: String(env.BACKBLAZE_APPLICATION_KEY || '').trim(),
    bucketName: String(env.BACKBLAZE_BUCKET_NAME || '').trim(),
    bucketId: String(env.BACKBLAZE_BUCKET_ID || '').trim(),
    concurrency: bounded(env.BACKBLAZE_UPLOAD_CONCURRENCY, 3, 1, 8),
    retries: bounded(env.BACKBLAZE_RETRIES, 4, 1, 8),
    timeout: bounded(env.BACKBLAZE_TIMEOUT_MS, 120000, 5000, 600000),
  };
  if (!config.keyId || !config.key || !config.bucketName || !config.bucketId) throw new Error('Backblaze configuration missing: key ID, application key, bucket name or bucket ID');
  return config;
}
const encodePath = value => value.split('/').map(encodeURIComponent).join('/');
const log = (step, text) => console.log(`[B2:${step}] ${text}`);
class B2Error extends Error {
  constructor(operation, status) { super(`Backblaze ${operation} failed (HTTP ${status})`); this.status = status; }
}
// Native API uses account-discovered endpoints, not the S3 endpoint or region.
// Only server-side requests use the account/upload tokens.
export function createBackblazeClient(config, fetcher = globalThis.fetch, wait = sleep) {
  let sessionPromise;
  let sessionCreated = 0;
  async function request(url, options, operation) {
    const response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(config.timeout) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new B2Error(operation, response.status);
    }
    return response;
  }
  async function authorize() {
    if (!sessionPromise || Date.now() - sessionCreated > 20 * 60 * 60 * 1000) {
      sessionCreated = Date.now();
      const pending = (async () => {
        const response = await request('https://api.backblazeb2.com/b2api/v4/b2_authorize_account', {
          headers: { Authorization: 'Basic ' + Buffer.from(`${config.keyId}:${config.key}`).toString('base64') }
        }, 'authorization');
        const data = await response.json();
        const api = data.apiInfo?.storageApi;
        if (!data.authorizationToken || !api?.apiUrl || !api?.downloadUrl) throw new Error('Invalid Backblaze authorization response');
        if (Array.isArray(api.allowed?.capabilities) && !api.allowed.capabilities.includes('readFiles')) throw new Error('Backblaze key needs readFiles permission');
        if (Array.isArray(api.allowed?.buckets) && api.allowed.buckets.length && !api.allowed.buckets.some(b => b.id === config.bucketId && (!b.name || b.name === config.bucketName))) throw new Error('Backblaze key is not allowed to access configured bucket');
        return { token: data.authorizationToken, apiUrl: api.apiUrl, downloadUrl: api.downloadUrl };
      })();
      sessionPromise = pending;
      pending.catch(() => { if (sessionPromise === pending) sessionPromise = undefined; });
    }
    return sessionPromise;
  }
  async function retry(operation, fn) {
    let last;
    for (let attempt = 1; attempt <= config.retries; attempt++) {
      try { return await fn(); } catch (error) {
        last = error;
        if (error.status === 401) sessionPromise = undefined;
        const retryable = error.status === 401 || error.status === 408 || error.status === 429 || error.status >= 500 || error instanceof TypeError || error.name === 'TimeoutError' || error.name === 'AbortError';
        if (!retryable || attempt === config.retries) break;
        log('RETRY', `${operation}; attempt ${attempt}/${config.retries}`);
        await wait(Math.min(10000, 500 * 2 ** (attempt - 1)));
      }
    }
    // Never include fetch request objects or provider tokens in UI/log errors.
    throw last instanceof B2Error ? last : new Error(`Backblaze ${operation} failed: ${last instanceof TypeError ? 'network error' : last?.name === 'TimeoutError' ? 'timeout' : last?.message || 'unknown error'}`);
  }
  return {
    async upload(objectKey, bytes, sha1) {
      return retry('upload', async () => {
        const session = await authorize();
        const targetResponse = await request(`${session.apiUrl}/b2api/v4/b2_get_upload_url`, {
          method: 'POST', headers: { Authorization: session.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ bucketId: config.bucketId })
        }, 'get upload URL');
        const target = await targetResponse.json();
        if (!target.uploadUrl || !target.authorizationToken) throw new Error('Invalid Backblaze upload URL response');
        const response = await request(target.uploadUrl, {
          method: 'POST', headers: {
            Authorization: target.authorizationToken, 'X-Bz-File-Name': encodeURIComponent(objectKey),
            'Content-Type': 'image/png', 'Content-Length': String(bytes.length), 'X-Bz-Content-Sha1': sha1
          }, body: bytes
        }, 'upload file');
        const data = await response.json();
        if (!data.fileId || data.fileName !== objectKey || data.contentSha1 !== sha1) throw new Error('Backblaze upload confirmation mismatch');
        return data.fileId;
      });
    },
    async download(objectKey) {
      return retry('download', async () => {
        const session = await authorize();
        return request(`${session.downloadUrl}/file/${encodeURIComponent(config.bucketName)}/${encodePath(objectKey)}`, { headers: { Authorization: session.token } }, 'download file');
      });
    }
  };
}
let sharedClient;
let sharedConfig;
function getClient(config) {
  const signature = JSON.stringify(config);
  if (sharedConfig !== signature) { sharedClient = createBackblazeClient(config); sharedConfig = signature; }
  return sharedClient;
}
async function readJSON(file, fallback) { try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } }
async function atomicJSON(file, data) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try { await fsp.writeFile(tmp, JSON.stringify(data, null, 2)); await fsp.rename(tmp, file); }
  finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}
const activeJobs = new Set();
export async function runBackblazeUpload(jobDir, names, onProgress = () => {}, options = {}) {
  const config = options.config || backblazeConfig();
  const client = options.client || getClient(config);
  const jobId = path.basename(jobDir);
  if (!names.length || new Set(names).size !== names.length || names.some(name => !validBackblazeCarrier(jobId, name))) throw new Error('Invalid Backblaze carrier list');
  const folder = path.join(jobDir, 'backblaze');
  if (activeJobs.has(folder)) throw new Error('Backblaze upload already running for this job');
  activeJobs.add(folder);
  try {
    await fsp.mkdir(folder, { recursive: true });
    const checkpointPath = path.join(folder, 'upload-progress.json');
    const manifestPath = path.join(folder, 'upload.json');
    const previous = await readJSON(checkpointPath, null) || await readJSON(manifestPath, null);
    const done = new Map();
    if (previous?.bucketId === config.bucketId && previous.bucketName === config.bucketName && Array.isArray(previous.uploads)) {
      for (const row of previous.uploads) if (names.includes(row.name) && row.objectKey === `${jobId}/${row.name}` && row.fileId && row.sha1) done.set(row.name, row);
    }
    const snapshot = () => ({ bucketId: config.bucketId, bucketName: config.bucketName, uploads: names.filter(n => done.has(n)).map(n => done.get(n)) });
    // Recheck completed file hashes before resuming; changed carriers must be reuploaded.
    for (const [name, row] of done) {
      const hash = crypto.createHash('sha1').update(await fsp.readFile(path.join(jobDir, name))).digest('hex');
      if (hash !== row.sha1) done.delete(name);
    }
    const pending = names.filter(n => !done.has(n));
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
          const sha1 = crypto.createHash('sha1').update(bytes).digest('hex');
          const objectKey = `${jobId}/${name}`;
          const fileId = await client.upload(objectKey, bytes, sha1);
          done.set(name, { name, objectKey, fileId, sha1, size: bytes.length, url: `/backblaze-hls/${jobId}/${name}` });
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
    if (done.size !== names.length) throw new Error('Backblaze upload incomplete');
    const manifest = snapshot();
    await atomicJSON(manifestPath, manifest);
    await fsp.rm(checkpointPath, { force: true });
    return manifest;
  } finally { activeJobs.delete(folder); }
}
export async function createBackblazePlaylist(jobDir, result) {
  const jobId = path.basename(jobDir);
  const byName = new Map((result.uploads || []).map(row => [row.name, row]));
  const source = await fsp.readFile(path.join(jobDir, 'master.m3u8'), 'utf8');
  const names = new Set();
  const lines = source.split(/\r?\n/).map(line => {
    const uri = line.trim();
    if (!uri || uri.startsWith('#')) return line;
    const name = uri.split('/').pop();
    const row = byName.get(name);
    if (!validBackblazeCarrier(jobId, name) || !row || row.objectKey !== `${jobId}/${name}` || names.has(name)) throw new Error('Backblaze playlist has missing or invalid carrier');
    names.add(name);
    return `/backblaze-hls/${jobId}/${name}`;
  });
  if (!names.size || names.size !== byName.size || names.size !== lines.filter(l => l.startsWith('#EXTINF:')).length) throw new Error('Backblaze playlist is incomplete');
  const folder = path.join(jobDir, 'backblaze');
  await fsp.mkdir(folder, { recursive: true });
  const playlist = lines.join('\n');
  await fsp.writeFile(path.join(folder, 'backblaze-source.m3u8'), playlist);
  return playlist;
}
export async function downloadBackblazeCarrier(jobDir, name) {
  const jobId = path.basename(jobDir);
  if (!validBackblazeCarrier(jobId, name)) throw new Error('Invalid Backblaze carrier path');
  const config = backblazeConfig();
  const manifest = await readJSON(path.join(jobDir, 'backblaze', 'upload.json'), null);
  if (!manifest || manifest.bucketId !== config.bucketId || manifest.bucketName !== config.bucketName || !manifest.uploads?.some(row => row.name === name && row.objectKey === `${jobId}/${name}`)) return null;
  return getClient(config).download(`${jobId}/${name}`);
}
