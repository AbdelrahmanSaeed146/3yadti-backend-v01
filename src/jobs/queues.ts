export const queues = {
  notificationsWhatsapp: "notifications.whatsapp",
  holdsReleaseExpired: "holds.release-expired",
  waitlistOfferNext: "waitlist.offer-next",
  waitlistExpireOffer: "waitlist.expire-offer",
  // Flow 5: per-session delayed job — closes a doctor's session at the 12h hard
  // cap (CONSTANTS §13). Enqueued at start with a 12h delay; payload carries the
  // tenant so the worker runs under correct RLS. (Idle-60min auto-close lands in
  // S2 once queue activity updates last_activity_at.)
  sessionsAutoClose: "sessions.auto-close",
  auditExport: "audit.export",
  tenantArchivePurge: "tenant.archive-purge",
} as const;

export type QueueName = (typeof queues)[keyof typeof queues];

