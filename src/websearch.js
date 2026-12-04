// Free, keyless live web search for the AI (no paid API).
// Sources: Google News RSS (recent headlines with source and date) + Wikipedia intro extracts.
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

async function get(url, accept = '*/*') {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept, 'accept-language': 'en-US,en;q=0.9' }, signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.text();
  } finally { clearTimeout(t); }
}
const strip = (h) => h.replace(/<[^>]+>/g, ' ').replace(/&#0183;|&middot;/g, '·').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

function realUrl(href) {
  try {
    const u = new URL(href.replace(/&amp;/g, '&'));
    const p = u.searchParams.get('u');
    if (u.hostname.endsWith('bing.com') && p && p.startsWith('a1')) return Buffer.from(p.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return u.href;
  } catch { return href; }
}

async function news(q) {
  const xml = await get(`https://news.google.com/rss/search?q=${encodeURIComponent(q).replace(/%20/g, '+')}&hl=en-IN&gl=IN&ceid=IN:en`, 'application/rss+xml');
  const out = [];
  for (const it of xml.split('<item>').slice(1, 8)) {
    const g = (tag) => { const m = it.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return m ? strip(m[1].replace(/<!\[CDATA\[|\]\]>/g, '')) : ''; };
    out.push({ title: g('title'), source: g('source'), published: g('pubDate'), url: g('link') });
  }
  return out;
}

async function wikipedia(q) {
  const api = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrlimit=2&prop=extracts|info&exintro=1&explaintext=1&exchars=400&inprop=url&format=json&redirects=1`;
  const j = JSON.parse(await get(api, 'application/json'));
  return Object.values(j.query?.pages || {}).sort((a, b) => a.index - b.index).map((p) => ({ title: `${p.title} (Wikipedia)`, url: p.fullurl, snippet: (p.extract || '').replace(/\s+/g, ' ').slice(0, 400) }));
}

export async function webSearch(query) {
  const q = String(query || '').trim().slice(0, 200);
  if (!q) throw new Error('Empty query');
  const [b, w] = await Promise.allSettled([news(q), wikipedia(q)]);
  const rows = [...(b.status === 'fulfilled' ? b.value.slice(0, 5) : []), ...(w.status === 'fulfilled' ? w.value : [])];
  if (!rows.length) throw new Error('Search returned nothing (' + [b, w].map((x) => x.reason?.message).filter(Boolean).join('; ') + ')');
  return rows;
}

export const webSearchTool = {
  name: 'web_search',
  description: 'Search live news headlines (with source and date) and Wikipedia for current or changeable facts: news, who currently holds a post, prices, scores, dates, recent events, anything you are not sure is up to date. Returns titles, links and snippets with today as the reference.',
  parameters: { type: 'object', properties: { query: { type: 'string', description: 'Short keyword query in English (not a full sentence), e.g. "Tamil Nadu chief minister"' } }, required: ['query'] },
  run: async ({ query }) => (await webSearch(query)).map((r) => [r.source && `[${r.source}${r.published ? ', ' + r.published.slice(0, 16) : ''}]`, r.title, r.snippet].filter(Boolean).join(' ')).join('\n'),
};
