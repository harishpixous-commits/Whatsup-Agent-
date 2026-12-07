import { generateReply } from './agent.js';
import { createKey, listKeys, deleteKey, setEnabled, verify as verifyKey, rateOk, logCall, recentLogs, SCOPES } from './apikeys.js';
import fs from 'node:fs';
import { BUILD_DIR } from './assistant.js';
import { limiterStats } from './limiter.js';
import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import { config } from './config.js';
import * as store from './db.js';
import { getSettings, updateSettings, resetSettings, PROVIDERS, providerConfigured, DEFAULTS } from './settings.js';
import { listModels, transcriptionProvider } from './llm.js';
import { importText } from './knowledge.js';
import { addClient, emit } from './events.js';
import { handleIncoming, sendText, noteHumanReply } from './pipeline.js';
import Busboy from 'busboy';
import { listTemplates, upsertTemplate, deleteTemplate, renderTemplate, sendAlert, classifyMedia, alertHistory } from './alerts.js';
import { getChannel } from './channels/index.js';
import * as wa from './channels/baileys.js';
import * as cloud from './channels/cloud.js';
import * as connectors from './connectors/index.js';

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '5mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

// ---------- WhatsApp Cloud API webhook (public) ----------
app.use('/webhook/whatsapp', cloud.cloudRouter());
app.get('/health', (_req, res) => res.json({ ok: true, whatsapp: wa.status().state }));

// ---------- admin auth ----------
const SESSION_MS = 7 * 24 * 3600 * 1000;
const sign = (v) => crypto.createHmac('sha256', config.sessionSecret).update(v).digest('base64url');
const makeToken = () => { const exp = String(Date.now() + SESSION_MS); return `${exp}.${sign(exp)}`; };
function validToken(t) {
  if (!t) return false;
  const [exp, sig] = t.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = sign(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
const cookieToken = (req) => (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith('wa_admin='))?.slice(9);

const attempts = new Map();
app.post('/api/login', (req, res) => {
  const ip = req.ip;
  const a = attempts.get(ip) || { n: 0, until: 0 };
  if (a.until > Date.now()) return res.status(429).json({ error: 'Too many attempts. Wait a minute.' });
  const pw = String(req.body?.password || '');
  const ok = pw.length === config.adminPassword.length && crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(config.adminPassword));
  if (!ok) {
    a.n += 1; if (a.n >= 5) { a.until = Date.now() + 60_000; a.n = 0; }
    attempts.set(ip, a);
    return res.status(401).json({ error: 'Wrong password' });
  }
  attempts.delete(ip);
  res.setHeader('Set-Cookie', `wa_admin=${makeToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${config.cookieSecure ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/logout', (_req, res) => {
  res.setHeader('Set-Cookie', 'wa_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/me', (req, res) => res.json({ loggedIn: validToken(cookieToken(req)) }));

const api = express.Router();
// Machine access for other projects: header "x-api-key: <INTEGRATION_API_KEY>", only for /alerts and /send.
const apiKeyOk = (req) => {
  const k = process.env.INTEGRATION_API_KEY || '';
  const got = String(req.headers['x-api-key'] || '');
  return k.length >= 16 && got.length === k.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(k));
};
// Key-authenticated routes for other projects: path -> required scope. Everything else needs the dashboard login.
const KEY_ROUTES = { 'POST /alerts': 'alert', 'POST /ask': 'ask', 'POST /messages': 'send', 'GET /ext/status': 'status' };
api.use((req, res, next) => {
  if (validToken(cookieToken(req))) return next();
  const need = KEY_ROUTES[`${req.method} ${req.path}`];
  const raw = req.headers['x-api-key'] || '';
  if (need && raw) {
    const t0 = Date.now();
    const k = verifyKey(raw);
    const done = (status, note) => logCall({ key_name: k?.name, method: req.method, path: req.path, status, ms: Date.now() - t0, ip: req.ip, note });
    if (!k) { done(401, 'bad key'); return res.status(401).json({ error: 'Invalid API key' }); }
    if (!k.scopes.includes(need)) { done(403, `missing scope ${need}`); return res.status(403).json({ error: `This key has no "${need}" permission` }); }
    if (!rateOk(k.name, k.rate)) { done(429, 'rate limit'); return res.status(429).json({ error: `Rate limit: ${k.rate} requests per minute for this key` }); }
    req.apiKey = k;
    res.on('finish', () => done(res.statusCode, req.apiNote || ''));
    return next();
  }
  return res.status(401).json({ error: 'Not logged in' });
});
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => res.status(400).json({ error: e.message }));

// ---------- live events ----------
api.get('/events', (req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.write(`event: whatsapp\ndata: ${JSON.stringify(wa.status())}\n\n`);
  addClient(res);
});

// ---------- status / WhatsApp connection ----------
api.get('/status', (_req, res) => {
  const s = getSettings();
  res.json({
    whatsapp: wa.status(),
    cloud: cloud.status(),
    ai: { provider: s.provider, model: s.model, configured: providerConfigured(s.provider), enabled: s.ai_enabled },
    voice: { available: Boolean(transcriptionProvider()), enabled: s.voice_enabled },
    stats: store.getStats(),
    webhookUrl: '/webhook/whatsapp',
  });
});
api.post('/whatsapp/logout', wrap(async (_req, res) => { await wa.logout(); res.json({ ok: true }); }));
api.post('/whatsapp/restart', wrap(async (_req, res) => { await wa.restart(); res.json({ ok: true }); }));
api.post('/whatsapp/pair', wrap(async (req, res) => res.json({ code: await wa.pairingCode(req.body.phone) })));

// ---------- contacts & chats ----------
api.get('/contacts', (req, res) => res.json(store.listContacts({ search: req.query.search || '', filter: req.query.filter || '' })));
api.get('/contacts/:id', (req, res) => {
  const c = store.getContact(req.params.id);
  c ? res.json(c) : res.status(404).json({ error: 'Not found' });
});
api.patch('/contacts/:id', (req, res) => {
  if (!store.getContact(req.params.id)) return res.status(404).json({ error: 'Not found' });
  const patch = { ...req.body };
  if (patch.resume) { patch.ai_paused = 0; patch.paused_until = 0; patch.needs_human = 0; delete patch.resume; }
  const c = store.updateContact(req.params.id, patch);
  emit('contact', c);
  res.json(c);
});
api.delete('/contacts/:id', (req, res) => { store.deleteContact(req.params.id); emit('contact_deleted', { id: req.params.id }); res.json({ ok: true }); });
api.get('/contacts/:id/messages', (req, res) => {
  store.updateContact(req.params.id, { unread: 0 });
  res.json(store.listMessages(req.params.id, { before: Number(req.query.before) || 0, limit: Math.min(500, Number(req.query.limit) || 100) }));
});
api.delete('/contacts/:id/messages', (req, res) => { store.clearMessages(req.params.id); emit('contact', store.getContact(req.params.id)); res.json({ ok: true }); });
api.post('/contacts/:id/reset-context', (req, res) => res.json(store.updateContact(req.params.id, { context_reset_at: Date.now() })));
api.post('/contacts/:id/send', wrap(async (req, res) => {
  const text = String(req.body.text || '').trim();
  if (!text) throw new Error('Message is empty');
  const sent = await sendText(req.params.id, text, { sender: 'human' });
  if (req.body.pauseAi !== false) noteHumanReply(req.params.id);
  res.json(sent);
}));
api.get('/contacts/:id/export', (req, res) => {
  const c = store.getContact(req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found' });
  const msgs = store.listMessages(c.id, { limit: 100000 });
  const fname = `chat-${(c.name || c.phone || 'contact').replace(/[^\w-]+/g, '_')}`;
  if (req.query.format === 'txt') {
    res.setHeader('content-disposition', `attachment; filename="${fname}.txt"`);
    res.type('text/plain').send(msgs.map((m) => `[${new Date(m.created_at).toLocaleString()}] ${m.direction === 'in' ? (m.sender_name || c.name || c.phone || 'User') : m.sender.toUpperCase()}: ${m.text}`).join('\n'));
  } else {
    res.setHeader('content-disposition', `attachment; filename="${fname}.json"`);
    res.json({ contact: c, messages: msgs });
  }
});

// ---------- API for other projects ----------
api.get('/ext/status', (_req, res) => { const st = getSettings(); res.json({ ok: true, whatsapp: wa.status().state, reply_mode: st.access_mode, ai_enabled: !!st.ai_enabled, uptime_s: Math.round(process.uptime()) }); });

// Ask the agent a question over HTTP. The answer comes back in the response and is NOT sent on WhatsApp. Runs with guest rules in its own session.
api.post('/ask', wrap(async (req, res) => {
  const text = String(req.body.text || '').trim().slice(0, 2000);
  if (!text) throw new Error('"text" is required');
  const session = String(req.body.session || 'default').replace(/[^\w-]/g, '').slice(0, 40) || 'default';
  const id = `api:${req.apiKey.name}:${session}`;
  store.upsertContact({ id, channel: 'api', chatId: id, name: `API ${req.apiKey.name} / ${session}` });
  store.addMessage({ contactId: id, direction: 'in', sender: 'user', type: 'text', text, status: 'received' });
  const r = await generateReply(id);
  const out = String(r.text || '').replace(/\[(?:[A-Z][A-Z _-]{2,}|Image|Sticker|Voice note|Audio|Video|Document)[^\]]{0,40}\]/g, '').trim();
  store.addMessage({ contactId: id, direction: 'out', sender: 'ai', type: 'text', text: out, status: 'sent', meta: { via: 'api', key: req.apiKey.name } });
  req.apiNote = `session ${session}`;
  res.json({ ok: true, session, reply: out });
}));

// Send a message to an allow-listed number (or the owner's self chat). Numbers that are not allow-listed are always refused.
api.post('/messages', wrap(async (req, res) => {
  const text = String(req.body.text || '').trim().slice(0, 1500);
  if (!text) throw new Error('"text" is required');
  const to = String(req.body.to || '');
  const all = store.listContacts({ search: '', filter: 'all' });
  const digits = (x) => String(x || '').replace(/\D/g, '');
  const target = to === 'self' ? all.find((c) => /self chat/i.test(c.name || '')) : all.find((c) => c.channel === 'wa' && digits(c.phone) === digits(to) && c.allowed);
  if (!target) { req.apiNote = 'refused: not allow-listed'; return res.status(403).json({ error: 'Recipient is not the self chat or an allow-listed number' }); }
  await sendText(target.id, text, { sender: 'ai', humanize: false, meta: { via: 'api', key: req.apiKey.name } });
  res.json({ ok: true, delivered_to: to === 'self' ? 'self' : digits(to) });
}));

// Key management (dashboard login only). The key is shown once when created.
api.get('/api-keys', (_req, res) => res.json({ scopes: SCOPES, keys: listKeys() }));
api.post('/api-keys', wrap((req, res) => res.json(createKey(req.body || {}))));
api.put('/api-keys/:id', wrap((req, res) => { setEnabled(req.params.id, !!req.body.enabled); res.json({ ok: true }); }));
api.delete('/api-keys/:id', (req, res) => { deleteKey(req.params.id); res.json({ ok: true }); });
api.get('/api-logs', (req, res) => res.json(recentLogs(Number(req.query.limit) || 200)));

// ---------- project alerts (see docs/INTEGRATION.md) ----------
// POST /api/alerts from any project: JSON or multipart (fields + screenshot/video files).
// Templates are preconfigured per alert type; routing picks recipients; dedupe stops repeat spam; failed sends retry in the background.
const parseMultipart = (req) => new Promise((resolve, reject) => {
  const bb = Busboy({ headers: req.headers, limits: { fileSize: 25 * 1024 * 1024, files: 4, fields: 30 } });
  const fields = {}, files = [];
  bb.on('field', (name, val) => { fields[name] = val; });
  bb.on('file', (name, stream, info) => {
    const chunks = [];
    let over = false;
    stream.on('data', (d) => chunks.push(d));
    stream.on('limit', () => { over = true; });
    stream.on('end', () => { if (!over && chunks.length) files.push({ field: name, filename: info.filename, mime: info.mimeType, buf: Buffer.concat(chunks) }); });
  });
  bb.on('error', reject);
  bb.on('finish', () => resolve({ fields, files }));
  req.pipe(bb);
});

api.post('/alerts', wrap(async (req, res) => {
  let body = req.body || {}, files = [];
  if (String(req.headers['content-type'] || '').includes('multipart/form-data')) ({ fields: body, files } = await parseMultipart(req));
  let values = body.values || {};
  if (typeof values === 'string') { try { values = JSON.parse(values || '{}'); } catch { throw new Error('"values" must be a JSON object'); } }
  const media = files.map((f) => classifyMedia(f.field, f.filename, f.mime, f.buf)).filter(Boolean);
  try {
    const result = await sendAlert({
      project: body.project, type: body.type, templateName: body.template, values,
      text: body.text, media, to: body.to, apiKey: req.apiKey?.name || '',
      recordOnly: body.record_only === true || body.record_only === 'true' || body.record_only === '1',
    });
    req.apiNote = `${result.status}${result.deduped ? ' (dedupe)' : ''}`;
    res.json(result);
  } catch (e) {
    if (e.status === 403) return res.status(403).json({ error: e.message, skipped: e.skipped || [] });
    throw e;
  }
}));

// Template manager: preconfigure one message template per alert type, with {placeholders}.
api.get('/alerts/templates', wrap(async (_req, res) => res.json({ templates: listTemplates() })));
api.put('/alerts/templates/:name', wrap(async (req, res) => res.json(upsertTemplate(req.params.name, req.body?.text))));
api.delete('/alerts/templates/:name', wrap(async (req, res) => res.json(deleteTemplate(req.params.name))));
api.post('/alerts/preview', wrap(async (req, res) => {
  const t = listTemplates().find((x) => x.name === req.body?.template);
  if (!t) throw new Error(`Unknown template "${req.body?.template}"`);
  res.json({ rendered: renderTemplate(t.text, req.body?.values || {}) });
}));
api.get('/alerts/history', wrap(async (req, res) => res.json({ alerts: alertHistory(req.query.limit) })));

api.post('/send', wrap(async (req, res) => {
  const text = String(req.body.text || '').trim();
  if (!text) throw new Error('Message is empty');
  const digits = String(req.body.phone || '').replace(/\D/g, '');
  let channel = req.body.channel || (wa.status().state === 'connected' ? 'wa' : 'cloud');
  let chatId, id;
  if (channel === 'wa') { chatId = await wa.resolveNumber(digits); id = `wa:${chatId}`; }
  else if (channel === 'cloud') { if (!getChannel('cloud')) throw new Error('No WhatsApp connection available'); chatId = digits; id = `cloud:${digits}`; }
  else throw new Error('Unknown channel');
  store.upsertContact({ id, channel, chatId, phone: digits, name: req.body.name || '' });
  const sent = await sendText(id, text, { sender: 'human' });
  if (req.body.pauseAi) noteHumanReply(id);
  res.json({ contactId: id, sent });
}));

api.get('/search', (req, res) => res.json(store.searchMessages(String(req.query.q || ''))));

// ---------- test chat (playground) ----------
const PG = 'playground:me';
api.post('/playground/send', wrap(async (req, res) => {
  const text = String(req.body.text || '').trim();
  if (!text) throw new Error('Message is empty');
  const g = /^load\d+$/.test(String(req.body.chat || '')) ? `playground:${req.body.chat}` : (req.body.guest ? 'playground:guest' : PG);
  await handleIncoming({ channel: 'playground', chatId: g.slice(11), contactId: g, name: req.body.guest ? 'Test guest' : 'Test chat (dashboard)', text, type: 'text' });
  res.json({ ok: true, contactId: g });
}));
api.get('/builds', (_req, res) => {
  const out = [];
  if (fs.existsSync(BUILD_DIR)) for (const p of fs.readdirSync(BUILD_DIR)) for (const f of fs.readdirSync(path.join(BUILD_DIR, p))) out.push({ project: p, file: f, bytes: fs.statSync(path.join(BUILD_DIR, p, f)).size, url: `/api/builds/${p}/${f}` });
  res.json(out);
});
api.get('/builds/:p/:f', (req, res) => {
  const p = String(req.params.p).replace(/[^a-z0-9-]/g, ''), f = String(req.params.f).replace(/[^\w.-]/g, '');
  const file = path.join(BUILD_DIR, p, f);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Not found' });
  res.set('Content-Security-Policy', 'sandbox'); res.set('Content-Type', f.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8');
  res.send(fs.readFileSync(file));
});
api.get('/limiter', (_req, res) => res.json(limiterStats()));
api.get('/playground', (req, res) => { const g = /^load\d+$/.test(String(req.query.chat || '')) ? `playground:${req.query.chat}` : req.query.guest ? 'playground:guest' : PG; res.json({ contact: store.getContact(g) || null, messages: store.getContact(g) ? store.listMessages(g, { limit: 200 }) : [] }); });
api.delete('/playground', (req, res) => { store.deleteContact(req.query.guest ? 'playground:guest' : PG); res.json({ ok: true }); });

// ---------- connectors (read-only links to other projects' data) ----------
api.get('/connectors', (_req, res) => res.json(connectors.listRaw().map(connectors.redact)));
api.post('/connectors', wrap((req, res) => res.json(connectors.redact(connectors.save(req.body)))));
api.put('/connectors/:id', wrap((req, res) => res.json(connectors.redact(connectors.save({ ...connectors.getRaw(Number(req.params.id)), ...req.body }, Number(req.params.id))))));
api.delete('/connectors/:id', (req, res) => { connectors.remove(Number(req.params.id)); res.json({ ok: true }); });
api.post('/connectors/:id/test', wrap(async (req, res) => {
  const c = connectors.getRaw(Number(req.params.id)); if (!c) throw new Error('Not found');
  const rows = await connectors.run(c, String(req.body?.query || ''), req.body?.query_name);
  res.json({ count: rows.length, rows: rows.slice(0, 8) });
}));
api.post('/connectors/:id/import', wrap(async (req, res) => {
  const c = connectors.getRaw(Number(req.params.id)); if (!c) throw new Error('Not found');
  res.json({ added: await connectors.importToKnowledge(c, req.body?.query_name, store.addKnowledge) });
}));

// ---------- knowledge base ----------
api.get('/knowledge', (_req, res) => res.json(store.listKnowledge()));
api.post('/knowledge', wrap((req, res) => {
  const { title, content } = req.body;
  if (!title?.trim() || !content?.trim()) throw new Error('Title and content are required');
  res.json(store.addKnowledge({ title: title.trim(), content: content.trim(), enabled: req.body.enabled !== false, scope: String(req.body.scope || '').replace(/\D/g, '') || String(req.body.scope || '') }));
}));
api.post('/knowledge/import', wrap((req, res) => {
  const items = importText(String(req.body.name || 'Imported'), String(req.body.text || ''));
  if (!items.length) throw new Error('The file is empty');
  res.json({ added: items.length });
}));
api.put('/knowledge/:id', wrap((req, res) => {
  const k = store.updateKnowledge(Number(req.params.id), req.body);
  k ? res.json(k) : res.status(404).json({ error: 'Not found' });
}));
api.delete('/knowledge/:id', (req, res) => { store.deleteKnowledge(Number(req.params.id)); res.json({ ok: true }); });

// ---------- settings ----------
api.get('/settings', (_req, res) => res.json({
  settings: getSettings(),
  defaults: DEFAULTS,
  providers: Object.fromEntries(Object.entries(PROVIDERS).map(([k, p]) => [k, { label: p.label, defaultModel: p.defaultModel, configured: providerConfigured(k) }])),
}));
api.put('/settings', (req, res) => { const s = updateSettings(req.body); emit('settings', s); res.json(s); });
api.post('/settings/reset', (_req, res) => res.json(resetSettings()));
api.get('/models', wrap(async (req, res) => res.json(await listModels(String(req.query.provider || getSettings().provider)))));

// ---------- data & privacy ----------
api.get('/export', (_req, res) => {
  res.setHeader('content-disposition', `attachment; filename="whatsapp-agent-export-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json(store.exportAll());
});
api.post('/wipe', (req, res) => {
  if (req.body.confirm !== 'DELETE') return res.status(400).json({ error: 'Type DELETE to confirm' });
  store.wipeAll({ keepKnowledge: !req.body.knowledge, keepSettings: !req.body.settings });
  store.log('warn', 'All conversation data was wiped from the dashboard');
  emit('wiped', {});
  res.json({ ok: true });
});
api.get('/logs', (_req, res) => res.json(store.getLogs(300)));
api.get('/stats', (_req, res) => res.json(store.getStats()));

app.use('/api', api);

// ---------- dashboard ----------
app.use(express.static(path.join(config.root, 'public'), { index: 'index.html' }));
app.get(/^\/(?!api|webhook).*/, (_req, res) => res.sendFile(path.join(config.root, 'public', 'index.html')));
