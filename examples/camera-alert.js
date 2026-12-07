// Camera alert example — copy into your camera project and call sendCameraAlert() when your
// detection fires. Needs Node 18+ and the bot's integration key in WA_AGENT_KEY.
//
//   WA_AGENT_KEY=wak_… node examples/camera-alert.js [snapshot.jpg] [clip.mp4]
//
// One-time setup in the bot dashboard:
//   1. Alerts → Add template:  name "camera_person",
//      text:  Camera {camera}: person detected at {time} — {reason}
//   2. Settings → Alert routing: {"home_cam":{"camera_person":{"to":["self"]},"*":{"to":["self"]}}}
//   3. API keys → create a key with the "alert" scope.

import { WhatsAppAgent } from '../sdk/whatsapp-agent-client.js';

const bot = new WhatsAppAgent({
  baseUrl: process.env.WA_AGENT_URL || 'http://127.0.0.1:3000',
  apiKey: process.env.WA_AGENT_KEY || '',
});

export async function sendCameraAlert({ camera, reason, snapshotPath, clipPath }) {
  const res = await bot.alert({
    project: 'home_cam',
    type: 'camera_person',
    template: 'camera_person',
    values: { camera, reason },
    screenshot: snapshotPath ? { path: snapshotPath } : undefined,
    video: clipPath ? { path: clipPath } : undefined,
  });
  console.log('alert:', res.status, res.deduped ? '(duplicate suppressed)' : `to ${res.delivered_to.length} recipient(s)`);
  return res;
}

// Demo run: node examples/camera-alert.js snapshot.jpg clip.mp4
if (import.meta.url === `file://${process.argv[1]}`) {
  const [, , snapshotPath, clipPath] = process.argv;
  try {
    await sendCameraAlert({
      camera: 'Front door',
      reason: 'person detected',
      snapshotPath,
      clipPath,
    });
  } catch (e) {
    console.error('alert failed:', e.message);
    process.exit(1);
  }
}
