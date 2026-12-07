# Integrating any project with the WhatsApp Agent

Your project calls the bot over HTTP; the bot delivers WhatsApp messages (text + photo + video)
to the numbers you routed. Camera alerts, order notifications, error alarms — same contract.

```
your project ──HTTP──▶ bot  POST /api/alerts ──▶ WhatsApp (template message + screenshot + video)
```

## 1. One-time setup

1. **Create an integration key.** Dashboard → Alerts → Integration keys → New key (or use the env `INTEGRATION_API_KEY`).
   A key has scopes: `alert` (POST /api/alerts), `ask`, `send`, `status`. Keys are rate-limited per minute.
2. **Create a template per alert type.** Dashboard → Alerts → Add template, e.g.
   - name: `camera_person`
   - text: `Camera {camera}: person detected at {time} — {reason}`
   Placeholders in `{curly}` brackets come from your `values`. `{time}` and `{date}` (IST) are built in.
3. **Route recipients.** Settings → Alert routing (JSON). Per project and alert type:

   ```json
   {
     "home_cam": {
       "camera_person": { "to": ["self", "91XXXXXXXXXX"] },
       "*":             { "to": ["self"] }
     }
   }
   ```

   Recipients can be `"self"` (your own chat), a phone number in digits, or `"role:admin"`.
   **Only your self chat or allow-listed numbers can receive alerts** — the bot can never message strangers.
   A per-call `"to"` field overrides routing.

## 2. API contract

`POST /api/alerts` — header `x-api-key: <key>`.

JSON body (no media):

```json
{
  "project": "home_cam",
  "type": "camera_person",
  "template": "camera_person",
  "values": { "camera": "Front door", "reason": "person detected" }
}
```

Multipart form (with media): same fields as form fields, plus files:

- `screenshot` — an image file (jpg/png), shown as a photo
- `video` — a short clip (mp4, max 25 MB), shown as a video

`text` can replace `template`+`values` for a raw message. `type` defaults to the template name.
Add `"record_only": true` to store the alert (and media) in the history/gallery without sending anything to WhatsApp.

**Response** `200`:

```json
{ "ok": true, "delivered_to": ["wa:91…@s.whatsapp.net"], "skipped": [], "status": "sent", "alert_id": 42 }
```

- `"status": "deduped"` — a repeat alert was suppressed inside the dedupe window. It is logged
  in history, not re-sent. Camera alerts (any alert whose `values` include `camera`) dedupe
  **per camera**: the same camera cannot spam WhatsApp even if the message text differs
  (e.g. a `{time}` placeholder) or the calling app has no cooldown of its own. Other alerts
  dedupe on project + type + message text. Window: default 300 s (Settings → Alert dedupe
  window), overridable per alert type with `"dedupe_seconds"` in Alert routing.
- `"status": "recorded"` — sent with `record_only: true`: the evidence is stored in the alert
  history/gallery but **nothing is sent to WhatsApp**. Use it for live dashboard thumbnails.
- `"status": "partial"` — some recipients failed; the bot retries them in the background (15 s and 60 s).
- `403` — no allowed recipient. `401` — bad/missing key. `429` — rate limit. `400` — bad body.

Other endpoints (same auth): `POST /api/ask {question}` (scope `ask`),
`POST /api/messages {phone, text}` (scope `send`), `GET /api/ext/status` (scope `status`).

Every call and every alert is logged: dashboard → Alerts → Recent alerts, and Activity log.

## 3. SDK (recommended)

Copy `sdk/whatsapp-agent-client.js` into your project — one file, no dependencies (Node 18+):

```js
import { WhatsAppAgent } from './whatsapp-agent-client.js';

const bot = new WhatsAppAgent({
  baseUrl: 'http://127.0.0.1:3000',   // where the bot runs
  apiKey: process.env.WA_AGENT_KEY,   // integration key
});

await bot.alert({
  project: 'home_cam',
  type: 'camera_person',
  template: 'camera_person',
  values: { camera: 'Front door', reason: 'person detected' },
  screenshot: { path: './snapshot.jpg' },   // optional
  video: { path: './clip.mp4' },            // optional
});
```

The SDK retries network errors and 5xx with backoff (server-side dedupe prevents double alerts).
4xx errors (bad key, unknown template) throw immediately.

## 4. Copy-paste example

`examples/camera-alert.js` is a working camera-alert script: on a detection it captures nothing
fancy — you give it the snapshot/clip paths your camera stack already produces — and raises the alert.

```bash
WA_AGENT_KEY=wak_… node examples/camera-alert.js
```

## 5. curl (any language)

```bash
curl -X POST http://127.0.0.1:3000/api/alerts \
  -H "x-api-key: $WA_AGENT_KEY" \
  -F project=home_cam -F type=camera_person -F template=camera_person \
  -F 'values={"camera":"Front door","reason":"person detected"}' \
  -F screenshot=@snapshot.jpg -F video=@clip.mp4
```

Note: if the bot and your project run on different machines, the bot needs a reachable URL
(same machine, LAN IP, or hosted). The contract is identical either way.
