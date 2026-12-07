# 💬 WhatsApp AI Agent

Chat with your own AI agent on WhatsApp, with a web dashboard where you control everything: chats, memory, knowledge, settings and data.

![Chats](docs/chats.png)

---

## 🇮🇳 Tamil quick start (Tanglish)

1. **Node.js install pannunga** (version 22.13 or above — LTS 24 best) → https://nodejs.org
2. Indha folder-la:
   - **Windows:** `start.bat` double-click pannunga (athuvé setup + start)
   - **Mac/Linux:** `./start.sh`
   - Illa manual-a: `npm run setup` pin `npm start`
3. Setup unga **admin password + integration key** generate panni `.env` la pottu kaatum. Oru AI key mattum neenga podanum: **free-a `GROQ_API_KEY`** (https://console.groq.com/keys) — `.env` open panni paste pannunga.
4. Browser-la **http://localhost:3000** open pannunga → admin password podunga.
5. **WhatsApp link panna (2 vazhi):**
   - **Phone code (easy):** Overview page-la phone number podunga (example: 91XXXXXXXXXX) → oru code varum → phone-la **WhatsApp → Settings → Linked devices → Link a device → "Link with phone number instead"** → code type pannunga. ✅
   - **QR code:** Overview page-la QR varum → **WhatsApp → Settings → Linked devices → Link a device** → scan.
6. **Chat panna:**
   - Unga number-ku yaaravadhu message anuppina → AI auto-a reply pannum.
   - **Oru phone mattum irundha?** WhatsApp-la unga own **"Message yourself"** chat-la type pannunga → AI anga reply pannum.
   - Dashboard-la **Test chat** la kooda try pannalam.
7. Neenga phone-la reply pannina, andha chat-ku AI 30 nimisham amaidhiya irukkum (human takeover). Settings-la maathalam.

Unga business details (timings, price list, FAQ) ellam **Knowledge** page-la podunga. AI adha use panni correct-a answer pannum.

### 🔔 Unga vera projects-lendhu WhatsApp alerts (camera, orders, errors)

Vera project-lendhu message + photo + video WhatsApp-ku anuppalam — camera alerts, puthu order, error alarm ellam:

1. **Template podunga:** Dashboard → **Alerts** → Add template. Example name `camera_person`, text: `Camera {camera}: person detected at {time} — {reason}`.
2. **Key podunga:** Dashboard → **Alerts** → Integration keys → New key (scope: `alert`). Key oru thadava mattum kaatum — copy pannunga.
3. **Project-la irundhu call:** `POST http://localhost:3000/api/alerts`, header `x-api-key: UNGA_KEY`. Copy-paste example: `examples/camera-alert.js`. Full guide (Node SDK, Python, curl): **docs/INTEGRATION.md**.
4. Alert unga WhatsApp-ku varum (yaarukku anuppanum nu Settings → **Alert routing** la maathalam). Same alert repeat-a vantha dedupe pannum; send fail aana auto retry; history ellam Alerts page-la theriyum.

**Local test (project illaama verify panna):**
```bash
WA_AGENT_KEY=unga_key node examples/camera-alert.js
```

---

## ✨ Features

| | |
|---|---|
| **Two ways to connect** | **WhatsApp Web (QR scan)**: works with any normal or Business number, no Meta account needed. **Official Cloud API**: optional, for verified businesses. Both can run at once. |
| **Any AI** | Groq, OpenAI, Claude, Gemini, OpenRouter, Ollama (local and free) or any OpenAI-compatible API. Switch from the dashboard. A **Load list** button shows the models your key can use. |
| **Self-chat mode** | Talk to your AI in your own “Message yourself” chat, so you only need one phone. |
| **Remembers people** | Long-term memory per contact. The AI saves facts itself, and you can view and edit them. |
| **Knowledge base** | Add facts or import `.txt`/`.md` files. The most relevant entries go to the AI with each question. Works for Tamil and other scripts too. |
| **Voice notes** | Voice messages are transcribed with Whisper (needs a Groq or OpenAI key). |
| **Human handoff** | The AI can flag “needs a human” and pause itself. You get an alert in the dashboard. |
| **Human takeover** | When you reply yourself (phone or dashboard), the AI pauses for that chat. |
| **Message batching** | If someone sends 3 quick messages, the AI waits and answers all of them in one reply. |
| **Full control** | Pause the AI per chat or for everyone, block contacts, use an allow list, reply in groups only when mentioned, set daily reply limits, add per-contact instructions, and let users send `/reset`. |
| **Your data** | Everything is stored in one local SQLite file. You can search all messages, export everything (JSON) or one chat (TXT/JSON), delete a contact or all data, and auto-delete messages after N days. |
| **Live dashboard** | Chats update in real time. It shows typing, read receipts, model, tokens and tools used per reply, plus an activity log and 14-day stats. Works on mobile. |
| **Test chat** | Try your prompt and knowledge without touching WhatsApp. |
| **Project alerts** | Any project (camera, shop, server) raises WhatsApp alerts with a preconfigured template + photo + video clip. Per-alert-type templates, per-project routing, dedupe, auto-retry, full history. One-file SDK + docs for easy integration. |

## 🧭 Dashboard pages

- **Overview**: connection and QR code (or link with a phone code), AI status, master on/off switch, stats
- **Chats**: all conversations. Reply as yourself, toggle AI per chat, edit memory, block, export, delete. Use **＋** to message a new number.
- **Test chat**: a playground that uses your real settings
- **Knowledge**: add, edit, enable/disable and import business info
- **Alerts**: alert templates with {placeholders}, integration keys per project, and the full alert history
- **Settings**: provider, model, personality (system prompt), who gets replies, groups, delays, limits, skills
- **Data & privacy**: export, retention, search all messages, wipe
- **Activity log**: everything the agent did and any errors

## ⚙️ Setup details

### Requirements
- Node.js 22.13+ (LTS 24 recommended) or Docker. No native build tools needed.
- One AI key. Groq or Gemini have free tiers. Ollama needs no key.

### Run with Docker
```bash
cp .env.example .env   # edit it
docker compose up -d --build
```
Data (chats plus your WhatsApp login) is kept in `./data`. If you change `PORT` in `.env`, also change the port mapping in `docker-compose.yml`.

### Keep it running 24/7
The agent only replies while it's running. Use Docker (`restart: unless-stopped`), `pm2 start src/index.js --name wa-agent`, or a small VPS.

### Official WhatsApp Cloud API (optional)
1. Create an app at https://developers.facebook.com and add the **WhatsApp** product.
2. Put `CLOUD_API_TOKEN` and `CLOUD_PHONE_NUMBER_ID` into `.env`. Choose any `CLOUD_VERIFY_TOKEN`. Copy the **App secret** into `CLOUD_APP_SECRET`.
3. Expose the server over HTTPS (for example `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`).
4. In Meta, set the webhook URL to `https://YOUR-URL/webhook/whatsapp` and the verify token to the value you chose. Subscribe to **messages**.

To use only the Cloud API, set `WHATSAPP_WEB_ENABLED=false`.

### Writing a good system prompt
Settings → Personality. Example for a shop:
```
You are "Kadai Bot", the WhatsApp assistant for Sri Murugan Stores, Chennai.
- Answer questions about products, prices, timings and delivery using the knowledge base.
- Reply in the customer's language (Tamil / Tanglish / English). Keep it short and warm.
- To order, collect: items, quantity, name, address. Then confirm the order back.
- Never invent prices. If something is not in the knowledge base, say a staff member will confirm.
- If the customer is upset or asks for a person, hand over to a human.
```

## 🔒 Security and privacy notes
- Use a strong `ADMIN_PASSWORD`. Don't expose port 3000 to the internet without HTTPS (set `COOKIE_SECURE=true` behind HTTPS).
- `data/whatsapp-auth` is your WhatsApp login. Keep it private. **Unlink** in the dashboard (or in WhatsApp → Linked devices) to revoke it.
- Messages go only to the AI provider you choose, so it can answer. Nothing else leaves your machine.

## ⚠️ Important: WhatsApp rules
The QR (WhatsApp Web) mode uses an **unofficial** library ([Baileys](https://github.com/WhiskeySockets/Baileys)), the same approach as WPPConnect in the reference project. It works well for personal use and normal customer chats. Bulk or spam messaging can get a number **banned** by WhatsApp. Reply to people who message you, and don't blast unknown numbers. For high volume or official business use, use the Cloud API mode.

## 🗂 Project structure
```
src/
  index.js            start-up
  server.js           dashboard API + login + webhook routes
  pipeline.js         incoming message flow: rules → batching → AI → send
  agent.js            builds the prompt (personality, memory, knowledge) + tools
  llm.js              AI providers (OpenAI-compatible, Claude, demo) + voice transcription
  alerts.js           project alerts: templates, routing, dedupe, retry, media, history
  apikeys.js          per-project integration keys (scopes, rate limits, call logs)
  knowledge.js        knowledge search (BM25) + file import
  db.js               SQLite storage (contacts, messages, knowledge, settings, logs)
  settings.js         all dashboard-editable settings and defaults
  channels/baileys.js WhatsApp Web (QR / phone code) channel
  channels/cloud.js   Official Cloud API channel
sdk/                  one-file integration client for other projects (Node 18+)
examples/             copy-paste alert example for your projects
scripts/setup.mjs     one-command setup (Windows/Mac/Linux)
public/               dashboard (plain HTML/CSS/JS, no build step)
data/                 created on first run: database + WhatsApp login
```

## 🧩 Troubleshooting
- **No QR code**: check the Activity log. Click **Restart connection**. Make sure the server has internet access.
- **“Logged out”**: you removed the device on your phone. A new QR appears automatically.
- **AI replies with “Demo mode”**: no AI key is set. Add one to `.env`, restart, and pick the provider in Settings.
- **The model doesn't support tools** (some small Ollama models): turn off Settings → Skills → *Allow tools*.
- **The AI doesn't reply to someone**: open the chat. The small note under their message says why (paused, blocked, not on allow list, group without mention…).
- **Run the self-test**: `npm test` starts a fake AI server and checks login, knowledge, memory, handoff, /reset, search, export, the Cloud API webhook and the full alert flow (templates, routing, dedupe, media, history, SDK) — 45 checks, no keys needed.
- **Forgot the password**: set `ADMIN_PASSWORD` in `.env` and restart.

Inspired by [csr1010/whatsapp-ai-agent-sdk](https://github.com/csr1010/whatsapp-ai-agent-sdk) and [lucasboscatti/Whatsapp-Langgraph-Agent-Integration](https://github.com/lucasboscatti/Whatsapp-Langgraph-Agent-Integration). MIT licensed.
