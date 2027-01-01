import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,readdir,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {directOptions,sendDirect,sourceFor} from '../src/services/facebook-direct.service.js';
const env={FACEBOOK_DIRECT_ENABLED:'true',FACEBOOK_DIRECT_PAGE_ID:'123',FACEBOOK_DIRECT_PAGE_ACCESS_TOKEN:'private-test-token'};
const info={page:'123',videoId:'456'};
test('separate switches and explicit combined workflow',()=>{
 assert.equal(directOptions({FACEBOOK_UPLOAD_ENABLED:'true'}).mode,'standard');
 assert.equal(directOptions(env).mode,'direct');
 assert.equal(directOptions({...env,FACEBOOK_DIRECT_DEFAULT:'both'}).mode,'both');
 assert.equal(directOptions(env).published,false);
});
test('one unchanged MP4, no carriers and no stored credentials',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'fbmp4-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const bytes=Buffer.from('000000146674797069736f6d0000000069736f6d','hex');
 const file={path:join(dir,'original'),size:bytes.length,originalname:'source.mp4'};
 await writeFile(file.path,bytes);
 let calls=0;
 const http={post:async(url,form,opts)=>{
   calls++;
   assert.equal(url,'https://graph-video.facebook.com/v27.0/123/videos');
   assert.equal(opts.headers.Authorization,'Bearer private-test-token');
   const data=[];
   await new Promise((ok,fail)=>{form.on('data',x=>data.push(Buffer.from(x)));form.on('end',ok);form.on('error',fail);form.resume()});
   const body=Buffer.concat(data);
   assert.equal(body.length,opts.headers['Content-Length']);
   assert.ok(body.includes(bytes));
   assert.match(body.toString(),/name="source"; filename="video.mp4"/);
   assert.match(body.toString(),/name="published"\r\n\r\nfalse/);
   return {status:200,data:{id:'456'}};
 }};
 await sendDirect(file,dir,undefined,env,http);
 assert.equal(calls,1);
 assert.deepEqual((await readdir(dir)).sort(),['facebook-direct','original']);
 const saved=await readFile(join(dir,'facebook-direct','upload.json'),'utf8');
 assert.equal(JSON.parse(saved).videoId,'456');
 assert.ok(!saved.includes(env.FACEBOOK_DIRECT_PAGE_ACCESS_TOKEN));
 await assert.rejects(sendDirect({...file,originalname:'movie.avi'},dir,undefined,env,http),/MP4/);
 await assert.rejects(sendDirect(file,dir,undefined,{},http),/disabled/);
 assert.equal(calls,1);
});
test('processing, expiring source refresh and rejected destinations',async()=>{
 const get=data=>sourceFor(info,env,{get:async()=>({status:200,data})});
 assert.deepEqual(await get({status:{video_status:'processing'}}),{pending:true});
 assert.equal((await get({status:{video_status:'ready'},source:'https://s.fbcdn.net/demo.mp4?sig=1'})).url,'https://s.fbcdn.net/demo.mp4?sig=1');
 await assert.rejects(get({status:{video_status:'error'}}),/failed/);
 await assert.rejects(get({status:{video_status:'ready'},source:'https://example.org/media'}),/Unexpected/);
 await assert.rejects(get({status:{video_status:'ready'},source:'https://s.fbcdn.net/demo?access_token=secret'}),/Unexpected/);
 assert.deepEqual(await get({status:{video_status:'ready'}}),{pending:true});
});

import {directConfigError,installDirect} from '../src/services/facebook-direct.service.js';
import express from 'express';
test('Direct configuration errors name the fields and never reveal the values',async()=>{
 const broken={...env,FACEBOOK_DIRECT_PAGE_ID:'[123](some-link)',FACEBOOK_DIRECT_GRAPH_VERSION:'version27',FACEBOOK_DIRECT_PAGE_ACCESS_TOKEN:'Bearer private-test-token'};
 const issue=directConfigError(broken);
 for(const field of ['PAGE_ID','PAGE_ACCESS_TOKEN','GRAPH_VERSION'])assert.match(issue,new RegExp('FACEBOOK_DIRECT_'+field));
 assert.doesNotMatch(issue,/private-test-token|some-link|version27/);
 assert.match(directConfigError({...env,FACEBOOK_DIRECT_PAGE_ACCESS_TOKEN:'YOUR_NEW_TOKEN'}),/PAGE_ACCESS_TOKEN/);
 assert.match(directConfigError({...env,FACEBOOK_DIRECT_TARGETING_JSON:'['}),/TARGETING_JSON/);
 assert.equal(directConfigError({...env,FACEBOOK_DIRECT_GRAPH_VERSION:' 27.0 '}),null);
 assert.equal(directConfigError({...env,FACEBOOK_DIRECT_GRAPH_VERSION:'  V27.0 ',FACEBOOK_DIRECT_PAGE_ID:'  123 '}),null);
});
test('Page credentials can be explicitly reused without enabling Facebook photo uploads',async()=>{
 const shared={FACEBOOK_DIRECT_ENABLED:'true',FACEBOOK_PAGE_ID:'123',FACEBOOK_PAGE_ACCESS_TOKEN:'dummy-shared',FACEBOOK_UPLOAD_ENABLED:'false',FACEBOOK_PUBLISH:'true'};
 assert.match(directConfigError(shared),/FACEBOOK_DIRECT_PAGE_ID/);
 shared.FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS='true';
 shared.FACEBOOK_DIRECT_GRAPH_VERSION='27.0';
 assert.equal(directConfigError(shared),null);
 assert.equal(directOptions(shared).published,false);
 assert.match(directConfigError({...shared,FACEBOOK_PAGE_ACCESS_TOKEN:'',FACEBOOK_DIRECT_PAGE_ACCESS_TOKEN:'different'}),/FACEBOOK_PAGE_ACCESS_TOKEN/);
 const data=await sourceFor(info,shared,{get:async(url,options)=>{
   assert.equal(url,'https://graph.facebook.com/v27.0/456');
   assert.equal(options.headers.Authorization,'Bearer dummy-shared');
   return {status:200,data:{status:{video_status:'processing'}}};
 }});
 assert.equal(data.pending,true);
});
test('invalid Direct settings reject the request before any disk writes, preserving Standard',async t=>{
 const root=await mkdtemp(join(tmpdir(),'direct-config-'));
 const app=express();
 const old=process.env;
 process.env={...old,...env,FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS:'false',FACEBOOK_DIRECT_PAGE_ID:''};
 try{
   app.post('/upload',installDirect(app,root,root,()=>{},(_req,res)=>res.send('standard')));
 }finally{process.env=old}
 const server=app.listen(0,'127.0.0.1');
 t.after(async()=>{server.close();await rm(root,{recursive:true,force:true})});
 await new Promise(resolve=>server.once('listening',resolve));
 const base='http://127.0.0.1:'+server.address().port;
 const options=await (await fetch(base+'/api/facebook-direct/options')).text();
 assert.doesNotMatch(options,/private-test-token/);
 assert.match(options,/FACEBOOK_DIRECT_PAGE_ID/);
 const response=await fetch(base+'/upload?workflow=direct',{method:'POST',body:'test'});
 assert.equal(response.status,422);
 assert.match(await response.text(),/FACEBOOK_DIRECT_PAGE_ID/);
 assert.deepEqual(await readdir(root),[]);
 assert.equal(await (await fetch(base+'/upload?workflow=standard',{method:'POST'})).text(),'standard');
});
