import {facebookAuth} from './facebook-auth.service.js';
import {registerPlayback,playbackList} from "./facebook-playback.service.js";
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const check = (ok, message) => { if (!ok) throw new Error(message); };
const digest = x => createHash('sha256').update(x).digest('hex');
const jobs = new Set();
const validId = s => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(s);
const root = (base,id) => {
  check(validId(id),'Invalid job ID');
  return resolve(base,id);
};
function config(env) {
  const get = (k,d='') => String(env['FACEBOOK_'+k] ?? d).trim();
  function flag(k,d=false){
    const v=get(k,d).toLowerCase();
    check(['true','false'].includes(v),'Invalid FACEBOOK_'+k);
    return v==='true';
  }
  const csv = k => get(k).split(',').map(s=>s.trim()).filter(Boolean);
  const publish=flag('PUBLISH'), prefer=flag('PREFER_PRIVATE',true);
  const fallback=flag('ALLOW_PUBLIC_FALLBACK');
  const target=JSON.parse(get('TARGETING_JSON','{}'));
  check(target && Object.getPrototypeOf(target)===Object.prototype,'Bad targeting object');
  const countries=csv('COUNTRIES'), excluded=csv('EXCLUDED_COUNTRIES'), locales=csv('LOCALES');
  check([...countries,...excluded].every(s=>/^[A-Z]{2}$/.test(s)) &&
    !countries.some(s=>excluded.includes(s)), 'Invalid or conflicting country codes');
  if(countries.length) target.geo_locations={...target.geo_locations,countries};
  if(excluded.length) target.excluded_countries=excluded;
  if(locales.length) target.locales=locales;
  if(get('MIN_AGE')) target.age_min=Number(get('MIN_AGE'));
  if('age_min' in target) check([13,15,18,21,25].includes(target.age_min),'Invalid minimum age');
  const auth=facebookAuth(env);
  const version=get('GRAPH_VERSION','v27.0'), page=get('PAGE_ID'), token=auth?null:get('PAGE_ACCESS_TOKEN');
  check(/^v\d+\.\d+$/.test(version)&&/^\d+$/.test(page)&&(auth||token),'Check Facebook version, Page ID and token');
  const timeout=Number(get('TIMEOUT_MS',120000)), interval=Number(get('INTERVAL_MS',1200));
  check(Number.isSafeInteger(timeout)&&timeout>=1000&&timeout<=1800000&&Number.isSafeInteger(interval)&&interval>=0&&interval<=3600000,'Invalid timeouts');
  return {auth,enabled:flag('UPLOAD_ENABLED'), play:flag('PLAY_ENABLED',true),publish,prefer,fallback,target,page,token,timeout,interval,
    api:'https://graph.facebook.com/'+version+'/'};
}
async function graph(c,path,body) {
  const access=c.auth ? await c.auth.access() : {token:c.token};
  if(access.proof){
    if(body)body.set('appsecret_proof',access.proof);
    else path+=(path.includes('?')?'&':'?')+'appsecret_proof='+access.proof;
  }
  let r,data;
  try{
    r=await fetch(c.api+path,{method:body?'POST':'GET',body,redirect:'error',
      headers:{Authorization:'Bearer '+access.token},signal:AbortSignal.timeout(c.timeout)});
    data=await r.json();
  }catch{throw Error('Facebook photo request failed. Check the Page before retrying.')}
  if(access.invalidate && [190,102].includes(Number(data.error?.code))){
    access.invalidate();
    throw Error('Reconnect Facebook on the upload page.');
  }
  if(!r.ok || data.error) throw new Error('Facebook HTTP '+r.status+' Graph code '+(data.error?.code??'unknown'));
  return data;
}
async function image(c,id) {
  check(/^\d+$/.test(id),'Invalid photo ID');
  const {images}=await graph(c,id+'?fields=images');
  const best=images?.sort((a,b)=>b.width*b.height-a.width*a.height)[0];
  check(best?.source,'No Facebook image rendition');
  const u=new URL(best.source);
  check(u.protocol==='https:' && !u.username && !u.password && !u.port &&
    /\.(fbcdn\.net|facebook\.com|fbsbx\.com)$/.test(u.hostname),'Unexpected CDN address');
  return u.href;
}
async function save(path,data){
  const tmp=path+'.'+randomUUID()+'.tmp';
  await writeFile(tmp,data,{mode:0o600});
  await rename(tmp,path);
}
async function load(path){
  try{return JSON.parse(await readFile(path,'utf8'))}
  catch(e){if(e.code!=='ENOENT') throw e}
}
export async function uploadFacebook({jobId,outputs='outputs',env=process.env,onProgress=()=>{}}){
  if(String(env.FACEBOOK_UPLOAD_ENABLED).trim().toLowerCase()!=='true') return {disabled:true};
  const c=config(env), dir=root(outputs,jobId), out=join(dir,'facebook');
  // Only Me is not verified for Page publication. Never assume SELF is honored.
  if(c.publish && c.prefer && !c.fallback) throw new Error('Only Me unavailable. Publication blocked.');
  if(c.publish) console.warn('[FACEBOOK] Publishing Page photos. Other people may see them.',JSON.stringify(c.target));
  check(!jobs.has(dir),'Facebook upload already active');
  jobs.add(dir);
  try{
    const source=await readFile(join(dir,'master.m3u8'),'utf8');
    const lines=source.split(/\r?\n/);
    const uris=lines.map(x=>x.trim()).filter(x=>x&&!x.startsWith('#'));
    const names=uris.map(u=>u.split('/').pop());
    check(source.startsWith('#EXTM3U')&&source.includes('#EXT-X-ENDLIST')&&names.length &&
      new Set(names).size===names.length && lines.filter(l=>l.startsWith('#EXTINF:')).length===names.length &&
      names.every((n,i)=>validFile(jobId,n)&&(uris[i]===n||uris[i]==='/hls/'+jobId+'/'+n)),
      'Expected complete local PNG master.m3u8');
    await mkdir(out,{recursive:true});
    const statePath=join(out,'upload.json');
    const fingerprint=digest(JSON.stringify([source,c.page,c.publish,c.target]));
    const state=await load(statePath)??{fingerprint,photos:{},published:c.publish};
    check(state.fingerprint===fingerprint,'Playlist or audience changed. Use a new job.');
    const mapping=new Map();
    let sent=false;
    for(const [i,name] of names.entries()){
      const png=await readFile(join(dir,name));
      const stamp=digest(png);
      const width=png.readUInt32BE(16),height=png.readUInt32BE(20);
      check(width===2048,'Facebook requires Robust mode. Local and other platforms are unaffected.');
      const item=state.photos[name]??={stamp,width,height,parts:[]};
      check(item.stamp===stamp,'Local PNG changed. Use a new job.');
      let j=0;
      for(const bytes of splitCarrier(png)){
        if(!item.parts[j]){
          if(sent) await sleep(c.interval);
          console.log('[FACEBOOK:UPLOAD]',i+1,'/',names.length,name,'part',j+1);
          const form=new FormData();
          form.set('published',String(c.publish));
          if(Object.keys(c.target).length) form.set('targeting',JSON.stringify(c.target));
          form.set('source',new Blob([bytes],{type:'image/png'}),name.replace('.png','-'+j+'.png'));
          const {id}=await graph(c,c.page+'/photos',form);
          check(typeof id==='string'&&/^\d+$/.test(id),'Missing Facebook photo ID');
          item.parts.push({id});
          sent=true;
          await save(statePath,JSON.stringify(state));
        }
        const part=item.parts[j++];
        part.url=await image(c,part.id);
        await save(statePath,JSON.stringify(state));
        onProgress({platform:'facebook',done:i+1,total:names.length,part:j,percent:Math.floor(95*(i+j/Math.ceil(height/2048))/names.length)});
      }
      mapping.set(uris[i],'/facebook-hls/'+jobId+'/'+name+'?height='+height);
    }
    const file=join(out,'facebook-source.m3u8');
    await save(file,lines.map(l=>mapping.get(l.trim())??l).join('\n'));
    onProgress({platform:'facebook',percent:100});
    console.log('[FACEBOOK:DONE]',file);
    return {file,player:'/pages/player.html?source=facebook&key='+jobId};
  }finally{jobs.delete(dir)}
}

import { inflateSync } from 'node:zlib';
import { encodeRgbPng } from '../media/embed.service.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
function validFile(id,file){
  return validId(id)&&file.startsWith(id+'-')&&/^seg_\d{5}\.png$/.test(file.slice(id.length+1));
}
// The project's RGB encoder always emits one IDAT and unfiltered rows.
// Use balanced 8-row aligned strips so the last photo isn't a tiny sliver.
export function* splitCarrier(png){
  const w=png.readUInt32BE(16), h=png.readUInt32BE(20);
  check(w===2048 && h>0 && h<=16384 && png.toString('ascii',37,41)==='IDAT','Unexpected PNG layout');
  if(h<=2048){yield png;return}
  const stride=w*3, rows=8*Math.ceil(h/Math.ceil(h/2048)/8);
  const raw=inflateSync(png.subarray(41,41+png.readUInt32BE(33)),{maxOutputLength:(stride+1)*h});
  check(raw.length===(stride+1)*h,'Incomplete PNG');
  for(let y=0;y<h;y+=rows){
    const height=Math.min(h-y,rows), rgb=Buffer.allocUnsafe(height*stride);
    for(let j=0;j<height;j++){
      const pos=(y+j)*(stride+1);
      check(raw[pos]===0,'Unsupported row filter');
      raw.copy(rgb,j*stride,pos+1,pos+1+stride);
    }
    yield encodeRgbPng(rgb,w,height);
  }
}
const renewed=new Map();
export async function facebookImage(jobId,file,index,outputs='outputs',env=process.env){
  const c=config(env);
  check(c.play,'Facebook playback disabled');
  check(validFile(jobId,file)&&Number.isSafeInteger(index)&&index>=0,'Invalid Facebook segment');
  const out=join(root(outputs,jobId),'facebook');
  const state=await load(join(out,'upload.json'));
  const part=state?.photos?.[file]?.parts[index];
  check(part?.url,'Missing Facebook segment');
  for(let i=0;i<2;i++){
    const u=new URL(i?await image(c,part.id):renewed.get(part.id)??part.url);
    check(u.protocol==='https:' && !u.username && !u.password && !u.port &&
      /\.(fbcdn\.net|facebook\.com|fbsbx\.com)$/.test(u.hostname),'Unexpected CDN address');
    let r;
    try{
      let current=u;
      for(let hop=0;hop<=3;hop++){
        check(current.protocol==='https:' && !current.username && !current.password && !current.port &&
          /\.(fbcdn\.net|facebook\.com|fbsbx\.com)$/.test(current.hostname),'Unexpected redirect');
        r=await fetch(current,{redirect:'manual',signal:AbortSignal.timeout(c.timeout)});
        if(![301,302,303,307,308].includes(r.status))break;
        await r.body?.cancel();
        check(hop<3 && r.headers.has('location'),'Invalid CDN redirect');
        current=new URL(r.headers.get('location'),current);
      }
    }catch(error){
      if(!i)continue;
      throw Error('CDN fetch failed: '+(error.cause?.code||error.name));
    }
    if(r.ok && /^image\//i.test(r.headers.get('content-type')||'')){
      if(i){
        if(renewed.size>=256) renewed.delete(renewed.keys().next().value);
        renewed.set(part.id,u.href);
      }
      return r;
    }
    await r.body?.cancel();
    if(i)throw new Error('Facebook image unavailable HTTP '+r.status);
  }
}
export function facebookPlayable(){
  return String(process.env.FACEBOOK_PLAY_ENABLED??'true').trim().toLowerCase()==='true';
}
export function registerFacebook(app,outputs){
  registerPlayback(app,outputs,validId,facebookPlayable,facebookImage);
  app.get('/facebook-source/:jobId.m3u8',async(req,res)=>{
    if(!facebookPlayable()||!validId(req.params.jobId))return res.sendStatus(404);
    try{
      const file=join(root(outputs,req.params.jobId),'facebook','facebook-source.m3u8');
      res.set({'Content-Type':'application/vnd.apple.mpegurl','Cache-Control':'no-store'}).send(playbackList(await readFile(file,'utf8'),req.params.jobId));
    }catch{res.sendStatus(404)}
  });
  app.get('/facebook-hls/:jobId/:file',async(req,res)=>{
    const {jobId,file}=req.params;
    if(!facebookPlayable()||!validFile(jobId,file)||!/^\d$/.test(req.query.part??''))return res.sendStatus(404);
    try{
      const r=await facebookImage(jobId,file,Number(req.query.part),outputs);
      res.set({'Content-Type':r.headers.get('content-type'),'Cache-Control':'private, no-store'});
      await pipeline(Readable.fromWeb(r.body),res);
    }catch(e){
      console.warn('[FACEBOOK:PLAY]',e.message);
      if(!res.headersSent&&!res.destroyed)res.sendStatus(502);
    }
  });
}
