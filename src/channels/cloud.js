// Official Meta WhatsApp Cloud API channel (optional).
// Needs a Meta developer app + WhatsApp product, a public HTTPS URL for the webhook.
import crypto from 'node:crypto';
import express from 'express';
import { config } from '../config.js';
import { getSettings } from '../settings.js';
import { log } from '../db.js';
import { transcribe, transcriptionProvider } from '../llm.js';
import { handleIncoming } from '../pipeline.js';
import { registerChannel } from './index.js';

const c = config.cloud;
const graph = (p) => `https://graph.facebook.com/${c.apiVersion}/${p}`;
const seen = new Set();

async function api(path, body, method = 'POST') {
  const res = await fetch(graph(path), {
    method,
    headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.message || `HTTP ${res.status}`);
  return json;
}

async function downloadMedia(mediaId) {
  const meta = await api(mediaId, null, 'GET');
  const res = await fetch(meta.url, { headers: { authorization: `Bearer ${c.token}` } });
  if (!res.ok) throw new Error(`media download ${res.status}`);
  return { buffer: Buffer.from(await res.arrayBuffer()), mimetype: meta.mime_type };
}

async function send(to, text) {
  const r = await api(`${c.phoneNumberId}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body: text, preview_url: true } });
  return { id: r.messages?.[0]?.id };
}

// Cloud API marks a message read and can show "typing…" in one call.
async function markRead(_to, messageId) {
  await api(`${c.phoneNumberId}/messages`, { messaging_product: 'whatsapp', status: 'read', message_id: messageId, typing_indicator: { type: 'text' } });
}

function extract(m) {
  switch (m.type) {
    case 'text': return { type: 'text', text: m.text?.body };
    case 'image': return { type: 'image', text: m.image?.caption ? `[Image] ${m.image.caption}` : '[Image]' };
    case 'video': return { type: 'video', text: m.video?.caption ? `[Video] ${m.video.caption}` : '[Video]' };
    case 'document': return { type: 'document', text: `[Document: ${m.document?.filename || 'file'}]` };
    case 'audio': return { type: 'audio', text: '', mediaId: m.audio?.id };
    case 'location': return { type: 'location', text: `[Location] ${m.location?.name || ''} https://maps.google.com/?q=${m.location?.latitude},${m.location?.longitude}` };
    case 'interactive': return { type: 'text', text: m.interactive?.button_reply?.title || m.interactive?.list_reply?.title };
    case 'button': return { type: 'text', text: m.button?.text };
    case 'sticker': return { type: 'sticker', text: '[Sticker]' };
    default: return null;
  }
}

export function cloudRouter() {
  const r = express.Router();

  // Webhook verification (Meta calls this once when you save the webhook URL).
  r.get('/', (req, res) => {
    if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === c.verifyToken) {
      log('info', 'Cloud API webhook verified');
      return res.status(200).send(req.query['hub.challenge']);
    }
    res.sendStatus(403);
  });

  r.post('/', async (req, res) => {
    if (!c.appSecret && process.env.ALLOW_UNSIGNED_WEBHOOK !== 'true') {
      log('warn', 'Cloud API webhook ignored: set CLOUD_APP_SECRET so messages can be verified as coming from Meta');
      return res.sendStatus(401);
    }
    if (c.appSecret) {
      const sig = req.get('x-hub-signature-256') || '';
      const expected = 'sha256=' + crypto.createHmac('sha256', c.appSecret).update(req.rawBody || '').digest('hex');
      if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
        log('warn', 'Cloud API webhook: bad signature, ignored');
        return res.sendStatus(401);
      }
    }
    res.sendStatus(200); // answer Meta immediately
    try {
      for (const entry of req.body?.entry || []) {
        for (const change of entry.changes || []) {
          const v = change.value || {};
          const names = Object.fromEntries((v.contacts || []).map((x) => [x.wa_id, x.profile?.name || '']));
          for (const m of v.messages || []) {
            if (seen.has(m.id)) continue;
            seen.add(m.id); if (seen.size > 5000) seen.delete(seen.values().next().value);
            const ex = extract(m);
            if (!ex) continue;
            if (ex.type === 'audio') {
              const s = getSettings();
              if (s.voice_enabled && transcriptionProvider() && ex.mediaId) {
                try {
                  const media = await downloadMedia(ex.mediaId);
                  ex.text = `🎤 ${await transcribe(media.buffer, media.mimetype)}`;
                } catch (e) { log('warn', `Voice transcription failed: ${e.message}`); ex.text = '[Voice note — could not be transcribed]'; }
              } else ex.text = '[Voice note — transcription is off. Ask the user to type their message.]';
            }
            if (!ex.text) continue;
            await handleIncoming({
              channel: 'cloud', chatId: m.from, contactId: `cloud:${m.from}`, phone: m.from, name: names[m.from] || '',
              text: ex.text, type: ex.type, waId: m.id, readRef: m.id,
            });
          }
        }
      }
    } catch (e) { log('error', `Cloud webhook error: ${e.message}`); }
  });
  return r;
}

export const status = () => ({ enabled: c.enabled, phoneNumberId: c.phoneNumberId, webhookVerifyTokenSet: Boolean(c.verifyToken) });

if (c.enabled) registerChannel('cloud', { send, markRead, status });
