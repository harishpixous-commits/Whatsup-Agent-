// Free image understanding via NVIDIA build.nvidia.com vision model (needs NVIDIA_API_KEY).
const MODEL = process.env.VISION_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b';
export const visionAvailable = () => Boolean(process.env.NVIDIA_API_KEY);

export async function describeImage(buffer, mimetype = 'image/jpeg', hint = '') {
  if (!visionAvailable()) throw new Error('no vision key');
  const body = {
    model: MODEL, max_tokens: 900, temperature: 0.2,
    messages: [{ role: 'user', content: [
      { type: 'text', text: `Describe this image for a chat assistant in 3-5 plain sentences. Read out any visible text exactly. ${hint ? 'User caption: ' + hint : ''}` },
      { type: 'image_url', image_url: { url: `data:${mimetype};base64,${buffer.toString('base64')}` } },
    ] }],
  };
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 40000);
  try {
    const r = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${process.env.NVIDIA_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal });
    const j = await r.json();
    const text = j?.choices?.[0]?.message?.content;
    if (!r.ok || !text) throw new Error(j?.detail || j?.error?.message || `vision HTTP ${r.status}`);
    return text.trim();
  } finally { clearTimeout(t); }
}
