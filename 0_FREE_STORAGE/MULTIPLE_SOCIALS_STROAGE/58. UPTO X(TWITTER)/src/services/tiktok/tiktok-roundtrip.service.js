import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import axios from 'axios';
import FormData from 'form-data';
import { buildTikTokSourcePlaylist } from './tiktok-playlist.service.js';

const log = (step, msg) => console.log(`[${new Date().toLocaleString('en-GB',{hour12:false})}] [TIKTOK:${step}] ${msg}`);
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const RETRIES = Math.max(1, Number(process.env.TIKTOK_RETRIES || 8));

function getConfig() {
  return {
    orgId: process.env.TIKTOK_ORG_ID,
    cookie: process.env.TIKTOK_COOKIE,
    base: (process.env.TIKTOK_BASE_URL || 'https://business.tiktok.com').replace(/\/$/, ''),
  };
}
function headers(c, extra={}) {
  const csrf = /(?:^|;\s*)csrftoken=([^;]+)/.exec(c.cookie || '')?.[1] || /(?:^|;\s*)tt_csrf_token=([^;]+)/.exec(c.cookie || '')?.[1];
  return { accept:'application/json, text/plain, */*', origin:c.base,
    referer:`${c.base}/manage/material/image?org_id=${encodeURIComponent(c.orgId)}`,
    cookie:c.cookie, ...(csrf ? {'x-csrftoken':csrf} : {}), ...extra };
}
function assertConfig(c) {
  if (!c.orgId || !c.cookie) throw new Error('Set TIKTOK_ORG_ID and TIKTOK_COOKIE in root .env. Never put cookies in source code.');
}
async function retry(label, fn, attempts=RETRIES) {
  let last;
  for (let i=1;i<=attempts;i++) {
    try { return await fn(); }
    catch(e) {
      last=e;
      const status=e.response?.status;
      const bodyText = e.response?.data == null ? '' : (typeof e.response.data === 'string' ? e.response.data : JSON.stringify(e.response.data));
      // TikTok's web upload endpoint intermittently returns HTTP 400
      // 'Error when parsing request' for streamed multipart bodies. Retry this
      // specific parser failure with a newly-built multipart body and explicit
      // Content-Length; do not retry other deterministic 400 responses.
      const multipartParseFailure = status === 400 && /error when parsing request|parse request|multipart/i.test(bodyText);
      const retryable = !status || status===408 || status===425 || status===429 || status>=500 || multipartParseFailure;
      if (!retryable || i===attempts) break;
      const wait=(multipartParseFailure ? Math.min(12000, 2500 * i) : Math.min(30000, 1200 * (2 ** (i-1)))) + Math.floor(Math.random()*400);
      log('RETRY', `${label}: ${status ? `HTTP ${status}` : e.code || e.message}; attempt ${i}/${attempts}; wait ${wait}ms`);
      await sleep(wait);
    }
  }
  if (last?.response) {
    const body = typeof last.response.data === 'string' ? last.response.data : JSON.stringify(last.response.data);
    const detail = (body || last.message).slice(0, 1600);
    throw new Error(`TikTok HTTP ${last.response.status} during ${label}: ${detail}`);
  }
  throw last;
}
async function uploadAndRegister(filePath, c) {
  const name = path.basename(filePath);
  const uploadTimeout = Math.max(30000, Number(process.env.TIKTOK_UPLOAD_TIMEOUT_MS || 240000));
  // IMPORTANT: every retry must create a NEW FormData instance and a NEW file
  // stream. Reusing a consumed multipart stream causes ECONNRESET and the
  // MaxListenersExceededWarning seen in the user's log.
  const up = await retry(`upload ${name}`, async () => {
    const form = new FormData();
    const fileStream = fs.createReadStream(filePath);
    form.append('Filedata', fileStream, { filename: name, contentType: 'image/png' });
    try {
      // TikTok's parser is more reliable with a known Content-Length than
      // chunked transfer encoding for large PNG carrier files.
      const contentLength = await new Promise((resolve, reject) => {
        form.getLength((err, length) => err ? reject(err) : resolve(length));
      });
      return await axios.post(
        `${c.base}/api/v3/bm/material/image/upload/?org_id=${encodeURIComponent(c.orgId)}`,
        form,
        {
          headers: headers(c, { ...form.getHeaders(), 'content-length': String(contentLength) }),
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
          timeout: uploadTimeout,
          maxRedirects: 0,
        }
      );
    } finally {
      fileStream.destroy();
    }
  });
  const info=up.data?.data?.image_info;
  if(!info?.web_uri) throw new Error(`TikTok upload response missing image_info.web_uri: ${JSON.stringify(up.data).slice(0,1200)}`);
  const item={web_uri:info.web_uri,name};
  const reg=await retry(`register ${item.name}`,()=>axios.post(
    `${c.base}/api/v3/bm/material/image/create/?org_id=${encodeURIComponent(c.orgId)}`,
    {web_uri:item.web_uri,original_web_uri:item.web_uri,name:item.name,show_error:false},
    {headers:headers(c,{'content-type':'application/json'}),timeout:60000}));
  if(reg.data?.code!==0) throw new Error(`Material registration failed: ${JSON.stringify(reg.data).slice(0,800)}`);
  return item;
}
async function listMaterials(c,page,keyword='') {
  const today=new Date().toISOString().slice(0,10);
  const {data}=await retry(`material/list page ${page}`,()=>axios.post(
    `${c.base}/api/v3/bm/material/list/?org_id=${encodeURIComponent(c.orgId)}&call_platform=library`,
    {cost_lower:'',cost_upper:'',country:[],et:today,image_mode:[],is_lifetime:1,keyword,keyword_type:6,m_type:2,metrics:[],order_field:'create_time',order_type:1,page,page_size:100,permission_type:[],placement_id:[],st:'2016-12-30'},
    {headers:headers(c,{'content-type':'application/json'}),timeout:90000}));
  if(data?.code!==0) throw new Error(`Material list failed: ${JSON.stringify(data).slice(0,800)}`);
  return {items:(data.data?.material_infos||[]).map(x=>x.base_info).filter(Boolean),total:Number(data.data?.total||0)};
}
async function discoverPreviouslyUploaded(pngNames,c) {
  const found=new Map();
  // Recover successful uploads from an earlier run that stopped before its
  // local checkpoint was written. Filenames are UUID-prefixed and unique.
  for (const name of pngNames) {
    try {
      const result=await listMaterials(c,1,name);
      const match=result.items.find(m=>m.material_name===name && m.image_url);
      if(match) {
        found.set(name,{name,image_url:match.image_url,web_uri:null,recovered:true});
        log('RESUME',`Found already-uploaded TikTok material: ${name}; skipping duplicate upload`);
      }
    } catch (err) {
      log('RESUME',`Could not check existing material for ${name}: ${err.message}`);
    }
  }
  return found;
}

async function resolveAll(items,c) {
  const pending=new Map(items.filter(x=>!x.image_url).map(x=>[x.web_uri,x]));
  const resolved=new Map(items.filter(x=>x.image_url).map(x=>[x.name,{...x}]));
  // Material Library indexing is asynchronous. Re-scan the full paginated list
  // on each retry; resolve ONLY when both user-specified identity conditions match.
  for(let attempt=1;attempt<=RETRIES && pending.size;attempt++) {
    let page=1, total=Infinity;
    while((page-1)*100<total) {
      const result=await listMaterials(c,page,'');
      total=result.total;
      for(const m of result.items) {
        if(!m.image_url) continue;
        for(const [uri,item] of pending) {
          if(String(m.image_url).includes(uri) && m.material_name===item.name) {
            resolved.set(item.name,{...item,image_url:m.image_url});
            pending.delete(uri);
          }
        }
      }
      if(!result.items.length || page*100>=total) break;
      page++;
    }
    log('RESOLVE',`Material List scan ${attempt}/${RETRIES}: resolved ${resolved.size}/${items.length}; pending ${pending.size}`);
    if(pending.size && attempt<RETRIES) await sleep(Math.min(20000,2000*attempt));
  }
  if(pending.size) throw new Error(`TikTok Material List did not return ${pending.size} exact material(s): ${[...pending.values()].map(x=>x.name).join(', ')}`);
  return items.map(x=>x.image_url ? resolved.get(x.name) : resolved.get(x.name));
}

export async function runTikTokRoundtrip(jobDir,pngNames,root,onProgress = () => {}) {
  const c=getConfig(root); assertConfig(c);
  const resultDir=path.join(jobDir,'tiktok-roundtrip');
  await fsp.mkdir(resultDir,{recursive:true});
  log('START',`Phase 1/2: uploading ALL ${pngNames.length} PNG carriers; CDN image downloads are disabled`);
  // Persist each completed upload+registration so a later run resumes at the
  // first unfinished PNG instead of uploading already-accepted carriers again.
  const checkpointPath=path.join(resultDir,'upload-progress.json');
  let checkpoint=[];
  try { checkpoint=JSON.parse(await fsp.readFile(checkpointPath,'utf8')); if(!Array.isArray(checkpoint)) checkpoint=[]; } catch {}
  const byName=new Map(checkpoint.filter(x=>x && x.name && (x.web_uri || x.image_url)).map(x=>[x.name,x]));
  if(byName.size===0) {
    const recovered=await discoverPreviouslyUploaded(pngNames,c);
    for(const [name,item] of recovered) byName.set(name,item);
    if(recovered.size) await fsp.writeFile(checkpointPath,JSON.stringify(pngNames.filter(n=>byName.has(n)).map(n=>byName.get(n)),null,2));
  }
  const uploaded=[];
  for(let i=0;i<pngNames.length;i++) {
    const name=pngNames[i], local=path.join(jobDir,name);
    const existing=byName.get(name);
    if(existing) {
      uploaded.push({...existing,local_path:local});
      log('UPLOAD',`[${i+1}/${pngNames.length}] ${name} already uploaded; resuming without duplicate upload`);
      onProgress(i + 1, pngNames.length, "upload");
      continue;
    }
    log('UPLOAD',`[${i+1}/${pngNames.length}] ${name}`);
    const item=await uploadAndRegister(local,c);
    byName.set(name,item);
    uploaded.push({...item,local_path:local});
    await fsp.writeFile(checkpointPath,JSON.stringify(pngNames.filter(n=>byName.has(n)).map(n=>byName.get(n)),null,2));
    onProgress(i + 1, pngNames.length, "upload");
    // Gentle pacing helps avoid TikTok Business endpoint burst throttling.
    if(i<pngNames.length-1) await sleep(Math.max(0,Number(process.env.TIKTOK_UPLOAD_INTERVAL_MS||1200)));
  }
  await fsp.writeFile(path.join(resultDir,'upload.json'),JSON.stringify(uploaded.map(({local_path,...x})=>x),null,2));
  log('UPLOAD',`All uploads registered: ${uploaded.length}/${pngNames.length}`);

  log('RESOLVE','Phase 2/2: querying TikTok Material List after all uploads; strict web_uri + material_name match');
  const resolved=await resolveAll(uploaded,c);
  onProgress(resolved.length, uploaded.length, "resolve");
  const originalPlaylist=await fsp.readFile(path.join(jobDir,'master.m3u8'),'utf8');
  const sourcePlaylist=path.join(resultDir,'tiktok-source.m3u8');
  const keyBytes = await fsp.readFile(path.join(jobDir, 'key.bin')).catch(async () => {
    const m = originalPlaylist.match(/^#EXT-X-APP-KEY:([A-Za-z0-9+/=]+)$/m);
    if (!m) throw new Error('M3U8 does not contain the embedded AES key');
    return Buffer.from(m[1], 'base64');
  });
  await fsp.writeFile(sourcePlaylist,buildTikTokSourcePlaylist(originalPlaylist,resolved,keyBytes.toString('base64')));
  // Store the exact TikTok CDN image_url mapping used by the TikTok M3U8
  // and by the Service Worker CORS fallback. No CDN PNG is saved locally.
  await fsp.writeFile(path.join(resultDir,'upload.json'),JSON.stringify(resolved.map(({local_path,...x})=>x),null,2));
  // Remove obsolete temporary metadata only after both durable outputs exist.
  for (const tempName of ['report.json','resolved-materials.json','uploads.json']) {
    await fsp.unlink(path.join(resultDir,tempName)).catch(() => {});
  }
  log('PLAYLIST',`Created TikTok CDN URL-list tiktok-source.m3u8 with ${resolved.length} image_url entries`);
  await fsp.unlink(checkpointPath).catch(()=>{});
  log('DONE',`TikTok workflow complete: uploaded=${uploaded.length}, playlist_urls=${resolved.length}, CDN PNGs saved=0`);
  return resolved;
}
