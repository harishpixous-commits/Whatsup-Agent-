// Global concurrency limit for LLM calls with fair (round-robin) queueing across chats.
// A chat with many waiting jobs cannot starve others: each chat gets one turn per round.
const waiting = new Map(); // key -> [resolve,...]
const order = [];          // round-robin order of keys
let running = 0;
let maxConcurrent = 3;
const stats = { peakRunning: 0, started: 0, peakWaiting: 0 };

export function setMaxConcurrent(n) { maxConcurrent = Math.max(1, Number(n) || 3); pump(); }

function pump() {
  while (running < maxConcurrent && order.length) {
    const key = order.shift();
    const q = waiting.get(key);
    if (!q || !q.length) { waiting.delete(key); continue; }
    const go = q.shift();
    if (q.length) order.push(key); else waiting.delete(key);
    running++; stats.started++; stats.peakRunning = Math.max(stats.peakRunning, running);
    go();
  }
}

export async function withLimit(key, fn) {
  await new Promise((resolve) => {
    if (!waiting.has(key)) waiting.set(key, []);
    const q = waiting.get(key);
    if (q.length === 0 && !order.includes(key)) order.push(key);
    q.push(resolve);
    stats.peakWaiting = Math.max(stats.peakWaiting, order.length);
    pump();
  });
  try { return await fn(); } finally { running--; pump(); }
}

export const limiterStats = () => ({ running, waitingChats: order.length, maxConcurrent, ...stats });
