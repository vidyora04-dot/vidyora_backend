// v4 server hooks, run for every HTTP server the app listens on (see createApp → app.listen):
//  - WebSocket signaling for VIDYORA Live (/api/v1/live/ws)
//  - production refuses to start without APP_ENCRYPTION_KEY (secrets at rest)
//  - outside tests, on the primary instance only (§34 INSTANCE_ROLE=primary|worker, default primary):
//    recordings maintenance scheduler + resume interrupted YouTube uploads + pick up uploads queued by workers
import { attachLiveSignaling } from './modules/live/live.ws.js';
import { assertEncryptionReady } from './utils/crypto.js';
import { logger } from './utils/logger.js';
import { startRecordingScheduler, stopRecordingScheduler } from './modules/recordings/recordings.scheduler.js';
import { resumePendingUploads, queueWaitingUploads } from './modules/youtube/youtube.service.js';
import { isPrimary } from './utils/instance.js';
import { startIntegrationsScheduler, stopIntegrationsScheduler } from './modules/integrations/integrations.scheduler.js';

/** §34: only the primary instance runs schedulers and background jobs; workers serve requests only. */
export { isPrimary };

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
    // Uploads requested through a worker are only marked 'queued' in the DB; the primary picks them up here.
    const pickup = setInterval(() => {
      try { queueWaitingUploads(); } catch (err) { logger.error('youtube pickup failed', { error: err }); }
    }, Number(process.env.YOUTUBE_PICKUP_MS) || 15_000);
    pickup.unref();
    server.on('close', () => { stopRecordingScheduler(); clearInterval(pickup); });
  }
  // §38 meeting integrations: sync retries + recording imports (primary only; INTEGRATIONS_SCHEDULER=1 forces it under
  // NODE_ENV=test for the E2E suite, =0 turns it off).
  const integ = process.env.INTEGRATIONS_SCHEDULER;
  if (isPrimary() && integ !== '0' && (process.env.NODE_ENV !== 'test' || integ === '1')) {
    startIntegrationsScheduler();
    server.on('close', () => stopIntegrationsScheduler());
  }
  return server;
}
