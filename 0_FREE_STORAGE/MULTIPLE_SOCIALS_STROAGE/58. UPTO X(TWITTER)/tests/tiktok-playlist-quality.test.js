import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTikTokSourcePlaylist } from '../src/services/tiktok/tiktok-playlist.service.js';

test('TikTok CDN M3U8 preserves quality metadata from local M3U8', () => {
  const local = [
    '#EXTM3U',
    '# QUALITY: 1080p (1920x1080); video bitrate: CRF 18; encoding: libx264; preset: medium',
    '#EXT-X-VERSION:3',
    '#EXTINF:10.000,',
    'seg_00000.ts',
    '#EXTINF:5.000,',
    'seg_00001.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const resolved = [
    { image_url: 'https://cdn.example/one.png' },
    { image_url: 'https://cdn.example/two.png' },
  ];
  const playlist = buildTikTokSourcePlaylist(local, resolved);
  assert.match(playlist, /# QUALITY: 1080p \(1920x1080\); video bitrate: CRF 18; encoding: libx264; preset: medium/);
  assert.ok(playlist.indexOf('https://cdn.example/one.png') < playlist.indexOf('https://cdn.example/two.png'));
  assert.equal((playlist.match(/#EXTINF:/g) || []).length, 2);
});



test('TikTok playlist retains the original CDN image_url list and quality metadata', () => {
  const local = ['#EXTM3U', '# QUALITY: 720p; video bitrate: 2500k; encoding: libx264; preset: fast', '#EXTINF:4.000,', 'seg_00000.ts', '#EXTINF:4.000,', 'seg_00001.ts', '#EXT-X-ENDLIST'].join('\n');
  const resolved = [{ name: 'job-seg_00000.png', image_url: 'https://cdn.example/a.png' }, { name: 'job-seg_00001.png', image_url: 'https://cdn.example/b.png' }];
  const playlist = buildTikTokSourcePlaylist(local, resolved);
  assert.match(playlist, /# QUALITY: 720p/);
  assert.match(playlist, /https:\/\/cdn\.example\/a\.png/);
  assert.match(playlist, /https:\/\/cdn\.example\/b\.png/);
  assert.equal((playlist.match(/#EXTINF:/g) || []).length, 2);
});

test('TikTok M3U8 embeds the per-job decoder key without a separate key file', () => {
  const local = ['#EXTM3U', '# QUALITY: 720p', '#EXTINF:4.000,', 'seg_00000.ts', '#EXT-X-ENDLIST'].join('\n');
  const key = Buffer.alloc(32, 7).toString('base64');
  const playlist = buildTikTokSourcePlaylist(local, [{ image_url: 'https://cdn.example/a.png' }], key);
  assert.match(playlist, new RegExp(`#EXT-X-APP-KEY:${key.replace(/[+/=]/g, c => `\\${c}`)}`));
});
