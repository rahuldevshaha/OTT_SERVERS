import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
dotenv.config({ path: path.join(root, '.env'), quiet: true });
const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) { console.error('Set TELEGRAM_BOT_TOKEN in your local .env first.'); process.exit(1); }
try {
  const response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeout: 0, limit: 100, allowed_updates: ['channel_post'] }),
    redirect: 'error', signal: AbortSignal.timeout(15000)
  });
  const data = await response.json();
  if (!response.ok || data.ok !== true) {
    console.error(`Telegram getUpdates failed (HTTP ${data.error_code || response.status}).`);
    if (data.error_code === 409) console.error('Check for an active webhook or another polling process; do not remove it if another application needs it.');
    process.exitCode = 1;
  } else {
    const channels = new Map();
    for (const update of data.result || []) {
      const chat = update.channel_post?.chat;
      if (chat?.type === 'channel') channels.set(String(chat.id), String(chat.title || 'Channel'));
    }
    if (!channels.size) console.log('No channel posts found. Post a NEW message in the private channel after adding the bot as admin, then rerun.');
    for (const [id, name] of channels) console.log(`${name}: TELEGRAM_CHAT_ID=${id}`);
  }
} catch { console.error('Telegram getUpdates failed: network or invalid response.'); process.exitCode = 1; }
