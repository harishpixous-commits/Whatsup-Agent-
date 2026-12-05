import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });

// A stable secret for signing admin sessions. Generated once and kept in the data folder.
function loadSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(DATA_DIR, '.session-secret');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

function loadAdminPassword() {
  if (process.env.ADMIN_PASSWORD) return { password: process.env.ADMIN_PASSWORD, generated: false };
  const file = path.join(DATA_DIR, '.admin-password');
  if (fs.existsSync(file)) return { password: fs.readFileSync(file, 'utf8').trim(), generated: true };
  const password = crypto.randomBytes(6).toString('base64url');
  fs.writeFileSync(file, password, { mode: 0o600 });
  return { password, generated: true };
}

const admin = loadAdminPassword();
const bool = (v, d = false) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

export const config = {
  root: ROOT,
  dataDir: DATA_DIR,
  dbFile: path.join(DATA_DIR, 'agent.db'),
  authDir: path.join(DATA_DIR, 'whatsapp-auth'),
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  adminPassword: admin.password,
  adminPasswordGenerated: admin.generated,
  sessionSecret: loadSecret(),
  cookieSecure: bool(process.env.COOKIE_SECURE, false),

  // WhatsApp Web (QR scan) channel — works with any normal or business WhatsApp number.
  baileysEnabled: bool(process.env.WHATSAPP_WEB_ENABLED, true),

  // Official Meta WhatsApp Cloud API channel (optional).
  cloud: {
    token: process.env.CLOUD_API_TOKEN || '',
    phoneNumberId: process.env.CLOUD_PHONE_NUMBER_ID || '',
    verifyToken: process.env.CLOUD_VERIFY_TOKEN || '',
    appSecret: process.env.CLOUD_APP_SECRET || '',
    apiVersion: process.env.CLOUD_API_VERSION || 'v21.0',
  },

  keys: {
    openai: process.env.OPENAI_API_KEY || '',
    groq: process.env.GROQ_API_KEY || '',
    anthropic: process.env.ANTHROPIC_API_KEY || '',
    gemini: process.env.GEMINI_API_KEY || '',
    openrouter: process.env.OPENROUTER_API_KEY || '',
    custom: process.env.CUSTOM_API_KEY || '',
    harishSlm: process.env.HARISH_SLM_API_KEY || '',
  },
  harishSlmUrl: process.env.HARISH_SLM_API_URL || 'https://harish-slm-api.vercel.app/api/v1/ask',
  // Harish SLM brain is wired but off unless explicitly enabled; flip with HARISH_SLM_ENABLED=true.
  harishSlmEnabled: bool(process.env.HARISH_SLM_ENABLED, false),
  ollamaBaseUrl: process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1',
  customBaseUrl: process.env.CUSTOM_BASE_URL || '',
};

config.cloud.enabled = Boolean(config.cloud.token && config.cloud.phoneNumberId);
