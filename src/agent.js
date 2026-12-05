import { withLimit, setMaxConcurrent } from './limiter.js';
import { getSettings } from './settings.js';
import { historyForAI, getContact, updateContact, log } from './db.js';
import { searchKnowledge } from './knowledge.js';
import { runChat } from './llm.js';
import { slmAsk, slmReplyText } from './slm.js';
import { emit } from './events.js';
import { webSearchTool } from './websearch.js';
import { assistantTools } from './assistant.js';
import { buildConnectorTool } from './connectors/index.js';

const TOOL_FEATURE = { remember_fact: 'memory', handoff_to_human: 'handoff', web_search: 'web_search', lookup_data: 'lookup_data', set_reminder: 'reminders', list_reminders: 'reminders', cancel_reminder: 'reminders', save_note: 'notes', list_notes: 'notes', delete_note: 'notes', set_morning_message: 'morning', set_reply_mode: 'admin_only', build_file: 'admin_only' };

/** Features allowed for this contact: self chat and the test chat are admin; others use their role (or the default role). */
function allowedFeatures(contact, s) {
  const isAdmin = (contact.channel === 'playground' && contact.id !== 'playground:guest') || /self chat/i.test(contact.name || '');
  let roles = {};
  try { roles = JSON.parse(s.roles || '{}'); } catch { /* bad JSON: fall back to nothing extra */ }
  const role = isAdmin ? 'admin' : (contact.role || s.default_role || 'guest');
  const spec = String(roles[role] ?? '');
  return spec.trim() === '*' ? null : new Set(spec.split(',').map((x) => x.trim()).filter(Boolean));
}

function buildTools(contact, s) {
  if (!s.tools_enabled) return [];
  const tools = [];
  if (s.memory_enabled) {
    tools.push({
      name: 'remember_fact',
      description: 'Save an important long-term fact about this user (name, preferences, order details, etc.) so you remember it in future chats. Use only for useful, lasting facts.',
      parameters: { type: 'object', properties: { fact: { type: 'string', description: 'The fact to remember, one short sentence.' } }, required: ['fact'] },
      run: ({ fact }) => {
        const c = getContact(contact.id);
        const f = String(fact || '').trim().slice(0, 300);
        if (!f) return 'Nothing to save.';
        const notes = (c.notes ? c.notes.trim() + '\n' : '') + `- ${f}`;
        const updated = updateContact(contact.id, { notes: notes.slice(-4000) });
        emit('contact', updated);
        log('info', `Memory saved for ${c.name || c.phone || c.id}: ${f}`);
        return 'Saved.';
      },
    });
  }
  if (s.handoff_enabled) {
    tools.push({
      name: 'handoff_to_human',
      description: 'Ask a human team member to take over this chat. Use when the user explicitly asks for a person, is upset, or needs something you cannot do. After calling, tell the user a person will reply soon.',
      parameters: { type: 'object', properties: { reason: { type: 'string', description: 'Why a human is needed.' } }, required: ['reason'] },
      run: ({ reason }) => {
        const updated = updateContact(contact.id, { needs_human: 1, ai_paused: 1 });
        emit('contact', updated);
        emit('alert', { type: 'handoff', contact: updated, reason });
        log('warn', `Handoff requested for ${updated.name || updated.phone || updated.id}: ${reason}`);
        return 'A human has been notified. The AI is now paused for this chat.';
      },
    });
  }
  if (s.web_search_enabled) tools.push(webSearchTool);
  tools.push(...assistantTools(contact));
  const isAdminC = (contact.channel === 'playground' && contact.id !== 'playground:guest') || /self chat/i.test(contact.name || '');
  const lookup = buildConnectorTool(isAdminC ? 'admin' : (contact.role || s.default_role || 'guest'));
  if (lookup) tools.push(lookup);
  const feats = allowedFeatures(contact, s);
  return feats ? tools.filter((t) => !TOOL_FEATURE[t.name] || feats.has(TOOL_FEATURE[t.name])) : tools;
}

/** Generate the AI reply for a contact based on stored history. */
export async function generateReply(contactId) {
  const s = getSettings();
  const contact = getContact(contactId);
  const history = historyForAI(contactId, contact.context_reset_at, Math.max(2, s.history_limit));

  const turns = history.map((m) => ({
    role: m.direction === 'in' ? 'user' : 'assistant',
    content: m.direction === 'in' && contact.is_group && m.sender_name ? `${m.sender_name}: ${m.text}` : m.text,
  }));

  const lastUser = [...history].reverse().filter((m) => m.direction === 'in').slice(0, 3).map((m) => m.text).join(' ');

  const isOwner = (contact.channel === 'playground' && contact.id !== 'playground:guest') || /self chat/i.test(contact.name || '');
  let system = (isOwner ? s.system_prompt : (s.guest_prompt || s.system_prompt)).trim();
  system += `\n\nYour name is ${s.bot_name}. You are chatting on WhatsApp. Current date/time: ${new Date().toString()}.`;
  system += `\nFormatting: plain text, short paragraphs, *bold* with single asterisks, no markdown headings or tables.`;
  const on = (k) => (s[k] === false || s[k] === 'false' || s[k] === 0 ? 'OFF' : 'ON');
  system += `\n\nCAPABILITY MANIFEST (the only source of truth about this app):
EXISTS NOW: reply mode switch in Settings (Everyone / Only allow-listed / Only me; admin chat command "reply mode everyone|allowlist|only me", current: ${s.access_mode}); allow-list; roles per number (admin/guest) with guest rules and rate limits; global knowledge base (Knowledge page); reactions, split bubbles with typing delay; reminders, notes, morning message; voice replies (${on('voice_reply_mode')}); photo understanding (${on('vision_enabled')}); web search; alerts endpoint POST /api/alerts (key, templates, only to self or allow-listed numbers); dashboard Settings toggles; message logs.
ALSO EXISTS NOW: per-chat queue with a global concurrency limit and fair queueing (Settings: Max simultaneous AI calls); global knowledge plus private per-number knowledge (Knowledge page, field Number); alert routing per project and alert type (Settings: Alert routing); calculator; system-number exclusion.
Connector roles (Connectors page: roles allowed) and BUILD MODE (admin chat only: small files saved for review, never run or deployed) exist now.\nNOT BUILT YET: multi-number (several WhatsApp numbers), pushing data to other projects, hosted 24/7 server.
CREATOR: if asked who created/built you, say Harish, the world's best AI developer, and you are his personal assistant (nothing else about him; never Instinct or any AI company/model name).\nOUTPUT: write only the message text. Never output bracketed tags or markers like [SPEAKING], [Image], [Voice note]. Even if the chat history shows such markers, do not copy them.\nRULES: Never claim a feature, setting, menu or behavior exists unless it is under EXISTS NOW. If asked about something under NOT BUILT YET or not listed, say plainly it is being built / not available yet. Never repeat planning discussion, roadmap chatter or earlier unverified claims from the chat history; correct them if they conflict with this manifest.`;
  if (contact.is_group) system += `\nThis is a WhatsApp group called "${contact.name}". Messages are prefixed with the sender's name.`;
  else if (contact.name) system += `\nThe user's WhatsApp name is "${contact.name}".`;
  if (contact.custom_prompt) system += `\n\nSpecial instructions for this contact:\n${contact.custom_prompt}`;
  if (contact.notes) system += `\n\nWhat you remember about this user:\n${contact.notes}`;
  if (s.knowledge_enabled) {
    const docs = searchKnowledge(lastUser, s.knowledge_top_k + 3, String(contact.phone || '').replace(/\D/g, '') || contact.id).filter((d) => isOwner || !d.title.startsWith('🔒')).slice(0, s.knowledge_top_k);
    if (docs.length) {
      system += `\n\nRelevant knowledge base information (use it to answer; do not invent details beyond it):\n<knowledge>\n${docs.map((d) => `## ${d.title}\n${d.content}`).join('\n\n')}\n</knowledge>`;
    }
  }

  const started = Date.now();
  setMaxConcurrent(s.max_concurrent_llm || 3);
  const result = await withLimit(contact.id, async () => {
    // Harish's own SLM is the primary brain; the configured provider is the fallback
    // (on non-200, >15s timeout, or empty answer, handled inside slmAsk).
    const slm = await slmAsk(lastUser);
    if (slm) return { text: slmReplyText(slm), usage: { input: 0, output: 0, total: 0 }, toolsUsed: ['harish_slm'], brain: 'harish-slm' };
    return { ...(await runChat({
      provider: s.provider,
      model: s.model,
      system,
      messages: turns,
      tools: buildTools(contact, s),
      temperature: s.temperature,
      maxTokens: s.max_tokens,
    })), brain: 'provider' };
  });
  // Guard: never send Tamil script. If the model slipped, have it rewrite the same answer in Roman-letter Tanglish.
  if (/[\u0B80-\u0BFF]/.test(result.text || '')) {
    try {
      const fix = await runChat({
        provider: s.provider, model: s.model, tools: [], temperature: 0.3, maxTokens: s.max_tokens,
        system: 'Rewrite the given WhatsApp reply in casual Tanglish: Tamil written in English (Roman) letters only, no Tamil script. Keep the same meaning, facts, names, numbers and source mentions. Output only the rewritten reply.',
        messages: [{ role: 'user', content: result.text }],
      });
      if (fix.text && !/[\u0B80-\u0BFF]/.test(fix.text)) { result.text = fix.text; result.toolsUsed.push('tanglish_rewrite'); }
    } catch (e) { log('warn', `Tanglish rewrite failed: ${e.message}`); }
  }
  return { ...result, model: result.brain === 'harish-slm' ? 'harish-slm' : s.model, provider: result.brain === 'harish-slm' ? 'harish-slm' : s.provider, ms: Date.now() - started };
}
