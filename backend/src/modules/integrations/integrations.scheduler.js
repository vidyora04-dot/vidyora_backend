// §38 sweep (primary only): pending meeting syncs that are due, recording-import candidates, stale imports.
// Started from src/realtime.js outside tests (or with INTEGRATIONS_SCHEDULER=1, used by the E2E suite).
import { logger } from '../../utils/logger.js';
import { queueDueSyncs } from './meetings.service.js';
import { queueDueImports, resumeImports } from './imports.service.js';

export function runIntegrationsSweep(now = Date.now()) {
  const out = { syncs: 0, imports: 0 };
  try { out.syncs = queueDueSyncs(now); } catch (err) { logger.error('meeting sync sweep failed', { error: err }); }
  try { out.imports = queueDueImports(now); } catch (err) { logger.error('recording import sweep failed', { error: err }); }
  return out;
}

let timer = null;
export function startIntegrationsScheduler(intervalMs = Number(process.env.INTEGRATIONS_SWEEP_MS) || 15_000) {
  if (timer) return timer;
  try {
    const n = resumeImports();
    if (n) logger.info('recording imports resumed', { count: n });
  } catch (err) { logger.error('recording imports could not be resumed', { error: err }); }
  timer = setInterval(() => runIntegrationsSweep(), intervalMs);
  timer.unref();
  setTimeout(() => runIntegrationsSweep(), Math.min(intervalMs, 3000)).unref();
  return timer;
}

export function stopIntegrationsScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
