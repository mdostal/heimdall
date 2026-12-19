// Scheduler — the pluggable contract every scheduling backend implements.
// Deliberately minimal and backend-agnostic: no cron-specific fields, no
// timer-specific fields. See docs/scheduler-constraints.md and
// .pHive/planning/architecture.md's "Scheduler (post-P0)" section. The
// one concrete backend today is InProcessScheduler (the Multica-cron
// backend was removed in PANT-2106); any future backend implements this
// same interface without leaking its own specifics into it.

export interface Scheduler {
  start(): void;
  stop(): void;
}
