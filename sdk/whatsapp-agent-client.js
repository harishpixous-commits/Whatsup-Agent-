// WhatsApp Agent integration client — dependency-free (Node 18+, uses global fetch/FormData/Blob).
// Copy this one file into any project, or import it directly.
// Full contract: docs/INTEGRATION.md
//
//   import { WhatsAppAgent } from './whatsapp-agent-client.js';
//   const bot = new WhatsAppAgent({ baseUrl: 'http://127.0.0.1:3000', apiKey: process.env.WA_AGENT_KEY });
//   await bot.alert({ project: 'home_cam', type: 'camera_person', template: 'camera_person',
//                     values: { camera: 'Front door', reason: 'person detected' },
//                     screenshot: { path: './snapshot.jpg' }, video: { path: './clip.mp4' } });

import fs from 'node:fs';

export class WhatsAppAgent {
  /**
   * @param {object} o
   * @param {string} o.baseUrl   where the bot runs, e.g. http://127.0.0.1:3000
   * @param {string} o.apiKey    an integration key (dashboard → API keys) or the env INTEGRATION_API_KEY
   * @param {number} [o.timeoutMs=15000] per-attempt timeout
   * @param {number} [o.retries=2]       extra attempts on network errors / 5xx (dedupe on the bot prevents double sends)
   */
  constructor({ baseUrl, apiKey, timeoutMs = 15000, retries = 2 }) {
    if (!baseUrl) throw new Error('baseUrl is required');
    if (!apiKey) throw new Error('apiKey is required');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
  }

  async #request(method, path, { json, form } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        const headers = { 'x-api-key': this.apiKey };
        let body;
        if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
        if (form) body = form;
        const res = await fetch(this.baseUrl + path, { method, headers, body, signal: AbortSignal.timeout(this.timeoutMs) });
        const text = await res.text();
        let data; try { data = JSON.parse(text); } catch { data = text; }
        if (res.ok) return data;
        const err = new Error(data?.error || `HTTP ${res.status}`);
        err.status = res.status; err.body = data;
        if (res.status >= 400 && res.status < 500) throw err; // 4xx will not fix itself: no retry
        lastErr = err;
      } catch (e) {
        if (e.status && e.status < 500) throw e;
        lastErr = e;
      }
      if (attempt < this.retries) await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
    throw lastErr;
  }

  /**
   * Raise an alert. The bot renders the preconfigured template, routes recipients,
   * dedupes repeats and retries failed sends.
   * @param {object} o
   * @param {string} o.project   your project name, e.g. 'home_cam' (used for routing + history)
   * @param {string} o.type      alert type, usually the template name, e.g. 'camera_person'
   * @param {string} [o.template] template created in the bot (dashboard → Alerts)
   * @param {object} [o.values]  placeholder values, e.g. { camera: 'Front door', reason: 'person detected' }
   * @param {string} [o.text]    raw message instead of a template
   * @param {string|string[]} [o.to] override recipients ('self', '91XXXXXXXXXX' or 'role:admin'); default: routing rules
   * @param {object} [o.screenshot] { path } or { data: Buffer, filename?, mime? }
   * @param {object} [o.video]      { path } or { data: Buffer, filename?, mime? }
   */
  async alert({ project, type, template, values, text, to, screenshot, video }) {
    if (!project) throw new Error('project is required');
    const media = [['screenshot', screenshot], ['video', video]].filter(([, m]) => m);
    if (media.length) {
      const form = new FormData();
      form.set('project', project);
      if (type) form.set('type', type);
      if (template) form.set('template', template);
      if (values) form.set('values', JSON.stringify(values));
      if (text) form.set('text', text);
      for (const t of [].concat(to || [])) form.append('to', t);
      for (const [field, m] of media) {
        const data = m.path ? fs.readFileSync(m.path) : m.data;
        if (!data) throw new Error(`${field}: give { path } or { data }`);
        form.set(field, new Blob([data], { type: m.mime || (field === 'video' ? 'video/mp4' : 'image/jpeg') }), m.filename || m.path?.split('/').pop() || field);
      }
      return this.#request('POST', '/api/alerts', { form });
    }
    return this.#request('POST', '/api/alerts', { json: { project, type, template, values, text, to } });
  }

  /** Send a plain WhatsApp message to one number (needs the "send" scope; allow-listed numbers only). */
  send({ phone, text, name }) { return this.#request('POST', '/api/messages', { json: { phone, text, name } }); }

  /** Ask the bot's AI a question (needs the "ask" scope). */
  ask(question) { return this.#request('POST', '/api/ask', { json: { question } }); }

  /** Bot + WhatsApp connection status (needs the "status" scope). */
  status() { return this.#request('GET', '/api/ext/status'); }
}

export default WhatsAppAgent;
