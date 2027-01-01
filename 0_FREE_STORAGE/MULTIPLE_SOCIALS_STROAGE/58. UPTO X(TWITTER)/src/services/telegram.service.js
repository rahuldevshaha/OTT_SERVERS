import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const TELEGRAM_MAX_BYTES = 20_000_000; // conservative cloud Bot API getFile limit
export function validTelegramCarrier(jobId, name) {
  return typeof jobId === 'string' && typeof name === 'string' && UUID.test(jobId) && name.startsWith(`${jobId}-`) && /^seg_\d{5}\.png$/i.test(name.slice(jobId.length + 1));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const bounded = (v, d, min, max) => String(v ?? '').trim() && Number.isFinite(Number(v)) ? Math.max(min, Math.min(max, Math.floor(Number(v)))) : d;
const log = (step, message) => console.log(`[TG:${step}] ${message}`);
export function telegramConfig(env = process.env) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(env.TELEGRAM_CHAT_ID || '').trim();
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token) || !/^-100\d+$/.test(chatId)) throw new Error('Telegram requires a valid bot token and numeric private channel ID (-100...)');
  return { token, botId: token.split(':')[0], chatId, retries: bounded(env.TELEGRAM_RETRIES, 4, 1, 8), timeout: bounded(env.TELEGRAM_TIMEOUT_MS, 120000, 5000, 600000), interval: bounded(env.TELEGRAM_UPLOAD_INTERVAL_MS, 1100, 1100, 60000) };
}
class TelegramError extends Error {
  constructor(operation, status, retryAfter = 0) { super(`Telegram ${operation} failed (HTTP ${status})`); this.status = status; this.retryAfter = retryAfter; }
}
// Serialize sendDocument across jobs sharing this bot/channel, even on retry.
const sendQueues = new Map();
const lastStarts = new Map();
function queueSend(key, operation) {
  const task = (sendQueues.get(key) || Promise.resolve()).catch(() => {}).then(operation);
  sendQueues.set(key, task);
  task.finally(() => { if (sendQueues.get(key) === task) sendQueues.delete(key); }).catch(() => {});
  return task;
}
export function createTelegramClient(config, fetcher = globalThis.fetch, wait = sleep) {
  const base = 'https://api.telegram.org';
  const endpoint = method => `${base}/bot${config.token}/${method}`;
  const queueKey = `${config.botId}:${config.chatId}`;
  async function request(url, options, operation, json = true) {
    let response;
    try { response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(config.timeout) }); }
    catch { throw new TelegramError(operation, 503); }
    if (!json && response.ok) return response;
    let data;
    try { data = await response.json(); } catch { throw new TelegramError(operation, response.ok ? 502 : response.status); }
    if (!response.ok || data?.ok !== true) throw new TelegramError(operation, Number(data?.error_code) || response.status || 502, Number(data?.parameters?.retry_after) || 0);
    return data.result;
  }
  async function retry(operation, fn) {
    for (let attempt = 1; ; attempt++) {
      try { return await fn(); } catch (error) {
        const status = error.status || 0;
        if (attempt >= config.retries || !(status === 429 || status === 408 || status >= 500)) throw error;
        const delay = Math.max(500 * 2 ** (attempt - 1), error.retryAfter * 1000 || 0);
        log('RETRY', `${operation}; attempt ${attempt}/${config.retries}; wait ${delay}ms`);
        await wait(delay);
      }
    }
  }
  return {
    async upload(name, bytes) {
      if (!bytes.length || bytes.length > TELEGRAM_MAX_BYTES) throw new Error('Telegram carrier exceeds safe 20 MB download limit or is empty');
      return queueSend(queueKey, () => retry('sendDocument', async () => {
        const previous = lastStarts.get(queueKey) || 0;
        const delay = config.interval - (Date.now() - previous);
        if (delay > 0) await wait(delay);
        lastStarts.set(queueKey, Date.now());
        const body = new FormData();
        body.set('chat_id', config.chatId);
        body.set('disable_notification', 'true');
        body.set('document', new Blob([bytes], { type: 'image/png' }), name);
        const message = await request(endpoint('sendDocument'), { method: 'POST', body }, 'sendDocument');
        if (!message?.document?.file_id || Number(message.document.file_size) !== bytes.length) throw new Error('Telegram upload confirmation missing file ID or size mismatch');
        return { fileId: message.document.file_id, messageId: message.message_id };
      }));
    },
    async download(fileId) {
      return retry('download', async () => {
        const file = await request(endpoint('getFile'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file_id: fileId }) }, 'getFile');
        const filePath = file?.file_path;
        if (typeof filePath !== 'string' || !filePath || filePath.split('/').some(part => !part || part === '.' || part === '..') || /[\\?#]/.test(filePath)) throw new Error('Invalid Telegram file path');
        if (Number(file.file_size) > TELEGRAM_MAX_BYTES) throw new Error('Telegram carrier exceeds safe download limit');
        return request(`${base}/file/bot${config.token}/${filePath.split('/').map(encodeURIComponent).join('/')}`, {}, 'download file', false);
      });
    }
  };
}
async function readJSON(file, fallback) { try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } }
async function atomicWrite(file, text) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try { await fsp.writeFile(tmp, text); await fsp.rename(tmp, file); }
  finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}
const atomicJSON = (file, data) => atomicWrite(file, JSON.stringify(data, null, 2));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const activeJobs = new Set();
export async function runTelegramUpload(jobDir, names, onProgress = () => {}, options = {}) {
  const config = options.config || telegramConfig();
  const client = options.client || createTelegramClient(config);
  const jobId = path.basename(jobDir);
  if (!names.length || new Set(names).size !== names.length || names.some(name => !validTelegramCarrier(jobId, name))) throw new Error('Invalid Telegram carrier list');
  const folder = path.resolve(jobDir, 'telegram');
  if (activeJobs.has(folder)) throw new Error('Telegram upload already running for this job');
  activeJobs.add(folder);
  try {
    // Reject oversized jobs before sending any file.
    for (const name of names) {
      const info = await fsp.stat(path.join(jobDir, name));
      if (!info.isFile() || info.size < 1 || info.size > TELEGRAM_MAX_BYTES) throw new Error(`Telegram carrier ${name} exceeds safe 20 MB download limit or is empty; use a shorter segment duration or lower bitrate`);
    }
    await fsp.mkdir(folder, { recursive: true });
    const checkpoint = path.join(folder, 'upload-progress.json');
    const manifest = path.join(folder, 'upload.json');
    const previous = await readJSON(checkpoint, null) || await readJSON(manifest, null);
    const done = new Map();
    if (previous?.botId === config.botId && previous.chatId === config.chatId && Array.isArray(previous.uploads)) {
      for (const row of previous.uploads) if (names.includes(row.name) && typeof row.fileId === 'string' && row.sha256 === hash(await fsp.readFile(path.join(jobDir, row.name)))) done.set(row.name, row);
    }
    const snapshot = () => ({ botId: config.botId, chatId: config.chatId, uploads: names.filter(n => done.has(n)).map(n => done.get(n)) });
    log('START', `${names.length - done.size}/${names.length} pending; sequential upload`);
    onProgress(done.size, names.length);
    for (const name of names) {
      if (done.has(name)) continue;
      const bytes = await fsp.readFile(path.join(jobDir, name));
      const result = await client.upload(name, bytes);
      if (!result?.fileId) throw new Error('Telegram upload result missing file ID');
      done.set(name, { name, fileId: result.fileId, messageId: result.messageId, sha256: hash(bytes), size: bytes.length });
      await atomicJSON(checkpoint, snapshot());
      onProgress(done.size, names.length);
      log('FILE', `${done.size}/${names.length} uploaded`);
    }
    const result = snapshot();
    await atomicJSON(manifest, result);
    await fsp.rm(checkpoint, { force: true });
    return result;
  } finally { activeJobs.delete(folder); }
}
export async function createTelegramPlaylist(jobDir, result) {
  const jobId = path.basename(jobDir);
  const rows = new Map((result.uploads || []).map(row => [row.name, row]));
  const seen = new Set();
  const source = await fsp.readFile(path.join(jobDir, 'master.m3u8'), 'utf8');
  const lines = source.split(/\r?\n/).map(line => {
    const uri = line.trim();
    if (!uri || uri.startsWith('#')) return line;
    const name = uri.split('/').pop();
    if (!validTelegramCarrier(jobId, name) || !rows.get(name)?.fileId || seen.has(name)) throw new Error('Telegram playlist has missing or invalid carrier');
    seen.add(name);
    return `/telegram-hls/${jobId}/${name}`;
  });
  if (!seen.size || seen.size !== rows.size || seen.size !== lines.filter(l => l.startsWith('#EXTINF:')).length) throw new Error('Telegram playlist is incomplete');
  const folder = path.join(jobDir, 'telegram');
  await fsp.mkdir(folder, { recursive: true });
  const playlist = lines.join('\n');
  await atomicWrite(path.join(folder, 'telegram-source.m3u8'), playlist);
  return playlist;
}
export async function downloadTelegramCarrier(jobDir, name, options = {}) {
  const jobId = path.basename(jobDir);
  if (!validTelegramCarrier(jobId, name)) throw new Error('Invalid Telegram carrier path');
  const config = options.config || telegramConfig();
  const manifest = await readJSON(path.join(jobDir, 'telegram', 'upload.json'), null);
  if (manifest?.botId !== config.botId || manifest.chatId !== config.chatId) return null;
  const row = manifest.uploads?.find(r => r.name === name);
  if (!row?.fileId) return null;
  return (options.client || createTelegramClient(config)).download(row.fileId);
}
