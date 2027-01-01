export function buildTikTokSourcePlaylist(originalPlaylist, resolved, keyBase64 = null) {
  const originalLines = originalPlaylist.split(/\r?\n/);
  const originalDurations = originalLines.filter(x => x.startsWith('#EXTINF:'));
  if (originalDurations.length !== resolved.length) {
    throw new Error(`Original HLS has ${originalDurations.length} segments but TikTok resolved ${resolved.length}`);
  }
  const maxDuration = Math.ceil(Math.max(...originalDurations.map(x => Number(x.slice(8).split(',')[0]) || 0)));
  const qualityMeta = originalLines.find(x => x.startsWith('# QUALITY:')) || '# QUALITY: source resolution';
  const embeddedKeyTag = keyBase64 ? `#EXT-X-APP-KEY:${keyBase64}` : null;
  const sourceLines = ['#EXTM3U', ...(embeddedKeyTag ? [embeddedKeyTag] : []), qualityMeta, '#EXT-X-VERSION:3', '#EXT-X-PLAYLIST-TYPE:VOD', `#EXT-X-TARGETDURATION:${maxDuration}`, '#EXT-X-MEDIA-SEQUENCE:0'];
  for (let i = 0; i < resolved.length; i++) {
    sourceLines.push(originalDurations[i]);
    sourceLines.push(resolved[i].image_url);
  }
  sourceLines.push('#EXT-X-ENDLIST');
  return sourceLines.join('\n') + '\n';
}
