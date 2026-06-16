export const queues = {
  notificationsWhatsapp: "notifications.whatsapp",
  auditExport: "audit.export",
  tenantArchivePurge: "tenant.archive-purge",
} as const;

export type QueueName = (typeof queues)[keyof typeof queues];

