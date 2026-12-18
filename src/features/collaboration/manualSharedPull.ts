import { hasLocalAreaChanges } from './localAreaChanges';
import { readTeamRevisionsForMerge } from '@/lib/collaboration/incrementalSharedProjectSnapshot';
import { isPendingSharedSyncVersionConflict } from '@/lib/collaboration/sharedSyncFailure';
import { validateProjectIdentity } from '@/lib/projectPayload';
import { combineTeamArea } from './combineTeamArea';
import { mergeCheckpointRules } from '@/lib/checkpointRules';
import { getSharedProjectSnapshot, hasNewerLocalChangesThanSharedSnapshot } from '@/lib/collaboration';
import {
  completePendingSharedAreaSync,
  hydrateTeamReviewAreas,
  getPendingSharedAreaSyncsForProject,
  getPendingSharedProjectMetadataSyncForProject,
} from '@/lib/db';
import { getAreaStats, type Area, type Project } from '@/types';
import { getAreaTypeDefinition } from '@/lib/areas';

export type PendingSharedPullReason = 'manual-pull' | 'publish-conflict';

export type PendingSharedPullState = {
  localProject: Project;
  sharedProject: Project;
  resolutionProject: Project;
  publishedAt: string;
  hasNewerLocalChanges: boolean;
  conflictingAreaNames: string[];
  combinedAreaNames?: string[];
  preservedLocalAreaIds: string[];
  preservedLocalAreaCount: number;
  preservedLocalProjectMetadata: boolean;
  appliedRemoteAreaCount: number;
  reason: PendingSharedPullReason;
};

const CLOCK_SKEW_MS = 2_000;

function entityChangedAt(entity: Pick<Area, 'updatedAt' | 'deletedAt' | 'purgedAt'>) {
  return Math.max(
    new Date(entity.updatedAt).getTime(),
    entity.deletedAt ? new Date(entity.deletedAt).getTime() : 0,
    entity.purgedAt ? new Date(entity.purgedAt).getTime() : 0
  );
}

function changedAfter(area: Area, baselineMs: number) {
  return entityChangedAt(area) > baselineMs + CLOCK_SKEW_MS;
}

function maxDate(left: Date, right: Date) {
  return new Date(Math.max(new Date(left).getTime(), new Date(right).getTime()));
}

function preserveLocalAreaWithRemoteRevision(localArea: Area, remoteArea: Area) {
  return {
    ...localArea,
    sharedVersion: remoteArea.sharedVersion,
    sharedPublishedAt: remoteArea.sharedPublishedAt,
  };
}

export function mergeSharedProjectAreas(
  localProject: Project,
  sharedProject: Project,
  options: {
    preserveLocalProjectMetadata?: boolean;
    preserveLocalAreaIds?: Iterable<string>;
  } = {}
): Pick<PendingSharedPullState, 'resolutionProject' | 'conflictingAreaNames' | 'preservedLocalAreaIds' | 'preservedLocalAreaCount' | 'appliedRemoteAreaCount' | 'preservedLocalProjectMetadata'> {
  const baselineMs = localProject.sharedSnapshotPublishedAt
    ? new Date(localProject.sharedSnapshotPublishedAt).getTime()
    : 0;
  const localById = new Map(localProject.areas.map((area) => [area.id, area]));
  const remoteById = new Map(sharedProject.areas.map((area) => [area.id, area]));
  const orderedAreaIds = [
    ...sharedProject.areas.map((area) => area.id),
    ...localProject.areas.map((area) => area.id).filter((id) => !remoteById.has(id)),
  ];
  const conflictingAreaNames: string[] = [];
  const preservedLocalAreaIds: string[] = [];
  const forcedLocalAreaIds = new Set(options.preserveLocalAreaIds ?? []);
  let preservedLocalAreaCount = 0;
  let appliedRemoteAreaCount = 0;

  const areas = orderedAreaIds.map((areaId) => {
    const localArea = localById.get(areaId);
    const remoteArea = remoteById.get(areaId);
    if (!localArea) {
      appliedRemoteAreaCount += 1;
      return remoteArea!;
    }
    if (!remoteArea) {
      preservedLocalAreaCount += 1;
      preservedLocalAreaIds.push(localArea.id);
      return localArea;
    }

    if (localArea.purgedAt && remoteArea.purgedAt
      && new Date(localArea.purgedAt).getTime() === new Date(remoteArea.purgedAt).getTime()
      && localArea.locations.length === 0 && remoteArea.locations.length === 0) {
      appliedRemoteAreaCount += 1;
      return remoteArea;
    }

    if (forcedLocalAreaIds.has(areaId)) {
      const localVersion = localArea.sharedVersion ?? 0;
      const remoteVersion = remoteArea.sharedVersion ?? 0;
      if (remoteVersion > localVersion) {
        conflictingAreaNames.push(localArea.name || remoteArea.name);
      }
      preservedLocalAreaCount += 1;
      preservedLocalAreaIds.push(localArea.id);
      return preserveLocalAreaWithRemoteRevision(localArea, remoteArea);
    }

    if (localArea.purgedAt || remoteArea.purgedAt) {
      if (!localArea.purgedAt) {
        appliedRemoteAreaCount += 1;
        return remoteArea;
      }
      if (!remoteArea.purgedAt) {
        preservedLocalAreaCount += 1;
        preservedLocalAreaIds.push(localArea.id);
        return preserveLocalAreaWithRemoteRevision(localArea, remoteArea);
      }
      if (new Date(remoteArea.purgedAt).getTime() > new Date(localArea.purgedAt).getTime()) {
        appliedRemoteAreaCount += 1;
        return remoteArea;
      }
      preservedLocalAreaCount += 1;
      preservedLocalAreaIds.push(localArea.id);
      return preserveLocalAreaWithRemoteRevision(localArea, remoteArea);
    }

    const localChanged = hasLocalAreaChanges(localArea, localProject) || changedAfter(localArea, baselineMs);
    const remoteChanged = changedAfter(remoteArea, baselineMs);
    if (localChanged && remoteChanged) {
      conflictingAreaNames.push(localArea.name || remoteArea.name);
      preservedLocalAreaCount += 1;
      preservedLocalAreaIds.push(localArea.id);
      return preserveLocalAreaWithRemoteRevision(localArea, remoteArea);
    }
    if (localChanged) {
      preservedLocalAreaCount += 1;
      preservedLocalAreaIds.push(localArea.id);
      return preserveLocalAreaWithRemoteRevision(localArea, remoteArea);
    }

    appliedRemoteAreaCount += 1;
    return remoteArea;
  });

  const resolutionProject: Project = {
    ...sharedProject,
    id: localProject.id,
    oneDriveFolderName: localProject.oneDriveFolderName || sharedProject.oneDriveFolderName,
    sharedProjectId: localProject.sharedProjectId,
    sharedProjectLinkedAt: localProject.sharedProjectLinkedAt,
    sharedSnapshotPublishedAt: sharedProject.sharedSnapshotPublishedAt,
    sharedBaselinePublishedAt: sharedProject.sharedBaselinePublishedAt,
    updatedAt: maxDate(localProject.updatedAt, sharedProject.updatedAt),
    areas,
  };
  if (options.preserveLocalProjectMetadata) {
    Object.assign(resolutionProject, {
      projectName: localProject.projectName,
      address: localProject.address,
      date: localProject.date,
      inspector: localProject.inspector,
      gcName: localProject.gcName,
      gcSignoff: localProject.gcSignoff,
      checkpointRules: mergeCheckpointRules(sharedProject.checkpointRules, localProject.checkpointRules),
      unitFloorNumbering: localProject.unitFloorNumbering,
      facadeLevelStart: localProject.facadeLevelStart,
      facadeLevelEnd: localProject.facadeLevelEnd,
      sharedMetadataVersion: sharedProject.sharedMetadataVersion,
      sharedMetadataPublishedAt: sharedProject.sharedMetadataPublishedAt,
    });
  }

  return {
    resolutionProject,
    conflictingAreaNames: [...new Set(conflictingAreaNames)],
    preservedLocalAreaIds: [...new Set(preservedLocalAreaIds)],
    preservedLocalAreaCount,
    appliedRemoteAreaCount,
    preservedLocalProjectMetadata: options.preserveLocalProjectMetadata ?? false,
  };
}

export async function mergeSharedProjectAreasWithPendingMetadata(
  localProject: Project,
  sharedProject: Project
) {
  const [pendingMetadata, pendingAreas] = await Promise.all([
    getPendingSharedProjectMetadataSyncForProject(localProject.id),
    getPendingSharedAreaSyncsForProject(localProject.id),
  ]);
  for (const record of pendingAreas) {
    const remote = sharedProject.areas.find((area) => area.id === record.areaId);
    const local = localProject.areas.find((area) => area.id === record.areaId);
    if (remote?.purgedAt && local?.purgedAt && remote.sharedVersion && remote.sharedPublishedAt
      && new Date(remote.purgedAt).getTime() === new Date(local.purgedAt).getTime()
      && remote.locations.length === 0 && local.locations.length === 0) {
      await completePendingSharedAreaSync({ key: record.key, clientId: record.clientId, revision: record.revision,
        areaVersion: remote.sharedVersion, publishedAt: new Date(remote.sharedPublishedAt).toISOString(),
        confirmedPurgedAt: new Date(remote.purgedAt).toISOString() });
    }
  }
  return mergeSharedProjectAreas(localProject, sharedProject, {
    preserveLocalProjectMetadata: Boolean(pendingMetadata),
    preserveLocalAreaIds: pendingAreas.map((record) => record.areaId),
  });
}

export async function getPendingSharedPullState(
  localProject: Project,
  reason: PendingSharedPullReason
): Promise<PendingSharedPullState> {
  const queue = await getPendingSharedAreaSyncsForProject(localProject.id);
  const conflicts = new Set(queue.filter(row => row.sharedProjectId === localProject.sharedProjectId
    && isPendingSharedSyncVersionConflict(row) && !row.readyAfterConflictReview).map(row => row.areaId));
  const forceRead = new Set(conflicts);
  for (const area of localProject.areas) {
    if (hasLocalAreaChanges(area, localProject)) forceRead.add(area.id);
  }
  // Keep bytes for changed areas through hash reuse and conflict comparison.
  // A replaced baseline still needs all media for the original full merge.
  const incremental = await readTeamRevisionsForMerge(localProject, forceRead,
    ids => hydrateTeamReviewAreas(localProject, ids));
  localProject = incremental?.reviewSource ?? await hydrateTeamReviewAreas(localProject);
  const result = incremental ?? await getSharedProjectSnapshot(localProject);
  const merge = await mergeSharedProjectAreasWithPendingMetadata(localProject, result.project);
  const localById = new Map(localProject.areas.map(area => [area.id, area]));
  const teamById = new Map(result.project.areas.map(area => [area.id, area]));
  const preserved = new Set(merge.preservedLocalAreaIds);
  const combined: string[] = [];
  let received = 0;
  merge.resolutionProject.areas = merge.resolutionProject.areas.map(area => {
    const local = localById.get(area.id);
    const team = teamById.get(area.id);
    if (!preserved.has(area.id)) {
      if (!local || local.sharedVersion !== team?.sharedVersion
        || local.sharedPublishedAt?.getTime() !== team?.sharedPublishedAt?.getTime()
        || local.updatedAt.getTime() !== team?.updatedAt.getTime()) received++;
      return area;
    }
    if (!local || !team) return area;
    const teamAdvanced = (team.sharedVersion ?? 0) > (local.sharedVersion ?? 0);
    if (!conflicts.has(area.id) && !teamAdvanced) return area;
    combined.push(local.name);
    return combineTeamArea(local, team);
  });
  if (combined.length) validateProjectIdentity(merge.resolutionProject);
  return {
    localProject,
    sharedProject: result.project,
    ...merge,
    appliedRemoteAreaCount: received,
    combinedAreaNames: combined,
    publishedAt: result.publishedAt,
    hasNewerLocalChanges: hasNewerLocalChangesThanSharedSnapshot(localProject, result.publishedAt),
    reason,
  };
}

export function formatPendingSharedPullMessage(pendingPull: PendingSharedPullState) {
  const projectName = pendingPull.localProject.projectName || 'This project';
  const areaNames = pendingPull.localProject.areas
    .filter((area) => pendingPull.preservedLocalAreaIds.includes(area.id))
    .map((area) => `${area.name}${area.purgedAt || area.deletedAt ? ' (pending deletion)' : ''}`);
  const namedAreas = areaNames.slice(0, 5).join(', ')
    + (areaNames.length > 5 ? `, and ${areaNames.length - 5} more` : '');
  const parts = [`${projectName}: team updates are ready.`];
  const changes: string[] = [];
  const affectedTypes = new Set(pendingPull.localProject.areas
    .filter(area => pendingPull.preservedLocalAreaIds.includes(area.id) && area.areaTypeKey)
    .map(area => area.areaTypeKey));
  for (const type of affectedTypes) {
    const count = (project: Project) => project.areas.reduce((sum, area) =>
      area.areaTypeKey === type && !area.deletedAt ? sum + getAreaStats(area).issues : sum, 0);
    const before = count(pendingPull.localProject);
    const after = count(pendingPull.resolutionProject);
    const label = getAreaTypeDefinition(type).label;
    changes.push(`${label} issues: ${before} on this device → ${after} after applying`);
  }
  if (namedAreas) changes.push(`Your work will stay in: ${namedAreas}.`);
  if (pendingPull.appliedRemoteAreaCount > 0) {
    changes.push(`Load team updates for ${namedAreas ? 'the other ' : ''}${pendingPull.appliedRemoteAreaCount} area${pendingPull.appliedRemoteAreaCount === 1 ? '' : 's'}.`);
  }
  if (pendingPull.preservedLocalProjectMetadata) changes.push('Your edited project details will stay.');
  if (changes.length) parts.push(changes.join('\n'));
  if (pendingPull.combinedAreaNames?.length) {
    parts.push(`Combine changes in ${pendingPull.combinedAreaNames.join(', ')}. Keep both sets of notes, photos and files, honor recorded deletions, and use the latest checkpoint status. Check the combined areas before sending.`);
  } else if (pendingPull.conflictingAreaNames.length > 0) {
    const names = pendingPull.conflictingAreaNames.slice(0, 5).join(', ')
      + (pendingPull.conflictingAreaNames.length > 5 ? `, and ${pendingPull.conflictingAreaNames.length - 5} more` : '');
    parts.push(`Review: ${names}. Both versions changed; your complete versions will be kept. Team room and item edits in these areas are not combined.`);
  }
  parts.push('Your current copy is saved on this device first. Sync afterward to send your work and release your areas.');
  return parts.join('\n\n');
}

export function formatPendingSharedPullSuccessMessage(pendingPull: PendingSharedPullState) {
  if (pendingPull.combinedAreaNames?.length) {
    return `Combined changes in ${pendingPull.combinedAreaNames.join(', ')}. Your previous copy is saved on this device. Review the areas, then tap Sync This Team Project to send them.`;
  }
  if (pendingPull.conflictingAreaNames.length > 0) {
    return `Team updates loaded. Your versions of ${pendingPull.conflictingAreaNames.slice(0, 5).join(', ')}${pendingPull.conflictingAreaNames.length > 5 ? `, and ${pendingPull.conflictingAreaNames.length - 5} more` : ''} were kept. Review those areas, then tap Sync This Team Project to send your work and release your locks.`;
  }
  if (pendingPull.preservedLocalAreaCount > 0 || pendingPull.preservedLocalProjectMetadata) {
    return 'Team updates loaded. Your local work was kept. Tap Sync This Team Project to send it and release your locks.';
  }
  return 'Team updates loaded.';
}
