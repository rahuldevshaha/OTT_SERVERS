import FormData from 'form-data';
import {createReadStream} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';

// This is a transport preference for the application, not a Facebook file-size limit.
export function transportSettings(env) {
  const mode = (env.FACEBOOK_DIRECT_UPLOAD_MODE || 'auto').trim().toLowerCase();
  if (!['auto', 'single', 'resumable'].includes(mode))
    throw Error('FACEBOOK_DIRECT_UPLOAD_MODE must be auto, single or resumable');
  const threshold = Number(env.FACEBOOK_DIRECT_RESUMABLE_THRESHOLD_MB || 64);
  const retries = Number(env.FACEBOOK_DIRECT_TRANSFER_RETRIES || 3);
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > 1048576)
    throw Error('FACEBOOK_DIRECT_RESUMABLE_THRESHOLD_MB must be 1 to 1048576');
  if (!Number.isSafeInteger(retries) || retries < 0 || retries > 8)
    throw Error('FACEBOOK_DIRECT_TRANSFER_RETRIES must be 0 to 8');
  return {mode, threshold: threshold * 1048576, retries};
}

function id(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) ? value : null;
}

function nextRange(data, expected, size) {
  const offset = value => typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))
    ? Number(value) : NaN;
  const start = offset(data?.start_offset), end = offset(data?.end_offset);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start !== expected ||
      end > size || end < start || (start === end && start !== size))
    throw Error('Invalid Facebook upload offsets. Stopped before publishing.');
  return {start, end};
}

function failure(response, phase) {
  const meta = response?.data?.error;
  const code = id(meta?.code), sub = id(meta?.error_subcode);
  const status = response?.status;
  let message = status === 200 ? 'Facebook did not confirm ' + phase : 'Facebook HTTP ' + status + ' during ' + phase;
  if (code) message += ' (Graph ' + code + (sub ? '/' + sub : '') + ')';
  if (status === 413) message += phase === 'single'
    ? '. Request too large. Set FACEBOOK_DIRECT_UPLOAD_MODE=auto and restart.'
    : '. Facebook rejected the request size in the upload session.';
  if (phase === 'finish') message += '. Check the Page before retrying.';
  return Object.assign(Error(message), {status: status === 413 ? 413 : 502});
}

// Only the transfer of an already identified range can be retried.
// An ambiguous single POST or finish could already have published the video.
export async function uploadMP4({http, file, credentials, settings, published, targeting, timeout, progress}) {
  const {page, version, token} = credentials;
  const url = 'https://graph-video.facebook.com/' + version + '/' + page + '/videos';
  const postFields = {published: String(published)};
  if (Object.keys(targeting).length) postFields.targeting = JSON.stringify(targeting);
  const {size} = file;
  const {mode, threshold, retries} = settings;

  async function request(phase, fields, range) {
    if (credentials.isCurrent && !credentials.isCurrent()) throw Error('Facebook login changed. Check the Page before retrying.');
    const body = new FormData();
    if (credentials.proof) body.append('appsecret_proof',credentials.proof);
    if (phase !== 'single') body.append('upload_phase', phase);
    for (const [key, value] of Object.entries(fields)) body.append(key, String(value));
    // Graph end_offset is exclusive. fs.createReadStream uses an inclusive end.
    const stream = range && createReadStream(file.path, {start: range.start, end: range.end - 1});
    if (stream) body.append(phase === 'single' ? 'source' : 'video_file_chunk', stream, {
      filename: 'video.mp4', contentType: 'video/mp4', knownLength: range.end - range.start
    });
    const length = body.getLengthSync();
    let active = true;
    let result;
    try {
      result = await http.post(url, body, {
        headers: {...body.getHeaders(), Authorization: 'Bearer ' + token, 'Content-Length': length},
        timeout, maxBodyLength: Infinity, maxRedirects: 0, validateStatus: () => true,
        onUploadProgress: range ? e => {
          if (!active) return;
          const fraction = Math.min(1, e.loaded / length);
          const sent = range.start + fraction * (range.end - range.start);
          progress(Math.floor(99 * sent / size),
            'Sending MP4 to Facebook · ' + (sent / 1048576).toFixed(1) + ' / ' + (size / 1048576).toFixed(1) + ' MiB');
        } : undefined
      });
    } catch (err) {
      if (err.response?.status) result=err.response;
      else {
        const interrupted = Error('Facebook Direct ' + phase + ' interrupted. Check the Page before retrying.');
        interrupted.retryable = ['ETIMEDOUT','ECONNABORTED','ECONNRESET','EAI_AGAIN','EPIPE','ERR_NETWORK'].includes(err.code);
        throw interrupted;
      }
    } finally {
      active = false;
      stream?.destroy();
    }
    if (credentials.invalidate && [190,102].includes(Number(result.data?.error?.code))) {
      credentials.invalidate();
      throw Object.assign(Error('Facebook authorization expired. Reconnect Facebook on the upload page.'), {status:401});
    }
    return result;
  }

  const ok = r => r.status === 200 && !r.data?.error;
  const single = mode === 'single' || (mode === 'auto' && size < threshold);
  console.log('[FB DIRECT:UPLOAD]', size, 'bytes, published=' + published, single ? 'single' : 'resumable');
  if (single) {
    const res = await request('single', postFields, {start: 0, end: size});
    if (ok(res) && id(res.data?.id)) return id(res.data.id);
    if (mode !== 'auto' || res.status !== 413 || res.data?.id || res.data?.video_id)
      throw failure(res, 'single');
    console.log('[FB DIRECT:413] Switching to one Facebook upload session');
  }

  progress(0, 'Opening Facebook upload session');
  const init = await request('start', {file_size: size});
  if (!ok(init)) throw failure(init, 'start');
  const session = id(init.data?.upload_session_id);
  const videoId = id(init.data?.video_id);
  if (!session || !videoId) throw Error('Facebook did not return valid session and video IDs.');
  let range = nextRange(init.data, 0, size);
  console.log('[FB DIRECT:START] Resumable MP4, videoId=' + videoId);
  while (range.start < size) {
    const {start, end} = range;
    const percent = Math.floor(99 * start / size);
    for (let attempt = 0; ; attempt++) {
      let res, error;
      try {
        res = await request('transfer', {upload_session_id: session, start_offset: start}, range);
      } catch (err) {
        if (!err.retryable) throw err;
        error = err;
      }
      if (res && ok(res)) {
        range = nextRange(res.data, end, size);
        break;
      }
      const graph = res?.data?.error;
      // A lost response can leave Graph one range ahead. Accept only the exact boundary.
      if (Number(graph?.error_subcode) === 1363037 && graph.error_data) {
        range = nextRange(graph.error_data, end, size);
        break;
      }
      if (res) {
        error = failure(res, 'transfer');
        if (res.status === 413 || !(res.status === 429 || res.status >= 500 || graph?.is_transient === true))
          throw error;
      }
      if (attempt >= retries) throw error;
      const retryAfter = Number(res?.headers?.['retry-after']);
      if (retryAfter > 120) throw error;
      const delay = Math.max(1000 * (2 ** attempt), (retryAfter || 0) * 1000);
      console.warn('[FB DIRECT:RETRY] offset=' + start, 'attempt=' + (attempt + 1));
      progress(percent, 'Retrying Facebook transfer ' + (attempt + 1) + '/' + retries);
      await wait(delay);
    }
    const detail = (end / 1048576).toFixed(1) + ' / ' + (size / 1048576).toFixed(1) + ' MiB confirmed by Facebook';
    console.log('[FB DIRECT:TRANSFER]', detail);
    progress(Math.floor(99 * end / size), detail);
  }

  progress(99, 'Finalizing one Facebook video');
  console.log('[FB DIRECT:FINISH] Finalizing MP4');
  const finish = await request('finish', {upload_session_id: session, ...postFields});
  if (!ok(finish) || finish.data?.success !== true) throw failure(finish, 'finish');
  return videoId;
}
