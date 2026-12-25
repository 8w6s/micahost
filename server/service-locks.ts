/**
 * Per-service operation locks shared across modules (bughunt5 M4).
 *
 * A backup restore holds the restore lock for its WHOLE duration
 * (pre-restore safety backup → stop → extraction). While held:
 * panel power / wake / sleep transitions, backup create/delete and a
 * second restore for the same service are refused, so nobody can start
 * the container into half-extracted files or delete the safety copy
 * the restore flow advertises as its fallback.
 *
 * Leaf module on purpose: service-backups, shop/sleep and shop all
 * consult it without import cycles. In-process only — the panel is a
 * single web process for these routes; a restart drops the lock along
 * with the restore it was guarding.
 */

const restoreLocks = new Set<string>();

/** Returns false when a restore is already running for the service. */
export function acquireRestoreLock(serviceId: string): boolean {
  if (restoreLocks.has(serviceId)) return false;
  restoreLocks.add(serviceId);
  return true;
}

export function releaseRestoreLock(serviceId: string): void {
  restoreLocks.delete(serviceId);
}

export function isRestoreInProgress(serviceId: string): boolean {
  return restoreLocks.has(serviceId);
}

export const RESTORE_IN_PROGRESS_MESSAGE =
  'Đang khôi phục bản sao lưu cho server này, vui lòng chờ khôi phục hoàn tất.';
