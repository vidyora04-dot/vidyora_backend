// §34 instance role (INSTANCE_ROLE=primary|worker, default primary). Exactly one primary per database: it runs the
// schedulers and ALL background jobs (YouTube uploads); workers only serve requests. Kept dependency-free so any module
// can import it without import cycles.
export const isPrimary = () => (process.env.INSTANCE_ROLE || 'primary') !== 'worker';
export const instanceId = () => process.env.INSTANCE_ID || '';
