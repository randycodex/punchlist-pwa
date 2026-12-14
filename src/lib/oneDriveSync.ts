import { uploadConcurrency } from '@/lib/syncNetwork';
import { Area, Checkpoint, FileAttachment, Item, Location, PhotoAttachment, Project } from '@/types';
import { splitFacadeLevels } from '@/lib/areas';
import { parseProjectPayload, ProjectPayloadValidationError, serializeProjectPayload } from '@/lib/projectPayload';
import { readLocalStorage, writeLocalStorage } from '@/lib/browserStorage';
import {
  getAllProjects,
  captureLocalProjectSaveToken,
  saveDownloadedProjectIfUnchanged,
  getProject,
  deleteProjectIfUnchanged,
  saveProjectOneDriveFolderName,
  saveProjectPreserveTimestamps,
} from '@/lib/db';
import { recoverInactiveTeamCopy } from '@/features/projects/recoverInactiveTeamCopy';
import { compareProjectCopies } from '@/features/projects/compareProjectCopies';
import { getCollaborationDeviceId } from '@/lib/collaboration/deviceIdentity';
import {
  ensurePunchListFolders,
  listProjectFiles,
  downloadProjectFile,
  downloadDriveItemAsDataUrl,
  uploadProjectFile,
  getProjectFileMetadataInFolder,
  listPhotoProjectFolders,
  listProjectPhotoFiles,
  listProjectExportFiles,
  uploadProjectPhotoFile,
  deleteDriveItem,
  deleteProjectPhotoFolder,
  deleteProjectFolder,
  deleteProjectFolderFromState,
  deleteProjectFoldersFromState,
  moveDriveItemToFolder,
  downloadDeletionLog,
  uploadDeletionLog,
  acquireSyncLease,
  cleanupLegacyPunchListFolders,
  type DriveItem,
  type OneDriveToken,
  assertOneDriveLeaseActive,
} from '@/lib/oneDrive';
import { isMicrosoftConnectionError, isMicrosoftMissingObjectError } from '@/lib/microsoftErrors';

export type SyncConflict = { id: string; name: string; reason?: 'newer-backup' | 'changed-during-upload' };

export type SyncResult = {
  conflicts: SyncConflict[];
  syncedAt: string;
};

export type SyncOptions = {
  pushProjectIds?: string[];
};

export type PushSyncResult = {
  conflicts: SyncConflict[];
};

export type OneDriveBackupResult = {
  conflicts: SyncConflict[];
  backedUpProjectIds: string[];
  failedProjects?: Array<{ id: string; name: string; message: string }>;
  syncedAt: string;
};

export type OneDriveRestoreResult = {
  restoredProjectIds: string[];
  skippedProjectIds: string[];
  permanentlyDeletedProjectNames?: string[];
  recoveredLocalCopies?: Array<{ id: string; name: string }>;
  failedProjects?: Array<{ id: string; name: string; message: string }>;
};

type RemoteProjectFile = {
  id: string;
  name: string;
  eTag?: string;
  lastModifiedDateTime?: string;
  punchlistPath?: string;
};

type ProjectSyncState = {
  updatedAt: string;
  scope?: 'personal';
};

type ProjectSyncStateMap = Record<string, ProjectSyncState>;

type OneDriveSyncRemoteIndex = {
  photoProjectFolders?: DriveItem[];
};

const STORAGE_KEY = 'punchlist-onedrive-last-sync';
const DELETIONS_KEY = 'punchlist-onedrive-deletions';
// Allow a small clock-skew window between devices/Graph timestamps,
// but do not suppress normal recent edits.
const CLOCK_SKEW_TOLERANCE_MS = 2_000;

function setLastSyncTime(date: Date) {
  writeLocalStorage(STORAGE_KEY, date.toISOString());
}

function timestampMs(value: string | Date | undefined) {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function getProjectUpdatedAt(project: Pick<Project, 'updatedAt'> | Project | null | undefined) {
  if (!project) return 0;

  let newest = timestampMs(project.updatedAt);
  const fullProject = project as Partial<Project>;
  if (!Array.isArray(fullProject.areas)) {
    return newest;
  }

  for (const area of fullProject.areas) {
    newest = Math.max(newest, timestampMs(area.updatedAt), timestampMs(area.deletedAt));
    for (const location of area.locations ?? []) {
      newest = Math.max(newest, timestampMs(location.updatedAt));
      for (const item of location.items ?? []) {
        newest = Math.max(newest, timestampMs(item.updatedAt));
        for (const checkpoint of item.checkpoints ?? []) {
          newest = Math.max(newest, timestampMs(checkpoint.updatedAt));
        }
      }
    }
  }

  return newest;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
) {
  if (items.length === 0) return;
  const size = Math.max(1, Math.min(limit, items.length));
  let index = 0;

  const runners = Array.from({ length: size }, async () => {
    while (true) {
      const current = index++;
      if (current >= items.length) return;
      await worker(items[current]);
    }
  });

  // A failed worker must not release the OneDrive sync lease while another
  // worker is still writing files. Wait for every runner before surfacing it.
  const results = await Promise.allSettled(runners);
  const firstFailure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (firstFailure) throw firstFailure.reason;
}

function sanitizeNamePart(value: string | undefined, fallback: string, maxLength = 48) {
  const cleaned = (value ?? '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-_]/gi, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength);
  return cleaned || fallback;
}

function projectJsonFilename(project: Pick<Project, 'id' | 'projectName'>) {
  return `${sanitizeNamePart(project.projectName, 'project')}_${project.id}.json`;
}

function currentProjectFolderName(project: Pick<Project, 'projectName'>) {
  return sanitizeNamePart(project.projectName, 'project');
}

function uniqueProjectFolderName(project: Pick<Project, 'id' | 'projectName'>) {
  return `${currentProjectFolderName(project)}_${project.id}`;
}

function projectFolderName(project: Pick<Project, 'projectName' | 'oneDriveFolderName'>) {
  // Project-specific folders carry a 36-character ID after the name.
  return sanitizeNamePart(project.oneDriveFolderName, currentProjectFolderName(project), 90);
}

function isProjectInTrash(project: Pick<Project, 'deletedAt'>) {
  return !!project.deletedAt;
}

function getProjectIdFromFilename(name: string) {
  const match = name.match(/([0-9a-f-]{36})\.json$/i);
  return match?.[1] ?? null;
}

function getProjectFolderNameFromRemoteFile(file: Pick<RemoteProjectFile, 'punchlistPath'>) {
  const path = file.punchlistPath;
  if (!path) return null;
  const segments = path.split('/').filter(Boolean);
  if (segments.length < 3) return null;
  const parent = segments[segments.length - 2];
  return parent === 'projects' ? null : parent;
}

function isRemoteProjectFileInTrash(file: Pick<RemoteProjectFile, 'punchlistPath'>) {
  return file.punchlistPath?.startsWith('PunchList/Trash Bin/') ?? false;
}

function isRemoteProjectFolderInTrash(folder: Pick<RemoteProjectFile, 'punchlistPath'>) {
  return folder.punchlistPath?.startsWith('PunchList/Trash Bin/') ?? false;
}

function isLegacyPhotoFolder(folder: Pick<RemoteProjectFile, 'punchlistPath'>) {
  return folder.punchlistPath?.startsWith('PunchList/photos/') ?? false;
}

function buildRemoteProjectFileIndex(remoteFiles: RemoteProjectFile[]) {
  const remoteById = new Map<string, typeof remoteFiles>();
  for (const file of remoteFiles) {
    if (!file.name.endsWith('.json')) continue;
    const projectId = getProjectIdFromFilename(file.name);
    if (!projectId) continue;
    const existing = remoteById.get(projectId);
    if (existing) {
      existing.push(file);
    } else {
      remoteById.set(projectId, [file]);
    }
  }
  return remoteById;
}

function buildRemoteFolderProjectFilenames(remoteFiles: RemoteProjectFile[]) {
  const namesByFolder = new Map<string, Set<string>>();
  for (const file of remoteFiles) {
    if (isRemoteProjectFileInTrash(file)) continue;
    const folderName = getProjectFolderNameFromRemoteFile(file);
    if (!folderName || !file.name.endsWith('.json')) continue;
    const names = namesByFolder.get(folderName) ?? new Set<string>();
    names.add(file.name);
    namesByFolder.set(folderName, names);
  }
  return namesByFolder;
}

function pickPrimaryRemoteProjectFile<
  T extends { id: string; name: string; lastModifiedDateTime?: string; eTag?: string; punchlistPath?: string }
>(remoteFiles: T[]): T | undefined {
  return [...remoteFiles].sort(
    (left, right) => timestampMs(right.lastModifiedDateTime) - timestampMs(left.lastModifiedDateTime)
  )[0];
}

async function deleteStaleRemoteProjectFiles(
  token: OneDriveToken,
  project: Pick<Project, 'id' | 'projectName' | 'oneDriveFolderName'>,
  remoteFiles: RemoteProjectFile[],
  trashed: boolean,
  targetFolderName: string,
  keepRemoteId?: string
) {
  const targetFilename = projectJsonFilename(project);
  await runWithConcurrency(
    remoteFiles.filter((file) => {
      if (keepRemoteId && file.id === keepRemoteId) return false;
      return (
        file.name !== targetFilename ||
        getProjectFolderNameFromRemoteFile(file) !== targetFolderName ||
        isRemoteProjectFileInTrash(file) !== trashed
      );
    }),
    2,
    async (file) => {
      try {
        await deleteDriveItem(token, file.id);
      } catch (error) {
        if (!isItemNotFoundError(error)) {
          throw error;
        }
      }
    }
  );
}

function getProjectAreaNames(project: Project) {
  return new Map(project.areas.map((area) => [area.id, area.name]));
}

function getCheckpointAreaIdByCheckpointId(project: Project) {
  const checkpointAreaIds = new Map<string, string>();
  for (const area of project.areas ?? []) {
    for (const location of area.locations ?? []) {
      for (const item of location.items ?? []) {
        for (const checkpoint of item.checkpoints ?? []) {
          checkpointAreaIds.set(checkpoint.id, area.id);
        }
      }
    }
  }
  return checkpointAreaIds;
}

function projectPhotoFilename(
  project: Project,
  photo: Pick<PhotoAttachment, 'id' | 'checkpointId'>,
  index: number
) {
  const areaNames = getProjectAreaNames(project);
  const checkpointAreaIds = getCheckpointAreaIdByCheckpointId(project);
  const areaId = checkpointAreaIds.get(photo.checkpointId);
  const areaName = areaId ? areaNames.get(areaId) : undefined;
  const projectName = sanitizeNamePart(project.projectName, 'project');
  const safeAreaName = sanitizeNamePart(areaName, 'area');
  const sequence = String(index + 1).padStart(3, '0');
  return `${projectName}_${safeAreaName}_${sequence}_${photo.id}.jpg`;
}

function getLegacyProjectFolderNames(project: Pick<Project, 'id' | 'projectName' | 'oneDriveFolderName'>) {
  const currentFolder = currentProjectFolderName(project);
  const stableFolder = projectFolderName(project);
  return [
    `${currentFolder}_${project.id}`,
    project.id,
    ...(currentFolder !== stableFolder ? [currentFolder] : []),
  ];
}

function getProjectFolderIdFromName(name: string) {
  const match = name.match(/_([0-9a-f-]{36})$/i);
  return match?.[1] ?? null;
}

function isCanonicalRemoteProjectFile(
  project: Pick<Project, 'id' | 'projectName' | 'oneDriveFolderName' | 'deletedAt'>,
  file: RemoteProjectFile,
  targetFolderName = projectFolderName(project)
) {
  return (
    file.name === projectJsonFilename(project) &&
    getProjectFolderNameFromRemoteFile(file) === targetFolderName &&
    isRemoteProjectFileInTrash(file) === isProjectInTrash(project)
  );
}

function resolveRemoteProjectFolderName(
  project: Pick<Project, 'id' | 'projectName' | 'oneDriveFolderName'>,
  remoteFiles: RemoteProjectFile[],
  namesByFolder?: Map<string, Set<string>>
) {
  const uniqueFolder = uniqueProjectFolderName(project);
  if (remoteFiles.some((file) => getProjectFolderNameFromRemoteFile(file) === uniqueFolder)) {
    return uniqueFolder;
  }
  const currentFolder = currentProjectFolderName(project);
  const remote = pickPrimaryRemoteProjectFile(remoteFiles);
  const existingFolder = remoteFiles.some((file) => getProjectFolderNameFromRemoteFile(file) === currentFolder)
    ? currentFolder
    : (remote ? getProjectFolderNameFromRemoteFile(remote) : null) ?? projectFolderName(project);
  // A folder can contain old team and personal backups, even with the same ID.
  // Give the personal copy its own stable path before writing another photo.
  if (!remoteFiles.length || [...(namesByFolder?.get(existingFolder) ?? [])].some((name) => name !== projectJsonFilename(project))) {
    return uniqueFolder;
  }
  return existingFolder;
}

function withProjectFolderName<T extends Project>(project: T, folderName?: string | null): T {
  if (!folderName) return project;
  if (project.oneDriveFolderName === folderName) return project;
  return {
    ...project,
    oneDriveFolderName: folderName,
  };
}

function uniqueFolderNames(names: Array<string | null | undefined>) {
  return [...new Set(names.filter((name): name is string => Boolean(name)))];
}

function getProjectFolderCleanupNames(
  project: Pick<Project, 'id' | 'projectName' | 'oneDriveFolderName'>,
  remoteEntries: RemoteProjectFile[],
  targetFolderName: string
) {
  return uniqueFolderNames([
    targetFolderName,
    projectFolderName(project),
    currentProjectFolderName(project),
    ...getLegacyProjectFolderNames(project),
    ...remoteEntries.map((entry) => getProjectFolderNameFromRemoteFile(entry)),
  ]);
}

function getProjectExportsFolderPath(projectFolderName: string, trashed: boolean) {
  return `PunchList${trashed ? '/Trash Bin' : ''}/${projectFolderName}/exports`;
}

function buildMigratedExportName(filename: string, sourceFolderName: string) {
  const dotIndex = filename.lastIndexOf('.');
  if (dotIndex <= 0) {
    return `${filename}_${sourceFolderName}`;
  }
  return `${filename.slice(0, dotIndex)}_${sourceFolderName}${filename.slice(dotIndex)}`;
}

function getProjectPhotosFolderPath(projectFolderName: string, trashed: boolean) {
  return `PunchList${trashed ? '/Trash Bin' : ''}/${projectFolderName}/photos`;
}

async function migrateLegacyProjectExports(
  token: OneDriveToken,
  remoteEntries: RemoteProjectFile[],
  targetFolderName: string,
  trashed: boolean
) {
  const sourceFolderNames = uniqueFolderNames(
    remoteEntries.map((entry) => getProjectFolderNameFromRemoteFile(entry))
  ).filter((folderName) => folderName !== targetFolderName);

  if (sourceFolderNames.length === 0) {
    return;
  }

  const destinationFolderPath = getProjectExportsFolderPath(targetFolderName, trashed);

  await runWithConcurrency(sourceFolderNames, 2, async (sourceFolderName) => {
    const exportFiles = await listProjectExportFiles(token, sourceFolderName, trashed);
    await runWithConcurrency(
      exportFiles.filter((file) => file.id),
      2,
      async (file) => {
        try {
          await moveDriveItemToFolder(token, file.id, destinationFolderPath);
        } catch (error) {
          if (isItemNotFoundError(error)) {
            return;
          }
          if (!(error instanceof Error) || !error.message.toLowerCase().includes('already exists')) {
            throw error;
          }
          await moveDriveItemToFolder(
            token,
            file.id,
            destinationFolderPath,
            buildMigratedExportName(file.name, sourceFolderName)
          );
        }
      }
    );
  });
}

async function migrateCrossStateProjectExports(
  token: OneDriveToken,
  sourceFolderNames: string[],
  targetFolderName: string,
  trashed: boolean
) {
  if (sourceFolderNames.length === 0) {
    return;
  }

  const destinationFolderPath = getProjectExportsFolderPath(targetFolderName, trashed);
  const sourceLabel = trashed ? 'active' : 'trash';

  await runWithConcurrency(sourceFolderNames, 2, async (sourceFolderName) => {
    const sourceExports = await listProjectExportFiles(token, sourceFolderName, !trashed);
    await runWithConcurrency(
      sourceExports.filter((file) => file.id),
      2,
      async (file) => {
        try {
          await moveDriveItemToFolder(token, file.id, destinationFolderPath);
        } catch (error) {
          if (isItemNotFoundError(error)) {
            return;
          }
          if (!(error instanceof Error) || !error.message.toLowerCase().includes('already exists')) {
            throw error;
          }
          await moveDriveItemToFolder(
            token,
            file.id,
            destinationFolderPath,
            buildMigratedExportName(file.name, sourceLabel)
          );
        }
      }
    );
  });
}

async function migratePhotosToFolder(
  token: OneDriveToken,
  photoFiles: Awaited<ReturnType<typeof listProjectPhotoFiles>>,
  destinationFolderPath: string
) {
  await runWithConcurrency(
    photoFiles.filter((file) => file.id),
    3,
    async (file) => {
      try {
        await moveDriveItemToFolder(token, file.id, destinationFolderPath);
      } catch (error) {
        if (isItemNotFoundError(error)) {
          return;
        }
        if (!(error instanceof Error) || !error.message.toLowerCase().includes('already exists')) {
          throw error;
        }
        try {
          await deleteDriveItem(token, file.id);
        } catch (deleteError) {
          if (!isItemNotFoundError(deleteError)) {
            throw deleteError;
          }
        }
      }
    }
  );
}

async function migrateLegacyProjectPhotos(
  token: OneDriveToken,
  project: Pick<Project, 'id' | 'projectName' | 'oneDriveFolderName' | 'deletedAt'>,
  targetFolderName: string,
  sourceFolderNames = uniqueFolderNames([
    targetFolderName,
    currentProjectFolderName(project),
    ...getLegacyProjectFolderNames(project),
  ])
) {
  const trashed = isProjectInTrash(project);
  const destinationFolderPath = getProjectPhotosFolderPath(targetFolderName, trashed);

  // When trash state changes (trash or restore), photos live in the opposite path.
  // Move them to the correct destination before the old folder is deleted.
  await runWithConcurrency(sourceFolderNames, 2, async (sourceFolderName) => {
    const crossStatePhotos = await listProjectPhotoFiles(token, sourceFolderName, !trashed, false);
    if (crossStatePhotos.length > 0) {
      await migratePhotosToFolder(token, crossStatePhotos, destinationFolderPath);
    }
  });

  const legacySourceNames = sourceFolderNames.filter((folderName) => folderName !== targetFolderName);

  if (legacySourceNames.length === 0) {
    return;
  }

  await runWithConcurrency(legacySourceNames, 2, async (sourceFolderName) => {
    const photoFiles = await listProjectPhotoFiles(token, sourceFolderName, trashed, false);
    await migratePhotosToFolder(token, photoFiles, destinationFolderPath);
  });
}

function getPhotoIdFromFilename(name: string) {
  const match = name.match(/_([0-9a-f-]{36})\.jpg$/i);
  return match?.[1] ?? null;
}

// Old backups can contain two sibling checkpoints with the same ID. Repairing
// the second checkpoint also rekeys its photo, but the original photo file in
// OneDrive is still named with the old ID until this device backs it up again.
const legacyPhotoSourceIds = new WeakMap<PhotoAttachment, string>();

function getProjectPhotos(project: Project) {
  const photos: PhotoAttachment[] = [];
  for (const area of project.areas ?? []) {
    for (const location of area.locations ?? []) {
      for (const item of location.items ?? []) {
        for (const checkpoint of item.checkpoints ?? []) {
          photos.push(...(checkpoint.photos ?? []));
        }
      }
    }
  }
  return photos;
}

function normalizeProjectPhotos(project: Project): Project {
  return {
    ...project,
    areas: (project.areas ?? []).map((area) => ({
      ...area,
      locations: (area.locations ?? []).map((location) => ({
        ...location,
        items: (location.items ?? []).map((item) => ({
          ...item,
          checkpoints: (item.checkpoints ?? []).map((checkpoint) => {
            const photoMap = new Map<string, PhotoAttachment>();
            for (const photo of checkpoint.photos ?? []) {
              const existing = photoMap.get(photo.id);
              if (!existing) {
                photoMap.set(photo.id, photo);
                continue;
              }
              if (!existing.imageData && photo.imageData) {
                photoMap.set(photo.id, photo);
              }
            }
            return {
              ...checkpoint,
              photos: [...photoMap.values()],
            };
          }),
        })),
      })),
    })),
  };
}

async function getPhotoProjectFoldersForSync(
  token: OneDriveToken,
  remoteIndex?: OneDriveSyncRemoteIndex
) {
  if (remoteIndex?.photoProjectFolders) {
    return remoteIndex.photoProjectFolders;
  }
  const folders = await listPhotoProjectFolders(token);
  if (remoteIndex) {
    remoteIndex.photoProjectFolders = folders;
  }
  return folders;
}

async function hydrateProjectPhotosFromOneDrive(
  token: OneDriveToken,
  project: Project,
  preferredFolderName?: string,
  remoteIndex?: OneDriveSyncRemoteIndex
): Promise<Project> {
  const normalizedProject = withProjectFolderName(
    normalizeProjectPhotos(project),
    preferredFolderName
  );
  const remoteFolders = await getPhotoProjectFoldersForSync(token, remoteIndex);
  const candidateFolderNames = [
    projectFolderName(normalizedProject),
    ...getLegacyProjectFolderNames(normalizedProject),
  ];
  const candidateFolders = remoteFolders.filter((entry) => {
    if (isRemoteProjectFolderInTrash(entry) !== isProjectInTrash(normalizedProject)) {
      return false;
    }
    return candidateFolderNames.includes(entry.name);
  });

  if (candidateFolders.length === 0) {
    if (getProjectPhotos(normalizedProject).some((photo) => legacyPhotoSourceIds.has(photo) && !photo.imageData)) {
      throw new Error('A photo in this older OneDrive backup is missing. The local project was not changed.');
    }
    return normalizedProject;
  }

  const remotePhotoSets = await Promise.all(
    candidateFolders.map((folder) =>
      listProjectPhotoFiles(token, folder.name, isProjectInTrash(normalizedProject), true)
    )
  );
  const remotePhotos = remotePhotoSets.flat();
  const remotePhotoById = new Map(
    remotePhotos
      .map((photo) => {
        const photoId = getPhotoIdFromFilename(photo.name);
        return photoId ? [photoId, photo] : null;
      })
      .filter((entry): entry is [string, typeof remotePhotos[number]] => entry !== null)
  );

  const missingPhotos: Array<{ photo: PhotoAttachment; driveItemId: string }> = [];
  for (const area of normalizedProject.areas ?? []) {
    for (const location of area.locations ?? []) {
      for (const item of location.items ?? []) {
        for (const checkpoint of item.checkpoints ?? []) {
          for (const photo of checkpoint.photos ?? []) {
            if (photo.imageData) {
              continue;
            }
            const driveItem = remotePhotoById.get(photo.id)
              ?? remotePhotoById.get(legacyPhotoSourceIds.get(photo) ?? '');
            if (!driveItem?.id) {
              continue;
            }
            missingPhotos.push({ photo, driveItemId: driveItem.id });
          }
        }
      }
    }
  }

  await runWithConcurrency(missingPhotos, 3, async ({ photo, driveItemId }) => {
    try {
      const dataUrl = await downloadDriveItemAsDataUrl(token, driveItemId);
      photo.imageData = dataUrl;
    } catch (error) {
      if (!isItemNotFoundError(error)) {
        throw error;
      }
    }
  });

  if (getProjectPhotos(normalizedProject).some((photo) => legacyPhotoSourceIds.has(photo) && !photo.imageData)) {
    throw new Error('A photo in this older OneDrive backup could not be recovered. The local project was not changed.');
  }

  return normalizedProject;
}

async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  const match = dataUrl.match(/^data:([^;,]+)?(;base64)?,(.*)$/);
  if (!match) {
    throw new Error('Photo data is not in a supported format.');
  }

  const mimeType = match[1] || 'application/octet-stream';
  const isBase64 = Boolean(match[2]);
  const payload = match[3];
  const binary = isBase64 ? atob(payload) : decodeURIComponent(payload);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return new Blob([bytes], { type: mimeType });
}

async function syncProjectPhotosToOneDrive(
  token: OneDriveToken,
  project: Project,
  targetFolderName = projectFolderName(project),
  remoteIndex?: OneDriveSyncRemoteIndex
): Promise<void> {
  const localPhotos = getProjectPhotos(project);
  const trashed = isProjectInTrash(project);
  const expectedNames = new Set(
    localPhotos.map((photo, index) => projectPhotoFilename(project, photo, index))
  );
  const expectedPhotoIds = new Set(localPhotos.map((photo) => photo.id));
  const remoteFolders = await getPhotoProjectFoldersForSync(token, remoteIndex);
  const matchingFolder = remoteFolders.find(
    (folder) => folder.name === targetFolderName && isRemoteProjectFolderInTrash(folder) === trashed
  );
  // listPhotoProjectFolders includes real project folders too; only delete old PunchList/photos/* folders here.
  const legacyPhotoFolders = remoteFolders.filter((folder) => {
    if (!isLegacyPhotoFolder(folder)) return false;
    if (folder.name === targetFolderName && isRemoteProjectFolderInTrash(folder) === trashed) return false;
    const folderProjectId = getProjectFolderIdFromName(folder.name);
    return (
      folderProjectId === project.id ||
      getLegacyProjectFolderNames(project).includes(folder.name) ||
      folder.name === currentProjectFolderName(project)
    );
  });
  const remotePhotos = matchingFolder
    ? await listProjectPhotoFiles(token, matchingFolder.name, trashed, false)
    : [];
  const remoteNames = new Set(remotePhotos.map((photo) => photo.name));
  const remotePhotoIds = new Set(
    remotePhotos
      .map((photo) => getPhotoIdFromFilename(photo.name))
      .filter((photoId): photoId is string => Boolean(photoId))
  );

  await runWithConcurrency(localPhotos.map((photo, index) => ({ photo, index })), uploadConcurrency(3), async ({ photo, index }) => {
    const filename = projectPhotoFilename(project, photo, index);
    if (remoteNames.has(filename) || remotePhotoIds.has(photo.id) || !photo.imageData) {
      return;
    }
    const blob = await dataUrlToBlob(photo.imageData);
    await uploadProjectPhotoFile(token, targetFolderName, filename, blob, trashed);
  });

  await runWithConcurrency(
    remotePhotos.filter((photo) => {
      if (!photo.id) return false;
      if (expectedNames.has(photo.name)) return false;
      const remotePhotoId = getPhotoIdFromFilename(photo.name);
      return !remotePhotoId || !expectedPhotoIds.has(remotePhotoId);
    }),
    3,
    async (photo) => {
      try {
        await deleteDriveItem(token, photo.id);
      } catch (error) {
        if (!isItemNotFoundError(error)) {
          throw error;
        }
      }
    }
  );

  await runWithConcurrency(
    legacyPhotoFolders.filter((folder) => folder.id),
    2,
    async (folder) => {
      try {
        await deleteDriveItem(token, folder.id);
      } catch (error) {
        if (!isItemNotFoundError(error)) {
          throw error;
        }
      }
    }
  );
}

async function backupProjectPhotosToOneDrive(
  token: OneDriveToken,
  project: Project,
  targetFolderName = projectFolderName(project),
  remoteIndex?: OneDriveSyncRemoteIndex,
  knownRemotePhotos?: DriveItem[]
): Promise<void> {
  const localPhotos = getProjectPhotos(project);
  const remoteFolders = knownRemotePhotos ? [] : await getPhotoProjectFoldersForSync(token, remoteIndex);
  const matchingFolder = remoteFolders.find(
    (folder) => folder.name === targetFolderName && !isRemoteProjectFolderInTrash(folder)
  );
  const remotePhotos = knownRemotePhotos ?? (matchingFolder
    ? await listProjectPhotoFiles(token, matchingFolder.name, false, false)
    : []);
  const remoteNames = new Set(remotePhotos.map((photo) => photo.name));
  const remotePhotoIds = new Set(
    remotePhotos
      .map((photo) => getPhotoIdFromFilename(photo.name))
      .filter((photoId): photoId is string => Boolean(photoId))
  );

  await runWithConcurrency(localPhotos.map((photo, index) => ({ photo, index })), uploadConcurrency(3), async ({ photo, index }) => {
    const filename = projectPhotoFilename(project, photo, index);
    if (remoteNames.has(filename) || remotePhotoIds.has(photo.id)) {
      return;
    }
    if (!photo.imageData) {
      throw new Error('A photo is unavailable on this device and in OneDrive. The project backup was not updated. Recover the missing photo, then retry sync.');
    }
    const blob = await dataUrlToBlob(photo.imageData);
    await uploadProjectPhotoFile(token, targetFolderName, filename, blob, false);
  });
}

async function separatePersonalProjectPhotos(
  token: OneDriveToken,
  project: Project,
  sourceFolderName: string,
  targetFolderName: string,
  remoteIndex?: OneDriveSyncRemoteIndex
) {
  // Do not move the only copy of a photo. Fill missing local media from the
  // old backup, write the new folder, and verify every referenced photo first.
  const hydrated = await hydrateProjectPhotosFromOneDrive(token, project, sourceFolderName, remoteIndex);
  const referencedPhotos = getProjectPhotos(hydrated);
  const missing = referencedPhotos.filter((photo) => !photo.imageData);
  if (missing.length > 0) {
    throw new Error(`${missing.length} photos are unavailable on this device and in the old OneDrive folder. The original backup was left untouched.`);
  }
  await backupProjectPhotosToOneDrive(token, hydrated, targetFolderName, remoteIndex);
  const targetPhotoFiles = await listProjectPhotoFiles(token, targetFolderName, false, false);
  const targetPhotoIds = new Set(targetPhotoFiles.map((file) => getPhotoIdFromFilename(file.name)).filter(
    (id): id is string => Boolean(id)
  ));
  if (referencedPhotos.some((photo) => !targetPhotoIds.has(photo.id))) {
    throw new Error('Could not verify every photo in the new OneDrive folder. The original backup was left untouched; sync again to finish.');
  }
}

async function removeSeparatedPersonalProjectPhotosFromOldFolder(
  token: OneDriveToken,
  project: Project,
  sourceFolderName: string,
  targetFolderName: string,
  allRemoteFiles: RemoteProjectFile[]
) {
  // Older project snapshots can share photo IDs. Read the other JSON backups
  // in the source folder before removing a K&J-named JPEG from that folder.
  const otherSourceFiles = allRemoteFiles.filter((file) =>
    !isRemoteProjectFileInTrash(file)
    && getProjectFolderNameFromRemoteFile(file) === sourceFolderName
    && file.name !== projectJsonFilename(project)
  );
  const otherPhotoIds = new Set<string>();
  await runWithConcurrency(otherSourceFiles, 2, async (file) => {
    const otherProject = await downloadRemoteProject(token, file.id);
    if (!otherProject) {
      throw new Error('An older OneDrive backup could not be checked. The mixed photo folder was left untouched.');
    }
    getProjectPhotos(otherProject).forEach((photo) => otherPhotoIds.add(photo.id));
  });

  const oldPhotos = await listProjectPhotoFiles(token, sourceFolderName, false, false);
  const projectPrefix = `${currentProjectFolderName(project)}_`;
  const previousPhotosPath = `${getProjectPhotosFolderPath(targetFolderName, false)}/previous`;
  await runWithConcurrency(oldPhotos.filter((file) => file.name.startsWith(projectPrefix)), 2, async (file) => {
    const photoId = getPhotoIdFromFilename(file.name);
    if (!file.id || !photoId || otherPhotoIds.has(photoId)) return;
    // Older JPEGs might differ from a current photo with the same ID. Keep
    // them in this project's archive instead of deleting the only old bytes.
    await ignoreMissingRemoteItem(async () => {
      await moveDriveItemToFolder(token, file.id, previousPhotosPath);
    });
  });
}

async function syncProjectStorageToOneDriveState(
  token: OneDriveToken,
  project: Project,
  remoteEntries: RemoteProjectFile[],
  targetFolderName: string,
  remoteIndex?: OneDriveSyncRemoteIndex
) {
  const trashed = isProjectInTrash(project);
  const sourceFolderNames = getProjectFolderCleanupNames(project, remoteEntries, targetFolderName);

  await migrateLegacyProjectPhotos(token, project, targetFolderName, sourceFolderNames);
  await migrateCrossStateProjectExports(token, sourceFolderNames, targetFolderName, trashed);
  await migrateLegacyProjectExports(token, remoteEntries, targetFolderName, trashed);
  await syncProjectPhotosToOneDrive(token, project, targetFolderName, remoteIndex);
  await deleteProjectFoldersFromState(token, sourceFolderNames, !trashed, project.id);
}

function isConflictError(error: unknown) {
  if (!(error instanceof Error)) return false;
  if ([409, 412].includes((error as Error & { status?: number }).status ?? 0)) return true;
  const message = error.message.toLowerCase();
  return (
    message.includes('precondition failed') ||
    message.includes('etag mismatch') ||
    message.includes('resource has changed') ||
    message.includes('caller last read') ||
    message.includes('name already exists') ||
    message.includes('already exists')
  );
}

async function backupTeamProjectSnapshot(token: OneDriveToken, project: Project) {
  const deviceId = getCollaborationDeviceId();
  // A dedicated top-level container also protects team history from a personal
  // copy with the same local project ID being archived or permanently deleted.
  const teamFolderName = sanitizeNamePart(project.sharedProjectId, 'team', 90);
  const backupFolder = `Team Backups/${teamFolderName}/${deviceId}/${uniqueProjectFolderName(project)}`;
  const remotePhotos = await listProjectPhotoFiles(token, backupFolder, false, false);
  await backupProjectPhotosToOneDrive(token, project, backupFolder, undefined, remotePhotos);

  // Keep the ordinary project payload readable, with an explicit photo location
  // for this device snapshot. Nested backups never enter personal restore/merge.
  const content = JSON.stringify({
    ...JSON.parse(serializeProjectPayload(stripProjectMediaPayload(project))),
    oneDriveBackup: { kind: 'team-device-snapshot', deviceId, photosPath: `PunchList/${backupFolder}/photos` },
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const changedAt = new Date(getProjectUpdatedAt(project)).toISOString().replace(/[:.]/g, '-');
  const filename = `${project.id}_${changedAt}_${hash}.json`;

  const alreadySaved = async () => {
    const remote = await getProjectFileMetadataInFolder(token, backupFolder, filename);
    if (!remote) return false;
    if (await downloadProjectFile(token, remote.id) !== content) {
      throw new Error('The saved Team Project snapshot has different contents. It was preserved; the new backup remains queued.');
    }
    return true;
  };
  if (await alreadySaved()) return;
  // A create-only, content-addressed write is safe to repeat even if the response
  // was lost after commit. Reconcile before retrying; never replace a snapshot.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assertOneDriveLeaseActive(token);
    try {
      await uploadProjectFile(token, backupFolder, filename, content, false, undefined, 'fail');
      return;
    } catch (error) {
      const status = error instanceof Error ? (error as Error & { status?: number }).status : undefined;
      if (!isConflictError(error) && !isMicrosoftConnectionError(error)
        && !isMicrosoftMissingObjectError(error) && !(error instanceof Error && error.name === 'TimeoutError')
        && !(status && (status === 408 || status >= 500))) throw error;
      if (await alreadySaved()) return;
      if (attempt === 2) {
        throw new Error('The Team Project backup could not finish after three attempts. Your work is saved on this device; retry OneDrive Sync / Backup.', { cause: error });
      }
    }
  }
}

async function uploadProjectFileRecoveringMissingRemote(
  token: OneDriveToken,
  projectFolderName: string,
  filename: string,
  content: string,
  trashed: boolean,
  etag?: string
) {
  try {
    return await uploadProjectFile(token, projectFolderName, filename, content, trashed, etag);
  } catch (error) {
    if (etag && isItemNotFoundError(error)) {
      return uploadProjectFile(token, projectFolderName, filename, content, trashed);
    }
    throw error;
  }
}

function isItemNotFoundError(error: unknown) {
  return isMicrosoftMissingObjectError(error);
}

function normalizeSyncStateMap(raw: unknown): ProjectSyncStateMap {
  if (!raw || typeof raw !== 'object') {
    return {};
  }

  const normalized: ProjectSyncStateMap = {};

  for (const [projectId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') {
      normalized[projectId] = {
        updatedAt: value,
      };
      continue;
    }

    if (!value || typeof value !== 'object') {
      continue;
    }

    const updatedAt = (value as { updatedAt?: unknown }).updatedAt;
    if (typeof updatedAt !== 'string') {
      continue;
    }

    normalized[projectId] = {
      updatedAt,
      ...((value as { scope?: unknown }).scope === 'personal' ? { scope: 'personal' as const } : {}),
    };
  }

  return normalized;
}

function getLocalSyncStates(): ProjectSyncStateMap {
  try {
    const raw = readLocalStorage(DELETIONS_KEY);
    if (!raw) return {};
    return normalizeSyncStateMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

function setLocalSyncStates(syncStates: ProjectSyncStateMap) {
  writeLocalStorage(DELETIONS_KEY, JSON.stringify(syncStates));
}

function isAfterOrEqual(left: string, right: string | undefined) {
  if (!right) return true;
  return new Date(left).getTime() >= new Date(right).getTime();
}

function compareTimestampsWithTolerance(
  left: string | Date | number | undefined,
  right: string | Date | number | undefined,
  toleranceMs = CLOCK_SKEW_TOLERANCE_MS
) {
  const leftMs = typeof left === 'number' ? left : timestampMs(left);
  const rightMs = typeof right === 'number' ? right : timestampMs(right);
  const difference = leftMs - rightMs;
  if (difference > toleranceMs) return 1;
  if (difference < -toleranceMs) return -1;
  return 0;
}

function maxDate(left: Date | undefined, right: Date | undefined) {
  if (!left) return right;
  if (!right) return left;
  return left.getTime() >= right.getTime() ? left : right;
}

function entityChangedAt(value: { updatedAt?: Date; deletedAt?: Date; purgedAt?: Date }) {
  return Math.max(
    timestampMs(value.updatedAt),
    timestampMs(value.deletedAt),
    timestampMs(value.purgedAt)
  );
}

function isRightNewer(
  left: { updatedAt?: Date; deletedAt?: Date; purgedAt?: Date },
  right: { updatedAt?: Date; deletedAt?: Date; purgedAt?: Date }
) {
  return entityChangedAt(right) > entityChangedAt(left) + CLOCK_SKEW_TOLERANCE_MS;
}

function sortBySortOrder<T extends { sortOrder: number }>(items: T[]) {
  return [...items].sort((left, right) => left.sortOrder - right.sortOrder);
}

function mergeById<T extends { id: string }>(
  localItems: T[] = [],
  remoteItems: T[] = [],
  mergeItem: (localItem: T, remoteItem: T) => T
) {
  const merged = new Map<string, T>();
  for (const item of remoteItems) {
    merged.set(item.id, item);
  }
  for (const localItem of localItems) {
    const remoteItem = merged.get(localItem.id);
    merged.set(localItem.id, remoteItem ? mergeItem(localItem, remoteItem) : localItem);
  }
  return [...merged.values()];
}

function mergePhotos(localPhotos: PhotoAttachment[] = [], remotePhotos: PhotoAttachment[] = []) {
  return mergeById(localPhotos, remotePhotos, (localPhoto, remotePhoto) => {
    const base = timestampMs(remotePhoto.createdAt) > timestampMs(localPhoto.createdAt)
      ? remotePhoto
      : localPhoto;
    const mergedPhoto = {
      ...base,
      imageData: base.imageData || localPhoto.imageData || remotePhoto.imageData,
      thumbnail: base.thumbnail || localPhoto.thumbnail || remotePhoto.thumbnail,
    };
    const sourceId = legacyPhotoSourceIds.get(remotePhoto) ?? legacyPhotoSourceIds.get(localPhoto);
    if (sourceId) legacyPhotoSourceIds.set(mergedPhoto, sourceId);
    return mergedPhoto;
  });
}

function mergeFiles(localFiles: FileAttachment[] = [], remoteFiles: FileAttachment[] = []) {
  return mergeById(localFiles, remoteFiles, (localFile, remoteFile) => {
    const base = timestampMs(remoteFile.createdAt) > timestampMs(localFile.createdAt)
      ? remoteFile
      : localFile;
    return {
      ...base,
      data: base.data || localFile.data || remoteFile.data,
    };
  });
}

function mergeCheckpoints(localCheckpoint: Checkpoint, remoteCheckpoint: Checkpoint): Checkpoint {
  const deletedPhotoIds = [...new Set([...(localCheckpoint.deletedPhotoIds ?? []), ...(remoteCheckpoint.deletedPhotoIds ?? [])])];
  const deletedFileIds = [...new Set([...(localCheckpoint.deletedFileIds ?? []), ...(remoteCheckpoint.deletedFileIds ?? [])])];
  const base = isRightNewer(localCheckpoint, remoteCheckpoint) ? remoteCheckpoint : localCheckpoint;
  return {
    ...base,
    updatedAt: maxDate(localCheckpoint.updatedAt, remoteCheckpoint.updatedAt) ?? base.updatedAt,
    deletedPhotoIds,
    deletedFileIds,
    photos: mergePhotos(localCheckpoint.photos, remoteCheckpoint.photos).filter((photo) => !deletedPhotoIds.includes(photo.id)),
    files: mergeFiles(localCheckpoint.files, remoteCheckpoint.files).filter((file) => !deletedFileIds.includes(file.id)),
  };
}

function mergeItems(localItem: Item, remoteItem: Item): Item {
  const base = isRightNewer(localItem, remoteItem) ? remoteItem : localItem;
  return {
    ...base,
    updatedAt: maxDate(localItem.updatedAt, remoteItem.updatedAt) ?? base.updatedAt,
    checkpoints: sortBySortOrder(
      mergeById(localItem.checkpoints, remoteItem.checkpoints, mergeCheckpoints)
    ),
  };
}

function mergeLocations(localLocation: Location, remoteLocation: Location): Location {
  const base = isRightNewer(localLocation, remoteLocation) ? remoteLocation : localLocation;
  return {
    ...base,
    updatedAt: maxDate(localLocation.updatedAt, remoteLocation.updatedAt) ?? base.updatedAt,
    items: sortBySortOrder(
      mergeById(localLocation.items, remoteLocation.items, mergeItems)
    ),
  };
}

function mergeAreas(localArea: Area, remoteArea: Area): Area {
  if (localArea.purgedAt || remoteArea.purgedAt) {
    const purgedArea = !localArea.purgedAt
      ? remoteArea
      : !remoteArea.purgedAt
        ? localArea
        : timestampMs(remoteArea.purgedAt) > timestampMs(localArea.purgedAt)
          ? remoteArea
          : localArea;
    return {
      ...purgedArea,
      deletedAt: purgedArea.deletedAt ?? purgedArea.purgedAt,
      locations: [],
      notes: '',
    };
  }
  const base = isRightNewer(localArea, remoteArea) ? remoteArea : localArea;
  const locations = sortBySortOrder(
    mergeById(localArea.locations, remoteArea.locations, mergeLocations)
  );
  const selectedFacadeLevels =
    base.areaTypeKey === 'facade' ? new Set(splitFacadeLevels(base.facadeLevel)) : null;

  return {
    ...base,
    updatedAt: maxDate(localArea.updatedAt, remoteArea.updatedAt) ?? base.updatedAt,
    locations: selectedFacadeLevels?.size
      ? locations.filter((location) => selectedFacadeLevels.has(location.name.trim()))
      : locations,
  };
}

export function mergeProjects(localProject: Project, remoteProject: Project): Project {
  const base = isRightNewer(localProject, remoteProject) ? remoteProject : localProject;
  return {
    ...base,
    oneDriveFolderName: remoteProject.oneDriveFolderName ?? localProject.oneDriveFolderName,
    updatedAt: maxDate(localProject.updatedAt, remoteProject.updatedAt) ?? base.updatedAt,
    areas: sortBySortOrder(
      mergeById(localProject.areas, remoteProject.areas, mergeAreas)
    ),
  };
}

function stripProjectMediaPayload(project: Project): Project {
  return {
    ...project,
    facadeElevationDrawings: project.facadeElevationDrawings?.map((drawing) => ({
      ...drawing,
      dataUrl: '',
    })),
    areas: (project.areas ?? []).map((area) => ({
      ...area,
      locations: (area.locations ?? []).map((location) => ({
        ...location,
        items: (location.items ?? []).map((item) => ({
          ...item,
          checkpoints: (item.checkpoints ?? []).map((checkpoint) => ({
            ...checkpoint,
            photos: (checkpoint.photos ?? []).map((photo) => ({
              ...photo,
              imageData: '',
              thumbnail: undefined,
            })),
            files: (checkpoint.files ?? []).map((file) => ({
              ...file,
              data: '',
            })),
          })),
        })),
      })),
    })),
  };
}

function projectsEqual(left: Project, right: Project) {
  return JSON.stringify(stripProjectMediaPayload(left)) === JSON.stringify(stripProjectMediaPayload(right));
}

function mergeSyncStates(
  localSyncStates: ProjectSyncStateMap,
  remoteSyncStates: ProjectSyncStateMap
) {
  const merged: ProjectSyncStateMap = { ...remoteSyncStates };

  for (const [projectId, localState] of Object.entries(localSyncStates)) {
    const remoteState = remoteSyncStates[projectId];
    if (!remoteState || timestampMs(localState.updatedAt) >= timestampMs(remoteState.updatedAt)) {
      merged[projectId] = localState;
    }
  }

  for (const [projectId, remoteState] of Object.entries(remoteSyncStates)) {
    const localState = localSyncStates[projectId];
    if (!localState || timestampMs(remoteState.updatedAt) > timestampMs(localState.updatedAt)) {
      merged[projectId] = remoteState;
    }
  }

  for (const [projectId, state] of Object.entries(merged)) {
    if (localSyncStates[projectId]?.scope === 'personal' || remoteSyncStates[projectId]?.scope === 'personal') {
      merged[projectId] = { ...state, scope: 'personal' };
    }
  }

  return merged;
}

function syncStateMapsEqual(left: ProjectSyncStateMap, right: ProjectSyncStateMap) {
  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  if (leftEntries.length !== rightEntries.length) return false;
  for (const [projectId, state] of leftEntries) {
    const rightState = right[projectId];
    if (!rightState) return false;
    if (rightState.updatedAt !== state.updatedAt || rightState.scope !== state.scope) return false;
  }
  return true;
}

export function markProjectDeleted(project: Pick<Project, 'id' | 'sharedProjectId'>, deletedAt = new Date()) {
  // Removing a team copy from this device must not delete its OneDrive backup.
  if (project.sharedProjectId) return;
  const syncStates = getLocalSyncStates();
  syncStates[project.id] = {
    updatedAt: deletedAt.toISOString(),
    scope: 'personal',
  };
  setLocalSyncStates(syncStates);
}

export function unmarkProjectDeleted(projectId: string) {
  const syncStates = getLocalSyncStates();
  delete syncStates[projectId];
  setLocalSyncStates(syncStates);
}

export function resolveProjectSyncStates(
  syncStates: ProjectSyncStateMap,
  localProjectMap: Map<string, Project>,
  remoteFilesById: Map<string, Array<{ id: string; name: string; eTag?: string; lastModifiedDateTime?: string }>>
) {
  const next: ProjectSyncStateMap = { ...syncStates };
  const revivedRemoteProjectIds = new Set<string>();

  for (const [projectId, syncState] of Object.entries(syncStates)) {
    const localProject = localProjectMap.get(projectId);
    // Hard-delete tombstones apply only after the local project record is gone.
    // App-trash projects still exist locally and should sync to OneDrive's Trash Bin.
    if (localProject) {
      delete next[projectId];
      continue;
    }

    const remote = pickPrimaryRemoteProjectFile(remoteFilesById.get(projectId) ?? []);
    if (
      remote &&
      compareTimestampsWithTolerance(remote.lastModifiedDateTime, syncState.updatedAt) > 0
    ) {
      // Only a project file recreated after the hard delete cancels its tombstone. Keeping a
      // newer tombstone lets the deletion phase remove an older OneDrive file before the pull
      // phase has a chance to restore it locally.
      revivedRemoteProjectIds.add(projectId);
      delete next[projectId];
      continue;
    }
  }

  return { syncStates: next, revivedRemoteProjectIds };
}

async function downloadRemoteProject(token: OneDriveToken, remoteId: string): Promise<Project | null> {
  let raw: string;
  try {
    raw = await downloadProjectFile(token, remoteId);
  } catch (error) {
    if (isItemNotFoundError(error)) {
      return null;
    }
    throw error;
  }
  try {
    const photoSourceIds = new Map<string, string>();
    const project = parseProjectPayload(JSON.parse(raw), 1, {
      onAttachmentRekey: ({ kind, oldId, newId }) => {
        if (kind === 'photos') photoSourceIds.set(newId, oldId);
      },
    });
    if (photoSourceIds.size > 0) {
      for (const photo of getProjectPhotos(project)) {
        const sourceId = photoSourceIds.get(photo.id);
        if (sourceId) legacyPhotoSourceIds.set(photo, sourceId);
      }
    }
    return project;
  } catch (error) {
    const problem = error instanceof ProjectPayloadValidationError
      ? `OneDrive project data is invalid: ${error.message}`
      : 'OneDrive project data is invalid.';
    throw new Error(`${problem} Your local project was not changed.`, { cause: error });
  }
}

async function getRemoteProjectPayloadUpdatedAt(
  token: OneDriveToken,
  expectedProjectId: string,
  remote?: Pick<RemoteProjectFile, 'id' | 'lastModifiedDateTime'>,
  cache?: Map<string, number>
) {
  if (!remote?.id) {
    return 0;
  }
  const cached = cache?.get(remote.id);
  if (cached !== undefined) {
    return cached;
  }
  const remoteProject = await downloadRemoteProject(token, remote.id);
  if (remoteProject && remoteProject.id !== expectedProjectId) {
    throw new Error('The OneDrive backup ID does not match its filename. The backup was not overwritten.');
  }
  const updatedAt = getProjectUpdatedAt(remoteProject);
  cache?.set(remote.id, updatedAt);
  return updatedAt;
}

async function ignoreMissingRemoteItem(action: () => Promise<void>) {
  try {
    await action();
  } catch (error) {
    if (!isItemNotFoundError(error)) {
      throw error;
    }
  }
}

export async function syncProjectsWithOneDrive(token: OneDriveToken, options: SyncOptions = {}): Promise<SyncResult> {
  const releaseSyncLease = await acquireSyncLease(token);
  token = releaseSyncLease.token;

  try {
    await ensurePunchListFolders(token);

    const conflictsById = new Map<string, SyncConflict>();
    const addConflict = (id: string, name: string) => {
      if (!conflictsById.has(id)) {
        conflictsById.set(id, { id, name });
      }
    };
    const [remoteFiles, localProjects, remoteDeletions] = await Promise.all([
      listProjectFiles(token),
      getAllProjects(),
      downloadDeletionLog(token),
    ]);
    const localSyncStates = getLocalSyncStates();
    const localProjectMap = new Map(localProjects.map((project) => [project.id, project]));
    const remoteFilesById = buildRemoteProjectFileIndex(remoteFiles);
    const remoteIndex: OneDriveSyncRemoteIndex = {};
    const requestedPushProjectIds = new Set(options.pushProjectIds ?? []);
    const mergedProjectIdsToPush = new Set<string>();
    const remoteSyncStates = normalizeSyncStateMap(remoteDeletions);
    const mergedSyncStates = mergeSyncStates(localSyncStates, remoteSyncStates);
    const { syncStates: resolvedSyncStates, revivedRemoteProjectIds } = resolveProjectSyncStates(
      mergedSyncStates,
      localProjectMap,
      remoteFilesById
    );
    setLocalSyncStates(resolvedSyncStates);
    if (!syncStateMapsEqual(resolvedSyncStates, remoteSyncStates)) {
      await uploadDeletionLog(token, resolvedSyncStates);
    }
    const remoteDeleteQueue: string[] = [];
    const remoteProjectFolderDeleteQueue = new Set<string>();
    const remotePhotoDeleteQueue = new Set<string>();

    // Apply explicit hard-delete states only when this device no longer has a
    // project record. If it still exists locally, preserving work wins.
    for (const [projectId, syncState] of Object.entries(resolvedSyncStates)) {
      if (localProjectMap.has(projectId)) {
        continue;
      }

      const remoteEntries = remoteFilesById.get(projectId) ?? [];
      const remote = pickPrimaryRemoteProjectFile(remoteEntries);
      const remoteLegacyFolderName = remote?.name.endsWith('.json') ? remote.name.slice(0, -5) : null;
      const folderName = remote ? getProjectFolderNameFromRemoteFile(remote) : null;
      let shouldDeleteRemoteStorage = false;

      if (remote && isAfterOrEqual(syncState.updatedAt, remote.lastModifiedDateTime)) {
        remoteDeleteQueue.push(...remoteEntries.map((entry) => entry.id));
        remoteFilesById.delete(projectId);
        shouldDeleteRemoteStorage = true;
      }

      if (folderName && shouldDeleteRemoteStorage) {
        remoteProjectFolderDeleteQueue.add(folderName);
        remotePhotoDeleteQueue.add(projectId);
        if (remoteLegacyFolderName) {
          remotePhotoDeleteQueue.add(remoteLegacyFolderName);
        }
      }
    }

    await runWithConcurrency(remoteDeleteQueue, 4, (remoteId) =>
      ignoreMissingRemoteItem(() => deleteDriveItem(token, remoteId))
    );
    await runWithConcurrency([...remoteProjectFolderDeleteQueue], 2, (folderName) =>
      ignoreMissingRemoteItem(() => deleteProjectFolder(token, folderName))
    );
    await runWithConcurrency([...remotePhotoDeleteQueue], 2, (folderName) =>
      ignoreMissingRemoteItem(() => deleteProjectPhotoFolder(token, folderName))
    );

  // Pull newer or missing projects from OneDrive
  const remoteProjectUpdatedAtByItemId = new Map<string, number>();
  const pullQueue = [...remoteFilesById.entries()];
  await runWithConcurrency(pullQueue, 4, async ([projectId, remoteEntries]) => {
    const remote = pickPrimaryRemoteProjectFile(remoteEntries);
    if (!remote) return;
    if (!remote.name.endsWith('.json') || !remote.id) return;
    const remoteFolderName = getProjectFolderNameFromRemoteFile(remote);
    const syncState = resolvedSyncStates[projectId];
    if (syncState && isAfterOrEqual(syncState.updatedAt, remote.lastModifiedDateTime)) {
      return;
    }
    const localProject = localProjectMap.get(projectId);
    const sourceToken = localProject ? await captureLocalProjectSaveToken(projectId) : null;
    const remoteProject = await downloadRemoteProject(token, remote.id);
    if (!remoteProject) {
      return;
    }
    if (remoteProject.id !== projectId) throw new Error('The OneDrive backup ID does not match its filename.');
    const remoteProjectWithFolder = withProjectFolderName(remoteProject, remoteFolderName);
    const remoteUpdatedAt = getProjectUpdatedAt(remoteProjectWithFolder);
    remoteProjectUpdatedAtByItemId.set(remote.id, remoteUpdatedAt);
    const hydrateRemoteProject = () =>
      hydrateProjectPhotosFromOneDrive(
        token,
        remoteProjectWithFolder,
        remoteFolderName ?? undefined,
        remoteIndex
      );

    if (!localProject) {
      const hydratedRemoteProject = await hydrateRemoteProject();
      assertOneDriveLeaseActive(token);
      if (!await saveDownloadedProjectIfUnchanged(hydratedRemoteProject, sourceToken)) {
        throw new Error('Local work changed while OneDrive was downloading. Your current project was kept. Retry sync to review the latest changes.');
      }
      localProjectMap.set(projectId, hydratedRemoteProject);
      return;
    }

    const localUpdatedAt = getProjectUpdatedAt(localProject);
    const staleDeleteUpdatedAt = timestampMs(mergedSyncStates[projectId]?.updatedAt);
    if (
      revivedRemoteProjectIds.has(projectId) &&
      localUpdatedAt <= staleDeleteUpdatedAt + CLOCK_SKEW_TOLERANCE_MS
    ) {
      const hydratedRemoteProject = await hydrateRemoteProject();
      assertOneDriveLeaseActive(token);
      if (!await saveDownloadedProjectIfUnchanged(hydratedRemoteProject, sourceToken)) {
        throw new Error('Local work changed while OneDrive was downloading. Your current project was kept. Retry sync to review the latest changes.');
      }
      localProjectMap.set(projectId, hydratedRemoteProject);
      return;
    }

    const fullLocalProject = await getProject(projectId);
    const localProjectForMerge = fullLocalProject ?? localProject;
    const mergedProject = mergeProjects(localProjectForMerge, remoteProjectWithFolder);
    if (!projectsEqual(mergedProject, localProjectForMerge)) {
      const hydratedMergedProject = await hydrateProjectPhotosFromOneDrive(
        token,
        mergedProject,
        remoteFolderName ?? undefined,
        remoteIndex
      );
      assertOneDriveLeaseActive(token);
      if (!await saveDownloadedProjectIfUnchanged(hydratedMergedProject, sourceToken)) {
        throw new Error('Local work changed while OneDrive was downloading. Your current project was kept. Retry sync to review the latest changes.');
      }
      localProjectMap.set(projectId, hydratedMergedProject);
    }
    if (!projectsEqual(mergedProject, remoteProjectWithFolder)) {
      mergedProjectIdsToPush.add(projectId);
    }
  });

  // Push local changes to OneDrive
  const pushProjectIds = new Set(requestedPushProjectIds);
  mergedProjectIdsToPush.forEach((projectId) => pushProjectIds.add(projectId));
  for (const project of localProjectMap.values()) {
    if (!project.deletedAt && !(remoteFilesById.get(project.id)?.length)) {
      pushProjectIds.add(project.id);
    }
  }
  const pushQueue = [...localProjectMap.values()].filter((project) => pushProjectIds.has(project.id));
  await runWithConcurrency(pushQueue, uploadConcurrency(3), async (project) => {
    const filename = projectJsonFilename(project);
    const remoteEntries = remoteFilesById.get(project.id) ?? [];
    const targetFolderName = resolveRemoteProjectFolderName(project, remoteEntries);
    const remote = pickPrimaryRemoteProjectFile(remoteEntries);
    const canonicalRemote = remoteEntries.find((entry) =>
      isCanonicalRemoteProjectFile(project, entry, targetFolderName)
    );
    const syncState = resolvedSyncStates[project.id];
    if (syncState && timestampMs(syncState.updatedAt) >= project.updatedAt.getTime()) {
      return;
    }

    const projectForUpload = await getProject(project.id);
    if (!projectForUpload) {
      return;
    }
    const fullProject = withProjectFolderName(projectForUpload, targetFolderName);
    assertOneDriveLeaseActive(token);
    await saveProjectOneDriveFolderName(fullProject.id, targetFolderName);

    const localUpdatedAt = getProjectUpdatedAt(project);
    const remoteUpdatedAt = await getRemoteProjectPayloadUpdatedAt(
      token,
      project.id,
      remote,
      remoteProjectUpdatedAtByItemId
    );
    const remoteNeedsMergedLocalChanges = mergedProjectIdsToPush.has(project.id);
    const needsProjectFileMigration =
      remoteEntries.length > 0 && (!canonicalRemote || remoteEntries.some((entry) => entry.id !== canonicalRemote.id));
    const freshnessComparison = compareTimestampsWithTolerance(localUpdatedAt, remoteUpdatedAt);
    if (freshnessComparison <= 0 && !needsProjectFileMigration && !remoteNeedsMergedLocalChanges) {
      await syncProjectStorageToOneDriveState(token, fullProject, remoteEntries, targetFolderName, remoteIndex);
      return;
    }

    try {
      const uploadedRemote = await uploadProjectFileRecoveringMissingRemote(
        token,
        targetFolderName,
        filename,
        serializeProjectPayload(stripProjectMediaPayload(fullProject)),
        isProjectInTrash(fullProject),
        canonicalRemote?.eTag
      );
      await deleteStaleRemoteProjectFiles(
        token,
        fullProject,
        remoteEntries,
        isProjectInTrash(fullProject),
        targetFolderName,
        uploadedRemote.id
      );
      await syncProjectStorageToOneDriveState(token, fullProject, remoteEntries, targetFolderName, remoteIndex);
    } catch (error) {
      if (isConflictError(error)) {
        addConflict(project.id, project.projectName);
      } else {
        throw error;
      }
    }
  });

  assertOneDriveLeaseActive(token);
  const syncedAt = new Date();
  setLastSyncTime(syncedAt);
  await cleanupLegacyPunchListFolders(token);

    return { conflicts: [...conflictsById.values()], syncedAt: syncedAt.toISOString() };
  } finally {
    await releaseSyncLease();
  }
}

export async function pushProjectsToOneDrive(token: OneDriveToken, projectIds: string[]): Promise<PushSyncResult> {
  if (projectIds.length === 0) return { conflicts: [] };

  const releaseSyncLease = await acquireSyncLease(token);
  token = releaseSyncLease.token;

  try {
    await ensurePunchListFolders(token);
    const syncStates = getLocalSyncStates();
    const uniqueProjectIds = [...new Set(projectIds)];
    const conflictsById = new Map<string, SyncConflict>();
    const remoteFilesById = buildRemoteProjectFileIndex(await listProjectFiles(token));
    const remoteIndex: OneDriveSyncRemoteIndex = {};

    await runWithConcurrency(uniqueProjectIds, 2, async (projectId) => {
    const syncState = syncStates[projectId];

    const localProject = await getProject(projectId);
    if (!localProject) return;
    if (syncState && timestampMs(syncState.updatedAt) >= localProject.updatedAt.getTime()) return;

    const filename = projectJsonFilename(localProject);
    const remoteEntries = remoteFilesById.get(projectId) ?? [];
    const targetFolderName = resolveRemoteProjectFolderName(localProject, remoteEntries);
    const remote = pickPrimaryRemoteProjectFile(remoteEntries);
    const canonicalRemote = remoteEntries.find((entry) =>
      isCanonicalRemoteProjectFile(localProject, entry, targetFolderName)
    );
    const remoteUpdatedAt = await getRemoteProjectPayloadUpdatedAt(token, localProject.id, remote);
    const localUpdatedAt = getProjectUpdatedAt(localProject);

    const freshnessComparison = compareTimestampsWithTolerance(localUpdatedAt, remoteUpdatedAt);
    if (freshnessComparison < 0) {
      conflictsById.set(projectId, { id: projectId, name: localProject.projectName });
      return;
    }

    const localProjectWithFolder = withProjectFolderName(localProject, targetFolderName);
    assertOneDriveLeaseActive(token);
    await saveProjectOneDriveFolderName(localProjectWithFolder.id, targetFolderName);

    if (freshnessComparison === 0) {
      await syncProjectStorageToOneDriveState(token, localProjectWithFolder, remoteEntries, targetFolderName, remoteIndex);
      return;
    }

    try {
      const uploadedRemote = await uploadProjectFileRecoveringMissingRemote(
        token,
        targetFolderName,
        filename,
        serializeProjectPayload(stripProjectMediaPayload(localProjectWithFolder)),
        isProjectInTrash(localProjectWithFolder),
        canonicalRemote?.eTag
      );
      await deleteStaleRemoteProjectFiles(
        token,
        localProjectWithFolder,
        remoteEntries,
        isProjectInTrash(localProjectWithFolder),
        targetFolderName,
        uploadedRemote.id
      );
      await syncProjectStorageToOneDriveState(token, localProjectWithFolder, remoteEntries, targetFolderName, remoteIndex);
    } catch (error) {
      // Background push should not interrupt the editing flow; full sync can resolve conflicts.
      if (isConflictError(error)) {
        conflictsById.set(projectId, { id: projectId, name: localProject.projectName });
        return;
      }
      throw error;
    }
  });

    assertOneDriveLeaseActive(token);
    return { conflicts: [...conflictsById.values()] };
  } finally {
    await releaseSyncLease();
  }
}

/** Backs up device copies to OneDrive; the team server remains authoritative for collaboration. */
export async function backupProjectsToOneDrive(
  token: OneDriveToken,
  projectIds?: string[],
  forceProjectIds?: string[]
): Promise<OneDriveBackupResult> {
  const releaseSyncLease = await acquireSyncLease(token);
  token = releaseSyncLease.token;

  try {
    await ensurePunchListFolders(token);
    const requestedIds = projectIds?.length ? new Set(projectIds) : null;
    const allLocalProjects = await getAllProjects();
    const localProjects = allLocalProjects.filter((project) =>
      (!project.sharedProjectId || !project.deletedAt) && (!requestedIds || requestedIds.has(project.id))
    );
    const [remoteFiles, remoteDeletionLog] = localProjects.some((project) => !project.sharedProjectId)
      ? await Promise.all([listProjectFiles(token), downloadDeletionLog(token)])
      : [[], {}];
    const allRemoteFilesById = buildRemoteProjectFileIndex(remoteFiles);
    const remoteFilesById = new Map([...allRemoteFilesById].map(([id, entries]) =>
      [id, entries.filter((entry) => !isRemoteProjectFileInTrash(entry))] as const
    ));
    const namesByFolder = buildRemoteFolderProjectFilenames(remoteFiles);
    const remoteIndex: OneDriveSyncRemoteIndex = {};
    const conflictsById = new Map<string, SyncConflict>();
    const backedUpProjectIds: string[] = [];
    const failedProjects: NonNullable<OneDriveBackupResult['failedProjects']> = [];
    const forceIds = new Set(forceProjectIds ?? []);
    const permanentDeletions = mergeSyncStates(
      getLocalSyncStates(), normalizeSyncStateMap(remoteDeletionLog)
    );
    setLocalSyncStates(permanentDeletions);

    await runWithConcurrency(localProjects, 2, async (localProjectMetadata) => {
      try {
        if (!localProjectMetadata.sharedProjectId && permanentDeletions[localProjectMetadata.id]?.scope === 'personal') {
          failedProjects.push({
            id: localProjectMetadata.id,
            name: localProjectMetadata.projectName,
            message: 'A permanent deletion for this personal copy is still being resolved. Its backup was not sent.',
          });
          return;
        }
        // Load full local media only for projects being backed up, including team photos.
        const localProject = await getProject(localProjectMetadata.id);
        if (!localProject || (localProject.sharedProjectId && localProject.deletedAt)) return;
        if (localProject.sharedProjectId !== localProjectMetadata.sharedProjectId) {
          throw new Error('The team link changed while preparing this backup. Your work was kept; retry backup for the current project.');
        }
        if (localProject.sharedProjectId) {
          // Each team device owns its own append-only backup. A newer legacy or
          // other-device JSON must neither block this copy nor be overwritten.
          await backupTeamProjectSnapshot(token, localProject);
          backedUpProjectIds.push(localProject.id);
          return;
        }
        if (localProject.deletedAt) {
          const remoteEntries = allRemoteFilesById.get(localProject.id) ?? [];
          const targetFolderName = resolveRemoteProjectFolderName(localProject, remoteEntries);
          const canonicalRemote = remoteEntries.find((entry) =>
            isCanonicalRemoteProjectFile(localProject, entry, targetFolderName)
          );
          const remote = canonicalRemote ?? pickPrimaryRemoteProjectFile(remoteEntries);
          const remoteUpdatedAt = await getRemoteProjectPayloadUpdatedAt(token, localProject.id, remote);
          if (compareTimestampsWithTolerance(getProjectUpdatedAt(localProject), remoteUpdatedAt) < 0) {
            conflictsById.set(localProject.id, { id: localProject.id, name: localProject.projectName, reason: 'newer-backup' });
            return;
          }
          const projectForBackup = withProjectFolderName(localProject, targetFolderName);
          let keepRemoteId = canonicalRemote?.id;
          // Write the deletion marker even when timestamps are within the
          // clock-skew tolerance. Moving an older active JSON to Trash without
          // that marker would let another device keep its active local copy.
          const uploaded = await uploadProjectFileRecoveringMissingRemote(
            token,
            targetFolderName,
            projectJsonFilename(projectForBackup),
            serializeProjectPayload(stripProjectMediaPayload(projectForBackup)),
            true,
            canonicalRemote?.eTag
          );
          keepRemoteId = uploaded.id;
          await deleteStaleRemoteProjectFiles(
            token, projectForBackup, remoteEntries, true, targetFolderName, keepRemoteId
          );
          return;
        }
        const remoteEntries = remoteFilesById.get(localProject.id) ?? [];
        const targetFolderName = resolveRemoteProjectFolderName(localProject, remoteEntries, namesByFolder);
        const filename = projectJsonFilename(localProject);
        const canonicalRemote = remoteEntries.find((entry) =>
          isCanonicalRemoteProjectFile(localProject, entry, targetFolderName)
        );
        const remote = canonicalRemote
          ?? remoteEntries.find((entry) => entry.name === filename)
          ?? pickPrimaryRemoteProjectFile(remoteEntries);
        const migrationSource = remoteEntries.find((entry) => {
          const folder = getProjectFolderNameFromRemoteFile(entry);
          return entry.name === filename
            && !!folder
            && folder !== targetFolderName
            && [...(namesByFolder.get(folder) ?? [])].some((name) => name !== filename);
        });
        const migrationSourceFolder = migrationSource
          ? getProjectFolderNameFromRemoteFile(migrationSource)
          : null;
        const localUpdatedAt = getProjectUpdatedAt(localProject);
        const remoteUpdatedAt = await getRemoteProjectPayloadUpdatedAt(token, localProject.id, remote);
        const freshnessComparison = compareTimestampsWithTolerance(localUpdatedAt, remoteUpdatedAt);

        // A personal backup from another device may be newer. Preserve it and
        // ask the user to restore/review instead of silently overwriting it.
        if (freshnessComparison < 0) {
          conflictsById.set(localProject.id, {
            id: localProject.id,
            name: localProject.projectName,
            reason: 'newer-backup',
          });
          return;
        }

        const projectForBackup = withProjectFolderName(localProject, targetFolderName);

        try {
          if (migrationSourceFolder) {
            await separatePersonalProjectPhotos(
              token, projectForBackup, migrationSourceFolder, targetFolderName, remoteIndex
            );
          }
          // Photo backups are append-only. Deleting a photo on the device does not
          // remove the computer-accessible JPEG from OneDrive.
          if (!migrationSourceFolder) {
            await backupProjectPhotosToOneDrive(token, projectForBackup, targetFolderName, remoteIndex);
          }
          // Publish references only after every required photo is available.
          if (freshnessComparison > 0 || !canonicalRemote || forceIds.has(localProject.id)) {
            await uploadProjectFileRecoveringMissingRemote(
              token,
              targetFolderName,
              filename,
              serializeProjectPayload(stripProjectMediaPayload(projectForBackup)),
              false,
              canonicalRemote?.eTag
            );
          }

          if (migrationSourceFolder && migrationSource) {
            await removeSeparatedPersonalProjectPhotosFromOldFolder(
              token, projectForBackup, migrationSourceFolder, targetFolderName, remoteFiles
            );
            await ignoreMissingRemoteItem(() => deleteDriveItem(token, migrationSource.id));
          }
          // Only point the local project at the new folder after its JSON and
          // referenced photos are verified. Avoid rewriting photo records here.
          assertOneDriveLeaseActive(token);
          await saveProjectOneDriveFolderName(projectForBackup.id, targetFolderName);
          backedUpProjectIds.push(projectForBackup.id);
        } catch (error) {
          if (isConflictError(error)) {
            conflictsById.set(projectForBackup.id, {
              id: projectForBackup.id,
              name: projectForBackup.projectName,
              reason: 'changed-during-upload',
            });
            return;
          }
          throw error;
        }
      } catch (error) {
        failedProjects.push({
          id: localProjectMetadata.id,
          name: localProjectMetadata.projectName,
          message: error instanceof Error ? error.message : 'OneDrive backup failed.',
        });
      }
    });

    assertOneDriveLeaseActive(token);
    const syncedAt = new Date();
    if (failedProjects.length === 0 && conflictsById.size === 0) setLastSyncTime(syncedAt);
    return {
      conflicts: [...conflictsById.values()],
      backedUpProjectIds,
      failedProjects,
      syncedAt: syncedAt.toISOString(),
    };
  } finally {
    await releaseSyncLease();
  }
}

/**
 * Brings changes from an existing personal backup into this device before the
 * next backup. Shared projects stay under the team server's versioned sync.
 * Neither side's project is deleted by this operation.
 */
export async function mergePersonalProjectsFromOneDrive(token: OneDriveToken, projectIds?: string[], options: { canApply?: () => boolean } = {}): Promise<{
  updatedLocalProjectIds: string[];
  archivedLocalProjectIds: string[];
  forceBackupProjectIds: string[];
}> {
  const releaseSyncLease = await acquireSyncLease(token);
  token = releaseSyncLease.token;
  try {
    await ensurePunchListFolders(token);
    const localProjects = await getAllProjects();
    const requestedIds = projectIds ? new Set(projectIds) : null;
    const localById = new Map(localProjects
      .filter((project) => !requestedIds || requestedIds.has(project.id))
      .map((project) => [project.id, project]));
    // Capture before any remote request so edits made during listing or download
    // cannot be silently merged over by an automatic refresh.
    const sourceTokens = new Map(await Promise.all([...localById.values()].map(async (project) =>
      [project.id, await captureLocalProjectSaveToken(project.id)] as const)));
    const remoteFiles = await listProjectFiles(token);
    const remoteFilesById = buildRemoteProjectFileIndex(
      remoteFiles.filter((entry) => !isRemoteProjectFileInTrash(entry))
    );
    const trashedRemoteFilesById = buildRemoteProjectFileIndex(
      remoteFiles.filter((entry) => isRemoteProjectFileInTrash(entry))
    );
    const remoteIndex: OneDriveSyncRemoteIndex = {};
    const updatedLocalProjectIds: string[] = [];
    const archivedLocalProjectIds: string[] = [];
    const forceBackupProjectIds: string[] = [];
    const permanentDeletions = getLocalSyncStates();

    await runWithConcurrency([...remoteFilesById.entries()], 2, async ([projectId, remoteEntries]) => {
      if (permanentDeletions[projectId]?.scope === 'personal') return;
      const local = localById.get(projectId);
      if (!local || local.deletedAt || local.sharedProjectId) return;
      const remote = pickPrimaryRemoteProjectFile(
        remoteEntries.filter((entry) => entry.name === projectJsonFilename(local))
      ) ?? pickPrimaryRemoteProjectFile(remoteEntries);
      if (!remote?.id || !remote.name.endsWith('.json')) return;
      const remoteProject = await downloadRemoteProject(token, remote.id);
      if (!remoteProject || remoteProject.sharedProjectId) return;
      if (remoteProject.id !== projectId) throw new Error('The OneDrive backup ID does not match its filename. Your local project was not changed.');
      const sourceToken = sourceTokens.get(projectId) ?? null;
      const fullLocal = await getProject(projectId);
      if (!fullLocal) return;
      const folderName = getProjectFolderNameFromRemoteFile(remote);
      const remoteWithFolder = withProjectFolderName(remoteProject, folderName);
      const merged = mergeProjects(fullLocal, remoteWithFolder);
      if (!projectsEqual(merged, remoteWithFolder)) forceBackupProjectIds.push(projectId);
      if (projectsEqual(merged, fullLocal)) return;
      const hydrated = await hydrateProjectPhotosFromOneDrive(
        token,
        merged,
        folderName ?? undefined,
        remoteIndex
      );
      assertOneDriveLeaseActive(token);
      if (options.canApply?.() === false) return;
      if (!await saveDownloadedProjectIfUnchanged(hydrated, sourceToken, options)) {
        throw new Error('Local work changed while OneDrive photos were downloading. Your current project was kept. Sync again to merge the latest changes.');
      }
      updatedLocalProjectIds.push(projectId);
    });

    await runWithConcurrency([...trashedRemoteFilesById.entries()], 2, async ([projectId, remoteEntries]) => {
      if (remoteFilesById.has(projectId)) return;
      const local = localById.get(projectId);
      if (!local || local.deletedAt || local.sharedProjectId) return;
      const remote = pickPrimaryRemoteProjectFile(remoteEntries);
      if (!remote?.id) return;
      const remoteProject = await downloadRemoteProject(token, remote.id);
      if (!remoteProject?.deletedAt || remoteProject.sharedProjectId) return;
      if (remoteProject.id !== projectId) throw new Error('The OneDrive backup ID does not match its filename. Your local project was not changed.');
      const sourceToken = sourceTokens.get(projectId) ?? null;
      const fullLocal = await getProject(projectId);
      if (!fullLocal || fullLocal.deletedAt) return;
      // Keep edits made after another device archived the copy. They need a
      // deliberate review before this device can move them to Trash.
      if (timestampMs(remoteProject.deletedAt) <= getProjectUpdatedAt(fullLocal) + CLOCK_SKEW_TOLERANCE_MS) return;
      const archived = {
        ...fullLocal,
        deletedAt: remoteProject.deletedAt,
        updatedAt: maxDate(fullLocal.updatedAt, remoteProject.deletedAt) ?? fullLocal.updatedAt,
      };
      assertOneDriveLeaseActive(token);
      if (options.canApply?.() === false) return;
      if (!await saveDownloadedProjectIfUnchanged(archived, sourceToken, options)) {
        throw new Error('Local work changed while OneDrive archive status was loading. Your current project was kept.');
      }
      archivedLocalProjectIds.push(projectId);
    });

    assertOneDriveLeaseActive(token);
    return { updatedLocalProjectIds, archivedLocalProjectIds, forceBackupProjectIds };
  } finally {
    await releaseSyncLease();
  }
}

/**
 * Restores personal backups missing from this device. A confirmed inactive
 * team copy can be preserved as a separate local project only by an explicit
 * recovery request; routine sync never converts or duplicates a team copy.
 */
export async function restoreMissingProjectsFromOneDrive(
  token: OneDriveToken,
  options: { recoverInactiveSharedProjectIds?: string[]; canApply?: () => boolean; downloadOnly?: boolean } = {}
): Promise<OneDriveRestoreResult> {
  const releaseSyncLease = await acquireSyncLease(token);
  token = releaseSyncLease.token;

  try {
    await ensurePunchListFolders(token);
    const [localProjects, remoteFiles, remoteDeletionLog] = await Promise.all([
      getAllProjects(),
      listProjectFiles(token),
      downloadDeletionLog(token),
    ]);
    const localById = new Map(localProjects.map((project) => [project.id, project]));
    const localProjectIds = new Set(localById.keys());
    const recoverableIds = new Set(options.recoverInactiveSharedProjectIds ?? []);
    const remoteFilesById = buildRemoteProjectFileIndex(
      remoteFiles.filter((entry) => !isRemoteProjectFileInTrash(entry))
    );
    const remoteIndex: OneDriveSyncRemoteIndex = {};
    const restoredProjectIds: string[] = [];
    const skippedProjectIds: string[] = [];
    const permanentlyDeletedProjectNames: string[] = [];
    const recoveredLocalCopies: NonNullable<OneDriveRestoreResult['recoveredLocalCopies']> = [];
    const failedProjects: NonNullable<OneDriveRestoreResult['failedProjects']> = [];

    // Emptying Trash writes a local deletion marker. Apply it before any
    // personal restore, then publish it so another device cannot re-upload
    // the deleted backup. Older recovery-copy deletions had no scope field;
    // recognize those only when the backup itself is a recovery copy.
    const localDeletionStates = getLocalSyncStates();
    const remoteDeletionStates = normalizeSyncStateMap(remoteDeletionLog);
    const deletionStates = mergeSyncStates(localDeletionStates, remoteDeletionStates);
    const protectedDeletedIds = new Set<string>();
    const deletionsToApply: Array<{
      id: string;
      name: string;
      files: RemoteProjectFile[];
      localProject?: Project;
    }> = [];
    for (const [projectId, state] of Object.entries(deletionStates)) {
      if (state.scope && state.scope !== 'personal') continue;
      const localProject = localById.get(projectId);
      const files = remoteFilesById.get(projectId) ?? [];
      let remoteProjects: Array<Project | null>;
      try {
        remoteProjects = await Promise.all(files.map((file) => downloadRemoteProject(token, file.id)));
      } catch (error) {
        // A malformed historical file must not abort restores of other projects
        // or authorize deleting this project's local or cloud copy.
        protectedDeletedIds.add(projectId);
        failedProjects.push({
          id: projectId,
          name: localProject?.projectName ?? files[0]?.name.replace(/_[0-9a-f-]{36}\.json$/i, '').replace(/[-_]/g, ' ') ?? 'Personal project',
          message: error instanceof Error ? error.message : 'Could not check the OneDrive backup. No copy was deleted.',
        });
        continue;
      }
      const isRecoveredCopy = (project: Project | null | undefined) => Boolean(
        project?.recoveredFromProjectId && project.projectName.startsWith('Recovered local copy - ')
      );
      const legacyRecoveryDeletion = !state.scope
        && (isRecoveredCopy(localProject) || remoteProjects.some(isRecoveredCopy));
      if (state.scope !== 'personal' && !legacyRecoveryDeletion) continue;
      protectedDeletedIds.add(projectId);
      if (remoteProjects.some((project) => project && project.id !== projectId)) {
        failedProjects.push({
          id: projectId,
          name: localProject?.projectName ?? 'Personal project',
          message: 'A OneDrive backup ID does not match its filename. Local and remote copies were kept for review.',
        });
        continue;
      }
      if (localProject?.sharedProjectId || remoteProjects.some((project) => project?.sharedProjectId)) {
        failedProjects.push({
          id: projectId,
          name: localProject?.projectName ?? remoteProjects.find(Boolean)?.projectName ?? 'Personal project',
          message: 'A team copy has this ID. Nothing was deleted; review this copy before syncing it.',
        });
        continue;
      }
      deletionStates[projectId] = { ...state, scope: 'personal' };
      const name = localProject?.projectName ?? remoteProjects.find(Boolean)?.projectName ?? 'Personal project';
      const deletedAt = timestampMs(state.updatedAt);
      if (localProject && getProjectUpdatedAt(localProject) > deletedAt + CLOCK_SKEW_TOLERANCE_MS) {
        failedProjects.push({
          id: projectId, name,
          message: 'This copy has changes newer than its permanent deletion. It was kept for review and will not be restored again automatically.',
        });
        continue;
      }
      if (remoteProjects.some((project) => project && getProjectUpdatedAt(project) > deletedAt + CLOCK_SKEW_TOLERANCE_MS)) {
        failedProjects.push({
          id: projectId, name,
          message: 'The OneDrive copy changed after it was permanently deleted. It was kept for review and will not be restored automatically.',
        });
        continue;
      }
      deletionsToApply.push({ id: projectId, name, files, localProject });
    }

    // Automatic refresh downloads missing copies; deletion cleanup stays explicit.
    if (!options.downloadOnly && options.canApply?.() !== false) {
      const changedDuringDeletion = new Set<string>();
      for (const deletion of deletionsToApply) {
        assertOneDriveLeaseActive(token);
        if (!await deleteProjectIfUnchanged(deletion.id, deletion.localProject ?? null)) {
          changedDuringDeletion.add(deletion.id);
          failedProjects.push({
            id: deletion.id, name: deletion.name,
            message: 'This local copy changed while its deletion was being checked, or has unsaved recovery drafts. The local copy and OneDrive files were kept for review.',
          });
          continue;
        }
        localById.delete(deletion.id);
      }
      if (!syncStateMapsEqual(deletionStates, localDeletionStates)) {
        setLocalSyncStates(deletionStates);
      }
      if (!syncStateMapsEqual(deletionStates, remoteDeletionStates)) {
        await uploadDeletionLog(token, deletionStates);
      }
      for (const deletion of deletionsToApply) {
        if (changedDuringDeletion.has(deletion.id)) continue;
        try {
          await runWithConcurrency(deletion.files, 2, (file) =>
            ignoreMissingRemoteItem(() => deleteDriveItem(token, file.id))
          );
          const folders = new Set(deletion.files.map((file) => getProjectFolderNameFromRemoteFile(file)).filter(
            (folder): folder is string => Boolean(folder)
          ));
          for (const folder of folders) {
            await deleteProjectFolderFromState(token, folder, false, deletion.id);
            await deleteProjectFolderFromState(token, folder, true, deletion.id);
          }
          await deleteProjectPhotoFolder(token, deletion.id);
          remoteFilesById.delete(deletion.id);
          if (deletion.localProject || deletion.files.length > 0) {
            permanentlyDeletedProjectNames.push(deletion.name);
          }
        } catch (error) {
          failedProjects.push({
            id: deletion.id,
            name: deletion.name,
            message: `Removed from this device, but OneDrive deletion is still pending: ${error instanceof Error ? error.message : 'try syncing again.'}`,
          });
        }
      }

    }

    await runWithConcurrency([...remoteFilesById.entries()], 2, async ([projectId, remoteEntries]) => {
      try {
        if (protectedDeletedIds.has(projectId)) {
          skippedProjectIds.push(projectId);
          return;
        }
        const existing = localById.get(projectId);
        if (existing && !existing.sharedProjectId) {
          skippedProjectIds.push(projectId);
          return;
        }

        // A missing backup may be restored only while the ID stays absent.
        // For an explicit team recovery, protect the source copied below.
        const sourceToken = existing ? await captureLocalProjectSaveToken(projectId) : null;

        const remote = pickPrimaryRemoteProjectFile(remoteEntries);
        if (!remote?.id || !remote.name.endsWith('.json')) return;
        const remoteProject = await downloadRemoteProject(token, remote.id);
        if (!remoteProject) throw new Error('The OneDrive backup disappeared while restoring it.');
        // Team projects are restored through active team membership, not old
        // personal OneDrive backups. An inactive team's backup must not bring a
        // locally deleted copy back or create another device-local card.
        if (remoteProject.sharedProjectId || remoteProject.deletedAt) {
          skippedProjectIds.push(projectId);
          return;
        }
        if (remoteProject.id !== projectId) {
          throw new Error('The OneDrive backup ID does not match its filename. Your local project was not changed.');
        }
        if (existing?.sharedProjectId && !recoverableIds.has(projectId)) {
          skippedProjectIds.push(projectId);
          return;
        }
        const folderName = getProjectFolderNameFromRemoteFile(remote);
        const projectWithFolder = withProjectFolderName(remoteProject, folderName);
        const hydratedProject = await hydrateProjectPhotosFromOneDrive(
          token,
          projectWithFolder,
          folderName ?? undefined,
          remoteIndex
        );
        if (existing?.sharedProjectId) {
          const fullLocal = await getProject(projectId);
          if (!fullLocal?.sharedProjectId || fullLocal.sharedProjectId !== existing.sharedProjectId) {
            throw new Error('The local team copy changed during restore. Sync again before restoring this personal backup.');
          }
          // Keep the complete office copy, including locally stored photos and
          // drawings, under a new ID. This also makes it independently backable
          // to OneDrive on the same Sync Projects run.
          const priorRecovery = localProjects.find((candidate) =>
            !candidate.deletedAt && candidate.recoveredFromProjectId === projectId
          );
          const savedPriorRecovery = priorRecovery
            ? await getProject(priorRecovery.id)
            : undefined;
          const priorComparison = savedPriorRecovery
            ? compareProjectCopies(fullLocal, savedPriorRecovery)
            : null;
          const priorIsComplete = priorComparison && !(
            priorComparison.firstOnlyAreaIds.length || priorComparison.firstOnlyCheckpointIds.length
            || priorComparison.firstOnlyLocationIds.length || priorComparison.firstOnlyItemIds.length
            || priorComparison.firstOnlyPhotoIds.length || priorComparison.firstOnlyPhotoDataIds.length
            || priorComparison.firstOnlyFileIds.length || priorComparison.firstOnlyFileDataIds.length
            || priorComparison.differingAreaIds.length || priorComparison.differingLocationIds.length
            || priorComparison.differingItemIds.length || priorComparison.differingCheckpointIds.length
          );
          const recoveryCopy = priorIsComplete
            ? savedPriorRecovery
            : recoverInactiveTeamCopy(fullLocal);
          if (!recoveryCopy) throw new Error('Could not load the recovery copy. Your local project was not changed.');
          assertOneDriveLeaseActive(token);
          if (!priorIsComplete) await saveProjectPreserveTimestamps(recoveryCopy);
          const savedRecovery = await getProject(recoveryCopy.id);
          if (!savedRecovery) throw new Error('Could not verify the office recovery copy. Your local project was not changed.');
          const comparison = compareProjectCopies(fullLocal, savedRecovery);
          if (
            comparison.firstOnlyAreaIds.length || comparison.firstOnlyCheckpointIds.length
            || comparison.firstOnlyLocationIds.length || comparison.firstOnlyItemIds.length
            || comparison.firstOnlyPhotoIds.length || comparison.firstOnlyPhotoDataIds.length
            || comparison.firstOnlyFileIds.length || comparison.firstOnlyFileDataIds.length
            || comparison.differingAreaIds.length || comparison.differingLocationIds.length
            || comparison.differingItemIds.length || comparison.differingCheckpointIds.length
          ) {
            throw new Error('The office recovery copy needs review. Your local team copy was not replaced.');
          }
          recoveredLocalCopies.push({ id: savedRecovery.id, name: savedRecovery.projectName });
        }
        assertOneDriveLeaseActive(token);
        if (options.canApply?.() === false) return;
        if (!await saveDownloadedProjectIfUnchanged(hydratedProject, sourceToken, { resetSharedQueues: Boolean(existing?.sharedProjectId), canApply: options.canApply })) {
          throw new Error('A local project was created or changed while this backup was loading. Your current project and pending changes were kept.');
        }
        localProjectIds.add(projectId);
        restoredProjectIds.push(projectId);
      } catch (error) {
        failedProjects.push({
          id: projectId,
          name: remoteEntries[0]?.name.replace(/_[0-9a-f-]{36}\.json$/i, '').replace(/[-_]/g, ' ') || 'Personal project',
          message: error instanceof Error ? error.message : 'OneDrive restore failed.',
        });
      }
    });

    assertOneDriveLeaseActive(token);
    return { restoredProjectIds, skippedProjectIds, permanentlyDeletedProjectNames, recoveredLocalCopies, failedProjects };
  } finally {
    await releaseSyncLease();
  }
}

export async function hydrateProjectMediaFromOneDrive(
  token: OneDriveToken,
  projectId: string
): Promise<Project | null> {
  const sourceToken = await captureLocalProjectSaveToken(projectId);
  const localProject = await getProject(projectId);
  if (!localProject) {
    return null;
  }

  const hydratedProject = await hydrateProjectPhotosFromOneDrive(
    token,
    localProject,
    localProject.oneDriveFolderName
  );

  assertOneDriveLeaseActive(token);
  if (!await saveDownloadedProjectIfUnchanged(hydratedProject, sourceToken)) {
    throw new Error('Local work changed while photos were downloading. Your current project was kept. Retry loading photos.');
  }
  return hydratedProject;
}
