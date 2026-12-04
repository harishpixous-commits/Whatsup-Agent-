// API keys for other projects: per-key scopes, rate limit and request log. Only a SHA-256 hash of a key is stored.
import crypto from 'node:crypto';
import { db } from './db.js';

db.exec(`
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL, scopes TEXT NOT NULL, rate_per_min INTEGER NOT NULL DEFAULT 30,
  enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, last_used_at INTEGER);
CREATE TABLE IF NOT EXISTS api_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, key_name TEXT, method TEXT, path TEXT,
  status INTEGER, ms INTEGER, ip TEXT, note TEXT);
CREATE INDEX IF NOT EXISTS idx_api_logs_ts ON api_logs(ts);
`);

export const SCOPES = ['alert', 'ask', 'send', 'status']; // alert: POST /alerts. ask: POST /ask. send: POST /messages (allow-listed numbers only). status: GET /status.
const sha = (k) => crypto.createHash('sha256').update(k).digest('hex');

export function createKey({ name, scopes, rate_per_min = 30 }) {
  if (!/^[a-z][a-z0-9_-]{1,40}$/.test(name || '')) throw new Error('Name: 2-41 chars, lowercase letters, digits, - or _, start with a letter');
  const sc = [...new Set([].concat(scopes || []).map(String))];
  if (!sc.length || sc.some((x) => !SCOPES.includes(x))) throw new Error(`Scopes must be from: ${SCOPES.join(', ')}`);
  const key = 'wak_' + crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO api_keys (name, key_hash, prefix, scopes, rate_per_min, created_at) VALUES (?,?,?,?,?,?)')
    .run(name, sha(key), key.slice(0, 8), sc.join(','), Math.min(600, Math.max(1, Number(rate_per_min) || 30)), Date.now());
  return { name, scopes: sc, rate_per_min, key }; // the key is shown once, never stored in clear
}
export const listKeys = () => db.prepare('SELECT id, name, prefix, scopes, rate_per_min, enabled, created_at, last_used_at FROM api_keys ORDER BY id').all();
export const deleteKey = (id) => db.prepare('DELETE FROM api_keys WHERE id = ?').run(Number(id));
export const setEnabled = (id, on) => db.prepare('UPDATE api_keys SET enabled = ? WHERE id = ?').run(on ? 1 : 0, Number(id));

/** Returns { name, scopes[], rate } or null. The legacy INTEGRATION_API_KEY env key keeps working with alert+status scopes. */
export function verify(raw) {
  const k = String(raw || '');
  if (!k) return null;
  const row = db.prepare('SELECT * FROM api_keys WHERE key_hash = ? AND enabled = 1').get(sha(k));
  if (row) { db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(Date.now(), row.id); return { name: row.name, scopes: row.scopes.split(','), rate: row.rate_per_min }; }
  const env = process.env.INTEGRATION_API_KEY || '';
  if (env.length >= 16 && k.length === env.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(env))) return { name: 'env-key', scopes: ['alert', 'status'], rate: 30 };
  return null;
}

const hits = new Map(); // key name -> timestamps
export function rateOk(name, limit) {
  const now = Date.now(); const a = (hits.get(name) || []).filter((t) => t > now - 60000);
  if (a.length >= limit) { hits.set(name, a); return false; }
  a.push(now); hits.set(name, a); return true;
}
export function logCall({ key_name, method, path, status, ms, ip, note = '' }) {
  db.prepare('INSERT INTO api_logs (ts, key_name, method, path, status, ms, ip, note) VALUES (?,?,?,?,?,?,?,?)').run(Date.now(), key_name || '-', method, path, status, ms, ip || '', String(note).slice(0, 200));
  db.prepare('DELETE FROM api_logs WHERE ts < ?').run(Date.now() - 30 * 86400000);
}
export const recentLogs = (n = 200) => db.prepare('SELECT * FROM api_logs ORDER BY id DESC LIMIT ?').all(Math.min(1000, n));
