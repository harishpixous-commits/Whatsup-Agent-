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

## Use the agent as an API (any project can call it)
Base URL: `https://YOUR-HOST` (needs a public URL, see Deploy). Every call sends the header `x-api-key: wak_...`.

**Create a key** (dashboard login required; the key is shown ONCE, only its hash is stored):
`POST /api/api-keys` `{ "name": "shop_site", "scopes": ["alert","ask"], "rate_per_min": 30 }`. List: `GET /api/api-keys`. Disable: `PUT /api/api-keys/{id}` `{ "enabled": false }`. Delete: `DELETE /api/api-keys/{id}`. Request log: `GET /api/api-logs`.

| Scope | Endpoint | What it does |
|---|---|---|
| `alert` | `POST /api/alerts` | Push an alert to the owner chat or allow-listed numbers. Routing by project and type (Settings, Alert routing). |
| `ask` | `POST /api/ask` | Ask the agent a question. The reply comes back in the HTTP response, it is not sent on WhatsApp. Runs with guest rules (no owner info), separate memory per `session`. |
| `send` | `POST /api/messages` | Send a text to `self` or an allow-listed number. Any other number gets `403`. |
| `status` | `GET /api/ext/status` | `{ok, whatsapp, reply_mode, ai_enabled, uptime_s}` |

Safety: a key only works on the endpoints of its scopes (`403` otherwise), is rate limited per key (`429`), every call is logged (key name, path, status, time, no bodies). Sending to numbers that are not on the allow-list is always refused. Keys cannot reach any dashboard route. The old `INTEGRATION_API_KEY` in `.env` still works with `alert` and `status` scopes only.

### OpenAPI (summary)
```yaml
openapi: 3.0.3
info: { title: WhatsApp AI Agent API, version: "6" }
security: [ { ApiKey: [] } ]
components: { securitySchemes: { ApiKey: { type: apiKey, in: header, name: x-api-key } } }
paths:
  /api/ask:
    post:
      summary: Ask the agent (reply returned, not sent on WhatsApp)
      requestBody: { content: { application/json: { schema: { type: object, required: [text], properties: { text: { type: string, maxLength: 2000 }, session: { type: string } } } } } }
      responses: { "200": { description: "{ok, session, reply}" }, "401": {}, "403": {}, "429": {} }
  /api/alerts:
    post:
      summary: Push an alert
      requestBody: { content: { application/json: { schema: { type: object, properties: { project: { type: string }, type: { type: string }, text: { type: string }, template: { type: string }, values: { type: object }, to: { oneOf: [ { type: string }, { type: array, items: { type: string } } ] } } } } } }
      responses: { "200": { description: "{ok, delivered_to[], skipped[]}" }, "403": { description: "no recipient is self or allow-listed" } }
  /api/messages:
    post:
      summary: Send to self or an allow-listed number
      requestBody: { content: { application/json: { schema: { type: object, required: [to, text], properties: { to: { type: string }, text: { type: string } } } } } }
      responses: { "200": {}, "403": { description: "not allow-listed" } }
  /api/ext/status:
    get: { summary: Bot status, responses: { "200": { description: "{ok, whatsapp, reply_mode, ai_enabled, uptime_s}" } } }
```

### curl
```bash
curl -s https://YOUR-HOST/api/ext/status -H "x-api-key: $KEY"
curl -s https://YOUR-HOST/api/ask -H "x-api-key: $KEY" -H "content-type: application/json" \
     -d '{"text":"2+2*3 evlo?","session":"web-user-42"}'
curl -s https://YOUR-HOST/api/alerts -H "x-api-key: $KEY" -H "content-type: application/json" \
     -d '{"project":"cams","type":"motion","text":"Motion at Gate 3:21 PM"}'
curl -s https://YOUR-HOST/api/messages -H "x-api-key: $KEY" -H "content-type: application/json" \
     -d '{"to":"919876543210","text":"Your order is ready"}'
```

### Python
```python
import requests
H = {"x-api-key": KEY}
r = requests.post("https://YOUR-HOST/api/ask", headers=H, json={"text": "Shop timings enna?", "session": "u42"}, timeout=60)
print(r.json()["reply"])
requests.post("https://YOUR-HOST/api/alerts", headers=H, json={"project": "shop", "type": "order_new", "template": "order_new",
              "values": {"id": 42, "customer": "Ravi", "amount": "Rs 1,200"}}, timeout=10)
```

### .NET
```csharp
var http = new HttpClient { BaseAddress = new Uri("https://YOUR-HOST") };
http.DefaultRequestHeaders.Add("x-api-key", key);
var res = await http.PostAsJsonAsync("/api/ask", new { text = "Build status?", session = "ci" });
var reply = (await res.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("reply").GetString();
await http.PostAsJsonAsync("/api/alerts", new { project = "ci", type = "build", text = "Build finished" });
```

### Angular / TypeScript
Call this from YOUR backend, or through an Angular server-side proxy. Do not put the key in browser code.
```ts
// service on the server side (Node/Nest/SSR)
const r = await fetch(`${HOST}/api/ask`, { method: 'POST',
  headers: { 'x-api-key': process.env.AGENT_KEY!, 'content-type': 'application/json' },
  body: JSON.stringify({ text: 'Hello', session: userId }) });
const { reply } = await r.json();
```
Angular HttpClient (backend-for-frontend route `/api/agent/ask` on your own server, which adds the key):
```ts
this.http.post<{ reply: string }>('/api/agent/ask', { text, session }).subscribe(r => this.answer = r.reply);
```

### Alerts routing and templates
Settings, "Alert routing (JSON)": `{"project":{"type":{"to":["self","91XXXXXXXXXX","role:admin"]},"*":{"to":["self"]}}}`. Only self or allow-listed numbers receive alerts. Templates: Settings, "Alert templates (JSON)": `{"name":"text with {placeholders}"}`.

## Deploy
- Docker: `docker compose up -d` (restart policy is `unless-stopped`). Keep the `data/` volume: it holds the database and the WhatsApp login.
- No Docker: `npm install && npm start`, run under systemd with `Restart=always`.
- Never run two copies on the same WhatsApp login (the phone logs one of them out).
- A public URL is needed only for push alerts and the Cloud API webhook.

## Public URL
Other projects on other servers can only call the API when this app has a public HTTPS URL (a hosted server or a tunnel). On a laptop or a sandbox it is reachable only locally. Put it behind HTTPS and keep the keys server-side.
