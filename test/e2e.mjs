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
} catch (e) { fail++; console.log('FAIL  exception', e); }
console.log(`\n${pass} passed, ${fail} failed`);
app.kill(); llm.close(); slm.close(); fs.rmSync(data, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
