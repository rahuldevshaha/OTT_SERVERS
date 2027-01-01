import {readFile, writeFile, rename, mkdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {videoUrl} from './facebook-direct-playback.service.js';

const fileFor = dir => join(dir, 'facebook-direct', 'upload.json');
const urlStructure = 'https://{domain}/{path}?{temporary_signed_query}';
const pending = new Map();

export const watchingReference = dir => pending.has(fileFor(dir));

export async function directRecord(dir) {
  try { return JSON.parse(await readFile(fileFor(dir), 'utf8')); }
  catch { return null; }
}

// Keep the CDN directory for inspection. The placeholder is a label only.
// Playback always resolves the video ID and never substitutes text into this template.
export function referenceUrl(source) {
  const url = videoUrl(source);
  const path = decodeURIComponent(url.pathname);
  if (/[?#\x00-\x1f]|(?:access_token|appsecret_proof|signature|token|expires?)=/i.test(path)) {
    throw Error('Unexpected Facebook video path');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  if (!pathname) throw Error('Missing Facebook video path');
  const directory = pathname.slice(0, pathname.lastIndexOf('/') + 1);
  return url.origin + directory + '{SIGNED_TOKEN}.mp4';
}

function fields({page,videoId,published,uploadedAt},streamUrl='') {
  return {page,videoId,published,streamUrl,urlStructure,uploadedAt};
}

async function write(dir, value) {
  const file = fileFor(dir);
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});
    await rename(temp,file);
  } finally { await rm(temp,{force:true}).catch(()=>{}); }
}

const sameUpload = (a,b) => a && a.videoId===b.videoId && a.page===b.page && a.uploadedAt===b.uploadedAt;

// A playback request can also fill a missing reference or refresh a changed CDN path.
// A failed metadata update must never interrupt playback or retry an accepted upload.
export async function saveReference(dir, info, source) {
  const url = referenceUrl(source);
  const current = await directRecord(dir);
  if (!sameUpload(current,info)) return;
  if (current.streamUrl!==url || current.urlStructure!==urlStructure) {
    await write(dir,fields(current,url));
    console.log('[FB DIRECT:REFERENCE] Saved masked CDN template for videoId='+info.videoId);
  }
  return fields(current,url);
}

// Only GET Graph metadata while processing. Never fetch media or repeat the upload.
// The first result is fast when the source already exists. Later checks run in the background.
export function watchReference(dir, info, resolve, {delay, now=Date.now}={}) {
  if (info.streamUrl!=='' || !resolve) return;
  const key = fileFor(dir);
  if (pending.has(key)) return pending.get(key);
  const started = now();
  const check = async () => {
    let errors=0;
    for(let attempt=0;attempt<140 && now()-started<7200000;attempt++) {
      if(attempt) {
        await (delay ? delay(attempt) : wait(attempt<4?8000:attempt<12?20000:60000,undefined,{ref:false}));
        const existing = await directRecord(dir);
        if(!sameUpload(existing,info) || existing.streamUrl) return;
      }
      try {
        const data = await resolve(info);
        if (!data.pending) return await saveReference(dir,info,data.url);
        if (!attempt) console.log('[FB DIRECT:REFERENCE] Waiting for Facebook processing, videoId='+info.videoId);
        errors=0;
      } catch(err) {
        if(err.permanent || ++errors>=3) break;
      }
    }
    console.warn('[FB DIRECT:REFERENCE] Source unavailable. Playback can update the reference later.');
  };
  const task = check().catch(()=>undefined).finally(()=>pending.delete(key));
  pending.set(key,task);
  return task;
}

export async function recordAccepted(dir, info, resolve) {
  const saved = fields(info);
  await mkdir(join(dir,'facebook-direct'),{recursive:true});
  await write(dir,saved);
  const task=watchReference(dir,saved,resolve);
  if (!task) return saved;
  return await Promise.race([task, wait(1200, undefined, {ref:false})]) || saved;
}
