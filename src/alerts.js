// Project alerts: templates, routing, dedupe, retry, media, history.
// Other projects call POST /api/alerts (see docs/INTEGRATION.md); this module owns the rest.
import crypto from 'node:crypto';
import { db, log } from './db.js';
import * as store from './db.js';
import { getSettings, updateSettings } from './settings.js';
import { sendText } from './pipeline.js';
import { getChannel } from './channels/index.js';

db.exec(`
CREATE TABLE IF NOT EXISTS alert_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  project TEXT DEFAULT '',
  type TEXT DEFAULT '',
  template TEXT DEFAULT '',
  text TEXT DEFAULT '',
  targets TEXT DEFAULT '[]',   -- JSON array of contact ids
  media TEXT DEFAULT '[]',     -- JSON array of { kind, filename, bytes }
  status TEXT NOT NULL,        -- sent | partial | failed | deduped
  note TEXT DEFAULT '',
  api_key TEXT DEFAULT '',
  dedupe_key TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_alert_history_ts ON alert_history(ts);
`);

const now = () => Date.now();

// ---------- templates ----------
function readTemplates() {
  try {
    const t = JSON.parse(getSettings().alert_templates || '{}');
    return t && typeof t === 'object' ? t : {};
  } catch { return {}; }
}
function writeTemplates(t) {
  updateSettings({ alert_templates: JSON.stringify(t) });
}

export function listTemplates() {
  return Object.entries(readTemplates()).map(([name, v]) => ({
    name,
    text: String(v),
    placeholders: [...new Set([...String(v).matchAll(/\{(\w+)\}/g)].map((m) => m[1]))],
  }));
}

export function upsertTemplate(name, text) {
  name = String(name || '').trim();
  text = String(text ?? '').trim();
  if (!/^[a-z][a-z0-9_-]{0,40}$/.test(name)) throw new Error('Template name: lowercase letters, digits, - or _, start with a letter (max 41 chars)');
  if (!text) throw new Error('Template text is empty');
  if (text.length > 1500) throw new Error('Template text is too long (max 1500 chars)');
  const t = readTemplates();
  t[name] = text;
  writeTemplates(t);
  return { name, text };
}

export function deleteTemplate(name) {
  const t = readTemplates();
  if (!(name in t)) throw new Error(`Unknown template "${name}"`);
  delete t[name];
  writeTemplates(t);
  return { ok: true };
}

/** Fill {placeholders}. Caller values win; {time} and {date} default to now in IST. */
export function renderTemplate(text, values = {}) {
  const ist = new Date(now() + 5.5 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const builtins = {
    time: `${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}`,
    date: `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`,
  };
  const vals = { ...builtins, ...Object.fromEntries(Object.entries(values || {}).map(([k, v]) => [k, String(v)])) };
  return String(text).replace(/\{(\w+)\}/g, (_m, k) => vals[k] ?? '');
}

// ---------- dedupe ----------
const recent = new Map(); // dedupeKey -> ts (fast path; DB is the restart-safe record)
export function dedupeWindowSec() {
  const s = Number(getSettings().alert_dedupe_seconds);
  return Number.isFinite(s) && s >= 0 ? s : 300;
}
function makeDedupeKey(project, type, text, camera) {
  // Camera alerts: dedupe per camera, not per rendered text — the {time} placeholder
  // would make every minute's alert a new key and the window would never suppress repeats.
  const basis = camera ? `${project}|${type}|cam:${camera}` : `${project}|${type}|${text}`;
  return crypto.createHash('sha1').update(basis).digest('hex');
}
function isDuplicate(key, windowSec) {
  const win = (windowSec ?? dedupeWindowSec()) * 1000;
  if (!win) return false;
  const t = recent.get(key);
  if (t && now() - t < win) return true;
  const row = db.prepare("SELECT ts FROM alert_history WHERE dedupe_key = ? AND status != 'failed' ORDER BY id DESC LIMIT 1").get(key);
  return Boolean(row && now() - row.ts < win);
}
function markSent(key) { recent.set(key, now()); }

// ---------- history ----------
function record(row) {
  const info = db.prepare(`INSERT INTO alert_history (ts, project, type, template, text, targets, media, status, note, api_key, dedupe_key)
                           VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(now(), row.project || '', row.type || '', row.template || '', String(row.text || '').slice(0, 1500),
      JSON.stringify(row.targets || []), JSON.stringify(row.media || []), row.status, String(row.note || '').slice(0, 300), row.apiKey || '', row.dedupeKey || '');
  return Number(info.lastInsertRowid);
}
function updateRecord(id, patch) {
  if (patch.status) db.prepare('UPDATE alert_history SET status = ? WHERE id = ?').run(patch.status, id);
  if (patch.note !== undefined) db.prepare('UPDATE alert_history SET note = ? WHERE id = ?').run(String(patch.note).slice(0, 300), id);
}
export function alertHistory(limit = 50) {
  return db.prepare('SELECT * FROM alert_history ORDER BY id DESC LIMIT ?').all(Math.min(500, Number(limit) || 50))
    .map((r) => ({ ...r, targets: JSON.parse(r.targets || '[]'), media: JSON.parse(r.media || '[]') }));
}

// ---------- routing ----------
const digits = (x) => String(x || '').replace(/\D/g, '');
function resolveTargets({ to, project, type }) {
  if (to) return { requested: [].concat(to).map(String), routed: false };
  let routes = {};
  try { routes = JSON.parse(getSettings().alert_routes || '{}'); } catch { throw new Error('alert_routes setting is not valid JSON'); }
  const r = routes[project] || {};
  const rule = r[type] || r['*'] || { to: ['self'] };
  return { requested: rule.to || ['self'], routed: true, dedupeSeconds: Number.isFinite(+rule.dedupe_seconds) ? +rule.dedupe_seconds : null };
}
function contactsFor(target, all) {
  if (target === 'self') return all.filter((c) => /self chat/i.test(c.name || ''));
  if (target.startsWith('role:')) return all.filter((c) => c.channel === 'wa' && c.allowed && (c.role || getSettings().default_role) === target.slice(5));
  return all.filter((c) => c.channel === 'wa' && digits(c.phone) === digits(target) && c.allowed);
}

// ---------- sending ----------
const RETRY_MS = [15000, 60000]; // background retries after the first attempt fails

async function deliverTo(contact, text, media, meta) {
  const out = { contactId: contact.id, text: 'failed', media: [], error: '' };
  try {
    await sendText(contact.id, `🔔 ${text.slice(0, 1500)}`, { sender: 'ai', humanize: false, meta });
    out.text = 'sent';
  } catch (e) { out.error = e.message; }
  const ch = getChannel(contact.channel);
  for (const m of media) {
    const stored = store.addMessage({ contactId: contact.id, direction: 'out', sender: 'ai', type: m.kind, text: `[${m.kind}] ${m.filename || ''}`.trim(), status: 'sending', meta });
    try {
      if (!ch?.sendMedia) throw new Error(`channel "${contact.channel}" cannot send media`);
      const res = await ch.sendMedia(contact.chat_id, m.kind, m.buf, '', m.mimetype);
      store.updateMessage(stored.id, { status: 'sent', wa_id: res?.id || '' });
      out.media.push(m.kind);
    } catch (e) {
      store.updateMessage(stored.id, { status: 'failed', meta: { ...meta, error: e.message } });
      out.error = out.error || e.message;
    }
  }
  return out;
}

async function attemptAll(targets, text, media, meta) {
  return Promise.all(targets.map((c) => deliverTo(c, text, media, meta)));
}

/**
 * Send an alert. Returns { ok, deduped?, delivered_to, skipped, status, note }.
 * media: [{ kind: 'image'|'video', buf: Buffer, filename, mimetype }]
 */
export async function sendAlert({ project = '', type = '', templateName = '', values = {}, text = '', media = [], to = null, apiKey = '', recordOnly = false }) {
  project = String(project || '').slice(0, 60);
  type = String(type || templateName || '').slice(0, 60);

  // 1. text: direct, or rendered from a preconfigured template
  let body = String(text || '').trim();
  if (!body && templateName) {
    const t = readTemplates()[templateName];
    if (!t) throw new Error(`Unknown template "${templateName}". Create it first (dashboard → Alerts or PUT /api/alerts/templates/${templateName})`);
    body = renderTemplate(t, values);
  }
  if (!body) throw new Error('Send "text", or "template" + optional "values"');

  const mediaInfo0 = media.map((m) => ({ kind: m.kind, filename: m.filename || '', bytes: m.buf?.length || 0 }));

  // record_only: keep the evidence in history/gallery, never touch WhatsApp
  if (recordOnly) {
    const id = record({ project, type, template: templateName, text: body, targets: [], media: mediaInfo0, status: 'recorded', note: 'record only (no WhatsApp send)', apiKey, dedupeKey: '' });
    return { ok: true, recorded: true, delivered_to: [], skipped: [], status: 'recorded', alert_id: id };
  }

  // 2. recipients
  const all = store.listContacts({ search: '', filter: 'all' });
  const { requested, dedupeSeconds } = resolveTargets({ to, project, type });
  const contacts = [], skipped = [];
  for (const t of requested) {
    const list = contactsFor(t, all);
    if (!list.length) skipped.push(t); else contacts.push(...list);
  }
  const mediaInfo = mediaInfo0;

  // 3. dedupe: same camera (or same text) inside the window is recorded but not re-sent
  const camera = values && values.camera ? String(values.camera).slice(0, 80) : '';
  const dedupeKey = makeDedupeKey(project, type, body, camera);
  const win = dedupeSeconds ?? dedupeWindowSec();
  if (isDuplicate(dedupeKey, win)) {
    record({ project, type, template: templateName, text: body, targets: requested, media: mediaInfo, status: 'deduped', note: `suppressed, same ${camera ? 'camera' : 'alert'} within ${win}s`, apiKey, dedupeKey });
    return { ok: true, deduped: true, delivered_to: [], skipped: requested, status: 'deduped' };
  }

  if (!contacts.length) {
    record({ project, type, template: templateName, text: body, targets: requested, media: mediaInfo, status: 'failed', note: 'no recipient: only the self chat or allow-listed numbers can receive alerts', apiKey, dedupeKey });
    const err = new Error('No recipient is the self chat or an allow-listed number');
    err.status = 403; err.skipped = skipped;
    throw err;
  }

  // 4. first attempt
  const meta = { alert: true, project, type };
  let results = await attemptAll(contacts, body, media, meta);
  let okList = results.filter((r) => r.text === 'sent').map((r) => r.contactId);
  let status = okList.length === contacts.length ? 'sent' : okList.length ? 'partial' : 'failed';
  const id = record({ project, type, template: templateName, text: body, targets: contacts.map((c) => c.id), media: mediaInfo, status, note: results.filter((r) => r.error).map((r) => r.error).join('; '), apiKey, dedupeKey });
  if (status !== 'failed') markSent(dedupeKey);

  // 5. background retry for targets whose text send failed
  const failedContacts = contacts.filter((c) => !okList.includes(c.id));
  if (failedContacts.length) {
    (async () => {
      for (const wait of RETRY_MS) {
        await new Promise((r) => setTimeout(r, wait));
        if (!failedContacts.length) break;
        const retry = await attemptAll(failedContacts, body, media, meta);
        const fixed = retry.filter((r) => r.text === 'sent').map((r) => r.contactId);
        for (const cid of fixed) { failedContacts.splice(failedContacts.findIndex((c) => c.id === cid), 1); okList.push(cid); }
      }
      const final = okList.length === contacts.length ? 'sent' : okList.length ? 'partial' : 'failed';
      updateRecord(id, { status: final, note: failedContacts.length ? `undeliverable to ${failedContacts.length} recipient(s) after retries` : 'recovered after retry' });
      if (final !== 'failed') markSent(dedupeKey);
      log('info', `alert ${id} retry finished: ${final}`);
    })().catch((e) => log('error', `alert retry failed: ${e.message}`));
  }

  return { ok: status !== 'failed', delivered_to: okList, skipped, status, alert_id: id };
}

/** Classify an uploaded file field into alert media. */
export function classifyMedia(field, filename, mime, buf) {
  const f = String(field || '').toLowerCase();
  const m = String(mime || '');
  let kind = /^(image|screenshot|photo|snapshot)/.test(f) || m.startsWith('image/') ? 'image'
    : /^(video|clip)/.test(f) || m.startsWith('video/') ? 'video' : '';
  if (!kind) return null;
  if (buf.length > 25 * 1024 * 1024) throw new Error(`${filename || field} is over 25 MB`);
  return { kind, buf, filename: String(filename || '').slice(0, 120), mimetype: m || (kind === 'image' ? 'image/jpeg' : 'video/mp4') };
}
