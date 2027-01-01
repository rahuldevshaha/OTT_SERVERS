import axios from 'axios';
import FormData from 'form-data';
import fs from 'node:fs';
import path from 'node:path';

const base = (process.env.TIKTOK_BASE_URL || 'https://business.tiktok.com').replace(/\/$/, '');
const orgId = process.env.TIKTOK_ORG_ID;
const cookie = process.env.TIKTOK_COOKIE;

function assertConfig() {
  if (!orgId || !cookie) throw new Error('Set TIKTOK_ORG_ID and TIKTOK_COOKIE in root .env');
}
function headers(extra = {}) {
  const csrf = /(?:^|;\s*)csrftoken=([^;]+)/.exec(cookie || '')?.[1]
    || /(?:^|;\s*)tt_csrf_token=([^;]+)/.exec(cookie || '')?.[1];
  return {
    accept: 'application/json, text/plain, */*',
    origin: base,
    referer: `${base}/manage/material/image?org_id=${encodeURIComponent(orgId || '')}`,
    cookie: cookie || '',
    ...(csrf ? { 'x-csrftoken': csrf } : {}),
    ...extra,
  };
}

export async function uploadImage(filePath) {
  assertConfig();
  const name = path.basename(filePath);
  const attempts = Math.max(1, Number(process.env.TIKTOK_RETRIES || 8));
  const timeout = Math.max(30000, Number(process.env.TIKTOK_UPLOAD_TIMEOUT_MS || 240000));
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const form = new FormData();
    const fileStream = fs.createReadStream(filePath);
    form.append('Filedata', fileStream, { filename: name, contentType: 'image/png' });
    try {
      const { data } = await axios.post(
        `${base}/api/v3/bm/material/image/upload/?org_id=${encodeURIComponent(orgId)}`,
        form,
        { headers: headers(form.getHeaders()), maxBodyLength: Infinity, maxContentLength: Infinity, timeout, maxRedirects: 0 }
      );
      const info = data?.data?.image_info;
      if (!info?.web_uri) throw new Error(`TikTok image upload failed: ${JSON.stringify(data).slice(0, 1200)}`);
      return { web_uri: info.web_uri, name };
    } catch (err) {
      lastError = err;
      const status = err.response?.status;
      const retryable = !status || status === 408 || status === 425 || status === 429 || status >= 500;
      if (!retryable || attempt === attempts) break;
      const wait = Math.min(30000, 1500 * (2 ** (attempt - 1))) + Math.floor(Math.random() * 500);
      console.warn(`[TIKTOK:RETRY] upload ${name}: ${status ? `HTTP ${status}` : err.code || err.message}; attempt ${attempt}/${attempts}; wait ${wait}ms`);
      await new Promise(resolve => setTimeout(resolve, wait));
    } finally {
      fileStream.destroy();
    }
  }
  throw lastError;
}

async function registerMaterial(item) {
  const body = {
    web_uri: item.web_uri,
    original_web_uri: item.web_uri,
    name: item.name,
    show_error: false,
  };
  const { data } = await axios.post(
    `${base}/api/v3/bm/material/image/create/?org_id=${encodeURIComponent(orgId)}`,
    body,
    { headers: headers({ 'content-type': 'application/json' }), timeout: 60000 }
  );
  if (data?.code !== 0) throw new Error(`TikTok material registration failed: ${JSON.stringify(data).slice(0, 1200)}`);
  return data;
}

async function listMaterials(page, keyword = '') {
  const today = new Date().toISOString().slice(0, 10);
  const { data } = await axios.post(
    `${base}/api/v3/bm/material/list/?org_id=${encodeURIComponent(orgId)}&call_platform=library`,
    {
      cost_lower: '', cost_upper: '', country: [], et: today, image_mode: [],
      is_lifetime: 1, keyword, keyword_type: 6, m_type: 2, metrics: [],
      order_field: 'create_time', order_type: 1, page, page_size: 100,
      permission_type: [], placement_id: [], st: '2016-12-30',
    },
    { headers: headers({ 'content-type': 'application/json' }), timeout: 60000 }
  );
  if (data?.code !== 0) throw new Error(`TikTok material list failed: ${JSON.stringify(data).slice(0, 1200)}`);
  return { infos: (data.data?.material_infos || []).map(x => x.base_info).filter(Boolean), total: data.data?.total || 0 };
}

export async function resolveMaterialUrl(item, { retries = 5, delayMs = 2500, maxPages = 20 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    for (let page = 1; page <= maxPages; page++) {
      const { infos, total } = await listMaterials(page, attempt === 0 ? item.name : '');
      const match = infos.find(m => m.image_url && String(m.image_url).includes(item.web_uri));
      if (match) return match.image_url;
      if (page * 100 >= total || infos.length === 0) break;
    }
    if (attempt < retries) await new Promise(r => setTimeout(r, delayMs));
  }
  throw new Error(`Could not resolve CDN image_url for ${item.name}`);
}

export async function uploadRegisterResolve(filePath) {
  const uploaded = await uploadImage(filePath);
  await registerMaterial(uploaded);
  const imageUrl = await resolveMaterialUrl(uploaded);
  return { ...uploaded, image_url: imageUrl };
}
