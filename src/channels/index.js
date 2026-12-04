// Registry of messaging channels. Each channel implements:
//   send(chatId, text) -> Promise<{ id?: string }>
//   typing?(chatId, on) -> Promise<void>
//   markRead?(chatId, rawRef) -> Promise<void>
//   status() -> object
const channels = new Map();

export const registerChannel = (name, impl) => channels.set(name, impl);
export const getChannel = (name) => channels.get(name);
export const allChannels = () => [...channels.entries()];

/** WhatsApp uses *bold*, _italic_, ~strike~. Convert common Markdown from the model. */
export function toWhatsAppFormat(text) {
  return String(text)
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/~~(.+?)~~/g, '~$1~')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1: $2')
    .trim();
}

/** Split long replies into WhatsApp-sized chunks at paragraph / sentence boundaries. */
export function splitMessage(text, max = 3500) {
  const out = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf('. ', max) + 1;
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}
