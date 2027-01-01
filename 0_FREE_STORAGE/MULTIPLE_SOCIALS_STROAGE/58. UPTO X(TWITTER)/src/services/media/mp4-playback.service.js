import { readFile } from 'node:fs/promises';
import {validSize} from '../facebook-direct-probe.service.js';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const expiredStatuses = new Set([401, 403, 404, 410]);
const validRange = /^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/i;

async function requestMedia(fetchMedia, source, range, signal, validateUrl) {
  // Never forward provider credentials, cookies, or arbitrary client headers to the CDN.
  const headers = { 'Accept-Encoding': 'identity' };
  if (range) headers.Range = range;
  let url = validateUrl(source);
  for (let hop = 0; hop <= 3; hop++) {
    signal.throwIfAborted();
    const timer = new AbortController();
    const deadline = setTimeout(() => timer.abort(), 30000);
    let response;
    try {
      response = await fetchMedia(url.href, {
        method: 'GET', redirect: 'manual', headers,
        signal: AbortSignal.any([signal, timer.signal])
      });
    } finally {
      clearTimeout(deadline);
    }
    if (!redirectStatuses.has(response.status)) return response;
    await response.body?.cancel();
    const next = response.headers.get('location');
    if (!next) throw Error('Missing CDN redirect destination');
    url = validateUrl(next, url);
  }
  throw Error('Too many video redirects');
}

function responseHeaders(upstream,sourceName) {
  const headers = upstream.headers;
  const type = headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (!['video/mp4','application/mp4','application/octet-stream','binary/octet-stream'].includes(type)) {
    throw Error('Provider returned a non-MP4 response');
  }
  if (headers.has('content-encoding') && headers.get('content-encoding') !== 'identity') {
    throw Error('Unexpected compressed response');
  }
  const result = { 'Content-Type': 'video/mp4', 'X-Content-Type-Options': 'nosniff',
    'X-Video-Source': sourceName };
  const length = headers.get('content-length');
  if (length !== null && /^\d+$/.test(length)) result['Content-Length'] = length;
  if (upstream.status === 206) {
    const contentRange = headers.get('content-range');
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange || '');
    if (!match || +match[2] < +match[1] || +match[2] >= +match[3] ||
        (length !== null && +length !== +match[2] - +match[1] + 1)) {
      throw Error('Invalid video byte range');
    }
    result['Content-Range'] = contentRange;
  }
  if (upstream.status === 206 || headers.get('accept-ranges') === 'bytes') result['Accept-Ranges'] = 'bytes';
  return result;
}

export function registerMP4Playback(app, { basePath, sourceName, validateUrl, keyFor, label, message=e=>e.message, outputs, enabled, readRecord, resolveSource, onSource, fetchMedia = fetch }) {
  // Short-lived links only. Coalesce simultaneous requests for the same signed URL.
  const links = new Map();
  const inflight = new Map();
  async function lookup(info, previous, opening=false) {
    const key = keyFor(info);
    const hit = links.get(key);
    // A new Play refreshes older links. Byte-range seeks can reuse the last ready source.
    if (hit && hit !== previous && hit.until > Date.now() && (!opening || Date.now()-hit.created<10000)) return hit;
    links.delete(key);
    if (inflight.has(key)) return inflight.get(key);
    const task = Promise.resolve().then(() => resolveSource(info)).then(data => {
      if (data.pending) return { pending: true };
      const item = { url: validateUrl(data.url).href, created:Date.now(), until: Date.now() + 120000 };
      if (links.size >= 128) links.delete(links.keys().next().value);
      links.set(key, item);
      return item;
    }).finally(() => inflight.delete(key));
    inflight.set(key, task);
    return task;
  }

  async function ready(info, dir, previous, opening=false) {
    const result=await lookup(info,previous,opening);
    if (onSource && !result.pending && !result.savedFor?.has(dir)) {
      try {
        await onSource(dir,info,result.url);
        (result.savedFor ??= new Set()).add(dir);
      } catch { console.warn('['+label+':REFERENCE] Could not update the CDN reference.'); }
    }
    return result;
  }

  async function job(req, res) {
    res.set({'Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin'});
    const id = req.params.id;
    if (!enabled || !/^[a-f0-9-]{36}$/i.test(id)) return null;
    return readRecord(join(outputs, id));
  }

  app.get(basePath+'/:id/source', async (req, res) => {
    const info = await job(req, res);
    if (!info) return res.sendStatus(404);
    try {
      const dir=join(outputs,req.params.id);
      const source = await ready(info,dir,undefined,true);
      if (source.pending) return res.status(202).json({pending:true});
      const response={url:basePath+'/'+req.params.id+'/video.mp4'};
      try {
        const input=JSON.parse(await readFile(join(dir,'job.json'),'utf8')).directInput;
        if(input && validSize(input.width,input.height)) response.original={width:input.width,height:input.height};
      } catch {} // Older jobs may not have original dimensions.
      res.json(response);
    } catch (e) {
      console.warn('['+label+':PLAY]', message(e));
      res.status(502).json({error:message(e)});
    }
  });

  // Express also routes HEAD to this handler. Use the same signed GET and stop at the headers for HEAD.
  app.get(basePath+'/:id/video.mp4', async (req, res) => {
    const info = await job(req, res);
    if (!info) return res.sendStatus(404);
    const range = req.headers.range;
    if (range && !validRange.test(range)) return res.status(416).end();
    const controller = new AbortController();
    const onClose = () => { if (!res.writableFinished) controller.abort(); };
    res.once('close', onClose);
    let media;
    try {
      const dir=join(outputs,req.params.id);
      let source = await ready(info,dir);
      for (let attempt = 0; attempt < 2; attempt++) {
        if (source.pending) return res.set('Retry-After','10').status(503).end();
        media = await requestMedia(fetchMedia, source.url, range, controller.signal, validateUrl);
        if (attempt || !expiredStatuses.has(media.status)) break;
        await media.body?.cancel();
        console.log('['+label+':REFRESH]', keyFor(info), 'CDN HTTP', media.status);
        source = await ready(info,dir,source);
      }
      if (media.status === 416) {
        const cr = media.headers.get('content-range');
        if (/^bytes \*\/\d+$/.test(cr || '')) res.set('Content-Range',cr);
        return res.status(416).end();
      }
      if (![200,206].includes(media.status) || !media.body) throw Error('CDN HTTP '+media.status);
      res.status(media.status).set(responseHeaders(media,sourceName));
      console.log('['+label+':STREAM]',keyFor(info),req.method,media.status,range || 'full');
      if (req.method === 'HEAD') return res.end();
      await pipeline(Readable.fromWeb(media.body), res, {signal: controller.signal});
    } catch (e) {
      if (controller.signal.aborted || res.destroyed) return;
      // Never log transport errors verbatim: they can include signed URLs.
      const reason = /^(CDN HTTP \d+|Facebook HTTP \d+( Graph code \d+)?|Invalid video byte range|Provider returned a non-MP4 response)$/.test(e.message)
        ? e.message : 'Could not stream '+sourceName+' video';
      console.warn('['+label+':STREAM ERROR]',keyFor(info),reason);
      if (!res.headersSent) res.status(502).type('text').send(reason);
      else res.destroy();
    } finally {
      res.off('close', onClose);
      if (media?.body && !media.body.locked) await media.body.cancel().catch(()=>{});
    }
  });
  return {check: info => lookup(info)};
}
