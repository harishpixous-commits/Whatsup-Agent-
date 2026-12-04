// Human-style helpers: emoji reactions and short typing bubbles.
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const RX = {
  thanks: /\b(thanks|thank you|thx|tq|tnx|nandri|romba nandri|nanri)\b/i,
  love: /\b(love you|luv u|love u|miss you)\b/i,
  win: /\b(mudinjuchu|mudinjathu|done|deployed|deploy mudinjuchu|passed|worked|work aachu|work aayiduchu|selected|got it working|success|sema|super|vera level|kalakitta|won|completed|live aayiduchu|fixed)\b/i,
  sad: /\b(tired|sad|worried|stress|stressed|kashtam|kastam|bore|bored|fail|failed|failed aayiduchu|crash|crashed|problem|pain|sick|udambu sari illa|romba late|late aachu|mudiyala|vendam|help pannunga|panic)\b/i,
  joke: /(\b(haha|hehe|lol|lmao|rofl|comedy|joke|sirippu)\b|😂|🤣)/i,
  ack: /^(ok+|okay|k|kk|okie|sari|seri|sari da|seri da|ok da|ok pa|sure|fine|got it|alright|cool|nice|good|nalla irukku|aama|ama|yes|yep|hmm+)[\s.!]*$/i,
  work: /\b(search|check|find|look up|lookup|status|price|rate|news|weather|compare|latest|current|evlo|eppo)\b/i,
};
const SETS = {
  thanks: ['❤️', '🙏', '😊'],
  love: ['❤️', '🥰', '😍'],
  win: ['🎉', '🔥', '👏', '🚀'],
  sad: ['🫂', '🥺', '💪', '😔'],
  joke: ['😂', '🤣', '😄'],
  ack: ['👍', '👍', '🙌'],
  look: ['👀', '🤔'],
};
const PROB = { thanks: 0.9, love: 1, win: 0.85, sad: 0.8, joke: 0.8, ack: 1, look: 0.5 };

/** Decide a reaction for an incoming message. Returns { emoji, replyToo } or null. */
export function chooseReaction(text, { last } = {}) {
  const t = String(text || '').trim();
  if (!t || t.length > 300) return null;
  let kind = null;
  if (RX.love.test(t)) kind = 'love';
  else if (RX.ack.test(t)) kind = 'ack';
  else if (RX.thanks.test(t) && t.length < 40) kind = 'thanks';
  else if (RX.joke.test(t)) kind = 'joke';
  else if (RX.win.test(t)) kind = 'win';
  else if (RX.sad.test(t)) kind = 'sad';
  else if ((t.includes('?') || RX.work.test(t)) && t.length > 35 && RX.work.test(t)) kind = 'look';
  if (!kind || Math.random() > PROB[kind]) return null;
  let emoji = pick(SETS[kind]);
  if (emoji === last) emoji = pick(SETS[kind]);
  // pure acknowledgements and thanks need no text reply; everything else still gets answered
  const replyToo = !(kind === 'ack' || (kind === 'thanks' && t.length < 25));
  return { emoji, replyToo, kind };
}

const URL_RE = /(https?:\/\/[^\s)]+)/g;

/** Split a reply into 1-3 short bubbles; links and copy-ready values go alone. */
export function toBubbles(text, max = 3) {
  let t = String(text || '').replace(/^#{1,6}\s*/gm, '').replace(/\r/g, '').trim();
  if (!t) return [];
  const pieces = [];
  for (const para of t.split(/\n{2,}/)) {
    const p = para.trim();
    if (!p) continue;
    const isList = /^([-*•]|\d+[.)])\s/m.test(p);
    const bits = p.split(URL_RE).map((x) => x.trim()).filter(Boolean);
    for (const b of bits) {
      if (/^https?:\/\//.test(b)) { pieces.push({ t: b, solo: true }); continue; }
      if (/^[A-Za-z0-9@._:/#-]{6,}$/.test(b)) { pieces.push({ t: b, solo: true }); continue; }
      if (b.length > 230 && !isList) {
        const sents = b.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) || [b];
        let cur = '';
        for (const s of sents) {
          if ((cur + s).length > 200 && cur) { pieces.push({ t: cur.trim() }); cur = s; } else cur += s;
        }
        if (cur.trim()) pieces.push({ t: cur.trim() });
      } else pieces.push({ t: b });
    }
  }
  // merge neighbouring non-solo pieces until we are within the bubble limit
  const merge = () => {
    for (let i = pieces.length - 2; i >= 0; i--) {
      if (!pieces[i].solo && !pieces[i + 1].solo) { pieces[i].t += '\n\n' + pieces[i + 1].t; pieces.splice(i + 1, 1); return true; }
    }
    return false;
  };
  while (pieces.length > max && merge());
  return pieces.map((p) => p.t);
}

export const typingDelay = (text, first) => Math.min(2600, (first ? 500 : 800) + String(text).length * 22);
export { sleep };
