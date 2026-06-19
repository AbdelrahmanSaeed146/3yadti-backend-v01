import type PgBoss from "pg-boss";

/**
 * Thin scheduler indirection so producers (the booking service) can enqueue jobs
 * without threading the pg-boss instance through every layer. When no boss is
 * registered (tests, or before boot), enqueue is a safe no-op — funnel
 * correctness never depends on a job running (holds expire lazily and the manage
 * link is returned in the confirm response).
 */

let bossInstance: PgBoss | undefined;

export function setScheduler(boss: PgBoss | undefined) {
  bossInstance = boss;
}

export async function enqueue(queue: string, data: Record<string, unknown>, options?: { startAfterSeconds?: number }) {
  if (!bossInstance) {
    return;
  }

  try {
    await bossInstance.send(queue, data, options?.startAfterSeconds ? { startAfter: options.startAfterSeconds } : {});
  } catch (error) {
    // Best-effort: a failed enqueue must never break the request that triggered it.
    console.error(`Failed to enqueue ${queue}`, error);
  }
}
