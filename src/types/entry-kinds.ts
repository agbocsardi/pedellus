/**
 * Durable entry kinds that mark channel, automation and worker task boundaries.
 * Shared so history/transcript and the owning subsystems agree without importing each other.
 */
/** Entry kind for a scheduled input placed by a cron run. */
export const CRON_INPUT_ENTRY_KIND = "nanobot.cron";
/** A background run's queued channel result copied into its origin chat as a passive write. */
export const CRON_RESULT_ENTRY_KIND = "nanobot.cron-result";
/** Entry kind for an inbound email prompt placed in an app side thread. */
export const EMAIL_INBOUND_ENTRY_KIND = "nanobot.email-inbound";
/** Entry kind of the bounded task prompt inside a worker's own conversation. */
export const WORKER_INPUT_ENTRY_KIND = "nanobot.worker-task";
/** Entry kind of the internal result event inside the spawning conversation. */
export const WORKER_RESULT_ENTRY_KIND = "nanobot.worker-result";
/** Entry kind of one steering message inside the worker's own conversation. */
export const WORKER_STEER_ENTRY_KIND = "nanobot.worker-steer";
