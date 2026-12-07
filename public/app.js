// WhatsApp AI Agent dashboard — plain JS, no build step.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  page: 'overview',
  contacts: [],
  filter: '',
  search: '',
  current: null,         // current contact id
  messages: [],
  settings: null,
  providers: {},
  wa: null,
  status: null,
};

// ---------------- API ----------------
async function api(path, opts = {}) {
  const res = await fetch(`/api${path}`, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'content-type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401 && path !== '/login') { showLogin(); throw new Error('Not logged in'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(text, kind = '') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = text;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'error' ? 7000 : 3500);
}
const safe = (fn) => async (...a) => { try { await fn(...a); } catch (e) { if (e.message !== 'Not logged in') toast(e.message, 'error'); } };

function modal(html, onMount) {
  $('#modalCard').innerHTML = html;
  $('#modal').classList.remove('hidden');
  const close = () => $('#modal').classList.add('hidden');
  $$('[data-close]', $('#modalCard')).forEach((b) => b.addEventListener('click', close));
  onMount?.($('#modalCard'), close);
  return close;
}
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('#modal').classList.add('hidden'); });

// ---------------- helpers ----------------
const COLORS = ['#128c5e', '#3b82f6', '#a855f7', '#e11d48', '#f59e0b', '#0ea5e9', '#14b8a6', '#8b5cf6', '#ef4444', '#64748b'];
const colorFor = (s) => COLORS[[...String(s)].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
const displayName = (c) => c.name || (c.phone ? `+${c.phone}` : c.chat_id);
const initials = (c) => (c.is_group ? '👥' : c.channel === 'playground' ? '🧪' : (displayName(c).replace(/[^\p{L}\p{N}]/gu, '')[0] || '#').toUpperCase());
function timeShort(ts) {
  if (!ts) return '';
  const d = new Date(ts), n = new Date();
  if (d.toDateString() === n.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}
const isPaused = (c) => c.ai_paused || c.paused_until > Date.now();
function pausedLabel(c) {
  if (c.ai_paused) return 'AI paused';
  if (c.paused_until > Date.now()) return `You're replying · AI back ${new Date(c.paused_until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  return '';
}

// ---------------- auth ----------------
function showLogin() { $('#app').classList.add('hidden'); $('#login').classList.remove('hidden'); $('#loginPassword').focus(); }
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#loginError').textContent = '';
  try {
    await api('/login', { method: 'POST', body: { password: $('#loginPassword').value } });
    $('#loginPassword').value = '';
    boot();
  } catch (err) { $('#loginError').textContent = err.message; }
});
$('#logoutBtn').addEventListener('click', async () => { await api('/logout', { method: 'POST' }); location.reload(); });

// ---------------- connectors ----------------
let cnItems = [];
const loadConnectors = safe(async () => {
  cnItems = await api('/connectors');
  $('#cnList').innerHTML = cnItems.length ? cnItems.map((c) => `
    <div class="kb ${c.enabled ? '' : 'off'}" data-id="${c.id}">
      <div class="head"><b>${esc(c.name)}</b> <span class="muted small">${esc(c.type)}</span>
        <div class="row gap">
          <button class="btn ghost small" data-act="test">Test</button>
          <button class="btn ghost small" data-act="import">Import to knowledge</button>
          <button class="btn ghost small" data-act="edit">Edit</button>
          <button class="btn ghost small" data-act="del">Delete</button>
        </div></div>
      <div class="content">${esc(c.description || '')}${c.config.queries ? '\nQueries: ' + esc(c.config.queries.map((q) => q.name).join(', ')) : ''}</div>
    </div>`).join('') : `<div class="card muted">No connectors yet. Example: your shop database (SQLite or PostgreSQL) so the AI can check an order by number.</div>`;
});
function cnEditor(c = { name: '', type: 'sqlite', description: '', config: {}, enabled: true }) {
  const cfg = c.config || {};
  modal(`
    <h2>${c.id ? 'Edit' : 'Add'} connector</h2>
    <input id="cnName" placeholder="name, e.g. shop_db (lowercase)" value="${esc(c.name)}" />
    <select id="cnType">${['sqlite', 'postgres', 'http', 'folder'].map((t) => `<option ${c.type === t ? 'selected' : ''}>${t}</option>`).join('')}</select>
    <input id="cnRoles" placeholder="Roles allowed to use this connector, comma list (default: admin)" value="${esc(cfg.roles || 'admin')}" />
    <input id="cnDesc" placeholder="What is in it? The AI reads this to decide when to use it" value="${esc(c.description)}" />
    <input id="cnPath" placeholder="SQLite file path / folder path / JSON URL with {q} / postgres connection string" value="${esc(cfg.path || cfg.url || cfg.connection_string || '')}" />
    <textarea id="cnQueries" rows="6" placeholder="Saved queries (databases only), one per line: name | description | SELECT ... WHERE col LIKE :q LIMIT 5">${esc((cfg.queries || []).map((q) => `${q.name} | ${q.description || ''} | ${q.sql}`).join('\n'))}</textarea>
    <input id="cnHeaders" placeholder='HTTP headers as JSON, e.g. {"Authorization":"Bearer ..."} (optional)' value="${cfg.headers ? '••••••' : ''}" />
    <div class="actions"><button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="cnSave">Save</button></div>`,
  (el, close) => {
    $('#cnSave', el).addEventListener('click', safe(async () => {
      const type = $('#cnType', el).value, v = $('#cnPath', el).value.trim();
      const config = { roles: $('#cnRoles', el).value.trim() || 'admin' };
      if (type === 'sqlite' || type === 'folder') config.path = v;
      if (type === 'postgres') config.connection_string = v;
      if (type === 'http') { config.url = v; const h = $('#cnHeaders', el).value.trim(); if (h) config.headers = h === '••••••' ? '••••••' : JSON.parse(h); }
      if (type === 'sqlite' || type === 'postgres') config.queries = $('#cnQueries', el).value.split('\n').filter((l) => l.trim()).map((l) => { const [name, description, ...sql] = l.split('|'); return { name: name.trim(), description: (description || '').trim(), sql: sql.join('|').trim() }; });
      if (type === 'postgres' && v === '••••••') config.connection_string = '••••••';
      const body = { name: $('#cnName', el).value.trim(), type, description: $('#cnDesc', el).value, config };
      if (c.id) await api(`/connectors/${c.id}`, { method: 'PUT', body }); else await api('/connectors', { method: 'POST', body });
      close(); loadConnectors(); toast('Saved');
    }));
  });
}
$('#cnAdd').addEventListener('click', () => cnEditor());
$('#cnList').addEventListener('click', safe(async (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act; if (!act) return;
  const id = Number(e.target.closest('.kb').dataset.id);
  const c = cnItems.find((x) => x.id === id);
  if (act === 'edit') cnEditor(c);
  if (act === 'del' && confirm(`Delete connector “${c.name}”?`)) { await api(`/connectors/${id}`, { method: 'DELETE' }); loadConnectors(); }
  if (act === 'test') {
    const query = prompt('Search word to test with:', ''); if (query === null) return;
    const query_name = c.config.queries?.length > 1 ? prompt('Query name:', c.config.queries[0].name) : c.config.queries?.[0]?.name;
    const r = await api(`/connectors/${id}/test`, { method: 'POST', body: { query, query_name } });
    modal(`<h2>${r.count} result(s)</h2><pre style="white-space:pre-wrap;max-height:50vh;overflow:auto">${esc(JSON.stringify(r.rows, null, 2))}</pre><div class="actions"><button class="btn primary" data-close>Close</button></div>`, () => {});
  }
  if (act === 'import') {
    const query_name = c.config.queries?.length > 1 ? prompt('Query name (must not use :q):', c.config.queries[0].name) : c.config.queries?.[0]?.name;
    const r = await api(`/connectors/${id}/import`, { method: 'POST', body: { query_name } });
    toast(`Imported ${r.added} entries into Knowledge`);
  }
}));

// ---------------- navigation ----------------
function go(page) {
  state.page = page;
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.page === page));
  $$('.page').forEach((p) => p.classList.toggle('hidden', p.id !== `page-${page}`));
  history.replaceState(null, '', `#${page}`);
  $('#details').classList.add('hidden');
  ({ overview: loadOverview, chats: loadContacts, playground: loadPlayground, knowledge: loadKnowledge, connectors: loadConnectors, alerts: loadAlerts, settings: loadSettings, data: loadData, logs: loadLogs })[page]?.();
}
$('#nav').addEventListener('click', (e) => { const a = e.target.closest('a[data-page]'); if (a) go(a.dataset.page); });
document.addEventListener('click', (e) => { const a = e.target.closest('[data-goto]'); if (a) { e.preventDefault(); go(a.dataset.goto); } });

// ---------------- overview ----------------
const loadOverview = safe(async () => {
  const s = await api('/status');
  state.status = s;
  renderWa(s.whatsapp);
  const ai = s.ai;
  const prov = state.providers[ai.provider]?.label || ai.provider;
  $('#aiBody').innerHTML = `
    <dl class="kv">
      <dt>Provider</dt><dd>${esc(prov)}</dd>
      <dt>Model</dt><dd>${esc(ai.model)}</dd>
      <dt>API key</dt><dd>${ai.provider === 'mock' ? '<span class="tag warn">demo mode — add an AI key to .env for real answers</span>' : ai.configured ? '<span class="tag ok">configured</span>' : '<span class="tag danger">missing — add it to .env</span>'}</dd>
      <dt>Voice notes</dt><dd>${s.voice.available ? (s.voice.enabled ? '<span class="tag ok">transcribed</span>' : 'off') : '<span class="muted">needs GROQ_API_KEY or OPENAI_API_KEY</span>'}</dd>
      <dt>Cloud API</dt><dd>${s.cloud.enabled ? `<span class="tag ok">on</span> <span class="muted small">webhook: ${esc(location.origin)}/webhook/whatsapp</span>` : '<span class="muted">off (optional)</span>'}</dd>
    </dl>
    <a class="btn ghost small" data-goto="settings">Change AI settings</a>`;
  $('#globalAi').checked = ai.enabled;
  const st = s.stats;
  $('#tiles').innerHTML = [
    ['Contacts', st.contacts], ['Messages today', st.today_in], ['AI replies today', st.today_ai],
    ['Tokens today', st.today_tokens.toLocaleString()], ['Knowledge entries', st.knowledge],
    ['Need your reply', st.needs_human, st.needs_human > 0],
  ].map(([l, v, alert]) => `<div class="tile ${alert ? 'alert' : ''}"><b>${esc(v)}</b><span>${l}</span></div>`).join('');
  const max = Math.max(1, ...st.days.flatMap((d) => [d.incoming, d.ai, d.human]));
  $('#chart').innerHTML = st.days.map((d) => `
    <div class="day" title="${d.date}: ${d.incoming} in, ${d.ai} AI, ${d.human} you">
      <div class="bars">${['incoming', 'ai', 'human'].map((k) => `<div class="bar ${k === 'incoming' ? 'in' : k}" style="height:${(d[k] / max) * 100}%"></div>`).join('')}</div>
      <div class="lbl">${d.date.slice(8)}</div>
    </div>`).join('');
});
$('#globalAi').addEventListener('change', safe(async (e) => {
  await api('/settings', { method: 'PUT', body: { ai_enabled: e.target.checked } });
  toast(e.target.checked ? 'AI auto-reply is ON' : 'AI auto-reply is OFF for all chats');
}));

function renderWa(w) {
  state.wa = w;
  const pill = $('#connPill');
  const labels = { connected: ['● WhatsApp connected', 'ok'], qr: ['● Scan QR to link', 'warn'], connecting: ['● Connecting…', 'warn'], disconnected: ['● Disconnected', 'warn'] };
  const [txt, cls] = w.enabled ? labels[w.state] || [w.state, ''] : ['WhatsApp Web off', ''];
  pill.textContent = txt; pill.className = `pill ${cls}`;
  if (state.page !== 'overview') return;
  const body = $('#waBody');
  if (!w.enabled) { body.innerHTML = '<p class="muted">WhatsApp Web channel is disabled (WHATSAPP_WEB_ENABLED=false). Using Cloud API only.</p>'; return; }
  if (w.state === 'connected') {
    body.innerHTML = `
      <dl class="kv"><dt>Status</dt><dd><span class="tag ok">Connected</span></dd>
      <dt>Number</dt><dd>+${esc(w.me?.phone)}</dd><dt>Name</dt><dd>${esc(w.me?.name || '—')}</dd></dl>
      <div class="row gap"><button class="btn ghost small" id="waRestart">Reconnect</button><button class="btn ghost small" id="waLogout">Unlink WhatsApp</button></div>`;
  } else if (w.state === 'qr' && $('.qr', body)) {
    $('.qr', body).src = w.qr; // just refresh the image, keep the pairing form as typed
  } else if (w.state === 'qr') {
    body.innerHTML = `
      <p>Open WhatsApp on your phone → <b>Settings → Linked devices → Link a device</b>, then scan:</p>
      <img class="qr" src="${w.qr}" alt="WhatsApp QR code" />
      <p class="muted small">QR refreshes automatically. Or link with a code instead:</p>
      <form id="pairForm" class="row gap"><input id="pairPhone" placeholder="Your number with country code, e.g. 919876543210" /><button class="btn ghost small">Get code</button></form>
      <p id="pairCode" class="small"></p>`;
    $('#pairForm').addEventListener('submit', safe(async (e) => {
      e.preventDefault();
      const r = await api('/whatsapp/pair', { method: 'POST', body: { phone: $('#pairPhone').value } });
      $('#pairCode').innerHTML = `On your phone: <b>Linked devices → Link a device → Link with phone number instead</b>, then enter <code style="font-size:18px">${esc(r.code)}</code>`;
    }));
  } else {
    body.innerHTML = `<p><span class="tag warn">${esc(w.state)}</span> ${w.lastError ? `<span class="muted small">${esc(w.lastError)}</span>` : ''}</p><p class="muted">Waiting for WhatsApp… a QR code will appear here.</p><button class="btn ghost small" id="waRestart">Restart connection</button>`;
  }
  $('#waRestart')?.addEventListener('click', safe(async () => { await api('/whatsapp/restart', { method: 'POST' }); toast('Reconnecting…'); }));
  $('#waLogout')?.addEventListener('click', safe(async () => {
    if (!confirm('Unlink this WhatsApp number from the agent? Your stored chats stay.')) return;
    await api('/whatsapp/logout', { method: 'POST' }); toast('Unlinked. Scan a new QR to link again.');
  }));
}

// ---------------- chats ----------------
const loadContacts = safe(async () => {
  const q = new URLSearchParams({ search: state.search, filter: state.filter });
  state.contacts = (await api(`/contacts?${q}`)).filter((c) => c.channel !== 'playground');
  renderContacts();
});
let reloadTimer;
const reloadContactsSoon = () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(() => { if (state.page === 'chats') loadContacts(); updateUnread(); }, 300); };

function renderContacts() {
  const list = $('#contactList');
  if (!state.contacts.length) { list.innerHTML = `<p class="muted pad">${state.search || state.filter ? 'No matches.' : 'No chats yet. When someone messages your WhatsApp, they appear here.'}</p>`; return; }
  list.innerHTML = state.contacts.map((c) => `
    <div class="contact ${c.id === state.current ? 'active' : ''}" data-id="${esc(c.id)}">
      <div class="avatar" style="background:${colorFor(c.id)}">${esc(initials(c))}</div>
      <div class="info">
        <div class="top"><span class="name">${esc(displayName(c))}</span><span class="time">${timeShort(c.last_message_at)}</span></div>
        <div class="last"><span class="t">${esc(c.last_message)}</span>
          ${c.needs_human ? '<span class="tag warn">needs you</span>' : ''}
          ${c.blocked ? '<span class="tag danger">blocked</span>' : isPaused(c) ? '<span class="tag warn">paused</span>' : ''}
          ${c.unread ? `<span class="tag n">${c.unread}</span>` : ''}</div>
      </div>
    </div>`).join('');
}
$('#contactList').addEventListener('click', (e) => { const el = e.target.closest('.contact'); if (el) openChat(el.dataset.id); });
let searchTimer;
$('#contactSearch').addEventListener('input', (e) => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { state.search = e.target.value.trim(); loadContacts(); }, 250); });
$('#contactFilters').addEventListener('click', (e) => {
  const b = e.target.closest('.chip'); if (!b) return;
  $$('.chip', $('#contactFilters')).forEach((x) => x.classList.toggle('active', x === b));
  state.filter = b.dataset.filter; loadContacts();
});

const openChat = safe(async (id) => {
  state.current = id;
  $('#page-chats').classList.add('open');
  const [contact, messages] = await Promise.all([api(`/contacts/${encodeURIComponent(id)}`), api(`/contacts/${encodeURIComponent(id)}/messages?limit=200`)]);
  state.messages = messages;
  const i = state.contacts.findIndex((c) => c.id === id);
  if (i >= 0) state.contacts[i] = { ...state.contacts[i], ...contact, unread: 0 };
  renderContacts();
  renderConversation(contact);
  renderDetails(contact);
  updateUnread();
});

function currentContact() { return state.contacts.find((c) => c.id === state.current); }

function renderConversation(c) {
  const conv = $('#conversation');
  const paused = pausedLabel(c);
  conv.innerHTML = `
    <div class="conv-head">
      <button class="btn ghost small" id="backBtn" title="Back">←</button>
      <div class="avatar" style="background:${colorFor(c.id)}">${esc(initials(c))}</div>
      <div class="title"><b>${esc(displayName(c))}</b><span class="muted small">${esc(c.phone ? '+' + c.phone : c.chat_id)} · ${esc(c.channel === 'wa' ? 'WhatsApp' : c.channel === 'cloud' ? 'Cloud API' : c.channel)}</span></div>
      <label class="row gap small" title="AI auto-reply for this chat"><span>AI</span><span class="switch"><input type="checkbox" id="chatAi" ${isPaused(c) || c.blocked ? '' : 'checked'} ${c.blocked ? 'disabled' : ''}/><span></span></span></label>
      <button class="btn ghost small" id="detailsBtn">Details</button>
    </div>
    ${c.needs_human ? `<div class="banner warn"><span>⚠️ The AI asked for a human to take over this chat.</span><button class="btn small" id="resolveBtn">Mark handled &amp; resume AI</button></div>` : paused ? `<div class="banner warn"><span>⏸ ${esc(paused)}</span><button class="btn small" id="resumeBtn">Resume AI now</button></div>` : ''}
    ${c.blocked ? `<div class="banner danger"><span>⛔ Blocked — messages are saved but never answered.</span></div>` : ''}
    <div class="messages" id="msgs"></div>
    <form class="composer" id="composer">
      <textarea id="composeText" rows="1" placeholder="Reply as yourself (AI pauses for this chat)…"></textarea>
      <button class="btn primary">Send</button>
    </form>`;
  renderMessages($('#msgs'), state.messages, c);
  $('#backBtn').addEventListener('click', () => { $('#page-chats').classList.remove('open'); $('#details').classList.add('hidden'); });
  $('#detailsBtn').addEventListener('click', () => $('#details').classList.toggle('hidden'));
  $('#chatAi').addEventListener('change', safe(async (e) => {
    const body = e.target.checked ? { resume: true } : { ai_paused: 1 };
    applyContact(await api(`/contacts/${encodeURIComponent(c.id)}`, { method: 'PATCH', body }));
  }));
  const resume = safe(async () => applyContact(await api(`/contacts/${encodeURIComponent(c.id)}`, { method: 'PATCH', body: { resume: true } })));
  $('#resolveBtn')?.addEventListener('click', resume);
  $('#resumeBtn')?.addEventListener('click', resume);
  const ta = $('#composeText');
  autoGrow(ta);
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#composer').requestSubmit(); } });
  $('#composer').addEventListener('submit', safe(async (e) => {
    e.preventDefault();
    const text = ta.value.trim(); if (!text) return;
    ta.value = ''; ta.style.height = '';
    await api(`/contacts/${encodeURIComponent(c.id)}/send`, { method: 'POST', body: { text } });
  }));
}

// Show WhatsApp-style *bold*, _italic_, ~strike~ (after escaping, so it stays safe).
const waFormat = (t) => esc(t).replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/(^|\s)_([^_\n]+)_(?=\s|$)/g, '$1<i>$2</i>').replace(/~([^~\n]+)~/g, '<s>$1</s>');

function autoGrow(ta) { ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(140, ta.scrollHeight) + 'px'; }); }

function renderMessages(box, msgs, c) {
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  let lastDay = '';
  box.innerHTML = msgs.map((m) => {
    const day = new Date(m.created_at).toDateString();
    const sep = day !== lastDay ? `<div class="day-sep">${new Date(m.created_at).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}</div>` : '';
    lastDay = day;
    const who = m.direction === 'in' ? (m.sender_name || (c?.is_group ? '' : '')) : m.sender === 'ai' ? '🤖 AI' : m.sender === 'human' ? `👤 You${m.meta?.via === 'phone' ? ' (phone)' : ''}` : '⚙️ Auto';
    const meta = [];
    if (m.meta?.model) meta.push(esc(m.meta.model));
    if (m.meta?.usage?.total) meta.push(`${m.meta.usage.total} tok`);
    if (m.meta?.ms) meta.push(`${(m.meta.ms / 1000).toFixed(1)}s`);
    if (m.meta?.tools?.length) meta.push(`🛠 ${esc(m.meta.tools.join(', '))}`);
    if (m.meta?.skipped) meta.push(`<span class="skip">not answered: ${esc(m.meta.skipped)}</span>`);
    if (m.meta?.error) meta.push(`<span class="skip">${esc(m.meta.error)}</span>`);
    const st = m.direction === 'out' ? (m.status === 'failed' ? '✗ failed' : m.status === 'sending' ? '…' : '✓') : '';
    return `${sep}<div class="msg ${m.direction} ${m.sender} ${m.status === 'failed' ? 'failed' : ''}" data-id="${m.id}">`
      + `${who ? `<div class="who">${esc(who)}</div>` : ''}<div class="txt">${waFormat(m.text)}</div>`
      + `<div class="foot">${meta.join(' · ')}<span>${new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ${st}</span></div></div>`;
  }).join('') || '<div class="empty-state">No messages</div>';
  if (atBottom || !box.dataset.init) box.scrollTop = box.scrollHeight;
  box.dataset.init = '1';
}

function renderDetails(c) {
  const d = $('#details');
  d.innerHTML = `
    <div class="row gap"><h2 style="margin:0;flex:1">Contact</h2><button class="btn ghost small" id="closeDetails">✕</button></div>
    <label class="f">Name<input id="dName" value="${esc(c.name)}" /></label>
    <label class="f">Phone / ID<input value="${esc(c.phone ? '+' + c.phone : c.chat_id)}" readonly /></label>
    <label class="f">Memory (what the AI knows about them)<textarea id="dNotes" rows="5" placeholder="e.g. - Prefers Tamil&#10;- Ordered 2 kg rice last week">${esc(c.notes)}</textarea></label>
    <label class="f">Extra instructions for this contact only<textarea id="dPrompt" rows="3" placeholder="e.g. This is a VIP customer, offer 10% discount.">${esc(c.custom_prompt)}</textarea></label>
    <label class="f">Role (admin / staff / guest, defined in Settings, Roles)<input id="dRole" value="${esc(c.role || '')}" placeholder="guest" /></label>
    <label class="f">Tags<input id="dTags" value="${esc(c.tags)}" placeholder="vip, lead, family…" /></label>
    <button class="btn primary small" id="dSave">Save contact</button>
    <div class="toggle"><span>Block (never reply)</span><label class="switch"><input type="checkbox" id="dBlocked" ${c.blocked ? 'checked' : ''}/><span></span></label></div>
    <div class="toggle"><span>On allow list</span><label class="switch"><input type="checkbox" id="dAllowed" ${c.allowed ? 'checked' : ''}/><span></span></label></div>
    <p class="muted small">Allow list only matters when Settings → “Who gets AI replies” is set to “Only allow-listed contacts”.</p>
    <div class="actions">
      <button class="btn ghost small" id="dReset">Reset AI context (forget this conversation)</button>
      <a class="btn ghost small" href="/api/contacts/${encodeURIComponent(c.id)}/export?format=txt">Export chat (.txt)</a>
      <a class="btn ghost small" href="/api/contacts/${encodeURIComponent(c.id)}/export">Export chat (.json)</a>
      <button class="btn ghost small" id="dClear">Delete all messages</button>
      <button class="btn danger small" id="dDelete">Delete contact &amp; data</button>
    </div>
    <p class="muted small">Added ${new Date(c.created_at).toLocaleString()}${c.context_reset_at ? ` · context reset ${new Date(c.context_reset_at).toLocaleString()}` : ''}</p>`;
  const id = encodeURIComponent(c.id);
  const patch = safe(async (body, msg) => { applyContact(await api(`/contacts/${id}`, { method: 'PATCH', body })); if (msg) toast(msg); });
  $('#closeDetails').addEventListener('click', () => d.classList.add('hidden'));
  $('#dSave').addEventListener('click', () => patch({ role: $('#dRole').value.trim(), name: $('#dName').value.trim(), notes: $('#dNotes').value, custom_prompt: $('#dPrompt').value, tags: $('#dTags').value }, 'Saved'));
  $('#dBlocked').addEventListener('change', (e) => patch({ blocked: e.target.checked ? 1 : 0 }));
  $('#dAllowed').addEventListener('change', (e) => patch({ allowed: e.target.checked ? 1 : 0 }));
  $('#dReset').addEventListener('click', safe(async () => { await api(`/contacts/${id}/reset-context`, { method: 'POST' }); toast('AI will start a fresh conversation (messages kept).'); }));
  $('#dClear').addEventListener('click', safe(async () => {
    if (!confirm('Delete all messages with this contact? This cannot be undone.')) return;
    await api(`/contacts/${id}/messages`, { method: 'DELETE' }); state.messages = []; renderMessages($('#msgs'), [], c); toast('Messages deleted');
  }));
  $('#dDelete').addEventListener('click', safe(async () => {
    if (!confirm('Delete this contact, its memory and all its messages?')) return;
    await api(`/contacts/${id}`, { method: 'DELETE' });
    state.current = null; $('#conversation').innerHTML = '<div class="empty-state">Select a chat</div>'; d.classList.add('hidden'); loadContacts();
  }));
}

function applyContact(c) {
  const i = state.contacts.findIndex((x) => x.id === c.id);
  if (i >= 0) state.contacts[i] = { ...state.contacts[i], ...c };
  renderContacts();
  if (c.id === state.current && state.page === 'chats') {
    const detailsOpen = !$('#details').classList.contains('hidden');
    const draft = $('#composeText')?.value || '';
    renderConversation(c);
    $('#composeText').value = draft;
    if (document.activeElement?.closest?.('#details') == null) renderDetails(c);
    $('#details').classList.toggle('hidden', !detailsOpen);
  }
}

$('#newMsgBtn').addEventListener('click', () => modal(`
  <h2>Message a number</h2>
  <p class="muted small">Starts a chat from your linked WhatsApp. Include the country code (e.g. 91 for India).</p>
  <input id="nmPhone" placeholder="919876543210" inputmode="tel" />
  <input id="nmName" placeholder="Name (optional)" />
  <textarea id="nmText" rows="4" placeholder="Message"></textarea>
  <label class="check small"><input type="checkbox" id="nmPause" /> Pause AI for this chat for a while (I'll handle replies)</label>
  <div class="actions"><button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="nmSend">Send</button></div>`,
(el, close) => {
  $('#nmSend', el).addEventListener('click', safe(async () => {
    const r = await api('/send', { method: 'POST', body: { phone: $('#nmPhone', el).value, name: $('#nmName', el).value, text: $('#nmText', el).value, pauseAi: $('#nmPause', el).checked } });
    close(); toast('Sent ✓'); await loadContacts(); openChat(r.contactId);
  }));
}));

async function updateUnread() {
  try {
    const all = await api('/contacts?filter=unread');
    const n = all.filter((c) => c.channel !== 'playground').length;
    $('#unreadBadge').textContent = n; $('#unreadBadge').classList.toggle('hidden', !n);
  } catch { /* ignore */ }
}

// ---------------- playground ----------------
const PG = 'playground:me';
let pgMessages = [];
const loadPlayground = safe(async () => {
  const r = await api('/playground');
  pgMessages = r.messages;
  renderMessages($('#pgMessages'), pgMessages, r.contact);
  if (!pgMessages.length) $('#pgMessages').innerHTML = '<div class="empty-state">Say hi 👋 — this is exactly what your WhatsApp contacts will experience.</div>';
  const c = r.contact;
  $('#pgStatus').textContent = c && isPaused(c) ? `⏸ ${pausedLabel(c)} — open Chats → Details or clear the test chat to resume.` : '';
});
autoGrow($('#pgInput'));
$('#pgInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#pgForm').requestSubmit(); } });
$('#pgForm').addEventListener('submit', safe(async (e) => {
  e.preventDefault();
  const text = $('#pgInput').value.trim(); if (!text) return;
  $('#pgInput').value = ''; $('#pgInput').style.height = '';
  $('#pgStatus').textContent = 'AI is typing…';
  await api('/playground/send', { method: 'POST', body: { text } });
}));
$('#pgClear').addEventListener('click', safe(async () => { await api('/playground', { method: 'DELETE' }); pgMessages = []; loadPlayground(); }));

// ---------------- knowledge ----------------
let kbItems = [];
const loadKnowledge = safe(async () => {
  kbItems = await api('/knowledge');
  $('#kbList').innerHTML = kbItems.length ? kbItems.map((k) => `
    <div class="kb ${k.enabled ? '' : 'off'}" data-id="${k.id}">
      <div class="head"><b>${esc(k.title)}</b> ${k.scope ? `<span class="muted">· private to ${esc(k.scope)}</span>` : '<span class="muted">· global</span>'}
        <div class="row gap">
          <label class="switch" title="Use this entry"><input type="checkbox" data-act="toggle" ${k.enabled ? 'checked' : ''}/><span></span></label>
          <button class="btn ghost small" data-act="edit">Edit</button>
          <button class="btn ghost small" data-act="del">Delete</button>
        </div></div>
      <div class="content">${esc(k.content)}</div>
    </div>`).join('') : `<div class="card muted">No knowledge yet. Add your business details — e.g. <b>“Shop timings: 9am–9pm, Sunday closed”</b>, price list, delivery areas, FAQs.</div>`;
});
function kbEditor(k = { title: '', content: '' }) {
  modal(`
    <h2>${k.id ? 'Edit' : 'Add'} knowledge</h2>
    <input id="kbTitle" placeholder="Title, e.g. Price list" value="${esc(k.title)}" />
    <input id="kbScope" placeholder="Number (digits, e.g. 919876543210) for a private entry. Leave blank = global, shared by all" value="${esc(k.scope || '')}" />
    <textarea id="kbContent" rows="12" placeholder="Write the facts the AI should know…">${esc(k.content)}</textarea>
    <div class="actions"><button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="kbSave">Save</button></div>`,
  (el, close) => {
    $('#kbSave', el).addEventListener('click', safe(async () => {
      const body = { title: $('#kbTitle', el).value, content: $('#kbContent', el).value, scope: $('#kbScope', el).value.trim() };
      if (k.id) await api(`/knowledge/${k.id}`, { method: 'PUT', body }); else await api('/knowledge', { method: 'POST', body });
      close(); loadKnowledge(); toast('Saved');
    }));
  });
}
$('#kbAdd').addEventListener('click', () => kbEditor());
$('#kbList').addEventListener('click', safe(async (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act; if (!act) return;
  const id = Number(e.target.closest('.kb').dataset.id);
  const k = kbItems.find((x) => x.id === id);
  if (act === 'edit') kbEditor(k);
  if (act === 'del' && confirm(`Delete “${k.title}”?`)) { await api(`/knowledge/${id}`, { method: 'DELETE' }); loadKnowledge(); }
}));
$('#kbList').addEventListener('change', safe(async (e) => {
  if (e.target.dataset.act !== 'toggle') return;
  const id = Number(e.target.closest('.kb').dataset.id);
  await api(`/knowledge/${id}`, { method: 'PUT', body: { enabled: e.target.checked } }); loadKnowledge();
}));
$('#kbFile').addEventListener('change', safe(async (e) => {
  let total = 0;
  for (const f of e.target.files) {
    const r = await api('/knowledge/import', { method: 'POST', body: { name: f.name.replace(/\.\w+$/, ''), text: await f.text() } });
    total += r.added;
  }
  e.target.value = ''; toast(`Imported ${total} entries`); loadKnowledge();
}));

// ---------------- alerts ----------------
let atItems = [];
const loadAlerts = safe(async () => {
  const [{ templates }, { alerts }] = await Promise.all([api('/alerts/templates'), api('/alerts/history?limit=50')]);
  atItems = templates;
  loadKeys();
  $('#atList').innerHTML = templates.length ? templates.map((t) => `
    <div class="kb" data-name="${esc(t.name)}">
      <div class="head"><b>${esc(t.name)}</b> <span class="muted small">${t.placeholders.length ? 'placeholders: ' + t.placeholders.map((p) => `{${esc(p)}}`).join(' ') : 'no placeholders'}</span>
        <div class="row gap">
          <button class="btn ghost small" data-act="preview">Preview</button>
          <button class="btn ghost small" data-act="edit">Edit</button>
          <button class="btn ghost small" data-act="del">Delete</button>
        </div></div>
      <div class="content">${esc(t.text)}</div>
    </div>`).join('') : `<div class="card muted">No templates yet. Add one per alert type, e.g. <b>camera_person</b>: “Camera {camera}: person detected at {time} — {reason}”.</div>`;
  $('#ahList').innerHTML = alerts.length ? alerts.map((a) => `
    <div class="kb ${a.status === 'failed' ? 'off' : ''}">
      <div class="head"><b>${esc(a.project || '—')} · ${esc(a.type || '—')}</b> <span class="muted small">${new Date(a.ts).toLocaleString()} · ${esc(a.status)}${a.media.length ? ' · ' + a.media.map((m) => m.kind).join('+') : ''}${a.note ? ' · ' + esc(a.note) : ''}</span></div>
      <div class="content">${esc(a.text)}<br><span class="muted small">to: ${esc(a.targets.join(', ') || '—')}</span></div>
    </div>`).join('') : '<div class="card muted">No alerts sent yet.</div>';
});
function atEditor(t = { name: '', text: '' }) {
  modal(`
    <h2>${t.name ? 'Edit' : 'Add'} alert template</h2>
    <input id="atName" placeholder="Template name = alert type, e.g. camera_person (lowercase)" value="${esc(t.name)}" ${t.name ? 'disabled' : ''} />
    <textarea id="atText" rows="6" placeholder="Camera {camera}: person detected at {time} — {reason}">{esc(t.text)}</textarea>
    <p class="muted small">Placeholders in {curly} brackets are filled from the project's values. {time} and {date} (IST) are always available.</p>
    <div class="actions"><button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="atSave">Save</button></div>`,
  (el, close) => {
    $('#atSave', el).addEventListener('click', safe(async () => {
      const name = t.name || $('#atName', el).value.trim();
      await api(`/alerts/templates/${encodeURIComponent(name)}`, { method: 'PUT', body: { text: $('#atText', el).value } });
      close(); loadAlerts(); toast('Saved');
    }));
  });
}
$('#atAdd').addEventListener('click', () => atEditor());
$('#atList').addEventListener('click', safe(async (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act; if (!act) return;
  const name = e.target.closest('.kb').dataset.name;
  const t = atItems.find((x) => x.name === name);
  if (act === 'edit') atEditor(t);
  if (act === 'del' && confirm(`Delete template “${name}”?`)) { await api(`/alerts/templates/${encodeURIComponent(name)}`, { method: 'DELETE' }); loadAlerts(); }
  if (act === 'preview') {
    const values = {};
    for (const p of t.placeholders.filter((x) => !['time', 'date'].includes(x))) values[p] = `<${p}>`;
    const r = await api('/alerts/preview', { method: 'POST', body: { template: name, values } });
    modal(`<h2>Preview: ${esc(name)}</h2><div class="content" style="white-space:pre-wrap">${esc(r.rendered)}</div><div class="actions"><button class="btn primary" data-close>Close</button></div>`);
  }
}));

// ---------------- integration keys ----------------
let akItems = [];
const loadKeys = safe(async () => {
  const { keys, scopes } = await api('/api-keys');
  akItems = keys; window._akScopes = scopes;
  $('#akList').innerHTML = keys.length ? keys.map((k) => `
    <div class="kb ${k.enabled ? '' : 'off'}" data-id="${k.id}">
      <div class="head"><b>${esc(k.name)}</b> <span class="muted small">${esc(k.prefix)}… · ${esc(k.scopes)} · ${k.rate_per_min}/min</span>
        <div class="row gap">
          <label class="switch" title="Enabled"><input type="checkbox" data-act="toggle" ${k.enabled ? 'checked' : ''}/><span></span></label>
          <button class="btn ghost small" data-act="del">Delete</button>
        </div></div>
      <div class="content muted small">created ${new Date(k.created_at).toLocaleDateString()}${k.last_used_at ? ' · last used ' + new Date(k.last_used_at).toLocaleString() : ' · never used'}</div>
    </div>`).join('') : '<div class="card muted">No keys yet. Create one per project, e.g. “home_cam” with only the “alert” scope.</div>';
});
$('#akAdd').addEventListener('click', () => {
  const scopes = window._akScopes || ['alert', 'ask', 'send', 'status'];
  modal(`
    <h2>New integration key</h2>
    <input id="akName" placeholder="project name, e.g. home_cam (lowercase)" />
    <div class="row gap" style="flex-wrap:wrap;margin:8px 0">${scopes.map((s) => `<label class="row gap small"><input type="checkbox" class="akScope" value="${s}" ${s === 'alert' ? 'checked' : ''}/> ${s}</label>`).join('')}</div>
    <input id="akRate" type="number" value="30" min="1" max="600" placeholder="requests per minute" />
    <div class="actions"><button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="akSave">Create</button></div>`,
  (el, close) => {
    $('#akSave', el).addEventListener('click', safe(async () => {
      const body = { name: $('#akName', el).value.trim(), scopes: $$('.akScope', el).filter((c) => c.checked).map((c) => c.value), rate_per_min: Number($('#akRate', el).value) || 30 };
      const r = await api('/api-keys', { method: 'POST', body });
      close();
      modal(`<h2>Key created — copy it now</h2><p class="muted">It is shown only once. Put it in the project's config, never in code you share.</p><input readonly value="${esc(r.key)}" onclick="this.select()" style="font-family:monospace"/><div class="actions"><button class="btn primary" data-close>Done</button></div>`);
      loadKeys();
    }));
  });
});
$('#akList').addEventListener('click', safe(async (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act; if (act !== 'del') return;
  const id = e.target.closest('.kb').dataset.id;
  const k = akItems.find((x) => x.id === Number(id));
  if (confirm(`Delete key “${k.name}”? Projects using it stop working.`)) { await api(`/api-keys/${id}`, { method: 'DELETE' }); loadKeys(); }
}));
$('#akList').addEventListener('change', safe(async (e) => {
  if (e.target.dataset.act !== 'toggle') return;
  const id = e.target.closest('.kb').dataset.id;
  await api(`/api-keys/${id}`, { method: 'PUT', body: { enabled: e.target.checked } }); loadKeys();
}));

// ---------------- settings ----------------
const SETTINGS_SCHEMA = [
  { title: '🧠 AI model', fields: [
    ['provider', 'provider', 'Provider', 'Which AI answers. API keys go in the .env file.'],
    ['model', 'model', 'Model', 'Click “Load list” to see the models your key can use.'],
    ['temperature', 'number', 'Creativity (temperature)', '0 = precise, 1 = creative.', { step: 0.1, min: 0, max: 2 }],
    ['max_tokens', 'number', 'Max reply length (tokens)', 'About 4 characters per token.', { min: 50, max: 8000 }],
    ['history_limit', 'number', 'Messages of history', 'How many recent messages the AI reads each time.', { min: 2, max: 100 }],
  ] },
  { title: '🎭 Personality', fields: [
    ['bot_name', 'text', 'Bot name', 'How the AI introduces itself.'],
    ['system_prompt', 'textarea', 'Instructions (system prompt)', 'Who the AI is, what it does, its tone, what it must never do. This is the most important setting.'],
  ] },
  { title: '👥 Who gets AI replies', fields: [
    ['ai_enabled', 'bool', 'AI auto-reply', 'Master switch. Off = messages are only saved.'],
    ['access_mode', 'select', 'Reply mode', 'Everyone = any number (guest role only). Allow-list = only numbers you switch on in Chats, Details (each with a role). Only me = just your own chat. The allow-list is kept when you switch.', { options: [['everyone', '1. Everyone (guest rules)'], ['allowlist', '2. Only allow-listed numbers'], ['self', '3. Only me (off for others)']] }],
    ['self_chat_enabled', 'bool', 'Chat in “Message yourself”', 'Talk to your own AI in your self-chat — great when you have one phone.'],
    ['ignored_numbers', 'text', 'Ignored numbers', 'These numbers are completely ignored: no chat row, no message logging, no AI reply, no pause when you message them. Space or comma separated. The Instinct system number 16508702892 is ignored by default; remove it only if you know why.'],
    ['reply_in_groups', 'bool', 'Reply in groups', 'Only when @mentioned or the trigger word is used.'],
    ['group_trigger', 'text', 'Group trigger word', 'e.g. “bot” or “@ai”. Empty = only when @mentioned.'],
    ['build_mode_enabled', 'bool', 'Build mode (admin chat)', 'Owner can ask the bot to write small pages/scripts. Saved for review only, never run or deployed.'],
    ['max_concurrent_llm', 'number', 'Max simultaneous AI calls (all chats)', 'Fair queue: every chat gets its turn, replies stay in their own chat.', { min: 1, max: 10 }],
    ['alert_routes', 'text', 'Alert routing (JSON)', 'Per project and alert type: {"project":{"type":{"to":["self","91XXXXXXXXXX"],"dedupe_seconds":600},"*":{"to":[...]}}}. Only self or allow-listed numbers receive alerts. dedupe_seconds overrides the global window for that type.'],
    ['alert_dedupe_seconds', 'number', 'Alert dedupe window (seconds)', 'The same camera (or the same project + type + message) inside this window is logged but not re-sent. 0 = send every time.', { min: 0, max: 86400 }],
    ['max_replies_per_day', 'number', 'Max AI replies per contact per day', '0 = unlimited. Protects your API bill.', { min: 0 }],
  ] },
  { title: '💬 Behaviour', fields: [
    ['aggregation_seconds', 'number', 'Wait before replying (seconds)', 'Collects several quick messages and answers them together.', { min: 0, max: 60 }],
    ['typing_indicator', 'bool', 'Show “typing…”', ''],
    ['voice_reply_mode', 'text', 'Voice replies', 'off | to_voice (reply to voice notes with a voice note) | always. Free voice, English accent reads Tanglish.'],
    ['alert_templates', 'text', 'Alert templates (JSON)', 'Used by POST /api/alerts. {"name":"text with {placeholders}"}'],
    ['roles', 'text', 'Roles (JSON)', 'Features per role. Features: web_search, reminders, notes, memory, lookup_data, handoff, morning. "*" = everything. Self chat is always admin.'],
    ['default_role', 'text', 'Default role for other numbers', 'Used when a contact has no role set.'],
    ['guest_hourly_limit', 'number', 'Max AI replies per hour per guest number', 'Protects the free AI limit. 0 = unlimited.', { min: 0 }],
    ['guest_prompt', 'textarea', 'Guest persona', 'Used for every non-admin number. Knows nothing about you.'],
    ['reactions_enabled', 'bool', 'Emoji reactions', 'React to some messages with an emoji (thanks, good news, jokes, simple OK).'],
    ['human_style_bubbles', 'bool', 'Human-style short bubbles', 'Send replies as 1-3 short messages with a typing delay; links and codes in their own bubble.'],
    ['read_receipts', 'bool', 'Send blue ticks', 'Mark messages as read when the AI handles them.'],
    ['human_takeover_minutes', 'number', 'Pause AI after you reply (minutes)', 'When you reply yourself, the AI stays quiet in that chat for this long. 0 = never pause.', { min: 0 }],
    ['reset_command', 'text', 'Reset command', 'A user can send this to start a fresh conversation. Empty = off.'],
    ['welcome_message', 'textarea', 'Welcome message', 'Sent once to brand-new contacts before the AI reply. Empty = off.'],
    ['error_message', 'textarea', 'Error message', 'Sent if the AI fails. Empty = send nothing.'],
    ['limit_message', 'textarea', 'Daily limit message', 'Sent once when a contact hits the daily limit.'],
  ] },
  { title: '🛠 Skills', fields: [
    ['tools_enabled', 'bool', 'Allow tools', 'Turn off if your model does not support tool calling (some small local models).'],
    ['web_search_enabled', 'bool', 'Live web search', 'Lets the AI search the web (free, no key) for current facts and name its source.'],
    ['memory_enabled', 'bool', 'Long-term memory', 'AI saves important facts about each contact (editable in Chats → Details).'],
    ['handoff_enabled', 'bool', 'Hand over to human', 'AI can pause itself and flag the chat when a person is needed.'],
    ['knowledge_enabled', 'bool', 'Use knowledge base', ''],
    ['knowledge_top_k', 'number', 'Knowledge entries per question', '', { min: 1, max: 20 }],
    ['vision_enabled', 'bool', 'Understand photos', 'Describes images people send (free NVIDIA vision model, needs NVIDIA_API_KEY).'],
    ['voice_enabled', 'bool', 'Understand voice notes', 'Needs GROQ_API_KEY (free) or OPENAI_API_KEY.'],
  ] },
];

const loadSettings = safe(async () => {
  const r = await api('/settings');
  state.settings = r.settings; state.providers = r.providers;
  const s = r.settings;
  const ctl = ([k, type, , , o = {}]) => {
    const v = s[k];
    switch (type) {
      case 'bool': return `<label class="switch"><input type="checkbox" name="${k}" ${v ? 'checked' : ''}/><span></span></label>`;
      case 'textarea': return `<textarea name="${k}" rows="${k === 'system_prompt' ? 12 : 2}">${esc(v)}</textarea>`;
      case 'number': return `<input type="number" name="${k}" value="${esc(v)}" ${o.step ? `step="${o.step}"` : ''} ${o.min !== undefined ? `min="${o.min}"` : ''} ${o.max !== undefined ? `max="${o.max}"` : ''} style="max-width:160px" />`;
      case 'select': return `<select name="${k}">${o.options.map(([val, l]) => `<option value="${val}" ${v === val ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
      case 'provider': return `<select name="provider">${Object.entries(r.providers).map(([val, p]) => `<option value="${val}" ${v === val ? 'selected' : ''}>${esc(p.label)}${p.configured ? '' : ' — key missing'}</option>`).join('')}</select>`;
      case 'model': return `<input name="model" list="modelList" value="${esc(v)}" /><datalist id="modelList"></datalist><button type="button" class="btn ghost small" id="loadModels">Load list</button>`;
      default: return `<input name="${k}" value="${esc(v)}" />`;
    }
  };
  $('#settingsForm').innerHTML = SETTINGS_SCHEMA.map((g) => `
    <div class="settings-group"><h2>${g.title}</h2>
      ${g.fields.map((f) => `<div class="field"><div class="lbl"><b>${f[2]}</b><span>${f[3]}</span></div><div class="ctl">${ctl(f)}</div></div>`).join('')}
    </div>`).join('');
  $('[name=provider]').addEventListener('change', (e) => { $('[name=model]').value = r.providers[e.target.value]?.defaultModel || ''; $('#modelList').innerHTML = ''; });
  $('#loadModels').addEventListener('click', safe(async () => {
    const models = await api(`/models?provider=${$('[name=provider]').value}`);
    $('#modelList').innerHTML = models.map((m) => `<option value="${esc(m)}">`).join('');
    toast(`${models.length} models available — click the Model box to pick`);
  }));
});
$('#settingsSave').addEventListener('click', safe(async () => {
  const body = {};
  for (const g of SETTINGS_SCHEMA) for (const [k, type] of g.fields) {
    const el = $(`[name="${k}"]`, $('#settingsForm')); if (!el) continue;
    body[k] = type === 'bool' ? el.checked : el.value;
  }
  state.settings = await api('/settings', { method: 'PUT', body });
  toast('Settings saved ✓');
}));
$('#settingsReset').addEventListener('click', safe(async () => {
  if (!confirm('Reset all settings (including the system prompt) to defaults?')) return;
  await api('/settings/reset', { method: 'POST' }); loadSettings(); toast('Settings reset');
}));

// ---------------- data ----------------
const loadData = safe(async () => {
  const r = await api('/settings');
  $('#retention').value = r.settings.retention_days;
});
$('#retentionSave').addEventListener('click', safe(async () => { await api('/settings', { method: 'PUT', body: { retention_days: $('#retention').value } }); toast('Saved'); }));
$('#searchForm').addEventListener('submit', safe(async (e) => {
  e.preventDefault();
  const q = $('#searchQ').value.trim(); if (!q) return;
  const rows = await api(`/search?q=${encodeURIComponent(q)}`);
  $('#searchResults').innerHTML = rows.length ? rows.map((m) => `
    <div class="r" data-id="${esc(m.contact_id)}"><b>${esc(m.contact_name || (m.contact_phone ? '+' + m.contact_phone : m.contact_id))}</b>
    <span class="muted small"> · ${new Date(m.created_at).toLocaleString()} · ${esc(m.sender)}</span><div>${esc(m.text.slice(0, 240))}</div></div>`).join('') : '<p class="muted">No results.</p>';
}));
$('#searchResults').addEventListener('click', async (e) => {
  const r = e.target.closest('.r'); if (!r) return;
  go('chats'); await loadContacts(); openChat(r.dataset.id);
});
$('#wipeBtn').addEventListener('click', safe(async () => {
  await api('/wipe', { method: 'POST', body: { confirm: $('#wipeConfirm').value, knowledge: $('#wipeKb').checked, settings: $('#wipeSettings').checked } });
  $('#wipeConfirm').value = ''; toast('All data deleted'); state.current = null;
}));

// ---------------- logs ----------------
const loadLogs = safe(async () => {
  const rows = await api('/logs');
  $('#logs').innerHTML = rows.map((l) => `<div class="l ${l.level}">${new Date(l.created_at).toLocaleString()} · ${esc(l.level.toUpperCase())} · ${esc(l.text)}</div>`).join('') || '<p class="muted">Nothing yet.</p>';
});
$('#logsRefresh').addEventListener('click', loadLogs);

// ---------------- live updates ----------------
let es;
function connectEvents() {
  es?.close();
  es = new EventSource('/api/events');
  es.addEventListener('whatsapp', (e) => {
    const w = JSON.parse(e.data);
    const changed = state.wa?.state !== w.state || state.wa?.qr !== w.qr;
    renderWa(w);
    if (changed && w.state === 'connected' && state.page === 'overview') loadOverview();
  });
  es.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.contact_id === PG) {
      const i = pgMessages.findIndex((x) => x.id === m.id);
      if (i >= 0) pgMessages[i] = { ...pgMessages[i], ...m }; else pgMessages.push(m);
      if (state.page === 'playground') {
        renderMessages($('#pgMessages'), pgMessages, null);
        if (m.direction === 'out') $('#pgStatus').textContent = '';
      }
      return;
    }
    if (m.contact_id === state.current && state.page === 'chats') {
      const i = state.messages.findIndex((x) => x.id === m.id);
      if (i >= 0) state.messages[i] = { ...state.messages[i], ...m }; else state.messages.push(m);
      renderMessages($('#msgs'), state.messages, currentContact());
      if (m.direction === 'in') api(`/contacts/${encodeURIComponent(m.contact_id)}`, { method: 'PATCH', body: { unread: 0 } }).catch(() => {});
    } else if (m.direction === 'in' && document.hidden === false && state.page !== 'chats') {
      toast(`💬 New message: ${m.text.slice(0, 80)}`);
    }
    reloadContactsSoon();
  });
  es.addEventListener('contact', (e) => {
    const c = JSON.parse(e.data);
    if (c.id === PG) { if (state.page === 'playground') loadPlayground(); return; }
    if (c.id === state.current && state.page === 'chats') {
      const prev = currentContact();
      const important = !prev || prev.ai_paused !== c.ai_paused || prev.paused_until !== c.paused_until || prev.needs_human !== c.needs_human || prev.blocked !== c.blocked || prev.notes !== c.notes;
      if (important) applyContact({ ...c, unread: 0 });
    }
    reloadContactsSoon();
  });
  es.addEventListener('alert', (e) => {
    const a = JSON.parse(e.data);
    if (a.type === 'handoff') toast(`🙋 ${a.contact.name || a.contact.phone || 'A contact'} needs you: ${a.reason}`, 'warn');
    if (a.type === 'error') { toast(a.text, 'error'); if (state.page === 'playground') $('#pgStatus').textContent = ''; }
  });
  es.addEventListener('contact_deleted', reloadContactsSoon);
  es.addEventListener('wiped', () => { state.current = null; $('#conversation').innerHTML = '<div class="empty-state">Select a chat</div>'; reloadContactsSoon(); });
  es.onerror = () => { /* EventSource reconnects by itself */ };
}

// ---------------- boot ----------------
async function boot() {
  const me = await fetch('/api/me').then((r) => r.json());
  if (!me.loggedIn) return showLogin();
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  try { const r = await api('/settings'); state.settings = r.settings; state.providers = r.providers; } catch { /* shown on page */ }
  connectEvents();
  updateUnread();
  const page = location.hash.slice(1);
  go($(`#nav a[data-page="${page}"]`) ? page : 'overview');
}
boot();
