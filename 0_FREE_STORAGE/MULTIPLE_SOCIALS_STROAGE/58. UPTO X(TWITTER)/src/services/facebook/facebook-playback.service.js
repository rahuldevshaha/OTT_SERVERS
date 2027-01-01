import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createDecipheriv,createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import '../../../public/js/codec.js';

const codec=globalThis.HLPCodec;
const assert=(v,m)=>{if(!v) throw Error(m)};

export function playbackList(text,id){
  return text.split(/\r?\n/).map(line=>{
    if(!line.trim()||line.startsWith('#'))return line;
    const match=line.match(/-seg_(\d{5})\.png\?height=\d+$/);
    assert(match && line.startsWith('/facebook-hls/'+id+'/'+id+'-seg_'),'Invalid Facebook playlist');
    return '/facebook-ts/'+id+'/seg_'+match[1]+'.ts';
  }).join('\n');
}

async function pixels(response,rows){
  const bin=join(process.env.PROJECT_ROOT||process.cwd(),'bin','ffmpeg.exe');
  const exe=process.env.FFMPEG_PATH || (existsSync(bin)?bin:'ffmpeg');
  const chunks=[];
  let size=0;
  for await(const chunk of response.body){
    size+=chunk.length;
    assert(size<=24*1024*1024,'Photo exceeds 24 MiB');
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks);
  assert(bytes.length>12 && (bytes[0]===255&&bytes[1]===216 || bytes.toString('ascii',1,4)==='PNG'||bytes.toString('ascii',8,12)==='WEBP'),'Unexpected photo format');
  return new Promise((resolve,reject)=>{
    const child=spawn(exe,['-v','error','-protocol_whitelist','pipe','-f','image2pipe','-threads','1','-i','pipe:0','-frames:v','1','-vf',
      'scale=2048:'+rows+':flags=neighbor+full_chroma_int','-threads','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],
      {windowsHide:true,timeout:20000,stdio:['pipe','pipe','ignore']});
    const rgb=Buffer.allocUnsafe(rows*6144);
    let n=0;
    child.once('error',()=>reject(Error('FFmpeg launch failed')));
    child.stdin.on('error',()=>{});
    child.stdout.on('data',b=>{b.copy(rgb,n);n+=b.length});
    child.once('close',code=>code===0&&n===rgb.length?resolve(rgb):reject(Error('FFmpeg image decode failed')));
    child.stdin.end(bytes);
  });
}

export function verifySegment(payload,key,index){
  const p=Buffer.from(payload),aad=Buffer.alloc(9);
  aad.set(codec.MAGIC);aad[4]=1;aad.writeUInt32BE(p.length,5);
  const dec=createDecipheriv('aes-256-gcm',key,p.subarray(0,12));
  dec.setAAD(aad);
  dec.setAuthTag(p.subarray(-16));
  const plain=Buffer.concat([dec.update(p.subarray(12,-16)),dec.final()]);
  assert(plain.toString('ascii',0,4)==='HVC1'&&plain.readUInt32BE(4)===index,'Wrong segment index');
  const ts=plain.subarray(40);
  assert(createHash('sha256').update(ts).digest().equals(plain.subarray(8,40)),'SHA-256 mismatch');
  return ts;
}

export async function recover(dir,id,number,getPart){
  const name=id+'-seg_'+number+'.png';
  const state=JSON.parse(await readFile(join(dir,'upload.json'),'utf8'));
  const item=state.photos?.[name];
  const h=item?.height;
  assert(Number.isInteger(h)&&h>0&&h<=16384&&item.width===2048&&item.parts.length===Math.ceil(h/2048),'Incomplete Facebook part metadata');
  const list=await readFile(join(dir,'facebook-source.m3u8'),'utf8');
  const key=Buffer.from(list.match(/^#EXT-X-APP-KEY:([\w+/=]+)/m)?.[1]||'','base64');
  assert(key.length===32,'Missing playlist key');
  const rows=8*Math.ceil(h/item.parts.length/8);
  const rgb=Buffer.allocUnsafe(h*6144);
  for(let i=0;i<item.parts.length;i++){
    try{
      const r=await getPart(name,i);
      const strip=await pixels(r,Math.min(rows,h-i*rows));
      strip.copy(rgb,6144*i*rows);
      console.log('[FACEBOOK:FETCH]',number,'part',i+1,'/',item.parts.length,r.headers.get('content-type'));
    }catch(e){throw Error('part '+(i+1)+': '+e.message)}
  }
  let payload;
  try{payload=codec.decode(rgb,2048,h,3)}
  catch(e){
    if(h%4!==0)throw e;
    // Read the first synchronized tile for small replicated carriers.
    if(rgb[0]<35 && rgb[1]<35 && rgb[2]<35) payload=codec.decodeCropProtected(rgb,2048,h,3);
    else throw e;
  }
  const ts=verifySegment(payload,key,Number(number));
  console.log('[FACEBOOK:VERIFIED]',number,ts.length,'bytes, AES-GCM + SHA-256 OK');
  return ts;
}

export function registerPlayback(app,outputs,validId,enabled,fetchPart){
  const pending=new Map();
  let queue=Promise.resolve();
  app.get('/facebook-ts/:jobId/:file',async(req,res)=>{
    const {jobId:id,file}=req.params;
    const num=/^seg_(\d{5})\.ts$/.exec(file)?.[1];
    if(!enabled()||!validId(id)||!num)return res.sendStatus(404);
    const k=id+'/'+num;
    res.set('Cache-Control','private, no-store');
    try{
      if(!pending.has(k)){
        if(pending.size>=12)return res.sendStatus(503);
        const run=queue.then(()=>recover(join(outputs,id,'facebook'),id,num,(name,i)=>fetchPart(id,name,i,outputs)));
        pending.set(k,run);
        queue=run.catch(()=>{}).finally(()=>pending.delete(k));
      }
      const ts=await pending.get(k);
      res.set({'Content-Type':'video/mp2t','X-Carrier-Source':'Facebook','X-Integrity':'verified'}).send(ts);
    }catch(e){
      const msg=e.message.replace(/https?:\S+/g,'[url]').slice(0,160);
      console.warn('[FACEBOOK:ERROR]',file,msg);
      res.status(502).type('text').send('Facebook '+file+' '+msg);
    }
  });
}
