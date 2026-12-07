import { config } from './config.js';
import { log, applyRetention } from './db.js';
import { getSettings, PROVIDERS, providerConfigured } from './settings.js';
import { registerChannel } from './channels/index.js';
import { app } from './server.js';
import { recoverPending } from './pipeline.js';
import { startScheduler } from './assistant.js';
import * as wa from './channels/baileys.js';

// The dashboard "Test chat" is just another channel: replies are stored and shown live.
registerChannel('playground', {
  send: async () => ({ id: `pg-${Date.now()}` }),
  sendMedia: async (_chatId, kind, buf) => ({ id: `pgm-${Date.now()}`, kind, bytes: buf?.length || 0 }),
  status: () => ({ enabled: true }),
});

// Auto-delete old messages if a retention period is set.
function retention() {
  const n = applyRetention(getSettings().retention_days);
  if (n) log('info', `Retention: deleted ${n} old messages`);
}
setInterval(retention, 3600_000).unref();
retention();

app.listen(config.port, config.host, () => {
  const s = getSettings();
  console.log('\n────────────────────────────────────────────');
  console.log(` WhatsApp AI Agent running`);
  console.log(` Dashboard:  http://localhost:${config.port}`);
  if (config.adminPasswordGenerated) console.log(` Password:   ${config.adminPassword}   (set ADMIN_PASSWORD in .env to change)`);
  console.log(` AI:         ${PROVIDERS[s.provider].label} / ${s.model}${providerConfigured(s.provider) ? '' : '  ⚠ API key missing'}`);
  console.log(` Cloud API:  ${config.cloud.enabled ? `on → webhook path /webhook/whatsapp` : 'off'}`);
  console.log('────────────────────────────────────────────\n');
  log('info', `Server started on port ${config.port}`);
  setTimeout(() => { try { recoverPending(); } catch (e) { log('error', `recover failed: ${e.message}`); } }, 15_000);
  startScheduler();
  if (config.baileysEnabled) wa.start().catch((e) => log('error', `WhatsApp start failed: ${e.message}`));
});

process.on('unhandledRejection', (e) => log('error', `Unhandled: ${e?.message || e}`));
