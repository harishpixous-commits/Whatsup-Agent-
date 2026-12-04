# Architecture (v6)

One hub, configured in one dashboard (Settings, Knowledge, Connectors, Chats).

- **Channels**: WhatsApp (Baileys, one linked number) and Cloud API. Replies only go back to the chat that asked.
- **Reply mode** (Settings): Everyone (guest rules) / Only allow-listed / Only me. Admin chat command: `reply mode everyone | allowlist | only me`. The allow-list is kept when switching.
- **System numbers**: Instinct-style numbers (e.g. 16508702892) and `never_reply_numbers` are never replied to.
- **Roles per number**: admin, guest (+ custom in the `roles` setting). Features and tools are filtered by role.
- **Queue and concurrency**: per-chat ordered queue, plus a global limit on simultaneous AI calls (`max_concurrent_llm`) with fair round-robin across chats (src/limiter.js). No cross-talk: each reply is stored and sent to its own chat.
- **Knowledge**: global entries (blank Number) are shared; entries with a Number are private to that number. A chat's answers use global + its own only.
- **Alerts from other projects**: `POST /api/alerts` with header `x-api-key`. Body `{project, type, text | template+values, to?}`. Routing by `alert_routes` (project -> alert type -> self / number / role:xxx). Only self or allow-listed numbers receive alerts. 30/min limit.
- **Connectors**: read-only lookups (sqlite, postgres, http, folder). Per connector `roles` (default admin only); the role also needs the lookup_data feature.
- **Build mode** (admin chat only, Settings toggle): the bot saves small files (html/js/py/sh/css/json/md/txt/csv, max 60 KB) in `data/builds/`. They are listed at `GET /api/builds`. Never run, deployed or sent.
- **Tools**: reminders, notes, morning message, calculator (exact maths), web search, memory.
- **Not built**: several WhatsApp numbers in one app, pushing data into other projects, 24/7 hosting.
