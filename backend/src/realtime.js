// v4 server hooks, run for every HTTP server the app listens on (see createApp → app.listen):
//  - WebSocket signaling for VIDYORA Live (/api/v1/live/ws)
//  - production refuses to start without APP_ENCRYPTION_KEY (secrets at rest)
//  - outside tests: recordings maintenance scheduler + resume interrupted YouTube uploads
import { attachLiveSignaling } from './modules/live/live.ws.js';
import { assertEncryptionReady } from './utils/crypto.js';
import { startRecordingScheduler, stopRecordingScheduler } from './modules/recordings/recordings.scheduler.js';
import { resumePendingUploads } from './modules/youtube/youtube.service.js';

export function attachServerHooks(server) {
  if (process.env.NODE_ENV === 'production') assertEncryptionReady(); // throws → server does not start
  attachLiveSignaling(server);
  if (process.env.NODE_ENV !== 'test') {
    startRecordingScheduler();
    try {
      const n = resumePendingUploads();
      if (n) console.log(`[youtube] resumed ${n} pending upload(s)`);
    } catch (err) {
      console.error('[youtube] could not resume uploads:', err.message);
    }
    server.on('close', stopRecordingScheduler);
  }
  return server;
}
