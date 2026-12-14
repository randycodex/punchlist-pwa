import { uploadConcurrency, WaitingForWifi } from '@/lib/syncNetwork';
import { withBrowserLock } from '@/lib/browserLocks';
import {
  completePendingSharedAreaSync,
  discardPendingSharedAreaSync,
  getPendingSharedAreaSyncs,
  queuePendingSharedAreaSyncs,
  rebasePendingSharedAreaSyncsForReview,
  recordPendingSharedAreaSyncFailure,
  type PendingSharedAreaSyncRecord,
} from '@/lib/db';
import type { Project } from '@/types';
import { ProjectPayloadValidationError } from '@/lib/projectPayload';
import { getLocalMediaRecoveryMessage } from '@/lib/localMediaRecovery';
import { loadAreaWithRecoveredMedia } from '@/features/sync/loadAreaWithRecoveredMedia';
import { getSharedSyncFailureCode, isPendingSharedSyncVersionConflict } from './sharedSyncFailure';
import { getCollaborationSupabaseClient } from './supabaseClient';
import { mapWithConcurrency } from './sharedSnapshotAssets';
import {
  commitSharedProjectAreaSnapshot,
  isSharedProjectAreaConflictError,
  prepareSharedProjectAreaSnapshot,
  SHARED_AREA_PREPARE_CONCURRENCY,
  type PreparedSharedProjectAreaSnapshot,
} from './sharedProjectAreas';

export const SHARED_AREA_SYNC_EVENT = 'punchlist-shared-area-sync';

export type SharedAreaSyncEventDetail = {
  status: 'pending' | 'synced' | 'conflict' | 'error';
  localProjectId: string;
  sharedProjectId: string;
  areaId: string;
  areaVersion?: number;
  publishedAt?: string;
  message?: string;
};

type FlushSummary = {
  synced: number;
  pending: number;
  conflicted: number;
};

let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushPromise: Promise<FlushSummary> | null = null;
let flushRequested = false;
let browserListenersReady = false;

function dispatchSharedAreaSync(detail: SharedAreaSyncEventDetail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent(SHARED_AREA_SYNC_EVENT, { detail }));
}

function getErrorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object') {
    const input = error as { message?: unknown; details?: unknown; hint?: unknown };
    const parts = [input.message, input.details, input.hint]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
    if (parts.length > 0) return parts.join(' ');
  }
  return 'Shared area sync did not finish.';
}

function shouldPauseAutomaticRetry(error: unknown) {
  if (isSharedProjectAreaConflictError(error) || error instanceof ProjectPayloadValidationError) return true;
  if (!error || typeof error !== 'object') return false;
  const input = error as { code?: unknown; message?: unknown };
  const code = typeof input.code === 'string' ? input.code : '';
  const message = typeof input.message === 'string' ? input.message.toLowerCase() : '';
  return ['42501', '55P03', '22023', '55000', 'PGRST202', 'PGRST204', '42P01', '42883'].includes(code)
    || message.includes('publish the shared project once')
    || message.includes('opening saved photos and files');
}

function ensureBrowserListeners() {
  if (browserListenersReady || typeof window === 'undefined') return;
  browserListenersReady = true;
  window.addEventListener('online', () => schedulePendingSharedAreaSyncFlush(0));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      schedulePendingSharedAreaSyncFlush(0);
    }
  });
}

function schedulePendingSharedAreaSyncFlush(delayMs = 700) {
  if (typeof window === 'undefined') return;
  ensureBrowserListeners();
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (flushPromise) {
      flushRequested = true;
      return;
    }
    if (document.visibilityState !== 'hidden') void flushPendingSharedAreaSyncs();
  }, delayMs);
}

export async function queueSharedProjectAreaSync(project: Project, areaId: string) {
  const result = await queueSharedProjectAreaSyncs(project, [areaId]);
  const record = result.records[0];
  return record
    ? { queued: true as const, record }
    : { queued: false as const };
}

export async function queueSharedProjectAreaSyncs(project: Project, areaIds: Iterable<string>) {
  const sharedProjectId = project.sharedProjectId;
  if (!sharedProjectId || !project.sharedSnapshotPublishedAt) {
    return { queued: false as const, records: [] };
  }

  const projectBasePublishedAt = (
    project.sharedBaselinePublishedAt
    ?? project.sharedSnapshotPublishedAt
  ).toISOString();
  const uniqueAreaIds = [...new Set(areaIds)];
  const areasById = new Map(project.areas.map((area) => [area.id, area]));
  const inputs = uniqueAreaIds.flatMap((areaId) => {
    const area = areasById.get(areaId);
    if (!area) return [];
    return [{
      localProjectId: project.id,
      sharedProjectId,
      areaId,
      baseVersion: area.sharedVersion ?? 0,
      basePublishedAt: area.sharedPublishedAt?.toISOString() ?? projectBasePublishedAt,
    }];
  });
  const records = await queuePendingSharedAreaSyncs(inputs);
  for (const record of records) {
    dispatchSharedAreaSync({
      status: 'pending',
      localProjectId: project.id,
      sharedProjectId,
      areaId: record.areaId,
    });
  }
  if (records.length === 0) {
    return { queued: false as const, records };
  }
  schedulePendingSharedAreaSyncFlush();
  return { queued: true as const, records };
}

export async function rebaseSharedProjectAreaSyncsAfterPull(
  project: Project,
  areaIds: Iterable<string>
) {
  const sharedProjectId = project.sharedProjectId;
  if (!sharedProjectId || !project.sharedSnapshotPublishedAt) {
    return { rebased: false as const, records: [] };
  }

  const projectBasePublishedAt = (
    project.sharedBaselinePublishedAt
    ?? project.sharedSnapshotPublishedAt
  ).toISOString();
  const areasById = new Map(project.areas.map((area) => [area.id, area]));
  const inputs = [...new Set(areaIds)].flatMap((areaId) => {
    const area = areasById.get(areaId);
    if (!area) return [];
    return [{
      localProjectId: project.id,
      sharedProjectId,
      areaId,
      baseVersion: area.sharedVersion ?? 0,
      basePublishedAt: area.sharedPublishedAt?.toISOString() ?? projectBasePublishedAt,
    }];
  });
  const records = await rebasePendingSharedAreaSyncsForReview(inputs);
  for (const record of records) {
    dispatchSharedAreaSync({
      status: 'conflict',
      localProjectId: record.localProjectId,
      sharedProjectId: record.sharedProjectId,
      areaId: record.areaId,
      message: record.lastError ?? undefined,
    });
  }
  return { rebased: records.length > 0, records };
}

type PreparedAreaSync = {
  record: PendingSharedAreaSyncRecord;
  prepared: PreparedSharedProjectAreaSnapshot;
};

type PrepareOutcome =
  | { status: 'ready'; value: PreparedAreaSync }
  | { status: 'synced' }
  | { status: 'pending' }
  | { status: 'conflict' };

async function recordSyncFailure(
  record: PendingSharedAreaSyncRecord,
  error: unknown
): Promise<'pending' | 'conflict'> {
  const recovery = error instanceof Error && error.message.includes('opening saved photos and files')
    ? getLocalMediaRecoveryMessage(record.localProjectId, record.areaId) : undefined;
  const message = `${getErrorMessage(error)}${recovery ? ` ${recovery}` : ''}`;
  const conflicted = isSharedProjectAreaConflictError(error);
  const pauseRetry = shouldPauseAutomaticRetry(error);
  const errorCode = conflicted ? '40001' : getSharedSyncFailureCode(error);
  await recordPendingSharedAreaSyncFailure(record.key, record.clientId, message, pauseRetry, errorCode);
  dispatchSharedAreaSync({
    status: conflicted ? 'conflict' : 'error',
    localProjectId: record.localProjectId,
    sharedProjectId: record.sharedProjectId,
    areaId: record.areaId,
    message,
  });
  if (!pauseRetry) {
    const retryDelay = Math.min(30_000, 2_000 * (2 ** Math.min(record.attemptCount, 4)));
    schedulePendingSharedAreaSyncFlush(retryDelay);
  }
  return conflicted ? 'conflict' : 'pending';
}

async function prepareRecord(
  record: PendingSharedAreaSyncRecord,
  publishedByUserId: string,
  background: boolean
): Promise<PrepareOutcome> {
  if (record.blockedByConflict) {
    return { status: isPendingSharedSyncVersionConflict(record) ? 'conflict' : 'pending' };
  }
  try {
    const project = await loadAreaWithRecoveredMedia(record.localProjectId, record.areaId);
    if (!project || project.sharedProjectId !== record.sharedProjectId) {
      await discardPendingSharedAreaSync(record.key);
      return { status: 'synced' };
    }
    const area = project.areas.find((entry) => entry.id === record.areaId);
    if (!area) {
      await discardPendingSharedAreaSync(record.key);
      return { status: 'synced' };
    }
    const areaBaseVersion = area.sharedVersion ?? 0;
    const useAreaBase = areaBaseVersion > record.baseVersion && area.sharedPublishedAt;
    const prepared = await prepareSharedProjectAreaSnapshot({
      project,
      background,
      areaId: record.areaId,
      baseVersion: Math.max(record.baseVersion, areaBaseVersion),
      basePublishedAt: useAreaBase ? area.sharedPublishedAt!.toISOString() : record.basePublishedAt,
      clientId: record.clientId,
      publishedByUserId,
    });
    return { status: 'ready', value: { record, prepared } };
  } catch (error) {
    if (error instanceof WaitingForWifi) return { status: 'pending' };
    return { status: await recordSyncFailure(record, error) };
  }
}

async function commitPrepared(preparedSync: PreparedAreaSync): Promise<'synced' | 'pending' | 'conflict'> {
  const { record, prepared } = preparedSync;
  try {
    const result = await commitSharedProjectAreaSnapshot(prepared);
    const completion = await completePendingSharedAreaSync({
      key: record.key,
      clientId: record.clientId,
      revision: record.revision,
      areaVersion: result.areaVersion,
      publishedAt: result.publishedAt,
    });
    dispatchSharedAreaSync({
      status: completion.stillPending ? 'pending' : 'synced',
      localProjectId: record.localProjectId,
      sharedProjectId: record.sharedProjectId,
      areaId: record.areaId,
      areaVersion: result.areaVersion,
      publishedAt: result.publishedAt,
    });
    if (completion.stillPending) {
      schedulePendingSharedAreaSyncFlush(0);
      return 'pending';
    }
    return 'synced';
  } catch (error) {
    return recordSyncFailure(record, error);
  }
}

export async function flushPendingSharedAreaSyncs(localProjectId?: string, areaId?: string): Promise<FlushSummary> {
  if (areaId && !localProjectId) throw new Error('Choose a project before syncing one area.');
  if (flushPromise) {
    await flushPromise;
    return flushPendingSharedAreaSyncs(localProjectId, areaId);
  }

  flushPromise = withBrowserLock('sharedAreaSyncQueue', async () => {
    ensureBrowserListeners();
    const records = (await getPendingSharedAreaSyncs()).filter((record) =>
      (!localProjectId || record.localProjectId === localProjectId)
      && (!areaId || record.areaId === areaId)
    );
    if (records.length === 0) return { synced: 0, pending: 0, conflicted: 0 };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { synced: 0, pending: records.length, conflicted: 0 };
    }

    const supabase = getCollaborationSupabaseClient();
    if (!supabase) return { synced: 0, pending: records.length, conflicted: 0 };
    const { data, error } = await supabase.auth.getSession();
    const userId = data.session?.user.id;
    if (error || !userId) {
      return { synced: 0, pending: records.length, conflicted: 0 };
    }

    let synced = 0;
    let pending = 0;
    let conflicted = 0;
    const byProject = new Map<string, PendingSharedAreaSyncRecord[]>();
    const [, currentProject, currentArea] = (typeof window === 'undefined' ? '' : window.location?.pathname ?? '')
      .match(/^\/project\/([^/]+)(?:\/area\/([^/]+))?/) ?? [];
    const priority = (r: PendingSharedAreaSyncRecord) =>
      r.localProjectId !== currentProject ? 2 : r.areaId === currentArea ? 0 : 1;
    records.sort((a, b) => priority(a) - priority(b)
      || Number(!!b.lightweight) - Number(!!a.lightweight));
    for (const record of records) {
      const group = byProject.get(record.localProjectId) ?? [];
      group.push(record);
      byProject.set(record.localProjectId, group);
    }

    for (const projectRecords of byProject.values()) {
      // Bound how much media is held before the first durable acknowledgement.
      for (let start = 0; start < projectRecords.length;) {
        const limit = uploadConcurrency(SHARED_AREA_PREPARE_CONCURRENCY);
        let width = 1;
        // Avoid making text-only edits wait for the first photo-heavy area.
        while (width < limit && start + width < projectRecords.length
          && !!projectRecords[start + width].lightweight === !!projectRecords[start].lightweight) width++;
        // Overlap media preparation; keep same-project RPC publishes sequential.
        const outcomes = await mapWithConcurrency(
          projectRecords.slice(start, start + width),
          width,
          (record) => prepareRecord(record, userId, !areaId)
        );
        for (const outcome of outcomes) {
          if (outcome.status === 'ready') {
            const result = await commitPrepared(outcome.value);
            if (result === 'synced') synced += 1;
            else if (result === 'conflict') conflicted += 1;
            else pending += 1;
          } else if (outcome.status === 'synced') synced += 1;
          else if (outcome.status === 'conflict') conflicted += 1;
          else pending += 1;
        }
        start += width;
      }
    }
    return { synced, pending, conflicted };
  }).finally(() => {
    flushPromise = null;
    if (flushRequested) {
      flushRequested = false;
      schedulePendingSharedAreaSyncFlush(0);
    }
  });

  return flushPromise;
}

export function resumePendingSharedAreaSyncs() {
  ensureBrowserListeners();
  schedulePendingSharedAreaSyncFlush(0);
}
