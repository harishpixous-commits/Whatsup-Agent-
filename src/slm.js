import { config } from './config.js';
import { log } from './db.js';

const TIMEOUT_MS = 15_000;

/**
 * Ask Harish's SLM API (his own model endpoint).
 * Returns { answer, sources } on success, or null on any failure — not configured,
 * non-200, timeout over 15s, or empty answer — so the caller falls back to the
 * normal provider brain.
 */
export async function slmAsk(question) {
  const key = config.keys.harishSlm;
  const url = config.harishSlmUrl;
  const q = String(question || '').trim();
  if (!config.harishSlmEnabled || !key || !url || !q) return null;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ question: q }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      log('warn', `Harish SLM API returned ${res.status}; falling back to provider brain`);
      return null;
    }
    const json = await res.json().catch(() => null);
    const answer = String(json?.answer || '').trim();
    if (!answer) {
      log('warn', 'Harish SLM API returned an empty answer; falling back to provider brain');
      return null;
    }
    let sources = [];
    if (Array.isArray(json?.sources)) {
      sources = json.sources
        .map((s) => (typeof s === 'string' ? s : s?.name || s?.title || s?.url || ''))
        .map((s) => String(s).trim())
        .filter(Boolean);
    }
    return { answer, sources };
  } catch (e) {
    log('warn', `Harish SLM API failed (${e.name === 'AbortError' ? 'timeout >15s' : e.message}); falling back to provider brain`);
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** Format the SLM answer for WhatsApp, appending sources when they are not already named. */
export function slmReplyText({ answer, sources }) {
  let text = answer;
  if (sources.length && !sources.some((s) => text.toLowerCase().includes(s.toLowerCase()))) {
    text += `\n\nSource: ${sources.join(', ')}`;
  }
  return text;
}
