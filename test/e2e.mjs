// End-to-end test: starts a fake OpenAI-compatible server + the app, then drives the real HTTP API.
// Run: npm test   (no keys, no WhatsApp, no internet needed)
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const AP = 3911, MP = 3912;
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-test-'));
let pass = 0, fail = 0;
const ok = (c, name, extra = '') => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${name}${c ? '' : '  ' + extra}`); };

// fake LLM: calls remember_fact / handoff tool when asked, else echoes knowledge presence
const seen = [];
const llm = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
    const j = JSON.parse(b); seen.push(j);
    const last = j.messages[j.messages.length - 1];
    const reply = (message) => res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    if (last.role === 'tool') return reply({ role: 'assistant', content: 'Done: ' + last.content });
    const u = String(last.content).toLowerCase();
    const call = (name, args) => reply({ role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    if (u.includes('remember')) return call('remember_fact', { fact: 'likes filter coffee' });
    if (u.includes('order') && !j.tools?.length === false) { const t = j.tools.find((x) => x.function.name === 'lookup_data'); if (t) return call('lookup_data', { source: 'shop_db', query: 'ravi', query_name: 'find_order' }); }
    if (u.includes('human')) return call('handoff_to_human', { reason: 'asked for person' });
    const kb = j.messages[0].content.includes('Sundays') ? 'KB-USED' : 'NO-KB';
    reply({ role: 'assistant', content: `ok ${kb}` });
  });
}); await new Promise((r) => llm.listen(MP, r));

// Fake Harish SLM API: answers only questions containing 'slmtest', otherwise fails so tests exercise the provider fallback.
const SP = 3913;
const slm = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
    let q = ''; try { q = String(JSON.parse(b).question || ''); } catch { /* bad json */ }
    if (q.includes('slmtest')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ answer: 'SLM says hello', sources: ['test-source'] }));
    } else {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'no answer' }));
    }
  });
}); await new Promise((r) => slm.listen(SP, r));

// sample "other project" database + docs folder for the connector tests
const extDb = path.join(data, 'shop.db');
{ const d = new DatabaseSync(extDb); d.exec("CREATE TABLE orders(id INTEGER, customer TEXT, status TEXT); INSERT INTO orders VALUES (101,'Ravi Kumar','Shipped'),(102,'Meena','Packed');"); d.close(); }
const docs = path.join(data, 'docs'); fs.mkdirSync(docs); fs.writeFileSync(path.join(docs, 'faq.md'), '# Returns\nReturns are accepted within 7 days with the bill.\n');
const app = spawn('node', ['--disable-warning=ExperimentalWarning', 'src/index.js'], {
  env: { ...process.env, PORT: AP, DATA_DIR: data, ADMIN_PASSWORD: 'pw-test', WHATSAPP_WEB_ENABLED: 'false', CUSTOM_BASE_URL: `http://127.0.0.1:${MP}`, CLOUD_API_TOKEN: 't', CLOUD_PHONE_NUMBER_ID: '123', CLOUD_VERIFY_TOKEN: 'vt', CLOUD_APP_SECRET: 'sec', HARISH_SLM_API_KEY: 'test-key', HARISH_SLM_API_URL: `http://127.0.0.1:${SP}/ask`, HARISH_SLM_ENABLED: 'true' },
  stdio: ['ignore', 'pipe', 'pipe'] });
let out = ''; app.stdout.on('data', (d) => (out += d)); app.stderr.on('data', (d) => (out += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${AP}/health`)).ok) break; } catch {} await sleep(200); }

const base = `http://127.0.0.1:${AP}`;
let cookie = '';
const call = async (m, p, body, headers = {}) => {
  const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', cookie, ...headers }, body: typeof body === 'string' ? body : body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j, r };
};
try {
  ok((await call('GET', '/api/stats')).s === 401, 'API locked without login');
  ok((await call('POST', '/api/login', { password: 'bad' })).s === 401, 'wrong password rejected');
  const l = await call('POST', '/api/login', { password: 'pw-test' });
  cookie = l.r.headers.get('set-cookie').split(';')[0];
  ok(l.s === 200, 'login works');

  let s = (await call('PUT', '/api/settings', { provider: 'custom', model: 'fake', aggregation_seconds: 0, typing_indicator: false, welcome_message: '' })).j;
  ok(s.provider === 'custom', 'settings saved (custom provider)');
  await call('POST', '/api/knowledge', { title: 'Hours', content: 'Shop is closed on Sundays. Open Mon-Sat 9am to 9pm.' });
  const pg = async (text, wait = 700) => { await call('POST', '/api/playground/send', { text }); await sleep(wait); return (await call('GET', '/api/playground')).j; };

  let r = await pg('what time are you open on Sundays?');
  const aiMsg = r.messages.filter((m) => m.sender === 'ai').pop();
  ok(aiMsg?.text.includes('KB-USED'), 'knowledge base reaches the model', JSON.stringify(aiMsg));
  ok(aiMsg?.meta?.provider === 'custom', 'reply metadata stored');

  r = await pg('please remember I like coffee');
  ok(/likes filter coffee/.test(r.contact.notes || ''), 'AI tool: remember_fact saves memory', r.contact.notes);

  r = await pg('i want a human');
  ok(r.contact.needs_human === 1 && r.contact.ai_paused === 1, 'AI tool: handoff pauses AI + flags human');
  const before = r.messages.length; r = await pg('hello?', 500);
  ok(r.messages.length === before + 1, 'AI stays silent while paused');
  await call('PATCH', `/api/contacts/${encodeURIComponent('playground:me')}`, { ai_paused: 0, needs_human: 0 });
  r = await pg('/reset', 500);
  ok(r.messages.some((m) => /reset/i.test(m.text) && m.sender === 'system'), '/reset command works');

  // Harish SLM brain: primary when it answers, provider fallback when it fails.
  r = await pg('slmtest question please');
  const slmMsg = r.messages.filter((m) => m.sender === 'ai').pop();
  ok(slmMsg?.text.includes('SLM says hello') && slmMsg?.text.includes('test-source'), 'SLM brain answers with source appended', JSON.stringify(slmMsg));
  ok(slmMsg?.meta?.provider === 'harish-slm', 'SLM reply marked as harish-slm');
  r = await pg('/reset', 500); // clear history so 'slmtest' stops reaching the fake SLM
  r = await pg('what time are you open on Sundays?');
  const fbMsg = r.messages.filter((m) => m.sender === 'ai').pop();
  ok(fbMsg?.text.includes('KB-USED') && fbMsg?.meta?.provider === 'custom', 'provider fallback when SLM fails', JSON.stringify(fbMsg));

  // project alerts: template manager, routing, dedupe, media, history, SDK
  await call('PATCH', `/api/contacts/${encodeURIComponent('playground:me')}`, { name: 'Self chat', allowed: 1, role: 'admin' });
  const key = await call('POST', '/api/api-keys', { name: 'cam', scopes: ['alert'] });
  ok(key.s === 200 && key.j.key, 'integration key created');
  const K = { 'x-api-key': key.j.key };
  const noKey = await fetch(`${base}/api/alerts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project: 'home_cam', template: 'camera_person' }) });
  ok(noKey.status === 401, 'alert without key rejected');
  const tp = await call('PUT', '/api/alerts/templates/camera_person', { text: 'Camera {camera}: person detected at {time} — {reason}' });
  ok(tp.s === 200, 'template saved');
  const tls = (await call('GET', '/api/alerts/templates')).j.templates;
  ok(tls.some((t) => t.name === 'camera_person' && t.placeholders.includes('camera') && t.placeholders.includes('reason')), 'template listed with placeholders');
  const pv = await call('POST', '/api/alerts/preview', { template: 'camera_person', values: { camera: 'Front door', reason: 'person detected' } });
  ok(/Front door/.test(pv.j.rendered) && /\d{2}:\d{2}/.test(pv.j.rendered), 'preview fills placeholders + IST time', pv.j.rendered);
  const a1 = await call('POST', '/api/alerts', { project: 'home_cam', type: 'camera_person', template: 'camera_person', values: { camera: 'Front door', reason: 'person detected' }, to: 'self' }, K);
  ok(a1.s === 200 && a1.j.status === 'sent' && a1.j.delivered_to.includes('playground:me'), 'alert delivered to routed self chat', JSON.stringify(a1.j));
  const a2 = await call('POST', '/api/alerts', { project: 'home_cam', type: 'camera_person', template: 'camera_person', values: { camera: 'Front door', reason: 'person detected' }, to: 'self' }, K);
  ok(a2.j.deduped === true, 'duplicate alert suppressed by dedupe');
  const a2b = await call('POST', '/api/alerts', { project: 'home_cam', type: 'camera_person', template: 'camera_person', values: { camera: 'Front door', reason: 'person still there' }, to: 'self' }, K);
  ok(a2b.j.deduped === true, 'same camera deduped even when message text differs (per-camera dedupe)', JSON.stringify(a2b.j));
  const a2c = await call('POST', '/api/alerts', { project: 'home_cam', type: 'camera_person', template: 'camera_person', values: { camera: 'Side gate', reason: 'person detected' }, to: 'self' }, K);
  ok(a2c.j.status === 'sent', 'different camera is NOT deduped', JSON.stringify(a2c.j));
  const a2d = await call('POST', '/api/alerts', { project: 'home_cam', type: 'camera_person', template: 'camera_person', values: { camera: 'Front door', reason: 'person detected' }, record_only: true }, K);
  ok(a2d.s === 200 && a2d.j.status === 'recorded' && a2d.j.deduped !== true, 'record_only records without sending or deduping', JSON.stringify(a2d.j));
  const a3 = await call('POST', '/api/alerts', { project: 'home_cam', template: 'nope' }, K);
  ok(a3.s === 400, 'unknown template rejected');
  // multipart with screenshot + video
  const form = new FormData();
  form.set('project', 'home_cam'); form.set('type', 'camera_person'); form.set('template', 'camera_person');
  form.set('values', JSON.stringify({ camera: 'Back gate', reason: 'person detected' })); form.set('to', 'self');
  form.set('screenshot', new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' }), 'shot.png');
  form.set('video', new Blob([Buffer.from('0000001866747970', 'hex')], { type: 'video/mp4' }), 'clip.mp4');
  const ar = await fetch(`${base}/api/alerts`, { method: 'POST', headers: { 'x-api-key': key.j.key }, body: form });
  const a4 = await ar.json();
  ok(ar.status === 200 && a4.status === 'sent', 'multipart alert with screenshot + video sent', JSON.stringify(a4));
  const hist = (await call('GET', '/api/alerts/history')).j.alerts;
  ok(hist.some((h) => h.status === 'deduped') && hist.some((h) => h.media.length === 2), 'history records dedupe + media', JSON.stringify(hist.map((h) => [h.status, h.media.length])));
  const tdel = await call('DELETE', '/api/alerts/templates/camera_person');
  ok(tdel.s === 200 && !(await call('GET', '/api/alerts/templates')).j.templates.some((t) => t.name === 'camera_person'), 'template deleted');
  // SDK client end to end
  const { WhatsAppAgent } = await import(new URL('../sdk/whatsapp-agent-client.js', import.meta.url));
  const sdk = new WhatsAppAgent({ baseUrl: base, apiKey: key.j.key });
  await call('PUT', '/api/alerts/templates/sdk_test', { text: 'SDK {what} at {time}' });
  const sa = await sdk.alert({ project: 'home_cam', type: 'sdk_test', template: 'sdk_test', values: { what: 'works' }, to: 'self' });
  ok(sa.status === 'sent', 'SDK alert() delivered', JSON.stringify(sa));
  const sdkBad = new WhatsAppAgent({ baseUrl: base, apiKey: 'wrong-key-1234567890', retries: 0 });
  let threw = false; try { await sdkBad.alert({ project: 'home_cam', template: 'sdk_test', values: {}, to: 'self' }); } catch (e) { threw = e.status === 401; }
  ok(threw, 'SDK rejects a bad key without retrying');

  ok((await call('GET', '/api/search?q=coffee')).j.length > 0, 'message search');
  const ex = await call('GET', '/api/export'); ok(ex.s === 200 && ex.j.contacts, 'full export');
  ok((await call('GET', '/api/stats')).s === 200, 'stats');

  // connectors
  const cn = await call('POST', '/api/connectors', { name: 'shop_db', type: 'sqlite', description: 'orders', config: { path: extDb, queries: [{ name: 'find_order', description: 'by customer', sql: 'SELECT id, customer, status FROM orders WHERE customer LIKE :q LIMIT 5' }, { name: 'all_orders', sql: 'SELECT id, customer, status FROM orders' }] } });
  ok(cn.s === 200 && cn.j.id, 'connector saved', JSON.stringify(cn.j));
  const t1 = await call('POST', `/api/connectors/${cn.j.id}/test`, { query: 'ravi', query_name: 'find_order' });
  ok(t1.j.count === 1 && t1.j.rows[0].status === 'Shipped', 'sqlite connector read works', JSON.stringify(t1.j));
  const bad1 = await call('POST', '/api/connectors', { name: 'evil', type: 'sqlite', config: { path: extDb, queries: [{ name: 'q1', sql: 'DELETE FROM orders' }] } });
  ok(bad1.s >= 400, 'write query rejected on save');
  const bad2 = await call('POST', '/api/connectors', { name: 'evil2', type: 'sqlite', config: { path: extDb, queries: [{ name: 'q1', sql: 'SELECT 1; DROP TABLE orders' }] } });
  ok(bad2.s >= 400, 'multi-statement rejected on save');
  const bad3 = await call('POST', '/api/connectors', { name: 'evil3', type: 'sqlite', config: { path: extDb, queries: [{ name: 'q1', sql: "SELECT * FROM orders WHERE customer LIKE :q" }] } });
  ok(bad3.s === 200, 'normal select accepted');
  const g = await call('GET', '/api/connectors'); ok(g.j.length >= 2, "list works");
  r = await pg('what is my order status?', 900);
  const ai2 = r.messages.filter((m) => m.sender === 'ai').pop();
  ok(/Shipped/.test(ai2?.text || '') && ai2.meta.tools.includes('lookup_data'), 'AI used lookup_data and got the DB row', JSON.stringify(ai2));
  const imp = await call('POST', `/api/connectors/${cn.j.id}/import`, { query_name: 'all_orders' }); ok(imp.j.added === 2, 'import DB rows into knowledge');
  const fc = await call('POST', '/api/connectors', { name: 'docs_folder', type: 'folder', description: 'faq', config: { path: docs } });
  const t2 = await call('POST', `/api/connectors/${fc.j.id}/test`, { query: 'returns days' }); ok(t2.j.count === 1, 'folder connector search works');
  const hc = await call('POST', '/api/connectors', { name: 'api_x', type: 'http', config: { url: 'http://127.0.0.1:3912/x?q={q}', headers: { Authorization: 'Bearer SECRET123' } } });
  ok(!JSON.stringify((await call('GET', '/api/connectors')).j).includes('SECRET123'), 'secrets are masked in API');
  await call('PUT', `/api/connectors/${hc.j.id}`, { description: 'x', config: { url: 'http://127.0.0.1:3912/x?q={q}', headers: '••••••' } });

  // Cloud API webhook
  const v = await fetch(`${base}/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=abc123`); ok((await v.text()) === 'abc123', 'Cloud webhook verification');
  const payload = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ wa_id: '919999900000', profile: { name: 'Ravi' } }], messages: [{ id: 'm1', from: '919999900000', type: 'text', text: { body: 'hi from cloud' } }] } }] }] });
  const bad = await fetch(`${base}/webhook/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' }, body: payload });
  ok(bad.status === 401, 'Cloud webhook rejects bad signature');
  const sig = 'sha256=' + crypto.createHmac('sha256', 'sec').update(payload).digest('hex');
  const good = await fetch(`${base}/webhook/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, body: payload });
  await sleep(800);
  ok(good.status === 200, 'Cloud webhook accepts signed message');
  const cs = (await call('GET', '/api/contacts')).j;
  const rc = cs.find((c) => c.id === 'cloud:919999900000');
  ok(!!rc, 'Cloud contact created');
  const rm = (await call('GET', `/api/contacts/${encodeURIComponent('cloud:919999900000')}/messages`)).j;
  ok(rm.some((m) => m.direction === 'in') && rm.some((m) => m.direction === 'out'), 'AI replied to cloud message (send attempted)');
  ok(rm.filter((m) => m.direction === 'out').every((m) => m.status === 'failed'), 'send failure (no real Meta token) recorded as failed, no crash');

  // Ignored numbers: default list contains the Instinct system number; messages from it leave no trace.
  const setgs = (await call('GET', '/api/settings')).j.settings;
  ok(String(setgs.ignored_numbers || '').includes('16508702892'), 'ignored_numbers defaults to the Instinct system number', JSON.stringify(setgs.ignored_numbers));
  const igPayload = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ wa_id: '16508702892', profile: { name: 'System' } }], messages: [{ id: 'm9', from: '16508702892', type: 'text', text: { body: 'system ping' } }] } }] }] });
  const igSig = 'sha256=' + crypto.createHmac('sha256', 'sec').update(igPayload).digest('hex');
  const ig = await fetch(`${base}/webhook/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': igSig }, body: igPayload });
  await sleep(500);
  ok(ig.status === 200, 'webhook accepted the ignored-number message');
  const cs2 = (await call('GET', '/api/contacts')).j;
  ok(!cs2.some((c) => String(c.id).includes('16508702892')), 'ignored number: no chat row created', JSON.stringify(cs2.map((c) => c.id)));
  const srch = (await call('GET', '/api/search?q=system%20ping')).j;
  ok(!srch.some((m) => String(m.text || '').includes('system ping')), 'ignored number: no message logged');
  // custom ignore entry works too
  await call('PUT', '/api/settings', { ignored_numbers: '16508702892 919999911111' });
  const ig2Payload = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ wa_id: '919999911111', profile: { name: 'Ignored Two' } }], messages: [{ id: 'm10', from: '919999911111', type: 'text', text: { body: 'should vanish' } }] } }] }] });
  const ig2Sig = 'sha256=' + crypto.createHmac('sha256', 'sec').update(ig2Payload).digest('hex');
  await fetch(`${base}/webhook/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': ig2Sig }, body: ig2Payload });
  await sleep(500);
  ok(!(await call('GET', '/api/contacts')).j.some((c) => String(c.id).includes('919999911111')), 'custom ignored number also fully ignored');
} catch (e) { fail++; console.log('FAIL  exception', e); }
console.log(`\n${pass} passed, ${fail} failed`);
app.kill(); llm.close(); slm.close(); fs.rmSync(data, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
