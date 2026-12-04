import { enabledKnowledge, addKnowledge } from './db.js';

// Works for English, Tamil and other scripts: any run of letters/digits is a token.
const tokenize = (s) => (String(s).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || []).filter((t) => t.length > 1);

const STOP = new Set('the a an and or of to in on for is are was were be been it this that with as at by from what how who when where which can do does i you me my your we our please tell about'.split(' '));

/** Simple BM25 search over enabled knowledge entries. */
export function searchKnowledge(query, topK = 4, scope = '') {
  const docs = enabledKnowledge(scope);
  if (!docs.length) return [];
  const q = [...new Set(tokenize(query).filter((t) => !STOP.has(t)))];
  if (!q.length) return [];
  const toks = docs.map((d) => tokenize(`${d.title} ${d.title} ${d.content}`));
  const avg = toks.reduce((s, t) => s + t.length, 0) / toks.length || 1;
  const df = new Map();
  for (const t of toks) for (const w of new Set(t)) df.set(w, (df.get(w) || 0) + 1);
  const N = docs.length, k1 = 1.4, b = 0.75;
  const scored = docs.map((d, i) => {
    const tf = new Map();
    for (const w of toks[i]) tf.set(w, (tf.get(w) || 0) + 1);
    let score = 0;
    for (const w of q) {
      // allow prefix matches (e.g. "price" ~ "prices")
      let f = tf.get(w) || 0;
      if (!f) for (const [k, v] of tf) if (k.length > 3 && w.length > 3 && (k.startsWith(w) || w.startsWith(k))) f += v * 0.7;
      if (!f) continue;
      const n = df.get(w) || 1;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * toks[i].length / avg));
    }
    return { doc: d, score };
  });
  return scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).slice(0, topK).map((s) => s.doc);
}

/** Split a long text file into knowledge entries (by headings, else by ~1200 char chunks). */
export function importText(name, text) {
  const clean = String(text).replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const sections = [];
  const parts = clean.split(/\n(?=#{1,3} )/);
  for (const part of parts) {
    const m = part.match(/^#{1,3} (.+)\n?([\s\S]*)$/);
    const title = m ? m[1].trim() : name;
    const body = (m ? m[2] : part).trim();
    if (!body) continue;
    for (let i = 0; i < body.length; i += 1200) {
      let end = Math.min(body.length, i + 1200);
      sections.push({ title: body.length > 1200 ? `${title} (${Math.floor(i / 1200) + 1})` : title, content: body.slice(i, end) });
    }
  }
  return sections.map((s) => addKnowledge(s));
}
