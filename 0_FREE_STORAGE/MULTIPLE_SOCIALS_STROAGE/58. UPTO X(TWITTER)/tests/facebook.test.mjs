import {encodeRgbPng} from '../src/services/media/embed.service.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {uploadFacebook,facebookImage} from '../src/services/facebook/facebook.service.js';
test('disabled, restricted publish, partial failure, resume, ordered playlist and audience guard',async t=>{
 const outputs=await mkdtemp(join(tmpdir(),'fb-')), jobId=randomUUID();
 const dir=join(outputs,jobId);
 const env={FACEBOOK_PAGE_ID:'123',FACEBOOK_PAGE_ACCESS_TOKEN:'test',FACEBOOK_INTERVAL_MS:'0',FACEBOOK_PUBLISH:'true',FACEBOOK_COUNTRIES:'BD',FACEBOOK_MIN_AGE:'18'};
 const args={env,outputs,jobId};
 const old=global.fetch;
 t.after(async()=>{global.fetch=old;await rm(outputs,{recursive:true,force:true})});
 await (await import('node:fs/promises')).mkdir(dir);
 const names=[0,1].map(i=>jobId+'-seg_0000'+i+'.png');
 for(const n of names)await writeFile(join(dir,n),encodeRgbPng(Buffer.alloc(6144*16),2048,16));
 const source=['#EXTM3U','#EXT-X-APP-KEY:test','# QUALITY: 720p','#EXTINF:3,',names[0],'#EXTINF:1,',names[1],'#EXT-X-ENDLIST'].join('\n');
 await writeFile(join(dir,'master.m3u8'),source);
 let posts=0;
 global.fetch=async(url,{body,headers})=>{
  assert.equal(headers.Authorization,'Bearer test');
  if(body){
   posts++;
   assert.equal(body.get('published'),'true');
   assert.deepEqual(JSON.parse(body.get('targeting')),{geo_locations:{countries:['BD']},age_min:18});
   assert.equal(body.get('source').name,names[posts===1?0:1].replace('.png','-0.png'));
   if(posts===2)return Response.json({error:{code:100}},{status:400});
   return Response.json({id:String(posts)});
  }
  const id=url.split('/').at(-1).split('?')[0];
  return Response.json({images:[{width:1,height:1,source:'https://s.fbcdn.net/thumb'},{width:10,height:10,source:'https://s.fbcdn.net/'+id+'.jpg?sig=x'}]});
 };
 assert.equal((await uploadFacebook(args)).disabled,true);
 env.FACEBOOK_UPLOAD_ENABLED='true';
 await assert.rejects(uploadFacebook(args),/blocked/);
 assert.equal(posts,0);
 env.FACEBOOK_ALLOW_PUBLIC_FALLBACK='true';
 await assert.rejects(uploadFacebook(args),/HTTP 400/);
 await assert.rejects(readFile(join(dir,'facebook','facebook.m3u8')),/ENOENT/);
 const {file}=await uploadFacebook(args);
 assert.equal(posts,3);
 assert.equal(await readFile(file,'utf8'),source.replaceAll(jobId+'-seg_', '/facebook-hls/'+jobId+'/'+jobId+'-seg_').replaceAll('.png','.png?height=16'));
 assert.equal(await readFile(join(dir,'master.m3u8'),'utf8'),source);
 let tries=0;
 global.fetch=async(url,options)=>{
   tries++;
   if(tries===1){
    assert.equal(String(url),'https://s.fbcdn.net/3.jpg?sig=x');
    assert.equal(options.headers,undefined);
    return new Response('Expired',{status:403});
   }
   if(tries===2){
    assert.match(url,/3\?fields=images/);
    return Response.json({images:[{source:'https://new.fbcdn.net/3.jpg'}]});
   }
   assert.equal(String(url),'https://new.fbcdn.net/3.jpg');
   assert.equal(options.headers,undefined);
   return new Response('new',{headers:{'Content-Type':'image/jpeg'}});
 };
 assert.equal(await (await facebookImage(jobId,names[1],0,outputs,env)).text(),'new');
 await assert.rejects(facebookImage(jobId,names[1],2,outputs,env),/Missing/);
 await assert.rejects(facebookImage('../',names[0],0,outputs,env),/Invalid/);
 env.FACEBOOK_MIN_AGE='21';
 await assert.rejects(uploadFacebook(args),/audience changed/);
});

test('Facebook strips preserve all pixels and avoid oversized photos', async()=>{
 const {splitCarrier}=await import('../src/services/facebook/facebook.service.js');
 const {inflateSync}=await import('node:zlib');
 const raw=Buffer.alloc(6144*2051);
 for(let y=0;y<2051;y++) raw.fill(y%251,6144*y,6144*(y+1));
 const strips=[...splitCarrier(encodeRgbPng(raw,2048,2051))];
 assert.equal(strips.length,2);
 let y=0;
 for(const png of strips){
   const h=png.readUInt32BE(20);
   assert.ok(h<=2048);
   const rows=inflateSync(png.subarray(41,41+png.readUInt32BE(33)));
   for(let j=0;j<h;j++,y++) assert.deepEqual(rows.subarray(j*6145+1,(j+1)*6145),raw.subarray(y*6144,(y+1)*6144));
 }
 assert.equal(y,2051);
});

import {playbackList,recover} from '../src/services/facebook/facebook-playback.service.js';
import embed from '../src/services/media/embed.service.js';
import {randomBytes} from 'node:crypto';
import {splitCarrier} from '../src/services/facebook/facebook.service.js';
test('v47 playlist + Facebook photos only, two strips, no local video fallback',async t=>{
 const id=randomUUID(),dir=await mkdtemp(join(tmpdir(),'fb-ts-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const key=randomBytes(32), bytes=randomBytes(590*1024),name=id+'-seg_00000.png';
 const path=join(dir,'video.ts');
 await writeFile(path,bytes);
 const png=embed(path,{key,mode:1,index:0}),height=png.readUInt32BE(20);
 await rm(path);
 const parts=[...splitCarrier(png)];
 assert.equal(parts.length,2);
 const list=['#EXTM3U','#EXT-X-APP-KEY:'+key.toString('base64'),'#EXTINF:10,','/facebook-hls/'+id+'/'+name+'?height='+height,'#EXT-X-ENDLIST'].join('\n');
 await writeFile(join(dir,'facebook-source.m3u8'),list);
 await writeFile(join(dir,'upload.json'),JSON.stringify({photos:{[name]:{width:2048,height,parts:[{},{}]}}}));
 assert.equal(playbackList(list,id).split('\n')[3],'/facebook-ts/'+id+'/seg_00000.ts');
 const actual=await recover(dir,id,'00000',async(n,i)=>new Response(parts[i],{headers:{'content-type':'image/png'}}));
 assert.deepEqual(actual,bytes);
 await assert.rejects(recover(dir,id,'00000',async()=>{throw Error('CDN offline')}),/part 1: CDN offline/);
});
