import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

// Built-in SQLite (Node 22.13+): nothing native to compile, works the same on Windows/Mac/Linux.
export const db = new DatabaseSync(config.dbFile);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

/** Run fn inside a transaction. */
export function transaction(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

db.exec(`
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,              -- e.g. "wa:919876543210@s.whatsapp.net", "cloud:919876543210", "playground:me"
  channel TEXT NOT NULL,            -- wa | cloud | playground
  chat_id TEXT NOT NULL,            -- address used to send messages on that channel
  phone TEXT DEFAULT '',
  name TEXT DEFAULT '',
  is_group INTEGER DEFAULT 0,
  ai_paused INTEGER DEFAULT 0,      -- 1 = AI never replies to this contact until resumed
  paused_until INTEGER DEFAULT 0,   -- temporary human takeover (epoch ms)
  blocked INTEGER DEFAULT 0,        -- 1 = ignore completely
  allowed INTEGER DEFAULT 0,        -- used when access mode = allowlist
  needs_human INTEGER DEFAULT 0,    -- AI asked for a human to take over
  notes TEXT DEFAULT '',            -- long-term memory about the contact (AI + admin editable)
  custom_prompt TEXT DEFAULT '',    -- extra instructions only for this contact
  tags TEXT DEFAULT '',
  context_reset_at INTEGER DEFAULT 0,
  unread INTEGER DEFAULT 0,
  last_message TEXT DEFAULT '',
  last_message_at INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,          -- in | out
  sender TEXT NOT NULL,             -- user | ai | human | system
  sender_name TEXT DEFAULT '',
  type TEXT DEFAULT 'text',         -- text | audio | image | video | document | sticker | location | other
  text TEXT DEFAULT '',
  wa_id TEXT DEFAULT '',
  status TEXT DEFAULT '',           -- sent | failed | received | ignored
  meta TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_contact ON messages(contact_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);
CREATE TABLE IF NOT EXISTS knowledge (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  enabled INTEGER DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`);

const now = () => Date.now();

// ---------- logs ----------
const insertLog = db.prepare('INSERT INTO logs (level, text, created_at) VALUES (?, ?, ?)');
export function log(level, text) {
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${text}`;
  (level === 'error' ? console.error : console.log)(line);
  try {
    insertLog.run(level, String(text).slice(0, 2000), now());
    db.prepare('DELETE FROM logs WHERE id <= (SELECT MAX(id) - 2000 FROM logs)').run();
  } catch { /* never crash on logging */ }
}
export const getLogs = (limit = 200) =>
  db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT ?').all(limit);

// ---------- contacts ----------
export function getContact(id) {
  return db.prepare('SELECT * FROM contacts WHERE id = ?').get(id);
}

export function upsertContact({ id, channel, chatId, phone = '', name = '', isGroup = false }) {
  const existing = getContact(id);
  if (existing) {
    if ((name && name !== existing.name) || (phone && !existing.phone) || chatId !== existing.chat_id) {
      db.prepare('UPDATE contacts SET name = COALESCE(NULLIF(?, \'\'), name), phone = COALESCE(NULLIF(phone, \'\'), ?), chat_id = ? WHERE id = ?')
        .run(name, phone, chatId, id);
    }
    return { contact: getContact(id), isNew: false };
  }
  db.prepare(`INSERT INTO contacts (id, channel, chat_id, phone, name, is_group, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, channel, chatId, phone, name, isGroup ? 1 : 0, now());
  return { contact: getContact(id), isNew: true };
}

try { db.exec("ALTER TABLE contacts ADD COLUMN role TEXT DEFAULT ''"); } catch { /* already there */ }
try { db.exec("ALTER TABLE knowledge ADD COLUMN scope TEXT DEFAULT ''"); } catch { /* already there */ }
const CONTACT_FIELDS = ['role', 'name', 'notes', 'custom_prompt', 'tags', 'ai_paused', 'paused_until', 'blocked', 'allowed', 'needs_human', 'unread', 'context_reset_at'];
export function updateContact(id, patch) {
  const keys = Object.keys(patch).filter((k) => CONTACT_FIELDS.includes(k));
  if (!keys.length) return getContact(id);
  const vals = keys.map((k) => (typeof patch[k] === 'boolean' ? (patch[k] ? 1 : 0) : patch[k]));
  db.prepare(`UPDATE contacts SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...vals, id);
  return getContact(id);
}

export function listContacts({ search = '', filter = '' } = {}) {
  const where = [];
  const args = [];
  if (search) {
    where.push('(name LIKE ? OR phone LIKE ? OR chat_id LIKE ? OR notes LIKE ? OR tags LIKE ?)');
    for (let i = 0; i < 5; i++) args.push(`%${search}%`);
  }
  if (filter === 'needs_human') where.push('needs_human = 1');
  if (filter === 'paused') where.push(`(ai_paused = 1 OR paused_until > ${now()})`);
  if (filter === 'blocked') where.push('blocked = 1');
  if (filter === 'unread') where.push('unread > 0');
  if (filter === 'groups') where.push('is_group = 1');
  const sql = `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.contact_id = c.id) AS message_count
               FROM contacts c ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY last_message_at DESC LIMIT 500`;
  return db.prepare(sql).all(...args);
}

export function deleteContact(id) {
  db.prepare('DELETE FROM contacts WHERE id = ?').run(id);
}

// ---------- messages ----------
export function addMessage({ contactId, direction, sender, senderName = '', type = 'text', text = '', waId = '', status = '', meta = {} }) {
  const ts = now();
  const info = db.prepare(`INSERT INTO messages (contact_id, direction, sender, sender_name, type, text, wa_id, status, meta, created_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(contactId, direction, sender, senderName, type, text, waId, status, JSON.stringify(meta), ts);
  db.prepare(`UPDATE contacts SET last_message = ?, last_message_at = ?, unread = unread + ? WHERE id = ?`)
    .run(String(text).slice(0, 200), ts, direction === 'in' ? 1 : 0, contactId);
  return getMessage(Number(info.lastInsertRowid));
}

export function getMessage(id) {
  const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  if (m) m.meta = JSON.parse(m.meta || '{}');
  return m;
}

export function updateMessage(id, patch) {
  if (patch.meta) patch.meta = JSON.stringify(patch.meta);
  const keys = Object.keys(patch).filter((k) => ['status', 'meta', 'wa_id', 'text'].includes(k));
  if (!keys.length) return;
  db.prepare(`UPDATE messages SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => patch[k]), id);
}

export function listMessages(contactId, { before = 0, limit = 100 } = {}) {
  const rows = before
    ? db.prepare('SELECT * FROM messages WHERE contact_id = ? AND id < ? ORDER BY id DESC LIMIT ?').all(contactId, before, limit)
    : db.prepare('SELECT * FROM messages WHERE contact_id = ? ORDER BY id DESC LIMIT ?').all(contactId, limit);
  return rows.reverse().map((m) => ({ ...m, meta: JSON.parse(m.meta || '{}') }));
}

/** Messages the AI is allowed to see as conversation history. */
export function historyForAI(contactId, sinceTs, limit) {
  return db.prepare(`SELECT * FROM messages WHERE contact_id = ? AND created_at > ? AND sender != 'system' AND status != 'failed'
                     ORDER BY id DESC LIMIT ?`).all(contactId, sinceTs || 0, limit).reverse();
}

export function searchMessages(q, limit = 100) {
  return db.prepare(`SELECT m.*, c.name AS contact_name, c.phone AS contact_phone FROM messages m
                     JOIN contacts c ON c.id = m.contact_id WHERE m.text LIKE ? ORDER BY m.id DESC LIMIT ?`)
    .all(`%${q}%`, limit);
}

export function clearMessages(contactId) {
  db.prepare('DELETE FROM messages WHERE contact_id = ?').run(contactId);
  db.prepare("UPDATE contacts SET last_message = '', unread = 0 WHERE id = ?").run(contactId);
}

export function countRepliesToday(contactId) {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  return db.prepare("SELECT COUNT(*) AS n FROM messages WHERE contact_id = ? AND sender = 'ai' AND created_at >= ?")
    .get(contactId, start.getTime()).n;
}

export function applyRetention(days) {
  if (!days || days <= 0) return 0;
  const cutoff = now() - days * 86400000;
  return Number(db.prepare('DELETE FROM messages WHERE created_at < ?').run(cutoff).changes);
}

// ---------- knowledge ----------
export const listKnowledge = () => db.prepare('SELECT * FROM knowledge ORDER BY id DESC').all();
// scope '' = global (everyone); otherwise private to that number (digits) or chat id. A chat sees global + its own only.
export const enabledKnowledge = (scope = '') => db.prepare("SELECT * FROM knowledge WHERE enabled = 1 AND (scope = '' OR scope IS NULL OR scope = ?)").all(String(scope || '__none__'));
export function addKnowledge({ title, content, enabled = true, scope = '' }) {
  const ts = now();
  const info = db.prepare('INSERT INTO knowledge (title, content, enabled, created_at, updated_at, scope) VALUES (?, ?, ?, ?, ?, ?)')
    .run(title, content, enabled ? 1 : 0, ts, ts, String(scope || '').replace(/[^\w:@.+-]/g, ''));
  return db.prepare('SELECT * FROM knowledge WHERE id = ?').get(Number(info.lastInsertRowid));
}
export function updateKnowledge(id, { title, content, enabled, scope }) {
  const k = db.prepare('SELECT * FROM knowledge WHERE id = ?').get(id);
  if (!k) return null;
  db.prepare('UPDATE knowledge SET title = ?, content = ?, enabled = ?, updated_at = ?, scope = ? WHERE id = ?')
    .run(title ?? k.title, content ?? k.content, enabled === undefined ? k.enabled : (enabled ? 1 : 0), now(), scope === undefined ? (k.scope || '') : String(scope || '').replace(/[^\w:@.+-]/g, ''), id);
  return db.prepare('SELECT * FROM knowledge WHERE id = ?').get(id);
}
export const deleteKnowledge = (id) => db.prepare('DELETE FROM knowledge WHERE id = ?').run(id);

// ---------- stats ----------
export function getStats() {
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d0 = new Date(start.getTime() - i * 86400000);
    const d1 = d0.getTime() + 86400000;
    const r = one(`SELECT SUM(direction='in') AS incoming, SUM(sender='ai') AS ai, SUM(sender='human') AS human
                   FROM messages WHERE created_at >= ? AND created_at < ?`, d0.getTime(), d1);
    days.push({ date: d0.toISOString().slice(0, 10), incoming: r.incoming || 0, ai: r.ai || 0, human: r.human || 0 });
  }
  const tokens = db.prepare("SELECT meta FROM messages WHERE sender = 'ai' AND created_at >= ?").all(start.getTime())
    .reduce((s, r) => { const m = JSON.parse(r.meta || '{}'); return s + (m.usage?.total || 0); }, 0);
  return {
    contacts: one('SELECT COUNT(*) AS n FROM contacts').n,
    messages: one('SELECT COUNT(*) AS n FROM messages').n,
    today_in: one("SELECT COUNT(*) AS n FROM messages WHERE direction='in' AND created_at >= ?", start.getTime()).n,
    today_ai: one("SELECT COUNT(*) AS n FROM messages WHERE sender='ai' AND created_at >= ?", start.getTime()).n,
    today_tokens: tokens,
    needs_human: one('SELECT COUNT(*) AS n FROM contacts WHERE needs_human = 1').n,
    knowledge: one('SELECT COUNT(*) AS n FROM knowledge WHERE enabled = 1').n,
    days,
  };
}

export function exportAll() {
  return {
    exported_at: new Date().toISOString(),
    contacts: db.prepare('SELECT * FROM contacts').all(),
    messages: db.prepare('SELECT * FROM messages ORDER BY id').all().map((m) => ({ ...m, meta: JSON.parse(m.meta || '{}') })),
    knowledge: listKnowledge(),
    settings: Object.fromEntries(db.prepare('SELECT * FROM settings').all().map((r) => [r.key, JSON.parse(r.value)])),
  };
}

export function wipeAll({ keepSettings = true, keepKnowledge = true } = {}) {
  db.exec('DELETE FROM messages; DELETE FROM contacts; DELETE FROM logs;');
  if (!keepKnowledge) db.exec('DELETE FROM knowledge;');
  if (!keepSettings) db.exec('DELETE FROM settings;');
}
