import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTelegramClient, runTelegramUpload, createTelegramPlaylist, downloadTelegramCarrier, validTelegramCarrier, TELEGRAM_MAX_BYTES, telegramConfig } from '../src/services/telegram.service.js';
const job = '12345678-1234-1234-1234-123456789abc';
const names = [0, 1].map(i => `${job}-seg_${String(i).padStart(5, '0')}.png`);
const config = telegramConfig({TELEGRAM_BOT_TOKEN:'123:fake_token', TELEGRAM_CHAT_ID:'-10012345', TELEGRAM_RETRIES:3});
const json = (body, status=200) => new Response(JSON.stringify(body), {status});
test('Telegram uploads as document, obeys 429 retry_after, and resolves fresh private file URL', async () => {
  const bytes = Buffer.from('original PNG bytes');
  const waits = []; let sends = 0; let lookups = 0;
  const client = createTelegramClient(config, async (url, opts) => {
    if (url.endsWith('/sendDocument')) {
      sends++;
      assert.equal(opts.body.get('chat_id'),config.chatId);
      const document = opts.body.get('document');
      assert.equal(document.name,names[0]); assert.deepEqual(Buffer.from(await document.arrayBuffer()),bytes);
      if (sends===1) return json({ok:false,error_code:429,parameters:{retry_after:2}},429);
      return json({ok:true,result:{message_id:7,document:{file_id:'file-one',file_size:bytes.length}}});
    }
    if (url.endsWith('/getFile')) { lookups++; assert.equal(JSON.parse(opts.body).file_id,'file-one'); return json({ok:true,result:{file_path:`documents/file_${lookups}.png`,file_size:bytes.length}}); }
    assert.equal(url,`https://api.telegram.org/file/bot${config.token}/documents/file_${lookups}.png`);
    return new Response(bytes);
  }, async ms => {waits.push(ms);});
  assert.deepEqual(await client.upload(names[0],bytes),{fileId:'file-one',messageId:7});
  assert.equal(sends,2); assert.ok(waits.includes(2000));
  for(let i=0;i<2;i++) assert.deepEqual(Buffer.from(await (await client.download('file-one')).arrayBuffer()),bytes);
  assert.equal(lookups,2);
  await assert.rejects(client.upload(names[0],Buffer.alloc(TELEGRAM_MAX_BYTES+1)),/20 MB/);
});
test('Telegram checkpoint resume, playlist order, private download lookup and preflight',async()=>{
  const tmp=await fsp.mkdtemp(path.join(os.tmpdir(),'tg-test-')); const dir=path.join(tmp,job); await fsp.mkdir(dir);
  try {
    for(const name of names) await fsp.writeFile(path.join(dir,name),name);
    await fsp.writeFile(path.join(dir,'master.m3u8'),`#EXTM3U\n#EXT-X-APP-KEY:fake\n#EXTINF:3,\n/hls/${job}/${names[0]}\n#EXTINF:3,\n/hls/${job}/${names[1]}\n#EXT-X-ENDLIST\n`);
    let calls=[];
    await assert.rejects(runTelegramUpload(dir,names,()=>{},{config,client:{upload:async n=>{calls.push(n);if(n===names[1])throw Error('mock failed');return {fileId:'first',messageId:1};}}}),/mock failed/);
    assert.deepEqual(calls,names); calls=[];
    const result=await runTelegramUpload(dir,names,()=>{},{config,client:{upload:async n=>{calls.push(n);return {fileId:'second',messageId:2};}}});
    assert.deepEqual(calls,[names[1]]);
    const playlist=await createTelegramPlaylist(dir,{...result,uploads:[...result.uploads].reverse()});
    assert.deepEqual(playlist.split('\n').filter(l=>l.startsWith('/')),names.map(n=>`/telegram-hls/${job}/${n}`));
    assert.match(playlist,/#EXT-X-APP-KEY:fake/);assert.ok(!playlist.includes(config.token));
    assert.equal(await downloadTelegramCarrier(dir,names[0],{config,client:{download:async id=>id}}),'first');
    assert.equal(await downloadTelegramCarrier(dir,names[0],{config:{...config,botId:'456'}}),null);
    assert.equal(validTelegramCarrier(job,'../secret'),false);
    await assert.rejects(createTelegramPlaylist(dir,{uploads:[result.uploads[0]]}),/missing/);
    await fsp.truncate(path.join(dir,names[1]),TELEGRAM_MAX_BYTES+1);calls=[];
    await assert.rejects(runTelegramUpload(dir,names,()=>{},{config,client:{upload:async n=>{calls.push(n);}}}),/20 MB/);
    assert.deepEqual(calls,[]);
  } finally { await fsp.rm(tmp,{recursive:true,force:true}); }
});
test('Telegram error messages never echo token or provider response',async()=>{
  const client=createTelegramClient(config,async()=>json({ok:false,error_code:401,description:config.token},401));
  await assert.rejects(client.download('file'),e=>e.status===401&&!e.message.includes(config.token));
});
