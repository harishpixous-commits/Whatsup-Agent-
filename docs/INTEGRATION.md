# Integration and extension guide

This agent is a small Node app (no build step) that can be dropped into any project folder or run as its own service.

## Layers (where things live)
| Layer | Files | Job |
|---|---|---|
| Channels | `src/channels/*.js` | Talk to WhatsApp (Web/Baileys, Cloud API). Each channel registers `send`, `typing`, `react`, `sendVoice`. |
| Pipeline | `src/pipeline.js` | Rules (allow-list, takeover), batching, calls the agent, sends bubbles, reactions, voice. |
| Agent core | `src/agent.js`, `src/llm.js` | Builds the prompt, calls the model, runs tools. |
| Tools | `src/agent.js` (`buildTools`), `src/assistant.js`, `src/websearch.js`, `src/connectors/` | Things the model can do: reminders, notes, web search, read project data. |
| Settings | `src/settings.js` | Every on/off switch and default. Edited in Dashboard, Settings. |
| Config | `.env` | Keys and secrets only. Copy `.env.example`. |

## Add a tool (about 10 lines)
In `src/assistant.js` (or a new file) return an object and push it in `buildTools`:
```js
{
  name: 'get_weather_note',
  description: 'When to use this tool, in one sentence.',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  run: async ({ city }) => `Weather for ${city}: ...`   // return a short string
}
```
Add a Settings switch in `src/settings.js` and `public/app.js` if the tool should be toggled.

## Add a project connector (read-only data for chat)
Dashboard, Connectors, New. Types: `http` (GET a JSON URL with a token), `sqlite`, `postgres`, `folder`. Give it a name and a saved SELECT or URL. The model calls `lookup_data` when you ask "camera status" or "today's orders". Connectors are read-only and secrets are masked in the UI.

## Push alerts from any project
Set `INTEGRATION_API_KEY` in `.env` (16+ characters). Then:

`POST /api/alerts` with header `x-api-key: <key>`, JSON body `{ "to": "self" | "91XXXXXXXXXX", "text": "..." }` or `{ "to": "self", "template": "camera_motion", "values": { "camera": "Gate", "time": "3:21 PM" } }`.
- Only delivered to the self chat or allow-listed numbers (otherwise `403`). Limit: 30 per minute (`429`).
- Templates are edited in Settings, "Alert templates (JSON)": `{"name":"text with {placeholders}"}`.

Python:
```python
import requests
requests.post("https://YOUR-HOST/api/alerts", headers={"x-api-key": KEY},
              json={"to": "self", "template": "order_new",
                    "values": {"id": 42, "customer": "Ravi", "amount": "Rs 1,200"}}, timeout=10)
```
.NET:
```csharp
var http = new HttpClient();
http.DefaultRequestHeaders.Add("x-api-key", key);
await http.PostAsJsonAsync("https://YOUR-HOST/api/alerts", new { to = "self", text = "Build finished" });
```
Angular / JS:
```ts
this.http.post('https://YOUR-HOST/api/alerts', { to: 'self', text: 'New signup' }, { headers: { 'x-api-key': key } }).subscribe();
```
Call alerts from your server, not from browser code, so the key stays secret.

Other endpoints (dashboard login cookie required): `POST /api/send`, `GET /api/contacts`, `GET/PUT /api/settings`, `GET /api/logs`, `GET /health` (no login).

## Deploy
- Docker: `docker compose up -d` (restart policy is `unless-stopped`). Keep the `data/` volume: it holds the database and the WhatsApp login.
- No Docker: `npm install && npm start`, run under systemd with `Restart=always`.
- Never run two copies on the same WhatsApp login (the phone logs one of them out).
- A public URL is needed only for push alerts and the Cloud API webhook.
