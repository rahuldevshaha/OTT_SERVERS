import {mkdir,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import multer from 'multer';
import {inspectDirectInput} from '../facebook-direct-probe.service.js';
import {registerMP4Playback} from '../media/mp4-playback.service.js';
import {createXApi,validMediaKey,xVideoUrl} from './api.js';
import {installXLogin,XError,safeMessage} from './auth.js';

const yes=value=>String(value).trim().toLowerCase()==='true';
const validJob=id=>typeof id==='string'&&/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id);
const pending=r=>['pending','in_progress'].includes(r.state);
const recordFile=dir=>join(dir,'x','upload.json');
async function loadRecord(dir){
  try{
    const r=JSON.parse(await readFile(recordFile(dir),'utf8'));
    if(!/^\d{1,19}$/.test(r.id)||!/^\d{1,20}$/.test(r.owner)||
      (r.key!=null&&(!validMediaKey(r.key)||r.key.split('_')[1]!==r.id)))return null;
    return r;
  }catch{return null;}
}
async function writeRecord(dir,r){
  const file=recordFile(dir),tmp=file+'.'+randomUUID()+'.tmp';
  try{
    await writeFile(tmp,JSON.stringify(r,null,2),{flag:'wx',mode:0o600});
    await rename(tmp,file);
  }catch{throw new XError('X received the file but its record could not be saved. Check the account before retrying.',500);}
  finally{await rm(tmp,{force:true}).catch(()=>{});}
}

export function installX(app,{root,outputs,tmp,setProgress,env=process.env,request=fetch,fetchMedia=fetch,now=Date.now,wait=delay}){
  const enabled=yes(env.X_ENABLED),saveLibrary=yes(env.X_SAVE_TO_LIBRARY);
  const value=Number(env.X_MAX_MB);
  const maxMB=Number.isInteger(value)&&value>0&&value<=16384?value:512;
  const auth=installXLogin(app,{root,enabled,saveLibrary,env,request,now});
  const api=createXApi({auth,request,saveLibrary,maxMB,now});
  const inFlight=new Map();
  const receive=multer({dest:tmp,limits:{fileSize:maxMB*1048576,files:1,fields:20}}).single('video');
  app.get('/api/x/options',(req,res)=>{
    res.set('Cache-Control','private, no-store');
    if(!enabled)return res.json({enabled:false});
    const origin=auth.origin(req);
    if(!origin)return res.json({enabled:true,blocked:true,configError:'Open X on the local server or set X_AUTH_ORIGIN behind a login.'});
    res.json({enabled,maxMB,saveLibrary,configured:auth.configured,name:auth.name(),configError:auth.issue(),
      callback:origin+'/auth/x/callback'});
  });
  app.use('/api/x',auth.guard);
  const expired=r=>r.library!=='saved'&&r.expiresAt!=null&&r.expiresAt<=now();
  const allowed=r=>enabled&&r.owner===auth.owner()&&!auth.issue();
  const playback=registerMP4Playback(app,{
    outputs,enabled,fetchMedia,basePath:'/api/x',sourceName:'X',label:'X',message:safeMessage,
    validateUrl:xVideoUrl,keyFor:r=>r.owner+'/'+r.key,
    async readRecord(dir){
      const r=await loadRecord(dir);
      return r&&allowed(r)&&r.state==='succeeded'&&r.key&&!expired(r)?r:null;
    },
    resolveSource:r=>api.source(r)
  });
  function describe(r){
    if(!r)return {};
    let state=r.state;
    if(!enabled)state='disabled';
    else if(!allowed(r))state='account';
    else if(state!=='failed'&&expired(r))state='expired';
    else if(state==='succeeded')state=!r.key?'no-key':r.playable?'ready':'unavailable';
    const canReportIssue=state==='unavailable'||(pending(r)&&state===r.state);
    return {xUploaded:true,xState:state,xPercent:r.percent,xPlayable:state==='ready',
      xLibrary:r.library,xExpiresAt:r.library==='saved'?null:r.expiresAt,
      xCheckAt:r.checkAt,xMessage:canReportIssue?r.issue:null};
  }
  const library=async dir=>describe(await loadRecord(dir));

  // Persist acceptance before any further API calls. Checks never repeat the file upload.
  async function update(dir){
    let record=await loadRecord(dir);
    if(!record)throw new XError('X upload not found.',404);
    if(!allowed(record))throw new XError('Connect the original X account.',403);
    if(expired(record)||record.state==='failed'||record.checkAt>now())return record;
    try{
      if(pending(record)){
        record=await api.check(record);
        record.issue=null;
        if(!pending(record))await writeRecord(dir,record);
      }
      if(record.state==='succeeded'&&record.key){
        if(record.library==='requested'&&saveLibrary){
          // Mark the attempt first. A timeout may follow a successful library write.
          record.library='unconfirmed';
          await writeRecord(dir,record);
          try{await api.addToLibrary(record);record.library='saved';}
          catch{/* Keep the accepted upload and expose the unconfirmed save separately. */}
          await writeRecord(dir,record);
        }
        record.playable=false;
        await playback.check(record);
        record.playable=true;
        record.issue=null;
        record.checkAt=null;
      }
    }catch(e){
      if(e.status===500)throw e;
      record.issue=safeMessage(e);
      record.checkAt=now()+(e.status===429?60000:15000);
    }
    await writeRecord(dir,record);
    return record;
  }
  function check(dir){
    if(!inFlight.has(dir))inFlight.set(dir,update(dir).finally(()=>inFlight.delete(dir)));
    return inFlight.get(dir);
  }
  app.get('/api/x/:id/status',async(req,res)=>{
    if(!validJob(req.params.id))return res.sendStatus(404);
    const status=await library(join(outputs,req.params.id));
    if(!status.xUploaded)return res.sendStatus(404);
    res.json(status);
  });
  app.post('/api/x/:id/check',async(req,res)=>{
    if(!validJob(req.params.id))return res.sendStatus(404);
    try{res.json(describe(await check(join(outputs,req.params.id))));}
    catch(e){res.status(e instanceof XError?e.status:500).json({error:safeMessage(e)});}
  });
  async function send(file,dir,progress){
    if(!enabled||auth.issue())throw new XError(auth.issue()||'X is disabled.',422);
    await mkdir(join(dir,'x'));
    let record=await api.upload(file,progress);
    await writeRecord(dir,record);
    const stop=now()+90000;
    // Bound paid checks. The user can continue a pending job from its library card.
    for(let count=0;count<10;count++){
      progress(90+Math.floor(record.percent*.09),pending(record)?'X processing · '+record.percent+'%':'Checking X playback');
      if(record.state==='failed')break;
      const ms=Math.max(0,(record.checkAt||0)-now());
      if(now()+ms>stop)break;
      if(ms)await wait(ms);
      record=await check(dir);
      if(!pending(record)||record.issue)break;
    }
    if(record.state==='failed')throw new XError('X could not process this MP4. Check the video format and duration.',422);
    const status=describe(record);
    progress(100,status.xPlayable?'X MP4 ready':pending(record)?'X processing continues':'X upload accepted. Check playback availability.');
    return status;
  }
  function middleware(req,res,next){
    const both=req.query.workflow==='x-both';
    auth.guard(req,res,()=>{
      if(!both&&auth.issue())return res.status(422).type('text').send(auth.issue());
      receive(req,res,async error=>{
        const file=req.file;
        const jobId=validJob(req.body?.jobId)?req.body.jobId:randomUUID();
        const dir=join(outputs,jobId);
        const fail=(status,message,created=false)=>{
          if(created)setProgress(jobId,'Failed',0,message);
          res.status(status).type('text').send(message);
        };
        if(error||!file){
          if(error?.code==='LIMIT_FILE_SIZE')return fail(413,'X MP4 exceeds the configured '+maxMB+' MiB limit.');
          return fail(400,'Choose one MP4 file.');
        }
        if(both){
          if(file.size>4*1024**3){
            await rm(file.path,{force:true}).catch(()=>{});
            return fail(413,'Standard processing supports up to 4 GiB.');
          }
          req.xMP4=true;
          req.xJobId=jobId;
          req.directInput=await inspectDirectInput(file.path);
          res.once('finish',()=>rm(file.path,{force:true}).catch(()=>{}));
          return next();
        }
        const meta={name:file.originalname,size:file.size,uploadedAt:new Date().toISOString(),
          xOnly:true,quality:'Original MP4',bitrate:'Source'};
        const save=status=>writeFile(join(dir,'job.json'),JSON.stringify({...meta,status}));
        let created=false;
        try{
          await mkdir(dir);created=true;
          meta.directInput=await inspectDirectInput(file.path);
          if(meta.directInput)meta.resolution=meta.directInput.width+'x'+meta.directInput.height;
          await save('Uploading to X');
          const status=await send(file,dir,(percent,detail)=>
            setProgress(jobId,percent>=90?'X processing':'X MP4 upload',9+percent*.89,detail));
          await save('X accepted');
          setProgress(jobId,'Completed',100,'X upload accepted. No post was published.');
          res.json({jobId,...status});
        }catch(e){
          if(created)await save('X upload failed').catch(()=>{});
          if(!created&&e.code==='EEXIST')return res.status(409).type('text').send('Job already exists.');
          fail(e instanceof XError?e.status:500,safeMessage(e),created);
        }finally{await rm(file.path,{force:true}).catch(()=>{});}
      });
    });
  }
  return {send,middleware,library};
}
