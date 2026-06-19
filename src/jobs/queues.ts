export const queues = {
  notificationsWhatsapp: "notifications.whatsapp",
  holdsReleaseExpired: "holds.release-expired",
  waitlistOfferNext: "waitlist.offer-next",
  waitlistExpireOffer: "waitlist.expire-offer",
  auditExport: "audit.export",
  tenantArchivePurge: "tenant.archive-purge",
} as const;

export type QueueName = (typeof queues)[keyof typeof queues];

