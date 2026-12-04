// Personal-assistant features: reminders, notes, daily morning message. Everything is sent only back to the chat that asked.
import { db, getContact, log } from './db.js';
import { getSettings, updateSettings } from './settings.js';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
export const BUILD_DIR = path.join(config.dataDir, 'builds');

db.exec(`
CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id TEXT NOT NULL, text TEXT NOT NULL,
  due_at INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL, created_at INTEGER NOT NULL);
`);

const fmt = (ms) => new Date(ms).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });

export function assistantTools(contact) {
  const cid = contact.id;
  return [
    {
      name: 'set_reminder',
      description: 'Set a reminder that will be sent back to THIS chat at the given time. Give either in_minutes (relative) or at (ISO 8601 local date-time like 2026-12-05T09:00:00, India time). Use for "remind me ...", "naalaiku 9 mani ku ... nyabagam paduthu".',
      parameters: { type: 'object', properties: { text: { type: 'string', description: 'What to remind, short.' }, in_minutes: { type: 'number' }, at: { type: 'string' } }, required: ['text'] },
      run: ({ text, in_minutes, at }) => {
        let due = 0;
        if (Number.isFinite(Number(in_minutes)) && Number(in_minutes) > 0) due = Date.now() + Number(in_minutes) * 60000;
        else if (at) { const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(at) ? at : `${at}+05:30`); if (!isNaN(d)) due = d.getTime(); }
        if (!due || due < Date.now() - 30000) return 'Could not set it: the time was missing or already in the past. Ask the user for a clear time.';
        const r = db.prepare('INSERT INTO reminders (contact_id, text, due_at, created_at) VALUES (?,?,?,?)').run(cid, String(text).slice(0, 300), due, Date.now());
        log('info', `Reminder #${r.lastInsertRowid} set for ${fmt(due)}: ${text}`);
        return `Reminder #${r.lastInsertRowid} saved for ${fmt(due)} IST.`;
      },
    },
    {
      name: 'list_reminders',
      description: 'List the pending reminders of this chat.',
      parameters: { type: 'object', properties: {} },
      run: () => {
        const rows = db.prepare('SELECT id, text, due_at FROM reminders WHERE contact_id=? AND done=0 ORDER BY due_at').all(cid);
        return rows.length ? rows.map((r) => `#${r.id} ${fmt(r.due_at)} - ${r.text}`).join('\n') : 'No pending reminders.';
      },
    },
    {
      name: 'cancel_reminder',
      description: 'Cancel a pending reminder by its number.',
      parameters: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
      run: ({ id }) => (db.prepare('UPDATE reminders SET done=1 WHERE id=? AND contact_id=? AND done=0').run(Number(id), cid).changes ? 'Cancelled.' : 'No such pending reminder.'),
    },
    {
      name: 'calculate',
      description: 'Exact calculator. ALWAYS use it for any arithmetic (prices, totals, percentages, quantity x rate, expressions). Input: expression with numbers and + - * / % ( ) ** only.',
      parameters: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'] },
      run: ({ expression }) => {
        const e = String(expression || '').replace(/[,\s]/g, '').replace(/x|×/gi, '*').replace(/÷/g, '/');
        if (!/^[0-9+\-*/%().eE]+$/.test(e) || e.length > 200) return 'Invalid expression';
        try { const v = Function(`"use strict"; return (${e})`)(); return Number.isFinite(v) ? `${e} = ${Math.round(v * 1e9) / 1e9}` : 'Cannot compute'; } catch { return 'Invalid expression'; }
      },
    },
    {
      name: 'save_note',
      description: 'Save a note the user asked to keep ("note pannu", "remember this", ideas, lists, todo). Not for tiny profile facts (use remember_fact for those).',
      parameters: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' } }, required: ['content'] },
      run: ({ title, content }) => {
        const r = db.prepare('INSERT INTO notes (contact_id, title, content, created_at) VALUES (?,?,?,?)').run(cid, String(title || '').slice(0, 80), String(content).slice(0, 2000), Date.now());
        return `Note #${r.lastInsertRowid} saved.`;
      },
    },
    {
      name: 'list_notes',
      description: 'Read saved notes. Optional query to filter by words.',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      run: ({ query }) => {
        const q = `%${String(query || '').trim()}%`;
        const rows = db.prepare('SELECT id, title, content, created_at FROM notes WHERE contact_id=? AND (title LIKE ? OR content LIKE ?) ORDER BY id DESC LIMIT 15').all(cid, q, q);
        return rows.length ? rows.map((r) => `#${r.id} ${r.title ? r.title + ': ' : ''}${r.content}`).join('\n') : 'No notes found.';
      },
    },
    {
      name: 'delete_note',
      description: 'Delete a saved note by number.',
      parameters: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
      run: ({ id }) => (db.prepare('DELETE FROM notes WHERE id=? AND contact_id=?').run(Number(id), cid).changes ? 'Deleted.' : 'No such note.'),
    },
    {
      name: 'build_file',
      description: 'ADMIN ONLY BUILD MODE. Create or update ONE small file (html page, js/py/sh script, css, json, md, txt) the owner asked to build from chat. The file is only SAVED for the owner to review in the dashboard (Build page / GET /api/builds). It is never run, deployed, published or sent to anyone. Max 60 KB. Tell the owner the project name and filename.',
      parameters: { type: 'object', properties: { project: { type: 'string', description: 'short project name, letters/digits/dash' }, filename: { type: 'string', description: 'e.g. index.html, tool.py' }, content: { type: 'string' } }, required: ['project', 'filename', 'content'] },
      run: ({ project, filename, content }) => {
        if (getSettings().build_mode_enabled === false) return 'Build mode is off in Settings.';
        const p = String(project || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
        const f = String(filename || '').replace(/[^\w.-]/g, '').slice(0, 60);
        if (!p || !f || !/\.(html|js|py|sh|css|json|md|txt|csv)$/i.test(f)) return 'Invalid project or filename (allowed: html js py sh css json md txt csv).';
        const body = String(content || '');
        if (body.length > 60000) return 'Too big (max 60 KB).';
        const dir = path.join(BUILD_DIR, p); fs.mkdirSync(dir, { recursive: true });
        if (fs.readdirSync(dir).length >= 20 && !fs.existsSync(path.join(dir, f))) return 'Project already has 20 files.';
        fs.writeFileSync(path.join(dir, f), body);
        log('info', `Build mode: saved ${p}/${f} (${body.length} bytes), not run or deployed`);
        return `Saved ${p}/${f} (${body.length} bytes). Review it in the dashboard Build files list. Not run, not deployed.`;
      },
    },
    {
      name: 'set_reply_mode',
      description: 'ADMIN ONLY. Change who the bot replies to: "everyone" (any number, guest rules), "allowlist" (only allow-listed numbers) or "self" (only the owner chat). Use for "reply mode everyone / allowlist / only me".',
      parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['everyone', 'allowlist', 'self'] } }, required: ['mode'] },
      run: ({ mode }) => {
        if (!['everyone', 'allowlist', 'self'].includes(mode)) return 'Unknown mode.';
        updateSettings({ access_mode: mode });
        log('info', `Reply mode changed to ${mode} from chat`);
        return `Reply mode is now: ${mode}. The allow-list is unchanged.`;
      },
    },
    {
      name: 'set_morning_message',
      description: 'Turn the daily good-morning message to this chat on or off, optionally at a time like 07:30 (24h, India time).',
      parameters: { type: 'object', properties: { enabled: { type: 'boolean' }, time: { type: 'string' } }, required: ['enabled'] },
      run: ({ enabled, time }) => {
        const patch = { morning_enabled: !!enabled, morning_contact_id: cid };
        if (time && /^\d{1,2}:\d{2}$/.test(time)) patch.morning_time = time.padStart(5, '0');
        const s = updateSettings(patch);
        return enabled ? `Morning message on at ${s.morning_time} daily.` : 'Morning message off.';
      },
    },
  ];
}

let ticking = false;
let lastMorning = '';
export function startScheduler() {
  setInterval(async () => {
    if (ticking) return; ticking = true;
    try {
      const { sendText } = await import('./pipeline.js');
      const due = db.prepare('SELECT * FROM reminders WHERE done=0 AND due_at<=?').all(Date.now());
      for (const r of due) {
        db.prepare('UPDATE reminders SET done=1 WHERE id=?').run(r.id);
        if (!getContact(r.contact_id)) continue;
        await sendText(r.contact_id, `⏰ Reminder: ${r.text}`, { sender: 'ai', humanize: false }).catch((e) => log('error', `Reminder send failed: ${e.message}`));
      }
      const s = getSettings();
      if (s.morning_enabled && s.morning_contact_id) {
        const now = new Date();
        const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
        const day = now.toDateString();
        if (hm >= s.morning_time && lastMorning !== day && hm < '23:00') {
          lastMorning = day;
          const pend = db.prepare('SELECT text, due_at FROM reminders WHERE contact_id=? AND done=0 AND due_at<? ORDER BY due_at').all(s.morning_contact_id, Date.now() + 86400000);
          const { runChat } = await import('./llm.js');
          const prompt = `Write a short warm good-morning WhatsApp message in Roman-letter Tanglish for Harish (1-2 short lines, no Tamil script, no emoji-only). Today is ${now.toDateString()}.` + (pend.length ? ` Mention today's reminders: ${pend.map((p) => p.text).join('; ')}.` : '');
          const out = await runChat({ provider: s.provider, model: s.model, system: 'You write short friendly Tanglish messages.', messages: [{ role: 'user', content: prompt }], tools: [], temperature: 0.8, maxTokens: 150 });
          if (out.text) await sendText(s.morning_contact_id, out.text, { sender: 'ai', humanize: true });
        }
      }
    } catch (e) { log('error', `Scheduler: ${e.message}`); } finally { ticking = false; }
  }, 20000);
}
