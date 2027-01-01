import {registerMP4Playback} from './media/mp4-playback.service.js';

// Only accept URLs resolved from the Page's own video ID. Check redirects too.
export function videoUrl(value, base) {
  let url;
  try { url = new URL(value, base); } catch { throw Error('Unexpected Facebook video URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/(^|\.)(fbcdn\.net|facebook\.com|fbsbx\.com)$/.test(url.hostname) ||
      [...url.searchParams.keys()].some(k=>/^(access_token|appsecret_proof)$/i.test(k))) throw Error('Unexpected Facebook video URL');
  return url;
}

export function registerDirectPlayback(app, options) {
  registerMP4Playback(app, {...options, basePath:'/api/facebook-direct', sourceName:'Facebook-Direct',
    validateUrl:videoUrl, keyFor:info=>info.page+'/'+info.videoId, label:'FB DIRECT'});
}
