// Connector layer: lets the AI look things up in your OTHER projects (read-only).
//
// Types
//   sqlite    a SQLite file, opened read-only. You write named SELECT queries; the AI only picks a query and gives a search word.
//   postgres  a PostgreSQL database (needs `npm i pg`), read-only transaction + timeout. Same named-query idea.
//   http      a GET endpoint that returns JSON (URL has {q} where the search word goes).
//   folder    a folder of .md / .txt / .csv files, searched like the knowledge base.
//
// Safety rules (enforced here, not just in the UI):
//   * the AI never writes SQL: it can only run the queries you saved, with its search word passed as a bound parameter
//   * only a single SELECT / WITH statement is accepted, the connection is read-only, results are capped
//   * secrets (passwords, tokens, connection strings) are never returned by the API once saved
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { db, transaction, log } from '../db.js';

db.exec(`
CREATE TABLE IF NOT EXISTS connectors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  description TEXT DEFAULT '',
  config TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER DEFAULT 1,
  created_at INTEGER NOT NULL
);`);

export const TYPES = ['sqlite', 'postgres', 'http', 'folder'];
const SECRET_KEYS = ['connection_string', 'headers'];
const MASK = '••••••';
const MAX_ROWS = 8, MAX_CHARS = 3500;

const NAME_RE = /^[a-z][a-z0-9_]{1,40}$/;

export function validate(c) {
  if (!NAME_RE.test(c.name || '')) throw new Error('Name: 2-41 chars, lowercase letters, digits, underscore, must start with a letter');
  if (!TYPES.includes(c.type)) throw new Error(`Type must be one of ${TYPES.join(', ')}`);
  const cfg = c.config || {};
  if (c.type === 'sqlite' || c.type === 'postgres') {
    if (c.type === 'sqlite' && !cfg.path) throw new Error('SQLite file path is required');
    if (c.type === 'postgres' && !cfg.connection_string) throw new Error('Connection string is required');
    for (const q of cfg.queries || []) { if (!NAME_RE.test(q.name || '')) throw new Error(`Query name "${q.name}" is invalid`); assertReadOnlySql(q.sql); }
    if (!(cfg.queries || []).length) throw new Error('Add at least one saved query (SELECT ...)');
  }
  if (c.type === 'http') { if (!/^https?:\/\//.test(cfg.url || '')) throw new Error('URL must start with http(s)://'); }
  if (c.type === 'folder' && !cfg.path) throw new Error('Folder path is required');
}

/** Single SELECT/WITH only. Not a full SQL parser: the connection itself is also read-only. */
export function assertReadOnlySql(sql) {
  const s = String(sql || '').trim().replace(/;+\s*$/, '');
  if (!/^(select|with)\b/i.test(s)) throw new Error('Queries must start with SELECT or WITH');
  if (s.includes(';')) throw new Error('Only one statement is allowed');
  if (/\b(insert|update|delete|drop|alter|create|attach|detach|pragma|vacuum|replace|truncate|grant|copy|call|do)\b/i.test(s.replace(/'[^']*'/g, "''"))) throw new Error('Write/admin keywords are not allowed in queries');
  return s;
}

// ---------- storage ----------
const parse = (r) => r && ({ ...r, enabled: !!r.enabled, config: JSON.parse(r.config || '{}') });
export const listRaw = () => db.prepare('SELECT * FROM connectors ORDER BY id').all().map(parse);
export const getRaw = (id) => parse(db.prepare('SELECT * FROM connectors WHERE id = ?').get(id));
export const getByName = (name) => parse(db.prepare('SELECT * FROM connectors WHERE name = ?').get(name));

export function redact(c) {
  const config = { ...c.config };
  for (const k of SECRET_KEYS) if (config[k] && (typeof config[k] === 'string' ? config[k] : Object.keys(config[k]).length)) config[k] = MASK;
  return { ...c, config };
}
/** When the dashboard sends the mask back, keep the stored secret. */
function mergeSecrets(newCfg, oldCfg = {}) {
  const out = { ...newCfg };
  for (const k of SECRET_KEYS) if (out[k] === MASK) out[k] = oldCfg[k];
  return out;
}

export function save(body, id) {
  const old = id ? getRaw(id) : null;
  const c = { name: body.name, type: body.type, description: body.description || '', enabled: body.enabled !== false, config: mergeSecrets(body.config || {}, old?.config) };
  validate(c);
  if (old) {
    db.prepare('UPDATE connectors SET name=?, type=?, description=?, config=?, enabled=? WHERE id=?').run(c.name, c.type, c.description, JSON.stringify(c.config), c.enabled ? 1 : 0, id);
    return getRaw(id);
  }
  const r = db.prepare('INSERT INTO connectors (name, type, description, config, enabled, created_at) VALUES (?,?,?,?,?,?)').run(c.name, c.type, c.description, JSON.stringify(c.config), c.enabled ? 1 : 0, Date.now());
  return getRaw(Number(r.lastInsertRowid));
}
export const remove = (id) => db.prepare('DELETE FROM connectors WHERE id = ?').run(id);

// ---------- running ----------
const clip = (rows) => {
  let out = JSON.stringify(rows.slice(0, MAX_ROWS), (_k, v) => (typeof v === 'string' && v.length > 600 ? v.slice(0, 600) + '…' : v));
  if (out.length > MAX_CHARS) out = out.slice(0, MAX_CHARS) + '…(truncated)';
  return out;
};
const pickQuery = (cfg, queryName) => {
  const qs = cfg.queries || [];
  const q = qs.find((x) => x.name === queryName) || (qs.length === 1 ? qs[0] : null);
  if (!q) throw new Error(`Unknown query_name "${queryName}". Available: ${qs.map((x) => x.name).join(', ')}`);
  return q;
};
const like = (text) => `%${String(text || '').replace(/[%_]/g, '')}%`;

async function runSqlite(cfg, text, queryName) {
  const q = pickQuery(cfg, queryName);
  const sql = assertReadOnlySql(q.sql);
  const file = path.resolve(cfg.path);
  if (!fs.existsSync(file)) throw new Error(`SQLite file not found: ${file}`);
  const conn = new DatabaseSync(file, { readOnly: true });
  try {
    conn.exec('PRAGMA query_only = ON;');
    const stmt = conn.prepare(sql);
    const rows = /:q\b/.test(sql) ? stmt.all({ q: like(text) }) : stmt.all();
    return rows;
  } finally { conn.close(); }
}

async function runPostgres(cfg, text, queryName) {
  let pg;
  try { pg = (await import('pg')).default; } catch { throw new Error('PostgreSQL support needs the "pg" package: run `npm i pg`'); }
  const q = pickQuery(cfg, queryName);
  const sql = assertReadOnlySql(q.sql).replace(/:q\b/g, '$1');
  const client = new pg.Client({ connectionString: cfg.connection_string, statement_timeout: 8000, connectionTimeoutMillis: 8000, ssl: cfg.ssl ? { rejectUnauthorized: false } : undefined });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const r = /\$1/.test(sql) ? await client.query(sql, [like(text)]) : await client.query(sql);
    await client.query('ROLLBACK');
    return r.rows;
  } finally { await client.end().catch(() => {}); }
}

async function runHttp(cfg, text) {
  const url = cfg.url.replace(/\{q\}/g, encodeURIComponent(text || ''));
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(url, { method: 'GET', headers: { accept: 'application/json', ...(cfg.headers || {}) }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let data = await res.json();
    for (const k of String(cfg.json_path || '').split('.').filter(Boolean)) data = data?.[k];
    return Array.isArray(data) ? data : data == null ? [] : [data];
  } finally { clearTimeout(t); }
}

const tok = (s) => (String(s).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || []).filter((x) => x.length > 1);
function folderDocs(cfg) {
  const dir = path.resolve(cfg.path);
  if (!fs.existsSync(dir)) throw new Error(`Folder not found: ${dir}`);
  const out = [];
  const walk = (d, depth) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (/\.(md|txt|csv)$/i.test(e.name)) {
        const text = fs.readFileSync(p, 'utf8');
        if (text.length > 2_000_000) continue;
        const parts = text.split(/\n(?=#{1,3} )/);
        for (const part of parts) for (let i = 0; i < part.length; i += 1200) out.push({ file: path.relative(dir, p), text: part.slice(i, i + 1200) });
      }
    }
  };
  walk(dir, 0);
  return out;
}
async function runFolder(cfg, text) {
  const q = [...new Set(tok(text))];
  if (!q.length) return [];
  return folderDocs(cfg).map((d) => { const t = tok(d.text + ' ' + d.file); let s = 0; for (const w of q) s += t.filter((x) => x === w || (w.length > 3 && x.startsWith(w))).length; return { ...d, s }; })
    .filter((d) => d.s > 0).sort((a, b) => b.s - a.s).slice(0, MAX_ROWS).map(({ s, ...r }) => r);
}

export async function run(c, text, queryName) {
  const fn = { sqlite: runSqlite, postgres: runPostgres, http: runHttp, folder: runFolder }[c.type];
  const rows = await fn(c.config, text, queryName);
  return rows;
}

/** Copy a connector's rows into the knowledge base (one-time snapshot). sqlite/postgres: a saved query without :q. folder: every file. */
export async function importToKnowledge(c, queryName, addKnowledge) {
  let items = [];
  if (c.type === 'folder') items = folderDocs(c.config).map((d) => ({ title: `${c.name}: ${d.file}`, content: d.text }));
  else {
    const q = pickQuery(c.config, queryName);
    if (/:q\b/.test(q.sql)) throw new Error('This query needs a search word. Import works with queries that have no :q');
    const rows = await run(c, '', q.name);
    items = rows.slice(0, 500).map((r, i) => ({ title: `${c.name}/${q.name} #${i + 1}`, content: Object.entries(r).map(([k, v]) => `${k}: ${v}`).join('\n') }));
  }
  transaction(() => { for (const it of items) addKnowledge(it); });
  return items.length;
}

// ---------- AI tool ----------
// config.roles: comma list of roles allowed to query this connector (default: admin only).
const rolesOf = (c) => String(c.config?.roles || 'admin').split(',').map((x) => x.trim()).filter(Boolean);
export function buildConnectorTool(role = 'admin') {
  const list = listRaw().filter((c) => c.enabled && rolesOf(c).includes(role));
  if (!list.length) return null;
  const desc = list.map((c) => `- ${c.name} (${c.type}): ${c.description || 'no description'}${c.config.queries ? `. query_name options: ${c.config.queries.map((q) => `${q.name}${q.description ? ` (${q.description})` : ''}`).join('; ')}` : ''}`).join('\n');
  return {
    name: 'lookup_data',
    description: `Look up live information in the owner's connected data sources (read-only). Use it when the answer is likely stored there (orders, customers, products, documents) and not already in the knowledge base. Sources:\n${desc}`,
    parameters: { type: 'object', properties: {
      source: { type: 'string', enum: list.map((c) => c.name), description: 'Which data source' },
      query: { type: 'string', description: 'Short search word or phrase (a name, order number, product...)' },
      query_name: { type: 'string', description: 'Which saved query to run (database sources only)' },
    }, required: ['source', 'query'] },
    run: async ({ source, query, query_name }) => {
      const c = list.find((x) => x.name === source);
      if (!c) return 'Unknown source.';
      try {
        const rows = await run(c, String(query || '').slice(0, 200), query_name);
        log('info', `Connector ${c.name} queried (${rows.length} rows)`);
        return rows.length ? clip(rows) : 'No results found.';
      } catch (e) { log('warn', `Connector ${c.name} failed: ${e.message}`); return `Lookup failed: ${e.message}`; }
    },
  };
}
