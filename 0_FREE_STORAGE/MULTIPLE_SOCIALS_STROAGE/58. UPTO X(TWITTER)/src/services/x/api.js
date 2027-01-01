import {open} from 'node:fs/promises';
import {extname} from 'node:path';
import {XError} from './auth.js';

const chunkSize=4_000_000;
const validId=v=>typeof v==='string'&&/^\d{1,19}$/.test(v);
export const validMediaKey=key=>typeof key==='string'&&/^\d{1,8}_\d{1,19}$/.test(key);
export function xVideoUrl(value,base){
  const url=new URL(value,base);
  if(url.protocol!=='https:'||url.hostname!=='video.twimg.com'||url.port||url.username||url.password||
    [...url.searchParams.keys()].some(k=>/^(access_token|oauth_token|authorization)$/i.test(k)))
    throw new XError('X returned an unsupported video location.');
  return url;
}
function apiError(status,op){
  const tip={
    400:'Check the MP4 format, duration and size.',
    401:'Reconnect X.',
    402:'Check X API credits.',
    403:'Check your X app permissions and account limits.',
    404:'The X media may have expired or be unavailable.',
    413:'Check the X media size limit.',
    429:'X rate limit reached. Try again later.'
  }[status]||'Check your X Developer Console.';
  return new XError('X '+op+' failed (HTTP '+status+'). '+tip,[401,402,403,413,429].includes(status)?status:502);
}

export function processing(data,previous,now,finalize=false){
  if(!data||typeof data!=='object'||(data.id!=null&&data.id!==previous.id))
    throw new XError('X returned an invalid processing record.');
  const info=data.processing_info;
  const state=info?.state??(!info && finalize && data.id===previous.id?'succeeded':null);
  if(!['pending','in_progress','succeeded','failed'].includes(state))throw new XError('X did not confirm processing status.');
  const key=data.media_key??previous.key;
  if(key!=null&&(!validMediaKey(key)||key.split('_')[1]!==previous.id))throw new XError('X returned a different media key.');
  const ttl=Number(data.expires_after_secs);
  const wait=Number(info?.check_after_secs);
  const progress=Number(info?.progress_percent);
  return {...previous,key:key||null,state,
    percent:state==='succeeded'?100:Number.isFinite(progress)?Math.max(0,Math.min(100,progress)):0,
    expiresAt:Number.isFinite(ttl)&&ttl>=0?now+ttl*1000:previous.expiresAt||null,
    checkAt:['pending','in_progress'].includes(state)?now+1000*(Number.isFinite(wait)?Math.max(1,wait):5):null};
}

export function createXApi({auth,request=fetch,maxMB,saveLibrary,now=Date.now}){
  async function call(owner,op,path,body){
    let token;
    for(let attempt=0;attempt<2;attempt++){
      if(!owner||auth.owner()!==owner)throw new XError('Connect the X account that uploaded this video.',403);
      token=await auth.access(token);
      if(auth.owner()!==owner)throw new XError('X account changed. Start again.',403);
      const headers={Authorization:'Bearer '+token};
      if(body!==undefined)headers['Content-Type']='application/json';
      let response,result;
      try{
        response=await request('https://api.x.com/2/media/'+path,{
          method:body===undefined?'GET':'POST',headers,body:JSON.stringify(body),
          redirect:'error',signal:AbortSignal.timeout(op==='transfer'?180000:30000)
        });
        if(response.status===401&&!attempt){await response.body?.cancel();continue;}
        if(!response.ok){await response.body?.cancel();throw apiError(response.status,op);}
        if(op==='transfer'&&response.status===204)return;
        result=await response.json();
      }catch(e){
        if(e instanceof XError)throw e;
        throw new XError('X '+op+' could not be confirmed. Check the connection and X account before retrying.');
      }
      if(result?.errors?.length || !result?.data)throw new XError('X did not confirm '+op+'. Check the X Developer Console.');
      return result.data;
    }
  }
  async function upload(file,progress=()=>{}){
    if(extname(file.originalname).toLowerCase()!=='.mp4'||file.size<12||file.size>maxMB*1048576)
      throw new XError('Choose an MP4 within the X size limit.',400);
    const owner=auth.owner();
    const handle=await open(file.path,'r');
    try{
      const header=Buffer.alloc(12);
      await handle.read(header,0,header.length,0);
      if(header.toString('ascii',4,8)!=='ftyp'||(await handle.stat()).size!==file.size)
        throw new XError('Invalid or incomplete MP4 file.',400);
      progress(1,'Starting X upload');
      const init=await call(owner,'initialization','upload/initialize',{
        media_type:'video/mp4',media_category:'tweet_video',total_bytes:file.size
      });
      if(!validId(init.id))throw new XError('X did not return a valid upload ID.');
      const started=now();
      let offset=0,index=0;
      const buffer=Buffer.allocUnsafe(Math.min(chunkSize,file.size));
      while(offset<file.size){
        const length=Math.min(buffer.length,file.size-offset);
        let used=0;
        while(used<length){
          const {bytesRead}=await handle.read(buffer,used,length-used,offset+used);
          if(!bytesRead)throw new XError('The local MP4 changed during upload.');
          used+=bytesRead;
        }
        await call(owner,'transfer','upload/'+init.id+'/append',{
          segment_index:index++,media:buffer.toString('base64',0,length)
        });
        offset+=length;
        progress(1+Math.floor(87*offset/file.size),'X received part '+index+' of '+Math.ceil(file.size/chunkSize));
      }
      progress(89,'Finalizing X upload');
      const done=await call(owner,'finalization','upload/'+init.id+'/finalize',{});
      return processing(done,{owner,id:init.id,key:init.media_key,createdAt:started,
        expiresAt:init.expires_after_secs>0?started+Number(init.expires_after_secs)*1000:null,
        library:saveLibrary?'requested':'off'},now(),true);
    }finally{await handle.close();}
  }
  async function check(record){
    if(!validId(record.id))throw new XError('Invalid X upload record.');
    const status=await call(record.owner,'processing check','upload?command=STATUS&media_id='+record.id);
    return processing(status,record,now());
  }
  async function addToLibrary(record){
    const result=await call(record.owner,'library save','library',{media_key:record.key});
    if(result.media_key!==record.key)throw new XError('X did not confirm the Media Library save.');
  }
  async function source(record){
    if(!validMediaKey(record.key))throw new XError('X did not supply a media key.');
    const data=await call(record.owner,'media lookup',record.key+'?media.fields=media_key,type,variants');
    if(data.media_key!==record.key||data.type!=='video'||!Array.isArray(data.variants))
      throw new XError('X did not return this video. Check its availability.');
    for(const variant of data.variants.filter(v=>v.content_type==='video/mp4')
      .sort((a,b)=>(Number(b.bit_rate)||0)-(Number(a.bit_rate)||0))){
      try{return {url:xVideoUrl(variant.url).href};}catch{}
    }
    throw new XError('X has no playable MP4 for this upload. Try again later or use Play local if available.');
  }
  return {upload,check,addToLibrary,source};
}
