import { getSettings, updateSettings } from './settings.js';
import { db, upsertContact, addMessage, getContact, updateContact, updateMessage, countRepliesToday, log } from './db.js';
import { generateReply } from './agent.js';
import { getChannel, toWhatsAppFormat, splitMessage } from './channels/index.js';
import { emit } from './events.js';
import { speak } from './voice.js';
import { chooseReaction, toBubbles, typingDelay, sleep } from './human.js';
let lastReaction = '';

const timers = new Map();   // contactId -> debounce timer
const queues = new Map();   // contactId -> promise chain (one reply at a time per contact)

/**
 * Entry point for every incoming message from any channel.
 * @param {object} m
 * @param {string} m.channel     'wa' | 'cloud' | 'playground'
 * @param {string} m.chatId      address to reply to
 * @param {string} m.contactId   stable id for storage
 * @param {string} [m.phone]
 * @param {string} [m.name]      chat name (contact or group name)
 * @param {string} [m.senderName] person who wrote it (groups)
 * @param {string} m.text
 * @param {string} [m.type]
 * @param {string} [m.waId]
 * @param {boolean} [m.isGroup]
 * @param {boolean} [m.mentioned] bot was @mentioned (groups)
 * @param {boolean} [m.isSelf]   your own "Message yourself" chat
 * @param {any} [m.readRef]      channel-specific data for read receipts
 */
// Instinct system numbers and any number in the 'never_reply_numbers' setting never get an AI reply, in any reply mode.
const NEVER_REPLY = ['16508702892'];
function neverReply(contact) {
  const digits = String(contact.phone || contact.id || '').replace(/\D/g, '');
  let extra = [];
  try { extra = String(getSettings().never_reply_numbers || '').split(/[\s,]+/).map((x) => x.replace(/\D/g, '')).filter(Boolean); } catch { /* ignore */ }
  return [...NEVER_REPLY, ...extra].some((n) => digits.endsWith(n));
}

/** Numbers on the ignored_numbers setting are dropped silently: no chat row, no message log, no reply, no AI pause. */
export function isIgnoredNumber(...ids) {
  let list = [];
  try { list = String(getSettings().ignored_numbers ?? '').split(/[\s,]+/).map((x) => x.replace(/\D/g, '')).filter(Boolean); } catch { /* ignore */ }
  if (!list.length) return false;
  return ids.some((id) => {
    const d = String(id || '').replace(/\D/g, '');
    return d && list.some((n) => d.endsWith(n));
  });
}

export async function handleIncoming(m) {
  if (isIgnoredNumber(m.phone, m.chatId, m.contactId)) return; // ignored number: leave no trace
  const s = getSettings();
  const { contact, isNew } = upsertContact({ id: m.contactId, channel: m.channel, chatId: m.chatId, phone: m.phone, name: m.name, isGroup: m.isGroup });
  const msg = addMessage({ contactId: contact.id, direction: 'in', sender: 'user', senderName: m.senderName || '', type: m.type || 'text', text: m.text, waId: m.waId || '', status: 'received' });
  emit('message', msg);
  emit('contact', getContact(contact.id));

  const skip = (why) => {
    updateMessage(msg.id, { meta: { skipped: why } });
    log('info', `No AI reply to ${contact.name || contact.phone || contact.id}: ${why}`);
  };

  if (neverReply(contact)) return skip('system number: never replied to');
  if (contact.blocked) return skip('contact is blocked');
  if (s.access_mode === 'allowlist' && !contact.allowed && !m.isSelf && m.channel !== 'playground') return skip('not on allow list');
  if (s.access_mode === 'self' && !m.isSelf && m.channel !== 'playground') return skip('reply mode is only me');
  if (m.isGroup) {
    if (!s.reply_in_groups) return skip('group replies are off');
    const trig = s.group_trigger.trim().toLowerCase();
    const triggered = m.mentioned || (trig && m.text.toLowerCase().includes(trig));
    if (!triggered) return skip('group message without mention/trigger word');
  }

  // Owner command: "reply mode everyone | allowlist | only me" (exact, no AI involved so it can never be faked).
  const rm = (m.isSelf || (m.channel === 'playground' && m.contactId !== 'playground:guest')) && m.text.trim().toLowerCase().match(/^reply\s*mode\s*[:=-]?\s*(everyone|all|allow-?\s?list|only\s*me|self|off)\s*$/);
  if (rm) {
    const w = rm[1].replace(/\s|-/g, '');
    const mode = w === 'everyone' || w === 'all' ? 'everyone' : w.startsWith('allow') ? 'allowlist' : 'self';
    updateSettings({ access_mode: mode });
    log('info', `Reply mode changed to ${mode} from chat`);
    const label = { everyone: 'Everyone (guest rules for other numbers)', allowlist: 'Only allow-listed numbers', self: 'Only me' }[mode];
    await sendText(contact.id, `Reply mode set: ${label}. Allow-list is unchanged.`, { sender: 'system' });
    return;
  }

  // Reset command clears what the AI remembers of the conversation (messages stay visible to you).
  if (s.reset_command && m.text.trim().toLowerCase() === s.reset_command.toLowerCase()) {
    updateContact(contact.id, { context_reset_at: Date.now() });
    await sendText(contact.id, 'Conversation reset ✅ Let\'s start fresh.', { sender: 'system' });
    return;
  }

  if (!s.ai_enabled) return skip('AI is switched off globally');
  const fresh = getContact(contact.id);
  if (fresh.ai_paused) return skip('AI paused for this contact');
  if (fresh.paused_until > Date.now()) return skip('human takeover in progress');

  const isAdminChat = m.isSelf || (m.channel === 'playground' && m.contactId !== 'playground:guest');
  if (!isAdminChat && s.guest_hourly_limit > 0) {
    const n = db.prepare("SELECT COUNT(*) c FROM messages WHERE contact_id = ? AND direction = 'out' AND sender = 'ai' AND created_at >= ?").get(contact.id, Date.now() - 3600000).c;
    if (n >= s.guest_hourly_limit) return skip('hourly reply limit for this number');
  }
  if (!isAdminChat && s.max_replies_per_day > 0 && countRepliesToday(contact.id) >= s.max_replies_per_day) {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const alreadyTold = db.prepare("SELECT 1 FROM messages WHERE contact_id = ? AND sender = 'system' AND text = ? AND created_at >= ?")
      .get(contact.id, toWhatsAppFormat(s.limit_message), start.getTime());
    if (s.limit_message && !alreadyTold) await sendText(contact.id, s.limit_message, { sender: 'system' });
    return skip('daily reply limit reached');
  }

  const ch = getChannel(m.channel);
  if (s.read_receipts && ch?.markRead && m.readRef) ch.markRead(m.chatId, m.readRef).catch(() => {});

  if (s.reactions_enabled && ch?.react && m.reactRef && !m.isGroup) {
    const rx = chooseReaction(m.text, { last: lastReaction });
    if (rx) {
      lastReaction = rx.emoji;
      setTimeout(() => ch.react(m.chatId, m.reactRef, rx.emoji).catch((e) => log('warn', `Reaction failed: ${e.message}`)), 600 + Math.random() * 900);
      log('info', `Reacted ${rx.emoji} (${rx.kind}) to ${contact.name || contact.phone || contact.id}`);
      if (!rx.replyToo) { updateMessage(msg.id, { meta: { skipped: 'reaction only' } }); return; }
    }
  }

  if (isNew && s.welcome_message && !m.isGroup) {
    await sendText(contact.id, s.welcome_message, { sender: 'system' });
  }

  // Debounce: wait until the user stops sending messages, then answer them all together.
  clearTimeout(timers.get(contact.id));
  timers.set(contact.id, setTimeout(() => {
    timers.delete(contact.id);
    enqueue(contact.id, () => replyNow(contact.id));
  }, Math.max(0, s.aggregation_seconds) * 1000));
  if (s.typing_indicator && ch?.typing) ch.typing(m.chatId, true).catch(() => {});
}

function enqueue(contactId, fn) {
  const prev = queues.get(contactId) || Promise.resolve();
  const next = prev.then(fn).catch((e) => log('error', `Queue error: ${e.message}`));
  queues.set(contactId, next);
  next.finally(() => { if (queues.get(contactId) === next) queues.delete(contactId); });
  return next;
}

async function replyNow(contactId) {
  { const c0 = getContact(contactId); if (c0 && neverReply(c0)) return; }
  const s = getSettings();
  const contact = getContact(contactId);
  if (!contact || contact.ai_paused || contact.blocked || contact.paused_until > Date.now()) return;
  const ch = getChannel(contact.channel);
  const typingTimer = s.typing_indicator && ch?.typing
    ? setInterval(() => ch.typing(contact.chat_id, true).catch(() => {}), 8000) : null;
  try {
    if (s.typing_indicator && ch?.typing) await ch.typing(contact.chat_id, true).catch(() => {});
    const r = await generateReply(contactId);
    const after = getContact(contactId);
    // A human may have taken over while the AI was thinking (handoff tool sets ai_paused but we still send its message).
    if (after.paused_until > Date.now() && !r.toolsUsed.includes('handoff_to_human')) return;
    if (!r.text) { log('warn', `Model returned an empty reply for ${contactId}`); return; }
    const lastIn = db.prepare("SELECT type FROM messages WHERE contact_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1").get(contactId);
    const wantVoice = ch?.sendVoice && r.text.length <= 450 && (s.voice_reply_mode === 'always' || (s.voice_reply_mode === 'to_voice' && lastIn?.type === 'audio'));
    if (wantVoice) {
      try {
        const buf = await speak(r.text, s.voice_name);
        const out = addMessage({ contactId, direction: 'out', sender: 'ai', type: 'audio', text: `[voice reply] ${r.text}`, status: 'sending', meta: { model: r.model, tools: r.toolsUsed } });
        const res = await ch.sendVoice(contact.chat_id, buf);
        updateMessage(out.id, { status: 'sent', wa_id: res?.id || '' });
        emit('message', { ...out, status: 'sent' });
        return;
      } catch (e) { log('warn', `Voice reply failed, sending text: ${e.message}`); }
    }
    // Never let internal markers like [SPEAKING] / [Image] reach a user; fall back to a normal text line.
    const cleaned = String(r.text || '').replace(/\[(?:[A-Z][A-Z _-]{2,}|Image|Sticker|Voice note|voice note|Audio|Video|Document)[^\]]{0,40}\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
    r.text = cleaned || 'Sorry pa, adhu sariya varala. Oru dhadava thirumba sollu?';
    await sendText(contactId, r.text, { sender: 'ai', humanize: true, meta: { model: r.model, provider: r.provider, usage: r.usage, ms: r.ms, tools: r.toolsUsed } });
  } catch (e) {
    log('error', `AI reply failed for ${contact.name || contact.phone || contactId}: ${e.message}`);
    emit('alert', { type: 'error', text: `AI error: ${e.message}` });
    if (s.error_message) await sendText(contactId, s.error_message, { sender: 'system', meta: { error: e.message } }).catch(() => {});
  } finally {
    if (typingTimer) clearInterval(typingTimer);
    if (s.typing_indicator && ch?.typing) ch.typing(contact.chat_id, false).catch(() => {});
  }
}

/** Send a text to a contact through its channel and store it. sender: ai | human | system */
export async function sendText(contactId, text, { sender = 'human', meta = {}, humanize = false } = {}) {
  const contact = getContact(contactId);
  if (!contact) throw new Error('Contact not found');
  const ch = getChannel(contact.channel);
  const formatted = toWhatsAppFormat(text);
  const s0 = getSettings();
  const human = humanize && s0.human_style_bubbles && ch?.typing;
  const parts = human ? toBubbles(text).flatMap((b) => splitMessage(toWhatsAppFormat(b))) : splitMessage(formatted);
  const stored = [];
  let bi = 0;
  for (const part of parts) {
    if (human) { await ch.typing(contact.chat_id, true).catch(() => {}); await sleep(typingDelay(part, bi === 0)); }
    bi++;
    const msg = addMessage({ contactId, direction: 'out', sender, type: 'text', text: part, status: 'sending', meta });
    try {
      if (!ch) throw new Error(`Channel "${contact.channel}" is not connected`);
      const res = await ch.send(contact.chat_id, part);
      updateMessage(msg.id, { status: 'sent', wa_id: res?.id || '' });
    } catch (e) {
      updateMessage(msg.id, { status: 'failed', meta: { ...meta, error: e.message } });
      log('error', `Send failed to ${contact.name || contact.phone || contactId}: ${e.message}`);
      emit('message', { ...msg, status: 'failed' });
      if (sender === 'human') throw e;
      continue;
    }
    const final = { ...msg, status: 'sent' };
    stored.push(final);
    emit('message', final);
  }
  emit('contact', getContact(contactId));
  return stored;
}

/** You replied manually (dashboard or your phone): pause the AI for a while so it doesn't talk over you. */
export function noteHumanReply(contactId) {
  const s = getSettings();
  if (s.human_takeover_minutes > 0) {
    const c = updateContact(contactId, { paused_until: Date.now() + s.human_takeover_minutes * 60000 });
    clearTimeout(timers.get(contactId));
    timers.delete(contactId);
    emit('contact', c);
  }
}

/** A message you typed on your own phone to someone (not via the bot). */
export function recordPhoneReply({ contactId, channel, chatId, phone, name, isGroup, text, type, waId }) {
  if (isIgnoredNumber(phone, chatId, contactId)) return; // ignored number: leave no trace
  upsertContact({ id: contactId, channel, chatId, phone, name, isGroup });
  const msg = addMessage({ contactId, direction: 'out', sender: 'human', type, text, waId, status: 'sent', meta: { via: 'phone' } });
  emit('message', msg);
  noteHumanReply(contactId);
}

/** After a restart: answer chats whose last message is a recent incoming one that never got a reply (the process was killed mid-reply). */
export function recoverPending() {
  const since = Date.now() - 20 * 60_000;
  const rows = db.prepare(`SELECT c.id, m.id AS mid, m.meta, m.direction, m.created_at FROM contacts c
    JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE contact_id = c.id)
    WHERE c.channel IN ('wa', 'cloud')`).all();
  let n = 0;
  for (const r of rows) {
    if (r.direction !== 'in' || r.created_at < since) continue;
    if (JSON.parse(r.meta || '{}').skipped) continue;
    n += 1;
    enqueue(r.id, () => replyNow(r.id));
  }
  if (n) log('info', `Recovered ${n} unanswered chat(s) after restart`);
}
