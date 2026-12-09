// v4 server hooks, run for every HTTP server the app listens on (see createApp → app.listen):
//  - WebSocket signaling for VIDYORA Live (/api/v1/live/ws)
//  - production refuses to start without APP_ENCRYPTION_KEY (secrets at rest)
//  - outside tests, on the primary instance only (§34 INSTANCE_ROLE=primary|worker, default primary):
//    recordings maintenance scheduler + resume interrupted YouTube uploads
import { attachLiveSignaling } from './modules/live/live.ws.js';
import { assertEncryptionReady } from './utils/crypto.js';
import { logger } from './utils/logger.js';
import { startRecordingScheduler, stopRecordingScheduler } from './modules/recordings/recordings.scheduler.js';
import { resumePendingUploads } from './modules/youtube/youtube.service.js';

/** §34: only the primary instance runs schedulers and resumes background jobs; workers serve requests only. */
export const isPrimary = () => (process.env.INSTANCE_ROLE || 'primary') !== 'worker';

export function attachServerHooks(server) {
  if (process.env.NODE_ENV === 'production') assertEncryptionReady(); // throws → server does not start
  attachLiveSignaling(server);
  if (process.env.NODE_ENV !== 'test' && isPrimary()) {
    startRecordingScheduler();
    try {
      const n = resumePendingUploads();
      if (n) logger.info('youtube uploads resumed', { count: n });
    } catch (err) {
      logger.error('youtube uploads could not be resumed', { error: err });
    }
    server.on('close', stopRecordingScheduler);
  }
  return server;
}
