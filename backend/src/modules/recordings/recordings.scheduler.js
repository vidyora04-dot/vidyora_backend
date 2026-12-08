// v4 scheduler hooks (§23): every minute mark stale live captures failed and delete recordings past retention.
// Not started when NODE_ENV=test (tests call runRecordingMaintenance directly).
import { audit } from '../../utils/audit.js';
import { maintenance } from './recordings.service.js';

export function runRecordingMaintenance(now = Date.now()) {
  const out = maintenance(now);
  for (const id of out.failed) audit(null, 'recording.stale_failed', 'recording', id);
  for (const r of out.expired) audit(null, 'recording.retention_delete', 'recording', r.id, { title: r.title, size_bytes: r.size_bytes });
  return out;
}

let timer = null;
export function startRecordingScheduler(intervalMs = 60_000) {
  if (timer) return timer;
  const tick = () => {
    try {
      const out = runRecordingMaintenance();
      if (out.failed.length || out.expired.length) console.log(`[recordings] maintenance: ${out.failed.length} stale capture(s) failed, ${out.expired.length} expired recording(s) deleted`);
    } catch (err) {
      console.error('[recordings] maintenance failed:', err.message);
    }
  };
  timer = setInterval(tick, intervalMs);
  timer.unref();
  setTimeout(tick, 5_000).unref();
  return timer;
}

export function stopRecordingScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
