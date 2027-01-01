import {facebookAuth} from './facebook/facebook-auth.service.js';
import {registerDirectPlayback,videoUrl} from './facebook-direct-playback.service.js';
import axios from 'axios';
import {transportSettings,uploadMP4} from './facebook-direct-upload.service.js';
import {directRecord, recordAccepted, saveReference, watchReference, watchingReference} from './facebook-direct-record.service.js';
import {inspectDirectInput} from './facebook-direct-probe.service.js';
import {open,writeFile,mkdir,rm} from 'node:fs/promises';
import {join,extname} from 'node:path';
import {randomUUID} from 'node:crypto';
import multer from 'multer';

const yes=v=>String(v).trim().toLowerCase()==='true';
function number(value, fallback, max){
  const n=Number(value);
  return Number.isSafeInteger(n)&&n>0&&n<=max?n:fallback;
}
export function directOptions(env=process.env){
  const enabled=yes(env.FACEBOOK_DIRECT_ENABLED);
  const mode=env.FACEBOOK_DIRECT_DEFAULT||'direct';
  return {enabled,mode:enabled&&['both','direct','standard'].includes(mode)?mode:'standard',
    published:yes(env.FACEBOOK_DIRECT_PUBLISH),
    playback:yes(env.FACEBOOK_DIRECT_PLAY_ENABLED??true),
    maxMB:number(env.FACEBOOK_DIRECT_MAX_MB,16384,1048576)};
}
// Take the Page ID and token as a pair. Never silently switch the publishing Page.
function credentials(env){
  const shared = yes(env.FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS);
  const prefix = shared ? 'FACEBOOK_' : 'FACEBOOK_DIRECT_';
  const page = String(env[prefix+'PAGE_ID'] ?? '').trim();
  const manager = shared && facebookAuth(env);
  const token = manager ? null : String(env[prefix+'PAGE_ACCESS_TOKEN'] ?? '').trim();
  const input = String(env.FACEBOOK_DIRECT_GRAPH_VERSION ?? '').trim() || 'v27.0';
  const version = /^v?\d+\.\d+$/i.test(input) ? 'v'+input.replace(/^v/i,'') : '';
  const errors = [];
  if (!/^[1-9]\d*$/.test(page)) errors.push(prefix+'PAGE_ID must contain the numeric Page ID only');
  if (manager) {
    if (manager.problem()) errors.push(manager.problem());
  } else if (!token || /\s/.test(token) || /^(?:YOUR_(?:NEW_)?(?:PAGE_)?(?:ACCESS_)?TOKEN|<.*>|\$.*)$/i.test(token)) {
    errors.push(prefix+'PAGE_ACCESS_TOKEN requires a Page token, without Bearer or placeholders');
  }
  if (!version) errors.push('FACEBOOK_DIRECT_GRAPH_VERSION must look like v27.0');
  if (errors.length) throw Error(errors.join('. '));
  return {page,token,version};
}
async function activeCredentials(env) {
  const auth=yes(env.FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS) && facebookAuth(env);
  const current=auth && await auth.access();
  return {...credentials(env),...current};
}
function directTargeting(env){
  let value;
  try { value=JSON.parse(env.FACEBOOK_DIRECT_TARGETING_JSON||'{}'); } catch {}
  if (!value || typeof value!=='object' || Array.isArray(value)) {
    throw Error('FACEBOOK_DIRECT_TARGETING_JSON must be a JSON object');
  }
  return value;
}
export function directConfigError(env=process.env){
  try {
    credentials(env);
    directTargeting(env);
    transportSettings(env);
    return null;
  } catch (error) {
    return error.message;
  }
}
// The masked reference may come from a previous version and is not a readiness signal.
// Keep only short-lived states here. Never return the signed URL to the library.
const states = new Map();
const checking = new Map();
const videoKey = info => info.page + '/' + info.videoId;
function remember(key,state,ms) {
  states.delete(key);
  if (states.size>=512) states.delete(states.keys().next().value);
  states.set(key,{state,until:Date.now()+ms});
}
function lookupSource(info,env=process.env,http=axios) {
  const key=videoKey(info);
  if (checking.has(key)) return checking.get(key);
  const task=sourceFor(info,env,http).then(result=>{
    if (result.pending) remember(key,'processing',4000);
    else remember(key,'ready',120000);
    return result;
  }).catch(error=>{
    if(error.processingFailed) remember(key,'failed',60000);
    else remember(key,'unavailable',12000);
    throw error;
  }).finally(()=>checking.delete(key));
  checking.set(key,task);
  return task;
}

export async function libraryDirectStatus(dir,{check=false,env=process.env,http=axios}={}) {
  const info=await directRecord(dir);
  const result=directState=>({
    directUploaded:Boolean(info), directState, directPlayable:directState==='ready'
  });
  if (!info) return result('none');
  const options=directOptions(env);
  const key=videoKey(info);
  const cached=states.get(key);
  const current=cached?.until>Date.now() ? cached.state : null;
  try {
    if (credentials(env).page!==info.page) return result(options.playback?'unavailable':'disabled');
  } catch { return result(options.playback?'unavailable':'disabled'); }
  // Resume recent uploads after a server restart. The background watcher is shared
  // by all open tabs, including while the user is away from the dashboard.
  if (info.streamUrl==='' && options.enabled && !current && !checking.has(key) &&
      Date.now()-Date.parse(info.uploadedAt)<7200000) {
    watchReference(dir,info,item=>lookupSource(item,env,http));
  }
  if (!options.playback) return result('disabled');
  if (current) return result(current);
  if (watchingReference(dir)) return result('processing');
  if (!check) return result('checking');
  // Older uploads are checked on demand, only for visible cards.
  try {
    const source=await lookupSource(info,env,http);
    if (source.pending) return result('processing');
    await saveReference(dir,info,source.url).catch(()=>{});
    return result('ready');
  } catch (error) { return result(error.processingFailed?'failed':'unavailable'); }
}
export {directRecord};
function graphError(response){
  const code=Number(response?.data?.error?.code);
  return 'Facebook HTTP '+response.status+(Number.isInteger(code)?' Graph code '+code:'');
}
export async function sendDirect(file,dir,progress=()=>{},env=process.env,http=axios){
  const opt=directOptions(env);
  if(!opt.enabled)throw Error('Direct MP4 disabled');
  const auth=await activeCredentials(env);
  if(extname(file.originalname).toLowerCase()!=='.mp4'||!file.size||file.size>opt.maxMB*1048576)throw Error('Choose an MP4 within the configured size limit');
  const fd=await open(file.path,'r');
  const header=Buffer.alloc(12);
  try{await fd.read(header,0,12,0)}finally{await fd.close()}
  if(header.toString('ascii',4,8)!=='ftyp')throw Error('MP4 file header missing');
  const videoId=await uploadMP4({
    http,file,credentials:auth,settings:transportSettings(env),
    published:opt.published,targeting:directTargeting(env),progress,
    timeout:number(env.FACEBOOK_DIRECT_TIMEOUT_MS,21600000,2147483647)
  });
  const info={page:auth.page,videoId,published:opt.published,uploadedAt:new Date().toISOString()};
  console.log('[FB DIRECT:ACCEPTED] videoId='+info.videoId);
  const saved=await recordAccepted(dir,info,typeof http.get==='function' ? item=>lookupSource(item,env,http) : null);
  progress(100);
  return saved;
}
export async function sourceFor(info,env=process.env,http=axios){
  const {page,token,version,proof,invalidate}=await activeCredentials(env);
  if(info?.page!==page||!/^\d+$/.test(info?.videoId||''))throw Error('Video ID or Page mismatch');
  const url='https://graph.facebook.com/'+version+'/'+info.videoId;
  const get=async fields=>{
    try{return await http.get(url,{headers:{Authorization:'Bearer '+token},params:proof?{fields,appsecret_proof:proof}:{fields},timeout:20000,maxRedirects:0,validateStatus:()=>true})}
    catch{throw Error('Facebook status request failed')}
  };
  let r=await get('status,source');
  const verify=response=>{
    if(invalidate && [190,102].includes(Number(response.data?.error?.code))){
      invalidate();
      throw Object.assign(Error('Reconnect Facebook on the upload page.'),{permanent:true});
    }
    if(response.status!==200||response.data?.error)
      throw Object.assign(Error(graphError(response)),{permanent:[401,403].includes(response.status)});
  };
  // A source-only fallback can expose an early preview. Require an explicit ready
  // status first, including when Facebook requires separate field requests.
  const separate=r.status===400&&r.data?.error?.code===100;
  if(separate) r=await get('status');
  verify(r);
  const status=r.data?.status || {};
  const normalize=value=>String(value||'').trim().toLowerCase();
  const state=normalize(status.video_status);
  const phases=[status.uploading_phase,status.processing_phase];
  if(info.published) phases.push(status.publishing_phase);
  const reported=phases.filter(phase=>phase?.status!=null).map(phase=>normalize(phase.status));
  if([state,...reported].some(s=>['error','failed','expired','canceled','cancelled'].includes(s)))
    throw Object.assign(Error('Facebook video processing failed'),{permanent:true,processingFailed:true});
  if(state!=='ready' || reported.some(s=>!['complete','completed','ready'].includes(s)) ||
      (status.processing_progress!=null && Number(status.processing_progress)!==100)) return {pending:true};
  if(separate) { r=await get('source'); verify(r); }
  if(!r.data?.source) return {pending:true};
  const u=videoUrl(r.data.source);
  if(u.href.includes(token)||decodeURIComponent(u.pathname).includes(token))throw Error('Unexpected Facebook video URL');
  return {url:u.href};
}
export function installDirect(app,outputs,tmp,setProgress,standard){
  const opt=directOptions();
  // Validate locally at startup. Neither the Page token nor its value is sent to the dashboard.
  const manager=yes(process.env.FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS) && facebookAuth();
  const initial=opt.enabled ? directConfigError() : null;
  const getError=()=>manager && opt.enabled ? directConfigError() : initial;
  const configError=initial;
  if (configError) console.warn('[FB DIRECT:CONFIG]',configError);
  else if (opt.enabled) console.log('[FB DIRECT:CONFIG] Local checks passed. Credentials='+
    (manager?'Facebook Login':yes(process.env.FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS)?'shared Page':'separate Direct')+
    ', published='+opt.published);
  const receive=multer({dest:tmp,limits:{fileSize:opt.maxMB*1048576}}).single('video');
  app.get('/api/facebook-direct/options',(_req,res)=>res.set('Cache-Control','no-store').json({
    ...opt,configError:getError(),managedLogin:Boolean(manager),loginIssue:Boolean(manager && manager.problem())
  }));
  app.get('/api/facebook-direct/:id/status',async(req,res)=>{
    res.set('Cache-Control','private, no-store');
    if (!opt.playback || !/^[a-f0-9-]{36}$/i.test(req.params.id)) return res.sendStatus(404);
    const result=await libraryDirectStatus(join(outputs,req.params.id),{check:true});
    if (!result.directUploaded) return res.sendStatus(404);
    res.json(result);
  });
  registerDirectPlayback(app,{outputs,enabled:opt.playback,readRecord:directRecord,
    resolveSource:info=>lookupSource(info),onSource:saveReference});
  return async (req,res,next)=>{
    const mode=req.query.workflow??opt.mode;
    if(mode==='standard')return standard(req,res,next);
    if(!opt.enabled||!['direct','both'].includes(mode))return res.status(400).send('Invalid or disabled workflow');
    if(mode==='direct'){
      if(manager){
        try { await manager.access(); }
        catch(err){return res.status(err.reason==='unavailable'?503:401).type('text').send(err.message);}
      }
      const issue=getError();
      if(issue)return res.status(422).type('text').send(issue);
    }
    receive(req,res,async err=>{
      const file=req.file;
      const id=/^[a-f0-9-]{36}$/i.test(req.body?.jobId||'')?req.body.jobId:randomUUID();
      let lastPercent=0;
      const fail=(msg,code)=>{setProgress(id,'Failed',lastPercent,msg);res.status(code).type('text').send(msg)};
      if(err?.code==='LIMIT_FILE_SIZE')return fail('Local Direct MP4 limit exceeded ('+opt.maxMB+' MiB)',413);
      if(err||!file)return fail('Invalid file upload',400);
      if(mode==='both'){
        if(file.size>4*1024**3){await rm(file.path,{force:true});return fail('Standard mode supports up to 4 GiB. Choose Direct only.',413)}
        req.directInput=await inspectDirectInput(file.path);
        req.directMP4=true;
        return next();
      }
      const dir=join(outputs,id);
      const metadata={name:file.originalname,size:file.size,uploadedAt:new Date().toISOString(),directOnly:true,quality:'Original MP4',bitrate:'Source'};
      const save=status=>writeFile(join(dir,'job.json'),JSON.stringify({...metadata,status}));
      let created=false;
      try{
        await mkdir(dir);created=true;
        metadata.directInput=await inspectDirectInput(file.path);
        if(metadata.directInput) metadata.resolution=metadata.directInput.width+'x'+metadata.directInput.height;
        await save('Uploading MP4');
        const update=(percent,detail)=>{
          lastPercent=9+Math.floor(percent*.89);
          setProgress(id,'Facebook Direct MP4',lastPercent,detail||percent+'% transferred');
        };
        update(0,'Sending original MP4');
        const info=await sendDirect(file,dir,update);
        await save('Facebook accepted');
        setProgress(id,'Completed',100,'Facebook accepted MP4. Processing may continue.');
        res.json({jobId:id,videoId:info.videoId});
      }catch(e){
        if(created)await save('Direct upload failed').catch(()=>{});
        const message=e.code?'Cannot save direct upload job. Check disk or duplicate job ID.':e.message;
        console.warn('[FB DIRECT:ERROR]',message);
        fail(message,e.status===413?413:(e.status===401 || e.reason==='expired')?401:502);
      }finally{await rm(file.path,{force:true}).catch(()=>{})}
    });
  };
}
