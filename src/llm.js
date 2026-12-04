import { PROVIDERS } from './settings.js';

const TIMEOUT_MS = 90_000;

async function http(url, { method = 'POST', headers = {}, body } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      headers: body instanceof FormData ? headers : { 'content-type': 'application/json', ...headers },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = null; }
    if (!res.ok) {
      const msg = json?.error?.message || json?.message || text.slice(0, 300);
      throw new Error(`${res.status} ${msg}`);
    }
    return json ?? text;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Run one AI turn, including tool calls.
 * @param {object} o
 * @param {string} o.provider   key of PROVIDERS
 * @param {string} o.model
 * @param {string} o.system
 * @param {{role:'user'|'assistant', content:string}[]} o.messages
 * @param {{name:string, description:string, parameters:object, run:(args:object)=>Promise<string>|string}[]} o.tools
 * @returns {Promise<{text:string, usage:{input:number,output:number,total:number}, toolsUsed:string[]}>}
 */
export async function runChat(o) {
  const p = PROVIDERS[o.provider];
  if (!p) throw new Error(`Unknown provider ${o.provider}`);
  const messages = normalizeTurns(o.messages);
  if (p.type === 'mock') return mockChat({ ...o, messages });
  if (p.type === 'anthropic') return anthropicChat(p, { ...o, messages });
  return openaiChat(p, { ...o, messages });
}

/** Merge consecutive same-role turns and make sure the conversation starts with the user. */
function normalizeTurns(list) {
  const out = [];
  for (const m of list) {
    if (!m.content) continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += '\n' + m.content;
    else out.push({ role: m.role, content: m.content });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

async function callTool(tools, name, args, used) {
  const tool = tools.find((t) => t.name === name);
  used.push(name);
  if (!tool) return `Unknown tool ${name}`;
  try { return String(await tool.run(args || {})); } catch (e) { return `Tool error: ${e.message}`; }
}

// ---------------- OpenAI-compatible (OpenAI, Groq, Gemini, OpenRouter, Ollama, custom) ----------------
async function openaiChat(p, { model, system, messages, tools = [], temperature, maxTokens }) {
  const msgs = [{ role: 'system', content: system }, ...messages];
  const usage = { input: 0, output: 0, total: 0 };
  const used = [];
  const toolDefs = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  for (let step = 0; step < 5; step++) {
    if (step === 3 && toolDefs.length) msgs.push({ role: 'user', content: '(System note: you have enough results. Reply to the user now in plain text. Do not call any more tools.)' });
    const body = { model, messages: msgs, temperature, max_tokens: maxTokens };
    if (toolDefs.length && step < 4) body.tools = toolDefs;
    let res;
    try { res = await openaiRequest(p, body); } catch (e) {
      if (/Tool choice is none/i.test(e.message) && step > 0) { msgs.push({ role: 'user', content: '(System note: answer in plain text only, no tool calls.)' }); body.tools = toolDefs; body.tool_choice = 'none'; res = await openaiRequest(p, { ...body, tools: undefined, tool_choice: undefined }).catch(() => { throw e; }); } else throw e;
    }
    usage.input += res.usage?.prompt_tokens || 0;
    usage.output += res.usage?.completion_tokens || 0;
    const msg = res.choices?.[0]?.message;
    if (!msg) throw new Error('Empty response from model');
    if (msg.tool_calls?.length) {
      msgs.push({ role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls });
      for (const tc of msg.tool_calls) {
        let args = {};
        try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* bad json */ }
        msgs.push({ role: 'tool', tool_call_id: tc.id, content: await callTool(tools, tc.function.name, args, used) });
      }
      continue;
    }
    usage.total = usage.input + usage.output;
    return { text: (msg.content || '').trim(), usage, toolsUsed: used };
  }
  throw new Error('Too many tool steps');
}

// Newer OpenAI reasoning models reject `max_tokens` / custom `temperature`; adapt and retry once each.
async function openaiRequest(p, body) {
  const url = `${p.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const headers = { authorization: `Bearer ${p.key()}`, ...(p === PROVIDERS.openrouter ? { 'x-title': 'WhatsApp AI Agent' } : {}) };
  const tried = new Set([body.model]);
  let waited = 0;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return await http(url, { headers, body });
    } catch (e) {
      const m = e.message;
      if (/max_tokens/.test(m) && 'max_tokens' in body) { body.max_completion_tokens = body.max_tokens; delete body.max_tokens; continue; }
      if (/temperature/.test(m) && 'temperature' in body) { delete body.temperature; continue; }
      if (/^429/.test(m)) {
        // Free tiers have per-minute token limits: switch to a fallback model first, otherwise wait a little and retry.
        const next = (p.fallbackModels || []).find((x) => !tried.has(x));
        if (next) { tried.add(next); body.model = next; continue; }
        const mm = m.match(/try again in ([\d.]+)(ms|s)/); const secs = mm ? (mm[2] === 'ms' ? Number(mm[1]) / 1000 : Number(mm[1])) : NaN;
        if (secs && secs <= 40 && waited < 60) { waited += secs; await new Promise((r) => setTimeout(r, (secs + 0.5) * 1000)); tried.clear(); tried.add(body.model); continue; }
      }
      throw e;
    }
  }
  return http(url, { headers, body });
}

// ---------------- Anthropic ----------------
async function anthropicChat(p, { model, system, messages, tools = [], temperature, maxTokens }) {
  const msgs = messages.map((m) => ({ role: m.role, content: m.content }));
  const usage = { input: 0, output: 0, total: 0 };
  const used = [];
  const toolDefs = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  for (let step = 0; step < 5; step++) {
    const body = { model, system, messages: msgs, max_tokens: maxTokens, temperature };
    if (toolDefs.length && step < 4) body.tools = toolDefs;
    const res = await http(`${p.baseUrl}/messages`, {
      headers: { 'x-api-key': p.key(), 'anthropic-version': '2023-06-01' },
      body,
    });
    usage.input += res.usage?.input_tokens || 0;
    usage.output += res.usage?.output_tokens || 0;
    const toolUses = (res.content || []).filter((b) => b.type === 'tool_use');
    if (res.stop_reason === 'tool_use' && toolUses.length) {
      msgs.push({ role: 'assistant', content: res.content });
      const results = [];
      for (const tu of toolUses) {
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: await callTool(tools, tu.name, tu.input, used) });
      }
      msgs.push({ role: 'user', content: results });
      continue;
    }
    usage.total = usage.input + usage.output;
    const text = (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    return { text, usage, toolsUsed: used };
  }
  throw new Error('Too many tool steps');
}

// ---------------- Demo mode (no API key needed) ----------------
async function mockChat({ messages, tools = [], system }) {
  const last = messages[messages.length - 1]?.content || '';
  const used = [];
  const lower = last.toLowerCase();
  const remember = last.match(/remember (?:that )?(.+)/i);
  if (remember && tools.find((t) => t.name === 'remember_fact')) {
    await callTool(tools, 'remember_fact', { fact: remember[1] }, used);
    return { text: `Okay, I'll remember that: ${remember[1]} ✅`, usage: { input: 0, output: 0, total: 0 }, toolsUsed: used };
  }
  if (/\b(human|agent|person|manager)\b/.test(lower) && tools.find((t) => t.name === 'handoff_to_human')) {
    await callTool(tools, 'handoff_to_human', { reason: 'User asked for a person' }, used);
    return { text: 'Sure — I have asked a team member to reply to you here shortly. 🙏', usage: { input: 0, output: 0, total: 0 }, toolsUsed: used };
  }
  const kb = system.match(/<knowledge>\n([\s\S]*?)\n<\/knowledge>/);
  const kbHint = kb ? `\n\n📚 From the knowledge base:\n${kb[1].split('\n').slice(0, 4).join('\n')}` : '';
  return {
    text: `🤖 (Demo mode — add an AI API key in .env for real answers)\nYou said: "${last.slice(0, 300)}"${kbHint}`,
    usage: { input: 0, output: 0, total: 0 },
    toolsUsed: used,
  };
}

// ---------------- Model list ----------------
export async function listModels(providerName) {
  const p = PROVIDERS[providerName];
  if (!p || p.type === 'mock') return ['mock'];
  if (p.type === 'anthropic') {
    const res = await http(`${p.baseUrl}/models?limit=100`, { method: 'GET', headers: { 'x-api-key': p.key(), 'anthropic-version': '2023-06-01' } });
    return (res.data || []).map((m) => m.id);
  }
  const res = await http(`${p.baseUrl.replace(/\/$/, '')}/models`, { method: 'GET', headers: { authorization: `Bearer ${p.key()}` } });
  return (res.data || res.models || []).map((m) => (m.id || m.name || '').replace(/^models\//, '')).filter(Boolean).sort();
}

// ---------------- Voice note transcription ----------------
export function transcriptionProvider() {
  if (PROVIDERS.groq.key()) return PROVIDERS.groq;
  if (PROVIDERS.openai.key()) return PROVIDERS.openai;
  return null;
}

export async function transcribe(buffer, mimetype = 'audio/ogg') {
  const p = transcriptionProvider();
  if (!p) throw new Error('No transcription key (set GROQ_API_KEY or OPENAI_API_KEY)');
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimetype.split(';')[0] }), 'voice.ogg');
  form.append('model', p.transcribeModel);
  const res = await http(`${p.baseUrl}/audio/transcriptions`, { headers: { authorization: `Bearer ${p.key()}` }, body: form });
  return (res.text || '').trim();
}
