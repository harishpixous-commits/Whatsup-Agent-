// Free voice replies: edge-tts (python, no key) -> ffmpeg -> WhatsApp voice note (ogg/opus).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const run = (cmd, args, ms = 25000) => new Promise((res, rej) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; p.stderr.on('data', (d) => { err += d; });
  const t = setTimeout(() => { p.kill('SIGKILL'); rej(new Error(`${cmd} timed out`)); }, ms);
  p.on('close', (c) => { clearTimeout(t); c === 0 ? res() : rej(new Error(`${cmd} failed: ${err.slice(-200)}`)); });
  p.on('error', (e) => { clearTimeout(t); rej(e); });
});

export async function speak(text, voice = 'en-IN-NeerjaNeural') {
  const clean = String(text).replace(/https?:\/\/\S+/g, ' link ').replace(/[*_~`#]/g, '').replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!clean) throw new Error('nothing to say');
  const base = path.join(os.tmpdir(), `tts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  try {
    await run('python3', ['-m', 'edge_tts', '--voice', voice, '--text', clean, '--write-media', `${base}.mp3`]);
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', `${base}.mp3`, '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', `${base}.ogg`]);
    return fs.readFileSync(`${base}.ogg`);
  } finally { for (const e of ['mp3', 'ogg']) fs.rm(`${base}.${e}`, () => {}); }
}
