// One-command setup: node scripts/setup.mjs  (runs on Windows/Mac/Linux, no shell needed)
// - checks Node >= 22.13 (built-in SQLite)
// - installs dependencies
// - creates .env from .env.example with a generated admin password + secrets (never committed)
// - prints exactly what to do next
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const say = (s) => console.log(s);

const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 13)) {
  say(`✖ Node.js 22.13 or newer is required (you have ${process.versions.node}).`);
  say('  Get it from https://nodejs.org  then run this again.');
  process.exit(1);
}
say(`✔ Node ${process.versions.node}`);

if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
  say('… installing dependencies (npm install)');
  execSync('npm install --no-audit --no-fund', { cwd: ROOT, stdio: 'inherit' });
}
say('✔ dependencies installed');

const envPath = path.join(ROOT, '.env');
if (!fs.existsSync(envPath)) {
  const rand = (n) => crypto.randomBytes(n).toString('base64url');
  const adminPw = rand(12);
  const env = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8')
    .replace('ADMIN_PASSWORD=change-me-please', `ADMIN_PASSWORD=${adminPw}`)
    .replace('# SESSION_SECRET=', `SESSION_SECRET=${rand(32)}`)
    .replace('# INTEGRATION_API_KEY=', `INTEGRATION_API_KEY=wak_${rand(24)}`);
  fs.writeFileSync(envPath, env, { mode: 0o600 });
  say('✔ .env created with a fresh admin password and integration key');
} else {
  say('✔ .env already exists (left untouched)');
}

const envNow = fs.readFileSync(envPath, 'utf8');
const hasKey = /^(GROQ_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|ANTHROPIC_API_KEY|OPENROUTER_API_KEY)=\S/m.test(envNow);

say('\n────────────────────────────────────────────');
if (!hasKey) {
  say(' ONE THING LEFT: add a free AI key to .env');
  say('   1. Get a free Groq key: https://console.groq.com/keys');
  say('   2. Open .env in any editor, paste it after GROQ_API_KEY=');
}
say(' START THE BOT:   npm start');
say(' DASHBOARD:       http://localhost:3000');
say(` ADMIN PASSWORD:  ${envNow.match(/^ADMIN_PASSWORD=(.*)$/m)?.[1] || '(in .env)'}`);
say(' (also in .env — change it any time)');
say('────────────────────────────────────────────\n');
