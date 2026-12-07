// WhatsApp Web channel (scan a QR code with your phone — like WhatsApp Web).
// Works with any normal or WhatsApp Business number. No Meta developer account needed.
import fs from 'node:fs';
import pino from 'pino';
import QRCode from 'qrcode';
import qrTerminal from 'qrcode-terminal';
import makeWASocket, {
  useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers,
  normalizeMessageContent, getContentType, downloadMediaMessage, generateMessageIDV2,
  jidNormalizedUser, isJidGroup, isPnUser, areJidsSameUser, isJidBroadcast, isJidNewsletter, isJidStatusBroadcast,
} from 'baileys';
import { config } from '../config.js';
import { getSettings } from '../settings.js';
import { log } from '../db.js';
import { emit } from '../events.js';
import { transcribe, transcriptionProvider } from '../llm.js';
import { describeImage, visionAvailable } from '../vision.js';
import { handleIncoming, recordPhoneReply } from '../pipeline.js';
import { registerChannel } from './index.js';

const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' });
const bootTime = Date.now();

let sock = null;
let state = 'disconnected';     // disconnected | connecting | qr | connected
let qrDataUrl = '';
let me = null;
let lastError = '';
let reconnectTimer = null;
let stopping = false;
let failures = 0;
const sentIds = new Set();
const groupCache = new Map();

function remember(id) {
  sentIds.add(id);
  if (sentIds.size > 5000) sentIds.delete(sentIds.values().next().value);
}

function setState(s, extra = {}) {
  state = s;
  emit('whatsapp', status());
  if (extra.log) log('info', `WhatsApp: ${extra.log}`);
}

export function status() {
  return { state, qr: state === 'qr' ? qrDataUrl : '', me, lastError, enabled: config.baileysEnabled };
}

export async function start() {
  if (!config.baileysEnabled) return;
  stopping = false;
  clearTimeout(reconnectTimer);
  setState('connecting');
  const { state: auth, saveCreds } = await useMultiFileAuthState(config.authDir);
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch { /* use bundled default */ }

  sock = makeWASocket({
    ...(version ? { version } : {}),
    auth,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    cachedGroupMetadata: async (jid) => groupCache.get(jid),
  });
  const current = sock;

  current.ev.on('creds.update', saveCreds);

  current.ev.on('connection.update', async (u) => {
    if (current !== sock) return;
    if (u.qr) {
      qrDataUrl = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 });
      qrTerminal.generate(u.qr, { small: true });
      console.log('Scan the QR above with WhatsApp → Settings → Linked devices → Link a device (or open the dashboard).');
      setState('qr');
    }
    if (u.connection === 'open') {
      const user = current.user || {};
      me = { id: jidNormalizedUser(user.id), lid: user.lid ? jidNormalizedUser(user.lid) : '', name: user.name || user.verifiedName || '', phone: (user.id || '').split(':')[0].split('@')[0] };
      lastError = '';
      failures = 0;
      setState('connected', { log: `connected as +${me.phone} ${me.name}` });
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      lastError = u.lastDisconnect?.error?.message || '';
      if (stopping) return;
      if (code === DisconnectReason.loggedOut) {
        log('warn', 'WhatsApp: logged out from phone. Clearing session — scan a new QR code.');
        fs.rmSync(config.authDir, { recursive: true, force: true });
        me = null;
        setState('disconnected');
        reconnectTimer = setTimeout(start, 1000);
      } else {
        failures += 1;
        const delay = code === DisconnectReason.restartRequired ? 500 : Math.min(60_000, 2000 * 2 ** Math.min(failures, 5));
        setState('connecting', failures <= 3 || failures % 10 === 0 ? { log: `connection closed (${code || lastError}), retrying in ${Math.round(delay / 1000)}s…` } : {});
        reconnectTimer = setTimeout(start, delay);
      }
    }
  });

  current.ev.on('groups.update', (updates) => {
    for (const g of updates) if (groupCache.has(g.id)) groupCache.set(g.id, { ...groupCache.get(g.id), ...g });
  });

  current.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      try { await onMessage(current, msg, type); } catch (e) { log('error', `WhatsApp message handling failed: ${e.message}`); }
    }
  });
}

async function groupName(s, jid) {
  if (groupCache.has(jid)) return groupCache.get(jid).subject || '';
  try {
    const meta = await s.groupMetadata(jid);
    groupCache.set(jid, meta);
    return meta.subject || '';
  } catch { return ''; }
}

function extract(content) {
  const t = getContentType(content);
  const c = content?.[t];
  switch (t) {
    case 'conversation': return { type: 'text', text: content.conversation };
    case 'extendedTextMessage': return { type: 'text', text: c.text, ctx: c.contextInfo };
    case 'imageMessage': return { type: 'image', text: c.caption ? `[Image] ${c.caption}` : '[Image]', ctx: c.contextInfo };
    case 'videoMessage': return { type: 'video', text: c.caption ? `[Video] ${c.caption}` : '[Video]', ctx: c.contextInfo };
    case 'documentMessage': return { type: 'document', text: `[Document: ${c.fileName || 'file'}]${c.caption ? ' ' + c.caption : ''}`, ctx: c.contextInfo };
    case 'audioMessage': return { type: 'audio', text: '', ctx: c.contextInfo, mimetype: c.mimetype };
    case 'stickerMessage': return { type: 'sticker', text: '[Sticker]' };
    case 'locationMessage': return { type: 'location', text: `[Location] ${c.name || ''} ${c.address || ''} https://maps.google.com/?q=${c.degreesLatitude},${c.degreesLongitude}`.trim() };
    case 'contactMessage': return { type: 'other', text: `[Contact card] ${c.displayName || ''}` };
    case 'buttonsResponseMessage': return { type: 'text', text: c.selectedDisplayText || c.selectedButtonId };
    case 'listResponseMessage': return { type: 'text', text: c.title || c.singleSelectReply?.selectedRowId };
    case 'templateButtonReplyMessage': return { type: 'text', text: c.selectedDisplayText };
    default: return null; // reactions, protocol messages, polls, etc.
  }
}

async function onMessage(s, msg, upsertType) {
  if (!msg.message || !msg.key?.remoteJid) return;
  const jid = msg.key.remoteJid;
  if (isJidStatusBroadcast(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)) return;
  if (sentIds.has(msg.key.id)) return;                          // a message this bot sent
  const ts = Number(msg.messageTimestamp || 0) * 1000;
  if (ts && ts < bootTime - 20 * 60_000) return;                 // old history, not a live message

  const content = normalizeMessageContent(msg.message);
  const ex = extract(content);
  if (!ex) return;

  const isGroup = Boolean(isJidGroup(jid));
  const alt = msg.key.remoteJidAlt;
  const pnJid = isGroup ? jid : (isPnUser(jid) ? jid : (alt && isPnUser(alt) ? alt : jid));
  const chatId = jidNormalizedUser(pnJid);
  const contactId = `wa:${chatId}`;
  const phone = !isGroup && isPnUser(chatId) ? chatId.split('@')[0] : '';
  // `me` is only set once the connection is fully open; right after a restart, queued messages can arrive earlier, so fall back to the saved login.
  const self = me ? { id: me.id, lid: me.lid } : { id: s.authState?.creds?.me?.id, lid: s.authState?.creds?.me?.lid };
  const isSelf = !isGroup && Boolean(self.id) && [jid, alt].some((j) => j && (areJidsSameUser(j, self.id) || (self.lid && areJidsSameUser(j, self.lid))));
  const settings = getSettings();

  // Voice notes → text
  if (ex.type === 'audio') {
    if (settings.voice_enabled && transcriptionProvider()) {
      try {
        const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: s.updateMediaMessage });
        const t = await transcribe(buf, ex.mimetype || 'audio/ogg');
        ex.text = t ? `🎤 ${t}` : '[Voice note — empty]';
      } catch (e) {
        log('warn', `Voice transcription failed: ${e.message}`);
        ex.text = '[Voice note — could not be transcribed]';
      }
    } else {
      ex.text = '[Voice note — transcription is off. Ask the user to type their message.]';
    }
  }
  if (ex.type === 'image' && settings.vision_enabled && visionAvailable()) {
    try {
      const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: s.updateMediaMessage });
      const cap = (ex.text || '').replace(/^\[Image\]\s*/, '');
      const d = await describeImage(buf, msg.message?.imageMessage?.mimetype || 'image/jpeg', cap);
      ex.text = `[Image sent by user. Description: ${d}]${cap ? ` Caption: ${cap}` : ''}`;
    } catch (e) { log('warn', `Image understanding failed: ${e.message}`); ex.text = (ex.text || '[Image]') + ' (I could not look at the image: ' + e.message.slice(0, 80) + ')'; }
  }
  if (!ex.text) return;

  if (msg.key.fromMe) {
    if (isSelf) {
      if (!settings.self_chat_enabled) return;
      // You are chatting with your own bot in "Message yourself".
      return handleIncoming({ channel: 'wa', chatId, contactId, phone, name: 'Me (self chat)', text: ex.text, type: ex.type, waId: msg.key.id, isSelf: true, reactRef: msg.key });
    }
    if (upsertType !== 'notify' && upsertType !== 'append') return;
    // You typed a reply on your phone → record it and pause the AI for this chat for a while.
    return recordPhoneReply({ contactId, channel: 'wa', chatId, phone, name: isGroup ? await groupName(s, jid) : '', isGroup, text: ex.text, type: ex.type, waId: msg.key.id });
  }

  if (upsertType !== 'notify') return;
  const mentioned = Boolean(me && (ex.ctx?.mentionedJid || []).some((j) => areJidsSameUser(j, me.id) || (me.lid && areJidsSameUser(j, me.lid))));
  const name = isGroup ? await groupName(s, jid) : (msg.pushName || '');
  await handleIncoming({
    channel: 'wa', chatId, contactId, phone, name,
    senderName: isGroup ? (msg.pushName || '') : '',
    text: ex.text, type: ex.type, waId: msg.key.id, isGroup, mentioned, readRef: msg.key, reactRef: msg.key,
  });
}

async function send(chatId, text) {
  if (!sock || state !== 'connected') throw new Error('WhatsApp is not connected (scan the QR code in the dashboard)');
  const messageId = generateMessageIDV2(sock.user?.id);
  remember(messageId);
  const res = await sock.sendMessage(chatId, { text }, { messageId });
  if (res?.key?.id) remember(res.key.id);
  return { id: res?.key?.id || messageId };
}

async function sendVoice(chatId, buf) {
  if (!sock || state !== 'connected') throw new Error('WhatsApp is not connected');
  const messageId = generateMessageIDV2(sock.user?.id);
  remember(messageId);
  const res = await sock.sendMessage(chatId, { audio: buf, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { messageId });
  if (res?.key?.id) remember(res.key.id);
  return { id: res?.key?.id || messageId };
}

async function sendMedia(chatId, kind, buf, caption = '', mimetype = '') {
  if (!sock || state !== 'connected') throw new Error('WhatsApp is not connected');
  const messageId = generateMessageIDV2(sock.user?.id);
  remember(messageId);
  const payload = kind === 'video'
    ? { video: buf, caption, mimetype: mimetype || 'video/mp4' }
    : { image: buf, caption, mimetype: mimetype || 'image/jpeg' };
  const res = await sock.sendMessage(chatId, payload, { messageId });
  if (res?.key?.id) remember(res.key.id);
  return { id: res?.key?.id || messageId };
}

async function react(chatId, key, emoji) {
  if (!sock || state !== 'connected' || !key) return;
  await sock.sendMessage(chatId, { react: { text: emoji, key } });
}

async function typing(chatId, on) {
  if (!sock || state !== 'connected') return;
  await sock.sendPresenceUpdate(on ? 'composing' : 'paused', chatId);
}

async function markRead(_chatId, key) {
  if (!sock || state !== 'connected') return;
  await sock.readMessages([key]);
}

export async function logout() {
  stopping = true;
  clearTimeout(reconnectTimer);
  try { await sock?.logout(); } catch { /* already closed */ }
  try { sock?.end(undefined); } catch { /* ignore */ }
  fs.rmSync(config.authDir, { recursive: true, force: true });
  me = null;
  setState('disconnected', { log: 'logged out and session removed' });
  setTimeout(start, 1000);
}

export async function restart() {
  stopping = true;
  clearTimeout(reconnectTimer);
  try { sock?.end(undefined); } catch { /* ignore */ }
  setTimeout(start, 500);
}

/** Link with an 8-character code instead of scanning a QR (phone number with country code, digits only). */
export async function pairingCode(phone) {
  if (!sock) throw new Error('WhatsApp is not started');
  if (sock.authState.creds.registered) throw new Error('Already linked. Log out first to link another number.');
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length < 8) throw new Error('Enter the full number with country code, e.g. 919876543210');
  // A pairing code dies with the connection it was requested on, and an idle connection is dropped ~2.5 min after it starts.
  // So always request the code on a brand-new connection to get the full lifetime.
  await restart();
  for (let i = 0; i < 40 && !(sock && !sock.authState.creds.registered && state !== 'disconnected' && sock.ws?.isOpen); i++) await new Promise((r) => setTimeout(r, 250));
  await new Promise((r) => setTimeout(r, 1500));
  return sock.requestPairingCode(digits);
}

/** Check if a phone number is on WhatsApp and return its chat id. */
export async function resolveNumber(phone) {
  if (!sock || state !== 'connected') throw new Error('WhatsApp is not connected');
  const digits = String(phone).replace(/\D/g, '');
  const [r] = (await sock.onWhatsApp(digits)) || [];
  if (!r?.exists) throw new Error(`+${digits} is not on WhatsApp`);
  return jidNormalizedUser(r.jid);
}

registerChannel('wa', { send, typing, markRead, react, sendVoice, sendMedia, status });
