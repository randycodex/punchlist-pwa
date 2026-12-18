import { validateProjectIdentity } from '@/lib/projectPayload';
import { isPendingSharedSyncVersionConflict } from '@/lib/collaboration/sharedSyncFailure';
import { withBrowserLock } from '@/lib/browserLocks';
import { localAccountKey } from '@/lib/localAccount';
import { applyCheckpointRules, mergeCheckpointRules } from '@/lib/checkpointRules';
import { getCapturedIssueChange } from '@/lib/checkpointCapture';
import { openDB, DBSchema, IDBPDatabase } from 'idb';
import {
  Project,
  Area,
  Location,
  Item,
  Checkpoint,
  PhotoAttachment,
  FileAttachment,
  FacadeElevationDrawing,
  isAreaInspectionComplete,
} from '@/types';
import type { AreaTypeKey, ApartmentUnitType, FacadeOrientation } from '@/lib/areas';
import { v4 as uuidv4 } from 'uuid';
import { deleteProjectCaptureDrafts, hasProjectCaptureDrafts } from '@/lib/captureJournal';
import { tryLocalMediaRecovery } from '@/lib/localMediaRecovery';
import { detachLocalSharedProject } from '@/features/collaboration/detachedSharedProject';

type StoredPhotoAttachment = Omit<PhotoAttachment, 'imageData' | 'thumbnail'> & {
  imageData: string | Blob;
  thumbnail?: string | Blob;
};

type StoredFileAttachment = Omit<FileAttachment, 'data'> & {
  data: string | Blob;
};

interface CheckpointMediaRecord {
  checkpointId: string;
  projectId: string;
  areaId: string;
  photos: StoredPhotoAttachment[];
  files: StoredFileAttachment[];
}

export type UnreadableAttachment = {
  id: string;
  checkpointId: string;
  areaId: string;
  kind: 'photo' | 'thumbnail' | 'file';
  size?: number;
  mimeType?: string;
};

interface ElevationDrawingRecord extends FacadeElevationDrawing {
  projectId: string;
}

interface SyncMetadataRecord {
  key: 'pending';
  projectRevisions?: Record<string, string>;
  fullSyncRevision?: string;
  projectIds: string[];
  fullSyncNeeded: boolean;
  updatedAt: Date;
}

export interface PendingSharedAreaSyncRecord {
  lightweight?: boolean;
  key: string;
  localProjectId: string;
  sharedProjectId: string;
  areaId: string;
  baseVersion: number;
  basePublishedAt: string;
  clientId: string;
  revision: number;
  attemptCount: number;
  blockedByConflict: boolean;
  readyAfterConflictReview?: boolean;
  queuedAt: Date;
  lastError: string | null;
  lastErrorCode?: string | null;
}

export type PendingSharedAreaSyncInput = {
  lightweight?: boolean;
  localProjectId: string;
  sharedProjectId: string;
  areaId: string;
  baseVersion: number;
  basePublishedAt: string;
};

export interface PendingSharedProjectMetadataSyncRecord {
  key: string;
  localProjectId: string;
  sharedProjectId: string;
  baseVersion: number;
  clientId: string;
  revision: number;
  attemptCount: number;
  blockedByConflict: boolean;
  queuedAt: Date;
  lastError: string | null;
  lastErrorCode?: string | null;
}

export type PendingSharedProjectMetadataSyncInput = {
  localProjectId: string;
  sharedProjectId: string;
  baseVersion: number;
};

export type SharedSyncQueueSummary = {
  pendingCount: number;
  conflictCount: number;
  lastConflictError: string | null;
};

export type SharedAreaSyncQueueSummary = SharedSyncQueueSummary;

export interface SharedProjectRecoveryMetadata {
  id: string;
  localProjectId: string;
  sharedProjectId: string;
  projectName: string;
  capturedAt: Date;
  reason: 'before_pull' | 'restore';
  uploadStatus: 'pending' | 'uploaded';
  cloudBackupId: string | null;
  attemptCount: number;
  nextAttemptAt: Date;
  lastError: string | null;
}

interface RecoveryMediaPart {
  id: string;
  localProjectId: string;
  recoveryId: string;
  mediaRecords: CheckpointMediaRecord[];
}

interface SharedProjectRecoveryRecord {
  mediaPartCount?: number;
  id: string;
  localProjectId: string;
  project: Project;
  mediaRecords: CheckpointMediaRecord[];
  elevationDrawingRecords: ElevationDrawingRecord[];
  areaSyncRecords: PendingSharedAreaSyncRecord[];
  metadataSyncRecords: PendingSharedProjectMetadataSyncRecord[];
}

export const SHARED_SYNC_QUEUE_CHANGED_EVENT = 'punchlist-shared-sync-queue-changed';
export const SHARED_AREA_SYNC_QUEUE_CHANGED_EVENT = SHARED_SYNC_QUEUE_CHANGED_EVENT;

type SyncMetadataStore = {
  get(key: 'pending'): Promise<SyncMetadataRecord | undefined>;
  put(value: SyncMetadataRecord): Promise<'pending'>;
};

type SharedProjectMetadataSyncStore = {
  get(key: string): Promise<PendingSharedProjectMetadataSyncRecord | undefined>;
  put(value: PendingSharedProjectMetadataSyncRecord): Promise<string>;
};

interface PunchListDB extends DBSchema {
  projects: {
    key: string;
    value: Project;
    indexes: { 'by-name': string; 'by-date': Date };
  };
  checkpointMedia: {
    key: [string, string];
    value: CheckpointMediaRecord;
    indexes: { 'by-project': string; 'by-project-area': [string, string] };
  };
  elevationDrawings: {
    key: [string, string];
    value: ElevationDrawingRecord;
    indexes: { 'by-project': string };
  };
  syncMetadata: {
    key: 'pending';
    value: SyncMetadataRecord;
  };
  sharedAreaSyncQueue: {
    key: string;
    value: PendingSharedAreaSyncRecord;
    indexes: { 'by-local-project': string; 'by-queued-at': Date };
  };
  sharedProjectMetadataSyncQueue: {
    key: string;
    value: PendingSharedProjectMetadataSyncRecord;
    indexes: { 'by-local-project': string; 'by-queued-at': Date };
  };
  sharedProjectRecovery: {
    key: string;
    value: SharedProjectRecoveryRecord | RecoveryMediaPart;
    indexes: { 'by-local-project': string };
  };
  sharedProjectRecoveryMetadata: {
    key: string;
    value: SharedProjectRecoveryMetadata;
    indexes: { 'by-local-project': string; 'by-shared-project': string; 'by-captured-at': Date };
  };
}

let dbPromise: Promise<IDBPDatabase<PunchListDB>> | null = null;

type LocalSaveStatusDetail = {
  status: 'saving' | 'saved' | 'error';
  message?: string;
};

function reportLocalSaveStatus(detail: LocalSaveStatusDetail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  if (detail.status === 'saved') {
    try {
      window.localStorage.setItem(localAccountKey('punchlist:last-confirmed-local-save'), new Date().toISOString());
    } catch {}
  }
  window.dispatchEvent(new CustomEvent('punchlist-local-save-status', { detail }));
}

function reportSharedSyncQueueChanged() {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new Event(SHARED_SYNC_QUEUE_CHANGED_EVENT));
}

let activeLocalWrites = 0;
const failedLocalWrites = new Map<string, string>();

async function runLocalPersistence<T>(operation: () => Promise<T>, scope = 'project'): Promise<T> {
  activeLocalWrites += 1;
  reportLocalSaveStatus({ status: 'saving' });
  try {
    const result = await withBrowserLock('local-persistence', operation);
    failedLocalWrites.delete(scope);
    return result;
  } catch (error) {
    failedLocalWrites.set(scope, error instanceof Error ? error.message : 'This device could not save the latest change.');
    throw error;
  } finally {
    activeLocalWrites -= 1;
    const message = failedLocalWrites.values().next().value;
    reportLocalSaveStatus(message
      ? { status: 'error', message }
      : { status: activeLocalWrites > 0 ? 'saving' : 'saved' });
  }
}

function sanitizeOneDriveFolderNamePart(value: string | undefined, fallback: string) {
  const cleaned = (value ?? '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-_]/gi, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function stripPhotoPayload(photo: PhotoAttachment): PhotoAttachment {
  return {
    ...photo,
    imageData: '',
    thumbnail: undefined,
  };
}

function stripFilePayload(file: FileAttachment): FileAttachment {
  return {
    ...file,
    data: '',
  };
}

function stripElevationDrawingPayload(drawing: FacadeElevationDrawing): FacadeElevationDrawing {
  return {
    ...drawing,
    dataUrl: '',
  };
}

function cloneProjectWithoutMediaPayload(project: Project): Project {
  return {
    ...project,
    facadeElevationDrawings: project.facadeElevationDrawings?.map(stripElevationDrawingPayload),
    areas: project.areas.map(cloneAreaWithoutMediaPayload),
  };
}

function cloneAreaWithoutMediaPayload(area: Area): Area {
  return {
    ...area,
    locations: area.locations.map((location) => ({
      ...location,
      items: location.items.map((item) => ({
        ...item,
        checkpoints: item.checkpoints.map((checkpoint) => ({
          ...checkpoint,
          photos: checkpoint.photos.map(stripPhotoPayload),
          files: (checkpoint.files ?? []).map(stripFilePayload),
        })),
      })),
    })),
  };
}

function projectHasInlineMediaPayload(project: Project) {
  if (project.facadeElevationDrawings?.some((drawing) => Boolean(drawing.dataUrl))) {
    return true;
  }

  for (const area of project.areas) {
    for (const location of area.locations) {
      for (const item of location.items) {
        for (const checkpoint of item.checkpoints) {
          if (checkpoint.photos.some((photo) => Boolean(photo.imageData || photo.thumbnail))) {
            return true;
          }
          if ((checkpoint.files ?? []).some((file) => Boolean(file.data))) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

function stripProjectMediaPayloadsIfNeeded(project: Project) {
  return projectHasInlineMediaPayload(project) ? cloneProjectWithoutMediaPayload(project) : project;
}

function serializeProjectForStorage(project: Project): {
  storedProject: Project;
  mediaRecords: CheckpointMediaRecord[];
  elevationDrawingRecords: ElevationDrawingRecord[];
} {
  const mediaRecords: CheckpointMediaRecord[] = [];
  const elevationDrawingRecords: ElevationDrawingRecord[] = (project.facadeElevationDrawings ?? [])
    .filter((drawing) => Boolean(drawing.dataUrl))
    .map((drawing) => ({
      ...drawing,
      projectId: project.id,
    }));

  const storedProject: Project = {
    ...project,
    facadeElevationDrawings: project.facadeElevationDrawings?.map(stripElevationDrawingPayload),
    areas: project.areas.map((area) => ({
      ...area,
      locations: area.locations.map((location) => ({
        ...location,
        items: location.items.map((item) => ({
          ...item,
          checkpoints: item.checkpoints.map((checkpoint) => {
            const photos = checkpoint.photos;
            const files = checkpoint.files ?? [];

            if (photos.length > 0 || files.length > 0) {
              mediaRecords.push({
                checkpointId: checkpoint.id,
                projectId: project.id,
                areaId: area.id,
                photos,
                files,
              });
            }

            return {
              ...checkpoint,
              photos: checkpoint.photos.map(stripPhotoPayload),
              files: files.map(stripFilePayload),
            };
          }),
        })),
      })),
    })),
  };

  return { storedProject, mediaRecords, elevationDrawingRecords };
}

function bytesToDataUrl(bytes: Uint8Array, mimeType: string) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return `data:${mimeType || 'application/octet-stream'};base64,${btoa(binary)}`;
}

function readBlobWithFileReader(payload: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== 'string') {
        reject(new Error('Safari returned no saved attachment data.'));
        return;
      }
      const encoded = result.split(',')[1] ?? '';
      const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
      const byteLength = Math.floor(encoded.length * 3 / 4) - padding;
      if (byteLength !== payload.size) {
        reject(new Error('Safari returned an incomplete saved attachment.'));
        return;
      }
      resolve(result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Safari could not read the saved attachment.'));
    reader.onabort = () => reject(new Error('Safari stopped reading the saved attachment.'));
    reader.readAsDataURL(payload);
  });
}

async function storedPayloadToDataUrl(payload: string | Blob | undefined) {
  if (payload === undefined || typeof payload === 'string') return payload;
  const checked = (buffer: ArrayBuffer) => {
    const bytes = new Uint8Array(buffer);
    if (bytes.length !== payload.size) throw new Error('The saved attachment is incomplete.');
    return bytesToDataUrl(bytes, payload.type);
  };
  try {
    return checked(await payload.arrayBuffer());
  } catch (originalError) {
    // Safari may fail one Blob reading API while another can still access the
    // IndexedDB bytes. Never substitute empty data for an unreadable attachment.
    if (typeof FileReader !== 'undefined') {
      try { return await readBlobWithFileReader(payload); } catch { /* Try the Blob URL path. */ }
    }
    if (typeof URL.createObjectURL === 'function') {
      let url: string | undefined;
      try {
        url = URL.createObjectURL(payload);
        const response = await fetch(url);
        if (!response.ok) throw new Error('The saved attachment could not be read.');
        return checked(await response.arrayBuffer());
      } catch { /* Keep the original local storage error. */ }
      finally { if (url) URL.revokeObjectURL(url); }
    }
    // Give WebKit a fresh Blob wrapper and a stream-based consumer. These
    // remain reads of the original bytes; no image is reconstructed or saved.
    try { return checked(await payload.slice(0, payload.size, payload.type).arrayBuffer()); }
    catch { /* Try the streaming consumer. */ }
    if (typeof Response !== 'undefined') {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const read = new Response(payload).arrayBuffer();
        const expired = new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('The saved attachment stream did not finish.')), 3_000);
        });
        return checked(await Promise.race([read, expired]));
      }
      catch { /* Preserve the original error if the backing file is missing. */ }
      finally { if (timeout) clearTimeout(timeout); }
    }
    throw originalError;
  }
}

function dataUrlToStoredPayload(payload: string) {
  // WebKit can retain an IndexedDB Blob record after losing its backing file.
  // Strings avoid that dependency for new and recovered Safari attachments.
  if (typeof navigator !== 'undefined' && /AppleWebKit/i.test(navigator.userAgent)
    && !/Chrome|Chromium|Edg|OPR|Android/i.test(navigator.userAgent)) return payload;
  const match = payload.match(/^data:([^;,]+)?(;base64)?,(.*)$/);
  if (!match) return payload;
  try {
    const mimeType = match[1] || 'application/octet-stream';
    const binary = match[2] ? atob(match[3]) : decodeURIComponent(match[3]);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new Blob([bytes], { type: mimeType });
  } catch {
    return payload;
  }
}

function compactMediaRecord(record: CheckpointMediaRecord): CheckpointMediaRecord {
  return {
    ...record,
    photos: record.photos.map((photo) => ({
      ...photo,
      imageData: typeof photo.imageData === 'string' ? dataUrlToStoredPayload(photo.imageData) : photo.imageData,
      thumbnail: typeof photo.thumbnail === 'string' ? dataUrlToStoredPayload(photo.thumbnail) : photo.thumbnail,
    })),
    files: record.files.map((file) => ({
      ...file,
      data: typeof file.data === 'string' ? dataUrlToStoredPayload(file.data) : file.data,
    })),
  };
}

// Bound concurrent Blob conversions, including when opening an older full backup.
async function mapMediaInBatches<T, R>(items: T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += 4) {
    results.push(...await Promise.all(items.slice(i, i + 4).map(read)));
  }
  return results;
}

async function hydrateMediaRecord(record: CheckpointMediaRecord, unreadable?: UnreadableAttachment[]) {
  async function read(payload: string | Blob | undefined, id: string, kind: UnreadableAttachment['kind']) {
    try { return await storedPayloadToDataUrl(payload); }
    catch (error) {
      if (!unreadable) throw error;
      unreadable.push({ id, checkpointId: record.checkpointId, areaId: record.areaId, kind,
        ...(payload instanceof Blob ? { size: payload.size, mimeType: payload.type } : {}),
      });
      return undefined;
    }
  }
  return {
    photos: await mapMediaInBatches(record.photos, async (photo): Promise<PhotoAttachment> => ({
      ...photo,
      imageData: (await read(photo.imageData, photo.id, 'photo')) ?? '',
      thumbnail: await read(photo.thumbnail, photo.id, 'thumbnail'),
    })),
    files: await mapMediaInBatches(record.files, async (file): Promise<FileAttachment> => ({
      ...file,
      data: (await read(file.data, file.id, 'file')) ?? '',
    })),
  };
}

async function hydrateProjectMedia(
  project: Project,
  mediaRecords: CheckpointMediaRecord[],
  targetAreaId?: string,
  unreadable?: UnreadableAttachment[]
): Promise<Project> {
  if (mediaRecords.length === 0) {
    return project;
  }

  const hydratedMediaRecords = await mapMediaInBatches(mediaRecords,
    async (record) => [record.checkpointId, await hydrateMediaRecord(record, unreadable)] as const
  );
  const mediaByCheckpoint = new Map(hydratedMediaRecords);

  return {
    ...project,
    areas: project.areas.map((area) => {
      if (targetAreaId && area.id !== targetAreaId) {
        return area;
      }

      return {
        ...area,
        locations: area.locations.map((location) => ({
          ...location,
          items: location.items.map((item) => ({
            ...item,
            checkpoints: item.checkpoints.map((checkpoint) => {
              const media = mediaByCheckpoint.get(checkpoint.id);
              if (!media) return checkpoint;
              return {
                ...checkpoint,
                photos: media.photos,
                files: media.files,
              };
            }),
          })),
        })),
      };
    }),
  };
}

function hydrateProjectElevationDrawings(
  project: Project,
  drawingRecords: ElevationDrawingRecord[]
): Project {
  if (drawingRecords.length === 0) {
    return project;
  }

  const recordsByDrawingId = new Map(drawingRecords.map((record) => [record.id, record]));

  return {
    ...project,
    facadeElevationDrawings: project.facadeElevationDrawings?.map((drawing) => {
      const record = recordsByDrawingId.get(drawing.id);
      if (!record) return drawing;
      return {
        ...drawing,
        id: record.id,
        orientation: record.orientation,
        name: record.name,
        fileName: record.fileName,
        mimeType: record.mimeType,
        size: record.size,
        dataUrl: record.dataUrl,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
    }),
  };
}

function preserveExistingMediaPayloads(
  record: CheckpointMediaRecord,
  existingRecord?: CheckpointMediaRecord
): CheckpointMediaRecord {
  if (!existingRecord) return record;

  const existingPhotosById = new Map(existingRecord.photos.map((photo) => [photo.id, photo]));
  const existingFilesById = new Map(existingRecord.files.map((file) => [file.id, file]));

  return {
    ...record,
    photos: record.photos.map((photo) => {
      const existingPhoto = existingPhotosById.get(photo.id);
      if (!existingPhoto || photo.imageData) return photo;
      return {
        ...photo,
        imageData: existingPhoto.imageData,
        thumbnail: photo.thumbnail ?? existingPhoto.thumbnail,
      };
    }),
    files: record.files.map((file) => {
      const existingFile = existingFilesById.get(file.id);
      if (!existingFile || file.data) return file;
      return {
        ...file,
        data: existingFile.data,
      };
    }),
  };
}

function getDB() {
  if (!dbPromise) {
    dbPromise = openDB<PunchListDB>(localAccountKey('punchlist-db'), 10, {
      blocked() { reportLocalSaveStatus({ status: 'error', message: 'Close other PunchList tabs to finish upgrading local storage. Your existing data is retained.' }); },
      terminated() { dbPromise = null; },
      blocking() {
        void dbPromise?.then((database) => database.close());
        dbPromise = null;
      },
      async upgrade(db, oldVersion, _newVersion, transaction) {
        if (!db.objectStoreNames.contains('projects')) {
          const projectStore = db.createObjectStore('projects', { keyPath: 'id' });
          projectStore.createIndex('by-name', 'projectName');
          projectStore.createIndex('by-date', 'updatedAt');
        }

        if (!db.objectStoreNames.contains('checkpointMedia')) {
          const mediaStore = db.createObjectStore('checkpointMedia', { keyPath: ['projectId', 'checkpointId'] });
          mediaStore.createIndex('by-project', 'projectId');
          mediaStore.createIndex('by-project-area', ['projectId', 'areaId']);
        }

        if (!db.objectStoreNames.contains('elevationDrawings')) {
          const drawingStore = db.createObjectStore('elevationDrawings', { keyPath: ['projectId', 'id'] });
          drawingStore.createIndex('by-project', 'projectId');
        }

        if (!db.objectStoreNames.contains('syncMetadata')) {
          db.createObjectStore('syncMetadata', { keyPath: 'key' });
        }

        if (!db.objectStoreNames.contains('sharedAreaSyncQueue')) {
          const sharedAreaSyncStore = db.createObjectStore('sharedAreaSyncQueue', { keyPath: 'key' });
          sharedAreaSyncStore.createIndex('by-local-project', 'localProjectId');
          sharedAreaSyncStore.createIndex('by-queued-at', 'queuedAt');
        }

        if (!db.objectStoreNames.contains('sharedProjectMetadataSyncQueue')) {
          const metadataSyncStore = db.createObjectStore('sharedProjectMetadataSyncQueue', { keyPath: 'key' });
          metadataSyncStore.createIndex('by-local-project', 'localProjectId');
          metadataSyncStore.createIndex('by-queued-at', 'queuedAt');
        }

        if (!db.objectStoreNames.contains('sharedProjectRecovery')) {
          db.createObjectStore('sharedProjectRecovery', { keyPath: 'id' }).createIndex('by-local-project', 'localProjectId');
        }
        if (!db.objectStoreNames.contains('sharedProjectRecoveryMetadata')) {
          const store = db.createObjectStore('sharedProjectRecoveryMetadata', { keyPath: 'id' });
          store.createIndex('by-local-project', 'localProjectId');
          store.createIndex('by-shared-project', 'sharedProjectId');
          store.createIndex('by-captured-at', 'capturedAt');
        }

        if (oldVersion > 0 && oldVersion < 9) {
          const drawings = await transaction.objectStore('elevationDrawings').getAll();
          db.deleteObjectStore('elevationDrawings');
          const store = db.createObjectStore('elevationDrawings', { keyPath: ['projectId', 'id'] });
          store.createIndex('by-project', 'projectId');
          for (const drawing of drawings) await store.put(drawing);
        }

        if (oldVersion < 3 && db.objectStoreNames.contains('projects')) {
          const projectStore = transaction.objectStore('projects');
          const drawingStore = transaction.objectStore('elevationDrawings');
          let cursor = await projectStore.openCursor();

          while (cursor) {
            const project = cursor.value;
            const drawings = project.facadeElevationDrawings ?? [];
            if (drawings.some((drawing) => drawing.dataUrl)) {
              for (const drawing of drawings) {
                if (drawing.dataUrl) {
                  await drawingStore.put({
                    ...drawing,
                    projectId: project.id,
                  });
                }
              }
              await cursor.update({
                ...project,
                facadeElevationDrawings: drawings.map(stripElevationDrawingPayload),
              });
            }
            cursor = await cursor.continue();
          }
        }

        if (oldVersion < 5 && db.objectStoreNames.contains('checkpointMedia')) {
          const projectStore = transaction.objectStore('projects');
          const mediaStore = transaction.objectStore('checkpointMedia');
          if (!mediaStore.indexNames.contains('by-project-area')) {
            mediaStore.createIndex('by-project-area', ['projectId', 'areaId']);
          }

          const areaIdByCheckpointId = new Map<string, string>();
          for (const project of await projectStore.getAll()) {
            for (const area of project.areas ?? []) {
              for (const location of area.locations ?? []) {
                for (const item of location.items ?? []) {
                  for (const checkpoint of item.checkpoints ?? []) {
                    areaIdByCheckpointId.set(checkpoint.id, area.id);
                  }
                }
              }
            }
          }

          let mediaCursor = await mediaStore.openCursor();
          while (mediaCursor) {
            const areaId = areaIdByCheckpointId.get(mediaCursor.value.checkpointId);
            if (areaId && mediaCursor.value.areaId !== areaId) {
              await mediaCursor.update({ ...mediaCursor.value, areaId });
            }
            mediaCursor = await mediaCursor.continue();
          }
        }

        if (oldVersion < 8 && oldVersion > 0) {
          const oldMedia = await transaction.objectStore('checkpointMedia').getAll();
          db.deleteObjectStore('checkpointMedia');
          const mediaStore = db.createObjectStore('checkpointMedia', { keyPath: ['projectId', 'checkpointId'] });
          mediaStore.createIndex('by-project', 'projectId');
          mediaStore.createIndex('by-project-area', ['projectId', 'areaId']);
          for (const record of oldMedia) {
            await mediaStore.put(record);
          }
        }
      },
    }).catch((error) => { dbPromise = null; throw error; });
  }
  return dbPromise;
}

// Project operations
export async function getAllProjects(): Promise<Project[]> {
  const db = await getDB();
  const projects = await db.getAll('projects');
  // IndexedDB already returns structured clones. Current writes keep binary
  // payloads in dedicated stores, so only legacy inline records need another
  // deep clone before they are exposed as dashboard metadata.
  return projects.map((project) => applyCheckpointRules(stripProjectMediaPayloadsIfNeeded(project)));
}

function isMissingLocalObjectError(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown };
  const message = typeof candidate.message === 'string' ? candidate.message.toLowerCase() : '';
  return candidate.name === 'NotFoundError'
    || message.includes('object can not be found here')
    || message.includes('object cannot be found here');
}

async function readProjectMediaRecords(db: IDBPDatabase<PunchListDB>, projectId: string, areaId?: string) {
  try {
    return areaId
      ? await db.getAllFromIndex('checkpointMedia', 'by-project-area', [projectId, areaId])
      : await db.getAllFromIndex('checkpointMedia', 'by-project', projectId);
  } catch (error) {
    if (!isMissingLocalObjectError(error) || !db.objectStoreNames.contains('checkpointMedia')) throw error;
    // A Safari database can retain its records after losing an index. Scan the
    // store instead of discarding locally saved attachments.
    const transaction = db.transaction('checkpointMedia');
    const records: CheckpointMediaRecord[] = [];
    let cursor = await transaction.store.openCursor();
    while (cursor) {
      if (cursor.value.projectId === projectId && (!areaId || cursor.value.areaId === areaId)) {
        records.push(cursor.value);
      }
      cursor = await cursor.continue();
    }
    await transaction.done;
    return records;
  }
}

async function readProjectDrawingRecords(db: IDBPDatabase<PunchListDB>, projectId: string) {
  try {
    return await db.getAllFromIndex('elevationDrawings', 'by-project', projectId);
  } catch (error) {
    if (!isMissingLocalObjectError(error) || !db.objectStoreNames.contains('elevationDrawings')) throw error;
    const transaction = db.transaction('elevationDrawings');
    const records: ElevationDrawingRecord[] = [];
    let cursor = await transaction.store.openCursor();
    while (cursor) {
      if (cursor.value.projectId === projectId) records.push(cursor.value);
      cursor = await cursor.continue();
    }
    await transaction.done;
    return records;
  }
}

async function readProjectOnce(id: string, areaId?: string, unreadable?: UnreadableAttachment[]): Promise<Project | undefined> {
  let stage = 'opening Safari storage';
  try {
    const db = await getDB();
    stage = 'reading the project record';
    const project = await db.get('projects', id);
    if (!project) return undefined;
    applyCheckpointRules(project);
    stage = 'reading saved photos and files';
    const mediaRecords = await readProjectMediaRecords(db, id, areaId);
    stage = 'reading saved drawings';
    const drawingRecords = await readProjectDrawingRecords(db, id);
    stage = 'opening saved photos and files';
    const projectWithMedia = await hydrateProjectMedia(project, mediaRecords, areaId, unreadable);
    return hydrateProjectElevationDrawings(projectWithMedia, drawingRecords);
  } catch (error) {
    const detail = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message
      : 'Unknown local storage error';
    throw new Error(`Could not finish ${stage} on this device. ${detail}`, { cause: error });
  }
}

async function readProjectWithRetry(id: string, areaId?: string): Promise<Project | undefined> {
  try {
    return await readProjectOnce(id, areaId);
  } catch (error) {
    const cause = error instanceof Error ? error.cause : error;
    if (!isMissingLocalObjectError(cause)) throw error;
    // WebKit can fail an individual IndexedDB read while other reads still work.
    // Retrying this read never changes the project or its pending sync queue.
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      return await readProjectOnce(id, areaId);
    } catch (retryError) {
      if (retryError instanceof Error && retryError.message.includes('opening saved photos and files')
        && await tryLocalMediaRecovery(id, areaId)) return readProjectOnce(id, areaId);
      throw retryError;
    }
  }
}

export async function getUnreadableAttachmentIds(projectId: string, areaId?: string) {
  return [...new Set((await getUnreadableAttachments(projectId, areaId)).map((entry) => entry.id))];
}

export async function getUnreadableAttachments(projectId: string, areaId?: string) {
  const unreadable: UnreadableAttachment[] = [];
  for (const record of await readProjectMediaRecords(await getDB(), projectId, areaId)) {
    await hydrateMediaRecord(record, unreadable);
  }
  return unreadable;
}

/** Extract exact surviving media copies without restoring old inspection results. */
export async function getLocalAttachmentRecoveryCopies(projectId: string, canApply: () => boolean, areaId?: string, unreadable?: UnreadableAttachment[]): Promise<Project | undefined> {
  const db = await getDB();
  const source = await getSavedProjectMetadata(projectId);
  if (!source?.sharedProjectId || !canApply()) return undefined;
  const wanted = new Set((unreadable ?? await getUnreadableAttachments(projectId, areaId)).map((entry) => entry.id));
  if (!wanted.size) return source;
  const targets = new Map(source.areas.filter((area) => !areaId || area.id === areaId).flatMap((area) =>
    area.locations.flatMap((room) => room.items.flatMap((item) => item.checkpoints.map((checkpoint) => [checkpoint.id, checkpoint] as const)))));
  const recoveryIds = await db.getAllKeysFromIndex('sharedProjectRecovery', 'by-local-project', projectId);
  for (const recoveryId of recoveryIds) {
    if (!canApply()) return undefined;
    if (recoveryId.includes(':media:')) continue;
    const recovery = await readRecoveryWithMedia(db, recoveryId);
    if (!recovery || recovery.project.sharedProjectId !== source.sharedProjectId) continue;
    const inline = recovery.project.areas.filter((area) => !areaId || area.id === areaId).flatMap((area) =>
      area.locations.flatMap((room) => room.items.flatMap((item) => item.checkpoints.map((checkpoint) => ({
        checkpointId: checkpoint.id, photos: checkpoint.photos, files: checkpoint.files ?? [],
      })))));
    for (const record of [...recovery.mediaRecords.filter((entry) => !areaId || entry.areaId === areaId), ...inline]) {
      const target = targets.get(record.checkpointId);
      if (!target) continue;
      for (const photo of target.photos) {
        if (!wanted.has(photo.id)) continue;
        const candidate = record.photos.find((entry) => entry.id === photo.id && entry.checkpointId === photo.checkpointId
          && new Date(entry.createdAt).getTime() === new Date(photo.createdAt).getTime());
        if (!candidate) continue;
        if (!canApply()) return undefined;
        if (!photo.imageData) try { photo.imageData = await storedPayloadToDataUrl(candidate.imageData) ?? ''; } catch { /* Continue to other copies. */ }
        if (!photo.thumbnail && candidate.thumbnail) try { photo.thumbnail = await storedPayloadToDataUrl(candidate.thumbnail); } catch { /* A recovered original can supply the preview. */ }
      }
      for (const file of target.files ?? []) {
        if (!wanted.has(file.id)) continue;
        const candidate = record.files.find((entry) => entry.id === file.id && entry.checkpointId === file.checkpointId
          && entry.size === file.size && entry.mimeType === file.mimeType
          && new Date(entry.createdAt).getTime() === new Date(file.createdAt).getTime());
        if (!candidate || file.data) continue;
        if (!canApply()) return undefined;
        try { file.data = await storedPayloadToDataUrl(candidate.data) ?? ''; } catch { /* Continue to other copies. */ }
      }
    }
  }
  return canApply() ? source : undefined;
}

/** Restore only unreadable attachment bytes; inspection data and queues stay untouched. */
export async function restoreUnreadableAttachments(
  projectId: string, copies: Project, canApply: () => boolean, areaId?: string
): Promise<number> {
  const sharedProjectId = copies.sharedProjectId;
  if (copies.id !== projectId || !sharedProjectId) throw new Error('The recovery copy does not match this Team project.');
  return runLocalPersistence(async () => {
    const db = await getDB();
    const source = await db.get('projects', projectId);
    if (!source || source.sharedProjectId !== copies.sharedProjectId || !canApply()) return 0;
    const byCheckpoint = new Map(copies.areas.flatMap((area) => area.locations.flatMap((room) =>
      room.items.flatMap((item) => item.checkpoints.map((checkpoint) => [checkpoint.id, checkpoint] as const)))));
    const original = await readProjectMediaRecords(db, projectId, areaId);
    const replacements: CheckpointMediaRecord[] = [];
    let restored = 0;
    for (const record of original) {
      const remote = byCheckpoint.get(record.checkpointId);
      if (!remote) continue;
      const next = { ...record, photos: record.photos.map((photo) => ({ ...photo })), files: record.files.map((file) => ({ ...file })) };
      let changed = false;
      for (const photo of next.photos) {
        const saved = remote.photos.find((entry) => entry.id === photo.id && entry.checkpointId === photo.checkpointId
          && new Date(entry.createdAt).getTime() === new Date(photo.createdAt).getTime());
        if (!saved?.imageData) continue;
        try { await storedPayloadToDataUrl(photo.imageData); } catch {
          // Store recovered bytes as strings on every browser; don't recreate
          // the failing Blob reference or change the attachment's identity.
          photo.imageData = saved.imageData;
          changed = true; restored += 1;
        }
        if (photo.thumbnail) {
          try { await storedPayloadToDataUrl(photo.thumbnail); } catch {
            photo.thumbnail = saved.thumbnail ?? saved.imageData;
            changed = true;
          }
        }
      }
      for (const file of next.files) {
        const saved = remote.files?.find((entry) => entry.id === file.id && entry.checkpointId === file.checkpointId
          && entry.size === file.size && entry.mimeType === file.mimeType
          && new Date(entry.createdAt).getTime() === new Date(file.createdAt).getTime());
        if (!saved?.data) continue;
        try { await storedPayloadToDataUrl(file.data); } catch {
          file.data = saved.data;
          changed = true; restored += 1;
        }
      }
      if (changed) replacements.push(next);
    }
    if (!replacements.length || !canApply()) return 0;
    // Keep the exact previous records, including broken Blob references and
    // unsent queues, before replacing any byte. Quota failures roll back all.
    const mediaRecords = await readProjectMediaRecords(db, projectId);
    const drawingRecords = await readProjectDrawingRecords(db, projectId);
    const tx = db.transaction(['projects', 'checkpointMedia', 'sharedAreaSyncQueue', 'sharedProjectMetadataSyncQueue', 'sharedProjectRecovery', 'sharedProjectRecoveryMetadata'], 'readwrite');
    const current = await tx.objectStore('projects').get(projectId);
    if (!current || current.sharedProjectId !== copies.sharedProjectId || !canApply()) { await tx.done; return 0; }
    const capturedAt = new Date();
    const recoveryId = uuidv4();
    await tx.objectStore('sharedProjectRecovery').add({
      id: recoveryId, localProjectId: projectId, project: current, mediaRecords,
      elevationDrawingRecords: drawingRecords,
      areaSyncRecords: await tx.objectStore('sharedAreaSyncQueue').index('by-local-project').getAll(projectId),
      metadataSyncRecords: await tx.objectStore('sharedProjectMetadataSyncQueue').index('by-local-project').getAll(projectId),
    });
    await tx.objectStore('sharedProjectRecoveryMetadata').add({
      id: recoveryId, localProjectId: projectId, sharedProjectId,
      projectName: current.projectName, capturedAt, reason: 'restore', uploadStatus: 'pending',
      cloudBackupId: null, attemptCount: 0, nextAttemptAt: capturedAt, lastError: null,
    });
    for (const record of replacements) await tx.objectStore('checkpointMedia').put(record);
    await tx.done;
    return restored || replacements.length;
  });
}

export async function getProject(id: string): Promise<Project | undefined> {
  return readProjectWithRetry(id);
}

/** Start a review with saved metadata, drawings and any legacy inline bytes.
 * Separate checkpoint payloads are opened only for incoming area revisions. */
export async function getProjectForTeamReview(id: string) {
  const db = await getDB();
  const project = await db.get('projects', id);
  if (!project) return undefined;
  return hydrateProjectElevationDrawings(applyCheckpointRules(project), await readProjectDrawingRecords(db, id));
}

export async function hydrateTeamReviewAreas(project: Project, ids?: Set<string>): Promise<Project> {
  const areas = [...project.areas];
  const db = await getDB();
  for (const [index, area] of areas.entries()) {
    if (ids && !ids.has(area.id)) continue;
    if (!area.locations.some(room => room.items.some(item => item.checkpoints.some(point =>
      point.photos.some(photo => !photo.imageData) || point.files?.some(file => !file.data))))) continue;
    try {
      const media = await readProjectMediaRecords(db, project.id, area.id);
      const hydrated = await hydrateProjectMedia({ ...project, areas: [area] }, media);
      areas[index] = hydrated.areas[0];
    } catch (error) {
      if (!isMissingLocalObjectError(error)) throw error;
      // Retain the existing WebKit retry and local attachment recovery path.
      const retried = await readProjectWithRetry(project.id, area.id);
      const recovered = retried?.areas.find(entry => entry.id === area.id);
      if (!retried || !recovered || projectMetadataSignature(retried) !== projectMetadataSignature(project)) {
        throw new Error('Local work changed. Reopen the project to review the latest changes.');
      }
      areas[index] = recovered;
    }
  }
  return { ...project, areas };
}

export async function getProjectForArea(id: string, areaId: string): Promise<Project | undefined> {
  return readProjectWithRetry(id, areaId);
}

/** Display only. Missing bytes stay in IndexedDB; sync/export reads remain strict. */
export async function getProjectForAreaPreview(id: string, areaId: string) {
  const unreadableAttachments: UnreadableAttachment[] = [];
  const project = await readProjectOnce(id, areaId, unreadableAttachments);
  return { project, unreadableAttachments };
}

export async function getProjectMetadata(id: string): Promise<Project | undefined> {
  const project = await getSavedProjectMetadata(id);
  return project ? applyCheckpointRules(project) : undefined;
}

/** Recovery reads retain the saved hierarchy and never materialize template changes. */
export async function getSavedProjectMetadata(id: string): Promise<Project | undefined> {
  const db = await getDB();
  const project = await db.get('projects', id);
  return project ? stripProjectMediaPayloadsIfNeeded(project) : undefined;
}

export async function getActiveProjectCount(): Promise<number> {
  const db = await getDB();
  const tx = db.transaction('projects');
  let cursor = await tx.store.openCursor();
  let activeCount = 0;

  while (cursor) {
    if (!cursor.value.deletedAt) {
      activeCount += 1;
    }
    cursor = await cursor.continue();
  }

  await tx.done;
  return activeCount;
}

export async function saveProject(project: Project, areaIds?: Iterable<string>): Promise<void> {
  await runLocalPersistence(() => saveProjectInternal(project, { touch: true, areaIds }));
  if (areaIds) reportSharedSyncQueueChanged();
}

/** A network acknowledgement must never replace edits made during its upload. */
export async function acknowledgePublishedSharedProject(published: Project): Promise<void> {
  if (!published.sharedProjectId || !published.sharedBaselinePublishedAt) {
    throw new Error('The published project has no confirmed team baseline.');
  }
  const baseline = published.sharedBaselinePublishedAt;
  await runLocalPersistence(async () => {
    const db = await getDB();
    const tx = db.transaction(['projects', 'sharedAreaSyncQueue', 'sharedProjectMetadataSyncQueue'], 'readwrite');
    try {
      const current = await tx.objectStore('projects').get(published.id);
      if (!current || current.deletedAt || current.sharedProjectId !== published.sharedProjectId) {
        throw new Error('The local project was removed or its team link changed during publishing.');
      }
      const sent = cloneProjectWithoutMediaPayload(published);
      const sentAreas = new Map(sent.areas.map((area) => [area.id, area]));
      if ((current.sharedBaselinePublishedAt?.getTime() ?? 0) > baseline.getTime()) {
        await tx.done;
        return;
      }
      current.sharedBaselinePublishedAt = baseline;
      if ((current.sharedSnapshotPublishedAt?.getTime() ?? 0) < baseline.getTime()) current.sharedSnapshotPublishedAt = baseline;
      if ((current.sharedMetadataVersion ?? 0) < (published.sharedMetadataVersion ?? 0)) {
        current.sharedMetadataVersion = published.sharedMetadataVersion;
        current.sharedMetadataPublishedAt = published.sharedMetadataPublishedAt;
      }
      for (const area of current.areas) {
        const sentArea = sentAreas.get(area.id);
        if (JSON.stringify(area) !== JSON.stringify(sentArea)) {
          await queueSavedArea(tx.objectStore('sharedAreaSyncQueue'), current, area);
        }
      }
      const metadataKeys = ['projectName', 'address', 'date', 'inspector', 'gcName', 'gcSignoff', 'checkpointRules', 'unitFloorNumbering', 'facadeLevelStart', 'facadeLevelEnd'] as const;
      if (metadataKeys.some((key) => JSON.stringify(current[key]) !== JSON.stringify(sent[key]))) {
        await putPendingSharedProjectMetadataSyncInStore(tx.objectStore('sharedProjectMetadataSyncQueue'), {
          localProjectId: current.id, sharedProjectId: current.sharedProjectId!, baseVersion: current.sharedMetadataVersion ?? 0,
        });
      }
      await tx.objectStore('projects').put(current);
      await tx.done;
    } catch (error) {
      try { tx.abort(); } catch {}
      await tx.done.catch(() => {});
      throw error;
    }
  });
  reportSharedSyncQueueChanged();
}

export async function saveProjectMetadataOnly(
  project: Project,
  options: { touch?: boolean; areaIds?: Iterable<string> } = {}
): Promise<void> {
  await runLocalPersistence(async () => {
    const db = await getDB();
    const shouldMarkPending = options.touch ?? true;
    if (shouldMarkPending) {
      project.updatedAt = new Date();
    }
    const storedProject = cloneProjectWithoutMediaPayload(project);
    const tx = db.transaction(['projects', 'syncMetadata', 'sharedAreaSyncQueue'], 'readwrite');
    try {
      await tx.objectStore('projects').put(storedProject);
      if (shouldMarkPending) {
        await markPendingProjectInStore(tx.objectStore('syncMetadata'), project.id);
      }
      await queueSavedAreas(tx.objectStore('sharedAreaSyncQueue'), project, options.areaIds);
      await tx.done;
    } catch (error) {
      try { tx.abort(); } catch {}
      await tx.done.catch(() => {});
      throw error;
    }
  });
  reportSharedSyncQueueChanged();
}

export async function saveProjectMetadataWithSharedSync(
  project: Project
): Promise<PendingSharedProjectMetadataSyncRecord | null> {
  let queuedRecord: PendingSharedProjectMetadataSyncRecord | null = null;
  await runLocalPersistence(async () => {
    const db = await getDB();
    project.updatedAt = new Date();
    const tx = db.transaction(
      ['projects', 'syncMetadata', 'sharedProjectMetadataSyncQueue'],
      'readwrite'
    );
    const projectStore = tx.objectStore('projects');
    const existingProject = await projectStore.get(project.id);
    if ((existingProject?.sharedMetadataVersion ?? 0) > (project.sharedMetadataVersion ?? 0)) {
      project.sharedMetadataVersion = existingProject!.sharedMetadataVersion;
    }
    if (
      (existingProject?.sharedMetadataPublishedAt?.getTime() ?? 0)
      > (project.sharedMetadataPublishedAt?.getTime() ?? 0)
    ) {
      project.sharedMetadataPublishedAt = existingProject!.sharedMetadataPublishedAt;
    }
    if (
      (existingProject?.sharedSnapshotPublishedAt?.getTime() ?? 0)
      > (project.sharedSnapshotPublishedAt?.getTime() ?? 0)
    ) {
      project.sharedSnapshotPublishedAt = existingProject!.sharedSnapshotPublishedAt;
    }
    const storedProject = existingProject
      ? {
          ...existingProject,
          projectName: project.projectName,
          address: project.address,
          date: project.date,
          inspector: project.inspector,
          gcName: project.gcName,
          gcSignoff: project.gcSignoff,
          checkpointRules: mergeCheckpointRules(existingProject.checkpointRules, project.checkpointRules),
          unitFloorNumbering: project.unitFloorNumbering,
          facadeLevelStart: project.facadeLevelStart,
          facadeLevelEnd: project.facadeLevelEnd,
          sharedMetadataVersion: project.sharedMetadataVersion,
          sharedMetadataPublishedAt: project.sharedMetadataPublishedAt,
          sharedSnapshotPublishedAt: project.sharedSnapshotPublishedAt,
          updatedAt: project.updatedAt,
        }
      : cloneProjectWithoutMediaPayload(project);
    await projectStore.put(applyCheckpointRules(storedProject));
    await markPendingProjectInStore(tx.objectStore('syncMetadata'), project.id);

    if (storedProject.sharedProjectId && storedProject.sharedSnapshotPublishedAt) {
      queuedRecord = await putPendingSharedProjectMetadataSyncInStore(
        tx.objectStore('sharedProjectMetadataSyncQueue'),
        {
          localProjectId: project.id,
          sharedProjectId: storedProject.sharedProjectId,
          baseVersion: storedProject.sharedMetadataVersion ?? 0,
        }
      );
    }
    await tx.done;
  });
  if (queuedRecord) reportSharedSyncQueueChanged();
  return queuedRecord;
}

export async function saveProjectAreaMetadataOnly(
  project: Project,
  areaId: string,
  options: { touch?: boolean } = {}
): Promise<void> {
  await runLocalPersistence(async () => {
    const area = project.areas.find((entry) => entry.id === areaId);
    if (!area) {
      throw new Error(`Could not save missing project area ${areaId}.`);
    }

    const db = await getDB();
    const shouldMarkPending = options.touch ?? true;
    if (shouldMarkPending) {
      project.updatedAt = new Date();
    }

    const tx = db.transaction(['projects', 'syncMetadata', 'sharedAreaSyncQueue'], 'readwrite');
    try {
      const projectStore = tx.objectStore('projects');
      const existingProject = await projectStore.get(project.id);
      const storedArea = cloneAreaWithoutMediaPayload(area);

      if (!existingProject) {
        const storedProject = cloneProjectWithoutMediaPayload(project);
        await projectStore.put(storedProject);
      } else {
        const existingIndex = existingProject.areas.findIndex((entry) => entry.id === areaId);
        const nextAreas = [...existingProject.areas];
        if (existingIndex === -1) {
          nextAreas.push(storedArea);
        } else {
          nextAreas[existingIndex] = storedArea;
        }
        await projectStore.put({
          ...existingProject,
          updatedAt: project.updatedAt,
          areas: nextAreas,
        });
      }

      if (shouldMarkPending) {
        await markPendingProjectInStore(tx.objectStore('syncMetadata'), project.id);
      await queueSavedArea(tx.objectStore('sharedAreaSyncQueue'), existingProject ?? project, area);
      }
      await tx.done;
    } catch (error) {
      try { tx.abort(); } catch { /* It may already have aborted. */ }
      await tx.done.catch(() => {});
      throw error;
    }
    reportSharedSyncQueueChanged();
  });
}

export async function saveProjectOneDriveFolderName(projectId: string, folderName: string): Promise<void> {
  await runLocalPersistence(async () => {
    const db = await getDB();
    const tx = db.transaction('projects', 'readwrite');
    const project = await tx.store.get(projectId);
    if (!project) {
      await tx.done;
      throw new Error('Project was removed while preparing its personal backup.');
    }
    if (project.oneDriveFolderName !== folderName) {
      await tx.store.put({ ...project, oneDriveFolderName: folderName });
    }
    await tx.done;
  });
}

export async function saveProjectArea(
  project: Project,
  areaId: string,
  options: { includeElevationDrawings?: boolean } = {}
): Promise<void> {
  await runLocalPersistence(async () => {
    const area = project.areas.find((entry) => entry.id === areaId);
    if (!area) {
      throw new Error(`Could not save missing project area ${areaId}.`);
    }

    const db = await getDB();
    project.updatedAt = new Date();
    const scopedSerialization = serializeProjectForStorage({
      ...project,
      areas: [area],
    });
    const compactMediaRecords = scopedSerialization.mediaRecords.map(compactMediaRecord);
    const storedArea = scopedSerialization.storedProject.areas[0];
    const tx = db.transaction(
      ['projects', 'checkpointMedia', 'elevationDrawings', 'syncMetadata', 'sharedAreaSyncQueue'],
      'readwrite'
    );
    try {
      const projectStore = tx.objectStore('projects');
      const mediaStore = tx.objectStore('checkpointMedia');
      const drawingStore = tx.objectStore('elevationDrawings');
      const existingProject = await projectStore.get(project.id);

      if (!existingProject) {
        await projectStore.put(cloneProjectWithoutMediaPayload(project));
      } else {
        const existingIndex = existingProject.areas.findIndex((entry) => entry.id === areaId);
        const nextAreas = [...existingProject.areas];
        if (existingIndex === -1) nextAreas.push(storedArea);
        else nextAreas[existingIndex] = storedArea;
        await projectStore.put({
          ...existingProject,
          updatedAt: project.updatedAt,
          areas: nextAreas,
          ...(options.includeElevationDrawings
            ? { facadeElevationDrawings: scopedSerialization.storedProject.facadeElevationDrawings }
            : {}),
        });
      }
      await markPendingProjectInStore(tx.objectStore('syncMetadata'), project.id);
      await queueSavedArea(tx.objectStore('sharedAreaSyncQueue'), existingProject ?? project, area);

      const existingMediaRecords = await mediaStore.index('by-project-area').getAll([project.id, areaId]);
      const existingMediaByCheckpoint = new Map(
        existingMediaRecords.map((record) => [record.checkpointId, record])
      );
      const nextCheckpointIds = new Set(
        scopedSerialization.mediaRecords.map((record) => record.checkpointId)
      );
      await Promise.all(
        existingMediaRecords
          .filter((record) => !nextCheckpointIds.has(record.checkpointId))
          .map((record) => mediaStore.delete([project.id, record.checkpointId]))
      );
      await Promise.all(compactMediaRecords.map((record) => mediaStore.put(
        preserveExistingMediaPayloads(record, existingMediaByCheckpoint.get(record.checkpointId))
      )));

      if (options.includeElevationDrawings) {
        const existingDrawingRecords = await drawingStore.index('by-project').getAll(project.id);
        const existingDrawingById = new Map(
          existingDrawingRecords.map((record) => [record.id, record])
        );
        const incomingDrawingPayloadById = new Map(
          scopedSerialization.elevationDrawingRecords.map((record) => [record.id, record.dataUrl])
        );
        const nextDrawingMetadata = scopedSerialization.storedProject.facadeElevationDrawings ?? [];
        const nextDrawingIds = new Set(nextDrawingMetadata.map((drawing) => drawing.id));
        await Promise.all(
          existingDrawingRecords
            .filter((record) => !nextDrawingIds.has(record.id))
            .map((record) => drawingStore.delete([record.projectId, record.id]))
        );
        await Promise.all(
          nextDrawingMetadata
            .map((drawing) => {
              const dataUrl = incomingDrawingPayloadById.get(drawing.id)
                || existingDrawingById.get(drawing.id)?.dataUrl
                || '';
              if (!dataUrl) return null;
              return drawingStore.put({
                ...drawing,
                dataUrl,
                projectId: project.id,
              });
            })
            .filter((operation): operation is Promise<[string, string]> => operation !== null)
        );
      }

      await tx.done;
    } catch (error) {
      try { tx.abort(); } catch { /* It may already have aborted. */ }
      await tx.done.catch(() => {});
      throw error;
    }
    reportSharedSyncQueueChanged();
  });
}

export async function saveAreaNotes(projectId: string, areaId: string, value: string, baseValue?: string) {
  await runLocalPersistence(async () => {
    const db = await getDB();
    const tx = db.transaction(['projects', 'syncMetadata', 'sharedAreaSyncQueue'], 'readwrite');
    try {
      const project = await tx.objectStore('projects').get(projectId);
      const area = project?.areas.find((entry) => entry.id === areaId);
      if (!project || project.deletedAt || !area || area.deletedAt || area.purgedAt) throw new Error('The original area is unavailable. The note is retained for recovery.');
      const current = area.notes ?? '';
      area.notes = baseValue === undefined || current === baseValue || current === value
        ? value : current.endsWith(`\n${value}`) ? current : `${current.trimEnd()}\n${value}`.trim();
      area.updatedAt = new Date();
      project.updatedAt = area.updatedAt;
      await tx.objectStore('projects').put(project);
      await markPendingProjectInStore(tx.objectStore('syncMetadata'), projectId);
      await queueSavedArea(tx.objectStore('sharedAreaSyncQueue'), project, area);
      await tx.done;
    } catch (error) {
      try { tx.abort(); } catch {}
      await tx.done.catch(() => {});
      throw error;
    }
    reportSharedSyncQueueChanged();
  }, `area-note:${projectId}:${areaId}`);
}

export async function saveProjectPreserveTimestamps(project: Project): Promise<void> {
  await runLocalPersistence(() => saveProjectInternal(project, { touch: false }));
}

/** Capture before loading a project for a network operation. Never log this token. */
export async function captureLocalProjectSaveToken(projectId: string): Promise<string | null> {
  const db = await getDB();
  const current = await db.get('projects', projectId);
  return current ? JSON.stringify(current) : null;
}

// Insert only new records. Existing media, drafts, queue entries and conflict
// versions stay in their original stores, even during a partial team pull.
export async function appendDownloadedAreas(
  local: Project,
  additions: Array<{ area: Area; drawings: FacadeElevationDrawing[] }>,
  expectedToken: string | null
) {
  return runLocalPersistence(async () => {
    const db = await getDB();
    const tx = db.transaction(['projects', 'checkpointMedia', 'elevationDrawings', 'sharedAreaSyncQueue'], 'readwrite');
    try {
      const projects = tx.objectStore('projects');
      const current = await projects.get(local.id);
      if (!current?.sharedProjectId || current.sharedProjectId !== local.sharedProjectId || current.deletedAt
        || JSON.stringify(current) !== expectedToken) {
        throw new Error('Local work changed. Get Team Updates again.');
      }
      const pending = await tx.objectStore('sharedAreaSyncQueue').index('by-local-project').getAll(local.id);
      const reserved = new Set([...current.areas.map(area => area.id), ...pending.map(row => row.areaId)]);
      const incoming = additions.filter(({ area }) => !reserved.has(area.id) && !area.deletedAt && !area.purgedAt);
      if (!incoming.length) {
        await tx.done;
        return 0;
      }
      const drawings = new Map((current.facadeElevationDrawings ?? []).map(drawing => [drawing.id, drawing]));
      const newDrawings: FacadeElevationDrawing[] = [];
      for (const { drawings: references } of incoming) {
        for (const drawing of references) {
          if (drawings.has(drawing.id)) continue;
          drawings.set(drawing.id, drawing);
          newDrawings.push(drawing);
        }
      }
      const batch = { ...current, areas: incoming.map(entry => entry.area), facadeElevationDrawings: newDrawings };
      const { storedProject, mediaRecords, elevationDrawingRecords } = serializeProjectForStorage(batch);
      const next = { ...current, areas: [...current.areas, ...storedProject.areas] };
      if (newDrawings.length) next.facadeElevationDrawings = [...(current.facadeElevationDrawings ?? []), ...(storedProject.facadeElevationDrawings ?? [])];
      validateProjectIdentity(storedProject, current);
      for (const record of mediaRecords) await tx.objectStore('checkpointMedia').add(compactMediaRecord(record));
      for (const drawing of elevationDrawingRecords) await tx.objectStore('elevationDrawings').add(drawing);
      await projects.put(next);
      await tx.done;
      return incoming.length;
    } catch (error) {
      try { tx.abort(); } catch { /* Already aborted. */ }
      await tx.done.catch(() => {});
      throw error;
    }
  });
}

/** Apply downloaded data only if no local project write changed its source. */
export async function saveDownloadedProjectIfUnchanged(project: Project, expectedToken: string | null, options: { teamPull?: boolean; resetSharedQueues?: boolean; captureRecovery?: boolean; canApply?: () => boolean } = {}): Promise<boolean> {
  const saved = await runLocalPersistence(async () => {
    if (await hasProjectCaptureDrafts(project.id) || options.canApply?.() === false) return false;
    return saveProjectInternal(project, { touch: false, expectedToken, teamPull: options.teamPull, resetSharedQueues: options.resetSharedQueues, captureRecovery: options.captureRecovery });
  });
  if (saved && options.resetSharedQueues) reportSharedSyncQueueChanged();
  return saved;
}

export async function saveReconnectedProject(project: Project, source: Project, areaIds: Set<string>, metadata: boolean) {
  if (project.id !== source.id || !project.sharedProjectId) throw new Error('Invalid team reconnection.');
  const saved = await runLocalPersistence(() => saveProjectInternal(project, {
    touch: true, resetSharedQueues: true, reconnectSource: source, areaIds, reconnectMetadata: metadata,
  }));
  if (!saved) throw new Error('The local project changed during reconnection. Reconnect again to include the newest edits.');
  reportSharedSyncQueueChanged();
}

export async function saveReviewedSharedProject(project: Project, reviewedSource: Project, areaIds: string[], preserveMetadata: boolean): Promise<boolean> {
  if (project.id !== reviewedSource.id || !project.sharedProjectId || project.sharedProjectId !== reviewedSource.sharedProjectId) {
    throw new Error('The reviewed project no longer matches its team link.');
  }
  const saved = await runLocalPersistence(() => saveProjectInternal(project, {
    touch: false, reviewedSource, reviewedAreaIds: areaIds, reviewedMetadata: preserveMetadata,
  }));
  if (saved) reportSharedSyncQueueChanged();
  return saved;
}

/** List only small metadata records; attachment bytes remain in the snapshot store. */
export async function listSharedProjectRecoveries(sharedProjectId: string): Promise<SharedProjectRecoveryMetadata[]> {
  const db = await getDB();
  const records = await db.getAllFromIndex('sharedProjectRecoveryMetadata', 'by-shared-project', sharedProjectId);
  return records.sort((left, right) => right.capturedAt.getTime() - left.capturedAt.getTime());
}

export async function getSharedProjectRecoveryMetadata(id: string): Promise<SharedProjectRecoveryMetadata | undefined> {
  return (await getDB()).get('sharedProjectRecoveryMetadata', id);
}

export async function getSharedProjectRecoveryPreview(id: string): Promise<Project | undefined> {
  const db = await getDB();
  const record = await db.get('sharedProjectRecovery', id);
  return record && 'project' in record ? applyCheckpointRules(cloneProjectWithoutMediaPayload(record.project)) : undefined;
}

// Older backups keep all bytes on the parent record. Parts use the same project
// index so the existing permanent-deletion transaction covers the entire copy.
async function readRecoveryWithMedia(db: IDBPDatabase<PunchListDB>, id: string) {
  const record = await db.get('sharedProjectRecovery', id);
  if (!record || !('project' in record)) return undefined;
  for (let index = 0; index < (record.mediaPartCount ?? 0); index++) {
    const part = await db.get('sharedProjectRecovery', `${id}:media:${index}`);
    if (!part || !('recoveryId' in part) || part.recoveryId !== id || part.localProjectId !== record.localProjectId) {
      throw new Error('The saved device copy is incomplete. Your current project was kept.');
    }
    record.mediaRecords.push(...part.mediaRecords);
  }
  return record;
}

export async function getSharedProjectRecoveryProject(id: string): Promise<Project | undefined> {
  const record = await readRecoveryWithMedia(await getDB(), id);
  if (!record) return undefined;
  assertRecoveryMediaPresent(record.project, record.mediaRecords, record.elevationDrawingRecords);
  return hydrateProjectElevationDrawings(
    await hydrateProjectMedia(applyCheckpointRules(record.project), record.mediaRecords),
    record.elevationDrawingRecords
  );
}

/** Ready records are drained serially, oldest first, without loading photo bytes. */
export async function getPendingSharedProjectRecoveryIds(now = new Date()): Promise<string[]> {
  const db = await getDB();
  const records = await db.getAllFromIndex('sharedProjectRecoveryMetadata', 'by-captured-at');
  return records.filter((record) => record.uploadStatus === 'pending' && record.nextAttemptAt <= now).map((record) => record.id);
}

export async function acknowledgeSharedProjectRecoveryBackup(id: string, cloudBackupId: string): Promise<void> {
  if (!cloudBackupId.trim()) throw new Error('The team backup did not return a confirmed backup ID.');
  await withBrowserLock('local-persistence', async () => {
    const db = await getDB();
    const tx = db.transaction('sharedProjectRecoveryMetadata', 'readwrite');
    const record = await tx.store.get(id);
    if (record && record.uploadStatus !== 'uploaded') {
      await tx.store.put({ ...record, uploadStatus: 'uploaded', cloudBackupId, lastError: null });
    }
    await tx.done;
  });
}

export async function recordSharedProjectRecoveryBackupFailure(id: string, lastError: string, nextAttemptAt: Date): Promise<void> {
  if (!Number.isFinite(nextAttemptAt.getTime())) throw new Error('The backup retry time is invalid.');
  await withBrowserLock('local-persistence', async () => {
    const db = await getDB();
    const tx = db.transaction('sharedProjectRecoveryMetadata', 'readwrite');
    const record = await tx.store.get(id);
    if (record && record.uploadStatus === 'pending') {
      await tx.store.put({ ...record, attemptCount: record.attemptCount + 1, lastError, nextAttemptAt });
    }
    await tx.done;
  });
}

function hasBytes(payload: string | Blob | undefined) {
  return typeof payload === 'string' ? payload.length > 0 : Boolean(payload?.size);
}

function assertCheckpointMediaPresent(checkpoint: CheckpointMediaRecord, saved?: CheckpointMediaRecord) {
  for (const photo of checkpoint.photos) {
    const retained = saved?.photos.find(entry => entry.id === photo.id);
    if (!hasBytes(retained?.imageData) && !hasBytes(photo.imageData)) {
      throw new Error('A saved photo is unavailable on this device. Your current project was kept.');
    }
  }
  for (const file of checkpoint.files) {
    const retained = saved?.files.find(entry => entry.id === file.id);
    if (!hasBytes(retained?.data) && !hasBytes(file.data)) {
      throw new Error('A saved file is unavailable on this device. Your current project was kept.');
    }
  }
}

function* projectMediaRecords(project: Project): Generator<CheckpointMediaRecord> {
  for (const area of project.areas) {
    for (const room of area.locations) {
      for (const item of room.items) {
        for (const point of item.checkpoints) {
          if (point.photos.length || point.files?.length) {
            yield { checkpointId: point.id, areaId: area.id, projectId: project.id, photos: point.photos, files: point.files ?? [] };
          }
        }
      }
    }
  }
}

function assertRecoveryMediaPresent(project: Project, mediaRecords: CheckpointMediaRecord[], drawings: ElevationDrawingRecord[]) {
  const mediaByCheckpoint = new Map(mediaRecords.map(record => [record.checkpointId, record]));
  for (const checkpoint of projectMediaRecords(project)) {
    assertCheckpointMediaPresent(checkpoint, mediaByCheckpoint.get(checkpoint.checkpointId));
  }
  assertDrawingsPresent(project, drawings);
}

function assertDrawingsPresent(project: Project, drawings: ElevationDrawingRecord[]) {
  const drawingsById = new Map(drawings.map((record) => [record.id, record]));
  for (const drawing of project.facadeElevationDrawings ?? []) {
    if (!hasBytes(drawingsById.get(drawing.id)?.dataUrl) && !hasBytes(drawing.dataUrl)) {
      throw new Error('A saved drawing is unavailable on this device. Your current project was kept.');
    }
  }
}

function projectMetadataSignature(project: Project) {
  const metadata = applyCheckpointRules(cloneProjectWithoutMediaPayload(project));
  return JSON.stringify(metadata, (_key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
    }
    return value;
  });
}

// Read the latest stored record inside the write transaction. A note or photo
// save must not replace another checkpoint's edits with an older React snapshot.
export async function saveCheckpointInspectionChange(
  projectId: string,
  areaId: string,
  checkpointId: string,
  change: Partial<Pick<Checkpoint, 'comments' | 'status' | 'issueState' | 'fixStatus'>>,
  photos: PhotoAttachment[] = [],
  options: { recoveredNote?: { baseValue: string; value: string; allowInlineMatch?: boolean }; removePhotoIds?: string[] } = {},
): Promise<void> {
  const compactPhotos = photos.length
    ? compactMediaRecord({ checkpointId, projectId, areaId, photos, files: [] }).photos
    : [];
  await runLocalPersistence(async () => {
    const db = await getDB();
    const tx = db.transaction(['projects', 'checkpointMedia', 'syncMetadata', 'sharedAreaSyncQueue'], 'readwrite');
    try {
      const project = await tx.objectStore('projects').get(projectId);
      if (project) applyCheckpointRules(project);
      const area = project?.areas.find((entry) => entry.id === areaId && !entry.deletedAt);
      const checkpoint = area?.locations.flatMap((location) => location.items)
        .flatMap((item) => item.checkpoints).find((entry) => entry.id === checkpointId);
      if (!project || project.deletedAt || !area || area.purgedAt || !checkpoint) {
        tx.abort();
        await tx.done.catch(() => {});
        throw new Error('This checkpoint is no longer available. Your draft is still open.');
      }
      const previousComments = checkpoint.comments;
      let hasNewPhoto = false;
      if (options.recoveredNote) {
        const { value, baseValue, allowInlineMatch } = options.recoveredNote;
        const current = checkpoint.comments;
        checkpoint.comments = current === value || (value && current.endsWith(`\n${value}`)) || (allowInlineMatch && value && current.trimEnd().endsWith(value.trim())) ? current : current === baseValue ? value : `${current.trimEnd()}\n${value}`.trim();
      }
      Object.assign(checkpoint, change, { updatedAt: new Date() });
      if (photos.length || options.removePhotoIds?.length) {
        const store = tx.objectStore('checkpointMedia');
        const media = await store.get([projectId, checkpointId]) ?? { checkpointId, projectId, areaId, photos: [], files: [] };
        const deletedIds = new Set(checkpoint.deletedPhotoIds ?? []);
        if (photos.some((photo) => deletedIds.has(photo.id))) throw new Error('This photo was deliberately deleted. Keep the recovery draft or attach it again as a new photo.');
        const existingIds = new Set(media.photos.map((photo) => photo.id));
        media.photos.push(...compactPhotos.filter((photo) => !existingIds.has(photo.id)));
        const metadataIds = new Set(checkpoint.photos.map((photo) => photo.id));
        checkpoint.photos.push(...photos.filter((photo) => !metadataIds.has(photo.id)).map((photo) => ({ ...photo, imageData: '', thumbnail: undefined })));
        const removed = new Set(options.removePhotoIds);
        hasNewPhoto = photos.some((photo) => !metadataIds.has(photo.id) && !removed.has(photo.id));
        if (options.removePhotoIds?.length) {
          checkpoint.deletedPhotoIds = [...new Set([...(checkpoint.deletedPhotoIds ?? []), ...removed])];
          media.photos = media.photos.filter((photo) => !removed.has(photo.id));
          checkpoint.photos = checkpoint.photos.filter((photo) => !removed.has(photo.id));
        }
        await store.put(media);
      }
      Object.assign(checkpoint, getCapturedIssueChange(checkpoint, {
        hasNewPhoto,
        hasNewNote: Boolean(checkpoint.comments.trim()) && checkpoint.comments !== previousComments,
      }));
      area.updatedAt = new Date();
      area.isComplete = isAreaInspectionComplete(area);
      project.updatedAt = new Date();
      await tx.objectStore('projects').put(project);
      await markPendingProjectInStore(tx.objectStore('syncMetadata'), projectId);
      await queueSavedArea(tx.objectStore('sharedAreaSyncQueue'), project, area);
      await tx.done;
    } catch (error) {
      try { tx.abort(); } catch { /* It may already have aborted. */ }
      await tx.done.catch(() => {});
      throw error;
    }
    reportSharedSyncQueueChanged();
  }, `checkpoint:${projectId}:${checkpointId}`);
}

// Compare payload references after filling in the local-only placeholders.
// Never treat matching IDs alone as proof that attachment bytes are identical.
function unchangedMedia(next: CheckpointMediaRecord, saved: CheckpointMediaRecord) {
  if (next.areaId !== saved.areaId || next.photos.length !== saved.photos.length || next.files.length !== saved.files.length) return false;
  return next.photos.every(({ imageData, thumbnail, ...metadata }, i) => {
    const { imageData: prior, thumbnail: preview, ...original } = saved.photos[i];
    return imageData === prior && thumbnail === preview && JSON.stringify(metadata) === JSON.stringify(original);
  }) && next.files.every(({ data, ...metadata }, i) => {
    const { data: prior, ...original } = saved.files[i];
    return data === prior && JSON.stringify(metadata) === JSON.stringify(original);
  });
}

async function saveProjectInternal(project: Project, options: { touch: boolean; teamPull?: boolean; areaIds?: Iterable<string>; reconnectSource?: Project; reconnectMetadata?: boolean; expectedToken?: string | null; resetSharedQueues?: boolean; reviewedSource?: Project; reviewedAreaIds?: string[]; reviewedMetadata?: boolean; captureRecovery?: boolean }): Promise<boolean> {
  const db = await getDB();
  if (options.touch) {
    project.updatedAt = new Date();
  }
  const { storedProject, mediaRecords, elevationDrawingRecords } = serializeProjectForStorage(project);
  const compactMediaRecords = options.reviewedSource || options.teamPull || options.captureRecovery
    ? undefined : mediaRecords.map(compactMediaRecord);
  const tx = db.transaction(['projects', 'checkpointMedia', 'elevationDrawings', 'syncMetadata', 'sharedAreaSyncQueue', 'sharedProjectMetadataSyncQueue', 'sharedProjectRecovery', 'sharedProjectRecoveryMetadata'], 'readwrite');
  const projectStore = tx.objectStore('projects');
  const mediaStore = tx.objectStore('checkpointMedia');
  const drawingStore = tx.objectStore('elevationDrawings');

  // Safari stores photo data as strings. Never clone a whole project's strings
  // into one IndexedDB request. Only await requests on this transaction so the
  // recovery, incoming changes and queue updates commit or roll back together.
  async function applyTeamMedia(source?: Project, recoveryId?: string) {
    const keys = await mediaStore.index('by-project').getAllKeys(project.id);
    const prior = source ? [...projectMediaRecords(source)] : [];
    const original = new Map(prior.map(row => [row.checkpointId, row]));
    const incoming = new Map(mediaRecords.map(row => [row.checkpointId, row]));
    if (original.size !== prior.length || incoming.size !== mediaRecords.length) {
      throw new Error('Two checkpoints share an attachment key. Your current project was kept.');
    }
    const batchSize = 8;
    const inline: CheckpointMediaRecord[] = [];
    let mediaPartCount = 0;
    for (let offset = 0; offset < keys.length; offset += batchSize) {
      const batch = await Promise.all(keys.slice(offset, offset + batchSize).map(key => mediaStore.get(key)));
      const records = batch.filter((row): row is CheckpointMediaRecord => Boolean(row));
      if (records.length !== batch.length) throw new Error('Could not read saved attachments. Your current project was kept.');
      if (recoveryId) {
        if (keys.length <= batchSize) inline.push(...records);
        else await tx.objectStore('sharedProjectRecovery').add({
          id: `${recoveryId}:media:${mediaPartCount++}`, localProjectId: project.id, recoveryId, mediaRecords: records,
        });
      }
      await Promise.all(records.map(async saved => {
        const id = saved.checkpointId;
        const before = original.get(id);
        if (before) assertCheckpointMediaPresent(before, saved);
        original.delete(id);
        const row = incoming.get(id);
        if (!row) return mediaStore.delete([project.id, id]);
        incoming.delete(id);
        const next = preserveExistingMediaPayloads(row, saved);
        assertCheckpointMediaPresent(next);
        if (!unchangedMedia(next, saved)) {
          await mediaStore.put(preserveExistingMediaPayloads(compactMediaRecord(row), saved));
        }
      }));
    }
    // Any source checkpoint without a separate record must have inline bytes.
    for (const row of original.values()) assertCheckpointMediaPresent(row);
    for (const row of incoming.values()) {
      assertCheckpointMediaPresent(row);
      await mediaStore.put(compactMediaRecord(row));
    }
    return { mediaRecords: inline, mediaPartCount };
  }

  let existingDrawingRecords: ElevationDrawingRecord[] | undefined;
  try {
    const sourceToCheck = options.reviewedSource ?? options.reconnectSource;
    if (sourceToCheck) {
      const current = await projectStore.get(project.id);
      if (!current || projectMetadataSignature(current) !== projectMetadataSignature(sourceToCheck)) {
        await tx.done;
        return false;
      }
    }
    if (options.expectedToken !== undefined) {
      const current = await projectStore.get(project.id);
      if ((current ? JSON.stringify(current) : null) !== options.expectedToken) {
        await tx.done;
        return false;
      }
    }

    if (options.reviewedSource || options.captureRecovery) {
      const source = await projectStore.get(project.id);
      if (!source?.sharedProjectId || source.sharedProjectId !== project.sharedProjectId) {
        throw new Error('The local project no longer matches the team link. Your current project was kept.');
      }
      existingDrawingRecords = await drawingStore.index('by-project').getAll(project.id);
      assertDrawingsPresent(source, existingDrawingRecords);
      const capturedAt = new Date();
      const recoveryId = uuidv4();
      const recoveryMedia = await applyTeamMedia(source, recoveryId);
      await tx.objectStore('sharedProjectRecovery').add({
        id: recoveryId, localProjectId: source.id, project: source,
        ...recoveryMedia, elevationDrawingRecords: existingDrawingRecords,
        areaSyncRecords: await tx.objectStore('sharedAreaSyncQueue').index('by-local-project').getAll(source.id),
        metadataSyncRecords: await tx.objectStore('sharedProjectMetadataSyncQueue').index('by-local-project').getAll(source.id),
      });
      await tx.objectStore('sharedProjectRecoveryMetadata').add({
        id: recoveryId, localProjectId: source.id, sharedProjectId: source.sharedProjectId,
        projectName: source.projectName, capturedAt,
        reason: options.reviewedSource ? 'before_pull' : 'restore',
        uploadStatus: 'pending', cloudBackupId: null, attemptCount: 0,
        nextAttemptAt: capturedAt, lastError: null,
      });
    }

    await projectStore.put(storedProject);
    if (options.touch || options.resetSharedQueues || options.reviewedSource) {
      await markPendingProjectInStore(tx.objectStore('syncMetadata'), project.id);
    }
    if (options.resetSharedQueues) {
      const areas = tx.objectStore('sharedAreaSyncQueue');
      const metadata = tx.objectStore('sharedProjectMetadataSyncQueue');
      if (options.reconnectSource) {
        const ids = new Set(options.areaIds);
        const savedIds = new Set(project.areas.map(area => area.id));
        const queued = await areas.index('by-local-project').getAll(project.id);
        const hasMetadata = await metadata.index('by-local-project').count(project.id) > 0;
        if (queued.length !== ids.size || queued.some(row => !ids.has(row.areaId) || !savedIds.has(row.areaId))
          || hasMetadata !== options.reconnectMetadata || ((queued.length || hasMetadata) && !project.sharedSnapshotPublishedAt)) {
          throw new Error('Pending changes could not be safely reconnected. Your original project was kept.');
        }
      }
      for (const key of await areas.index('by-local-project').getAllKeys(project.id)) await areas.delete(key);
      for (const key of await metadata.index('by-local-project').getAllKeys(project.id)) await metadata.delete(key);
      if (options.reconnectMetadata && project.sharedProjectId) {
        await putPendingSharedProjectMetadataSyncInStore(metadata, {
          localProjectId: project.id, sharedProjectId: project.sharedProjectId, baseVersion: project.sharedMetadataVersion ?? 0,
        });
      }
    }
    if (options.reviewedSource && project.sharedProjectId) {
      const areaStore = tx.objectStore('sharedAreaSyncQueue');
      for (const areaId of new Set(options.reviewedAreaIds)) {
        const area = project.areas.find((entry) => entry.id === areaId);
        if (!area) throw new Error('A reviewed area is missing from the merge.');
        const key = `${project.id}:${project.sharedProjectId}:${areaId}`;
        const existing = await areaStore.get(key);
        const basePublishedAt = area.sharedPublishedAt ?? project.sharedBaselinePublishedAt ?? project.sharedSnapshotPublishedAt;
        if (!basePublishedAt) throw new Error('The reviewed merge has no team baseline.');
        await areaStore.put({
          key, localProjectId: project.id, sharedProjectId: project.sharedProjectId, areaId,
          baseVersion: area.sharedVersion ?? 0,
          basePublishedAt: basePublishedAt.toISOString(),
          clientId: uuidv4(), revision: (existing?.revision ?? 0) + 1, attemptCount: 0,
          blockedByConflict: true, readyAfterConflictReview: true,
          queuedAt: existing?.queuedAt ?? new Date(),
          lastError: 'Team updates were merged. Review this area, then tap Sync Team Projects.',
        });
      }
      if (options.reviewedMetadata) {
        await putPendingSharedProjectMetadataSyncInStore(tx.objectStore('sharedProjectMetadataSyncQueue'), {
          localProjectId: project.id, sharedProjectId: project.sharedProjectId, baseVersion: project.sharedMetadataVersion ?? 0,
        });
      }
    }

    if (compactMediaRecords) {
      const existingMediaRecords = await mediaStore.index('by-project').getAll(project.id);
      const existingMediaByCheckpoint = new Map(
        existingMediaRecords.map((record) => [record.checkpointId, record])
      );
      const nextCheckpointIds = new Set(mediaRecords.map((record) => record.checkpointId));
      await Promise.all(
        existingMediaRecords
          .filter((record) => !nextCheckpointIds.has(record.checkpointId))
          .map((record) => mediaStore.delete([project.id, record.checkpointId]))
      );
      await Promise.all(compactMediaRecords.map((record) => mediaStore.put(
        preserveExistingMediaPayloads(record, existingMediaByCheckpoint.get(record.checkpointId))
      )));
    } else if (!options.reviewedSource && !options.captureRecovery) {
      await applyTeamMedia();
    }

    existingDrawingRecords ??= await drawingStore.index('by-project').getAll(project.id);
    const existingDrawingById = new Map(existingDrawingRecords.map((record) => [record.id, record]));
    const incomingDrawingPayloadById = new Map(
      elevationDrawingRecords.map((record) => [record.id, record.dataUrl])
    );
    const nextDrawingMetadata = storedProject.facadeElevationDrawings ?? [];
    const nextDrawingIds = new Set(nextDrawingMetadata.map((drawing) => drawing.id));

    await Promise.all(
      existingDrawingRecords
        .filter((record) => !nextDrawingIds.has(record.id))
        .map((record) => drawingStore.delete([record.projectId, record.id]))
    );

    await Promise.all(
      nextDrawingMetadata
        .map((drawing) => {
          const dataUrl = incomingDrawingPayloadById.get(drawing.id) || existingDrawingById.get(drawing.id)?.dataUrl || '';
          if (!dataUrl) return null;
          return drawingStore.put({
            ...drawing,
            dataUrl,
            projectId: project.id,
          });
        })
        .filter((operation): operation is Promise<[string, string]> => operation !== null)
    );
    await queueSavedAreas(tx.objectStore('sharedAreaSyncQueue'), project, options.areaIds);
    await tx.done;
    return true;
  } catch (error) {
    try { tx.abort(); } catch {}
    await tx.done.catch(() => {});
    throw error;
  }
}

export async function deleteProject(id: string): Promise<void> {
  await deleteProjectInternal(id);
}

export async function deleteProjectIfUnchanged(id: string, reviewedProject: Project | null): Promise<boolean> {
  return deleteProjectInternal(id, reviewedProject);
}

async function deleteProjectInternal(id: string, reviewedProject?: Project | null): Promise<boolean> {
  const deleted = await runLocalPersistence(async () => {
    // Automatic deletion must retain uncommitted capture work. Staging uses
    // the same browser lock, closing the gap between this check and deletion.
    if (reviewedProject !== undefined && await hasProjectCaptureDrafts(id)) return false;
    const db = await getDB();
    const tx = db.transaction([
      'projects',
      'checkpointMedia',
      'elevationDrawings',
      'syncMetadata',
      'sharedAreaSyncQueue',
      'sharedProjectMetadataSyncQueue',
      'sharedProjectRecovery',
      'sharedProjectRecoveryMetadata',
    ], 'readwrite');
    try {
      if (reviewedProject !== undefined) {
        const recoveries = await tx.objectStore('sharedProjectRecoveryMetadata').index('by-local-project').getAll(id);
        if (recoveries.some((record) => record.uploadStatus === 'pending')) {
          await tx.done;
          return false;
        }
        const current = await tx.objectStore('projects').get(id);
        if (reviewedProject ? !current || projectMetadataSignature(current) !== projectMetadataSignature(reviewedProject) : Boolean(current)) {
          await tx.done;
          return false;
        }
        if (!current) {
          await tx.done;
          return true;
        }
      }
      await tx.objectStore('projects').delete(id);
      const mediaStore = tx.objectStore('checkpointMedia');
      const mediaRecords = await mediaStore.index('by-project').getAll(id);
      await Promise.all(mediaRecords.map((record) => mediaStore.delete([id, record.checkpointId])));
      const drawingStore = tx.objectStore('elevationDrawings');
      const drawingRecords = await drawingStore.index('by-project').getAll(id);
      await Promise.all(drawingRecords.map((record) => drawingStore.delete([record.projectId, record.id])));
      const areaSyncStore = tx.objectStore('sharedAreaSyncQueue');
      const areaSyncKeys = await areaSyncStore.index('by-local-project').getAllKeys(id);
      await Promise.all(areaSyncKeys.map((key) => areaSyncStore.delete(key)));
      const metadataSyncStore = tx.objectStore('sharedProjectMetadataSyncQueue');
      const metadataSyncKeys = await metadataSyncStore.index('by-local-project').getAllKeys(id);
      await Promise.all(metadataSyncKeys.map((key) => metadataSyncStore.delete(key)));
      // Permanent deletion removes device recovery copies with the source. An
      // automatic cleanup was gated above so it cannot discard an unuploaded copy.
      const recoveryStore = tx.objectStore('sharedProjectRecovery');
      const recoveryMetadataStore = tx.objectStore('sharedProjectRecoveryMetadata');
      const recoveryKeys = await recoveryStore.index('by-local-project').getAllKeys(id);
      const recoveryMetadataKeys = await recoveryMetadataStore.index('by-local-project').getAllKeys(id);
      await Promise.all(recoveryKeys.map((key) => recoveryStore.delete(key)));
      await Promise.all(recoveryMetadataKeys.map((key) => recoveryMetadataStore.delete(key)));
      await markFullSyncNeededInStore(tx.objectStore('syncMetadata'));
      await tx.done;
    } catch (error) {
      try { tx.abort(); } catch {}
      await tx.done.catch(() => {});
      throw error;
    }
    // The journal is a separate database: clean it only after project deletion
    // commits, so a failed deletion cannot discard recoverable field work.
    // Automatic deletion never clears the separate recovery database. This
    // also preserves a racing draft on browsers without cross-tab Web Locks.
    if (reviewedProject === undefined) await deleteProjectCaptureDrafts(id);
    for (const key of failedLocalWrites.keys()) {
      if (key.startsWith(`checkpoint:${id}:`) || key.startsWith(`area-note:${id}:`)) failedLocalWrites.delete(key);
    }
    return true;
  });
  if (deleted) reportSharedSyncQueueChanged();
  return deleted;
}

async function markPendingProjectInStore(
  store: SyncMetadataStore,
  projectId: string
) {
  const current = await store.get('pending');
  const projectIds = new Set(current?.projectIds ?? []);
  projectIds.add(projectId);
  await store.put({
    key: 'pending',
    projectIds: [...projectIds],
    projectRevisions: { ...current?.projectRevisions, [projectId]: uuidv4() },
    fullSyncRevision: current?.fullSyncRevision,
    fullSyncNeeded: current?.fullSyncNeeded ?? false,
    updatedAt: new Date(),
  });
}

async function markFullSyncNeededInStore(store: SyncMetadataStore) {
  const current = await store.get('pending');
  await store.put({
    key: 'pending',
    projectIds: current?.projectIds ?? [],
    projectRevisions: current?.projectRevisions,
    fullSyncRevision: uuidv4(),
    fullSyncNeeded: true,
    updatedAt: new Date(),
  });
}

export async function getDurablePendingSyncState() {
  const db = await getDB();
  const state = await db.get('syncMetadata', 'pending');
  return {
    projectIds: state?.projectIds ?? [],
    fullSyncNeeded: state?.fullSyncNeeded ?? false,
  };
}

/** Add work; an empty UI mirror must never clear durable work. */
export async function persistDurablePendingSyncState(projectIds: string[], fullSyncNeeded: boolean) {
  const db = await getDB();
  const tx = db.transaction('syncMetadata', 'readwrite');
  for (const projectId of new Set(projectIds)) await markPendingProjectInStore(tx.store, projectId);
  if (fullSyncNeeded) await markFullSyncNeededInStore(tx.store);
  await tx.done;
}

export async function capturePendingBackupRevisions() {
  const db = await getDB();
  return db.get('syncMetadata', 'pending');
}

/** Only acknowledge revisions captured before the upload started. */
export async function acknowledgePendingBackupRevisions(
  sent: Awaited<ReturnType<typeof capturePendingBackupRevisions>>,
  projectIds?: string[],
) {
  if (!sent) return;
  const db = await getDB();
  const tx = db.transaction('syncMetadata', 'readwrite');
  const current = await tx.store.get('pending');
  if (current) {
    const completed = new Set(projectIds ?? sent.projectIds);
    const remaining = current.projectIds.filter((id) => !completed.has(id)
      || !sent.projectIds.includes(id)
      || current.projectRevisions?.[id] !== sent.projectRevisions?.[id]);
    const fullSyncNeeded = current.fullSyncNeeded && (!sent.fullSyncNeeded || projectIds !== undefined
      || current.fullSyncRevision !== sent.fullSyncRevision);
    if (!remaining.length && !fullSyncNeeded) await tx.store.delete('pending');
    else await tx.store.put({ ...current, projectIds: remaining, fullSyncNeeded });
  }
  await tx.done;
}

function getSharedProjectMetadataSyncKey(input: {
  localProjectId: string;
  sharedProjectId: string;
}) {
  return `${input.localProjectId}:${input.sharedProjectId}`;
}

async function putPendingSharedProjectMetadataSyncInStore(
  store: SharedProjectMetadataSyncStore,
  input: PendingSharedProjectMetadataSyncInput
): Promise<PendingSharedProjectMetadataSyncRecord> {
  const key = getSharedProjectMetadataSyncKey(input);
  const existing = await store.get(key);
  const record = {
    key,
    localProjectId: input.localProjectId,
    sharedProjectId: input.sharedProjectId,
    baseVersion: Math.max(existing?.baseVersion ?? 0, input.baseVersion),
    clientId: uuidv4(),
    revision: (existing?.revision ?? 0) + 1,
    attemptCount: 0,
    blockedByConflict: false,
    queuedAt: new Date(),
    lastError: null,
  } satisfies PendingSharedProjectMetadataSyncRecord;
  await store.put(record);
  return record;
}

export async function queuePendingSharedProjectMetadataSync(
  input: PendingSharedProjectMetadataSyncInput
) {
  const db = await getDB();
  const tx = db.transaction('sharedProjectMetadataSyncQueue', 'readwrite');
  const store = tx.objectStore('sharedProjectMetadataSyncQueue');
  const record = await putPendingSharedProjectMetadataSyncInStore(store, input);
  await tx.done;
  reportSharedSyncQueueChanged();
  return record;
}

export async function getPendingSharedProjectMetadataSyncs() {
  const db = await getDB();
  return db.getAllFromIndex('sharedProjectMetadataSyncQueue', 'by-queued-at');
}

export async function getPendingSharedProjectMetadataSyncForProject(localProjectId: string): Promise<PendingSharedProjectMetadataSyncRecord | undefined> {
  const db = await getDB();
  const records = await db.getAllFromIndex(
    'sharedProjectMetadataSyncQueue',
    'by-local-project',
    localProjectId
  );
  return records[0];
}

export async function completePendingSharedProjectMetadataSync(input: {
  key: string;
  clientId: string;
  revision: number;
  metadataVersion: number;
  publishedAt: string;
}): Promise<{ stillPending: boolean }> {
  const db = await getDB();
  const tx = db.transaction(['sharedProjectMetadataSyncQueue', 'projects'], 'readwrite');
  const queueStore = tx.objectStore('sharedProjectMetadataSyncQueue');
  const projectStore = tx.objectStore('projects');
  const current = await queueStore.get(input.key);

  if (current) {
    if (current.clientId === input.clientId && current.revision === input.revision) {
      await queueStore.delete(input.key);
    } else if (current.baseVersion < input.metadataVersion) {
      await queueStore.put({
        ...current,
        baseVersion: input.metadataVersion,
        attemptCount: 0,
        blockedByConflict: false,
        lastError: null,
        lastErrorCode: null,
      });
    }

    const project = await projectStore.get(current.localProjectId);
    if (project) {
      const currentMetadataVersion = project.sharedMetadataVersion ?? 0;
      const publishedAt = new Date(input.publishedAt);
      if (
        input.metadataVersion >= currentMetadataVersion
        && !Number.isNaN(publishedAt.getTime())
      ) {
        project.sharedMetadataVersion = input.metadataVersion;
        const currentMetadataPublishedAt = project.sharedMetadataPublishedAt?.getTime() ?? 0;
        if (publishedAt.getTime() >= currentMetadataPublishedAt) {
          project.sharedMetadataPublishedAt = publishedAt;
        }
        const currentProjectPublishedAt = project.sharedSnapshotPublishedAt?.getTime() ?? 0;
        if (publishedAt.getTime() > currentProjectPublishedAt) {
          project.sharedSnapshotPublishedAt = publishedAt;
        }
      }
      await projectStore.put(project);
    }
  }

  await tx.done;
  const stillPending = Boolean(await db.get('sharedProjectMetadataSyncQueue', input.key));
  reportSharedSyncQueueChanged();
  return { stillPending };
}

export async function recordPendingSharedProjectMetadataSyncFailure(
  key: string,
  clientId: string,
  message: string,
  blockedByConflict = false,
  lastErrorCode: string | null = null
) {
  const db = await getDB();
  const tx = db.transaction('sharedProjectMetadataSyncQueue', 'readwrite');
  const store = tx.objectStore('sharedProjectMetadataSyncQueue');
  const current = await store.get(key);
  if (current?.clientId === clientId) {
    await store.put({
      ...current,
      attemptCount: current.attemptCount + 1,
      blockedByConflict,
      lastError: message,
      lastErrorCode,
    });
  }
  await tx.done;
  reportSharedSyncQueueChanged();
}

/** An explicit project action can retry a paused rejection without rebasing it. */
export async function resumePausedPendingSharedProjectMetadataSync(localProjectId: string): Promise<number> {
  const db = await getDB();
  const tx = db.transaction('sharedProjectMetadataSyncQueue', 'readwrite');
  const store = tx.objectStore('sharedProjectMetadataSyncQueue');
  const records = await store.index('by-local-project').getAll(localProjectId);
  let resumed = 0;
  for (const record of records) {
    if (!record.blockedByConflict || isPendingSharedSyncVersionConflict(record)) continue;
    await store.put({ ...record, attemptCount: 0, blockedByConflict: false, lastError: null, lastErrorCode: null });
    resumed += 1;
  }
  await tx.done;
  if (resumed) reportSharedSyncQueueChanged();
  return resumed;
}

export async function discardPendingSharedProjectMetadataSync(key: string) {
  const db = await getDB();
  await db.delete('sharedProjectMetadataSyncQueue', key);
  reportSharedSyncQueueChanged();
}

export async function clearPendingSharedProjectMetadataSyncForProject(localProjectId: string) {
  const db = await getDB();
  const tx = db.transaction('sharedProjectMetadataSyncQueue', 'readwrite');
  const store = tx.objectStore('sharedProjectMetadataSyncQueue');
  const keys = await store.index('by-local-project').getAllKeys(localProjectId);
  await Promise.all(keys.map((key) => store.delete(key)));
  await tx.done;
  reportSharedSyncQueueChanged();
}

export function summarizePendingSharedSyncs(
  records: ReadonlyArray<Pick<
    PendingSharedAreaSyncRecord | PendingSharedProjectMetadataSyncRecord,
    'localProjectId' | 'blockedByConflict' | 'lastError' | 'lastErrorCode'
  > & { readyAfterConflictReview?: boolean }>,
  activeProjectIds?: ReadonlySet<string>
): SharedSyncQueueSummary {
  const visibleRecords = activeProjectIds
    ? records.filter((record) => activeProjectIds.has(record.localProjectId))
    : records;
  const conflicts = visibleRecords.filter((record) =>
    isPendingSharedSyncVersionConflict(record) && !record.readyAfterConflictReview
  );
  return {
    pendingCount: visibleRecords.length,
    conflictCount: conflicts.length,
    lastConflictError: conflicts.find((record) => record.lastError)?.lastError ?? null,
  };
}

export async function queuePendingSharedAreaSync(
  input: PendingSharedAreaSyncInput
): Promise<PendingSharedAreaSyncRecord> {
  const [record] = await queuePendingSharedAreaSyncs([input]);
  if (!record) {
    throw new Error('Could not queue the shared area update.');
  }
  return record;
}

type SharedAreaQueueStore = {
  get(key: string): Promise<PendingSharedAreaSyncRecord | undefined>;
  put(value: PendingSharedAreaSyncRecord): Promise<string>;
};

async function putPendingAreaInStore(store: SharedAreaQueueStore, input: PendingSharedAreaSyncInput) {
  const key = `${input.localProjectId}:${input.sharedProjectId}:${input.areaId}`;
  const existing = await store.get(key);
  const inputBasePublishedAt = new Date(input.basePublishedAt).getTime();
  const existingBasePublishedAt = existing ? new Date(existing.basePublishedAt).getTime() : 0;
  const shouldUseInputBase = !existing
    || input.baseVersion > existing.baseVersion
    || (
    input.baseVersion === existing.baseVersion
    && Number.isFinite(inputBasePublishedAt)
    && inputBasePublishedAt > existingBasePublishedAt
    );
  const record: PendingSharedAreaSyncRecord = {
    key,
    lightweight: input.lightweight,
    localProjectId: input.localProjectId,
    sharedProjectId: input.sharedProjectId,
    areaId: input.areaId,
    baseVersion: shouldUseInputBase ? input.baseVersion : existing!.baseVersion,
    basePublishedAt: shouldUseInputBase ? input.basePublishedAt : existing!.basePublishedAt,
    clientId: uuidv4(),
    revision: (existing?.revision ?? 0) + 1,
    attemptCount: 0,
    blockedByConflict: false,
    readyAfterConflictReview: false,
    queuedAt: new Date(),
    lastError: null,
  };
  await store.put(record);
  return record;
}

async function queueSavedAreas(store: SharedAreaQueueStore, project: Project, ids?: Iterable<string>) {
  if (!ids || !project.sharedProjectId) return;
  const selected = new Set(ids);
  for (const area of project.areas) {
    if (selected.has(area.id)) await queueSavedArea(store, project, area);
  }
}

async function queueSavedArea(store: SharedAreaQueueStore, project: Project, area: Area) {
  if (!project.sharedProjectId || !project.sharedSnapshotPublishedAt) return;
  await putPendingAreaInStore(store, {
    localProjectId: project.id,
    sharedProjectId: project.sharedProjectId,
    lightweight: !area.elevationDrawingId && !area.locations.some(room =>
      room.items.some(item => item.checkpoints.some(checkpoint =>
        checkpoint.photos?.length || checkpoint.files?.length))),
    areaId: area.id,
    baseVersion: area.sharedVersion ?? 0,
    basePublishedAt: (area.sharedPublishedAt ?? project.sharedBaselinePublishedAt ?? project.sharedSnapshotPublishedAt).toISOString(),
  });
}

export async function queuePendingSharedAreaSyncs(
  inputs: ReadonlyArray<PendingSharedAreaSyncInput>
): Promise<PendingSharedAreaSyncRecord[]> {
  if (inputs.length === 0) return [];
  const db = await getDB();
  const tx = db.transaction('sharedAreaSyncQueue', 'readwrite');
  const store = tx.objectStore('sharedAreaSyncQueue');
  const uniqueInputs = [...new Map(
    inputs.map((input) => [
      `${input.localProjectId}:${input.sharedProjectId}:${input.areaId}`,
      input,
    ])
  ).values()];
  const records: PendingSharedAreaSyncRecord[] = [];
  for (const input of uniqueInputs) {
    const record = await putPendingAreaInStore(store, input);
    records.push(record);
  }
  await tx.done;
  reportSharedSyncQueueChanged();
  return records;
}

export async function getPendingSharedAreaSyncs(): Promise<PendingSharedAreaSyncRecord[]> {
  const db = await getDB();
  return db.getAllFromIndex('sharedAreaSyncQueue', 'by-queued-at');
}

export async function getPendingSharedAreaSyncsForProject(localProjectId: string) {
  const db = await getDB();
  return db.getAllFromIndex('sharedAreaSyncQueue', 'by-local-project', localProjectId);
}

export function summarizePendingSharedAreaSyncs(
  records: ReadonlyArray<PendingSharedAreaSyncRecord>
): SharedAreaSyncQueueSummary {
  return summarizePendingSharedSyncs(records);
}

export async function completePendingSharedAreaSync(input: {
  key: string;
  clientId: string;
  revision: number;
  areaVersion: number;
  publishedAt: string;
  confirmedPurgedAt?: string;
}): Promise<{ stillPending: boolean }> {
  const db = await getDB();
  const tx = db.transaction(['sharedAreaSyncQueue', 'projects'], 'readwrite');
  const queueStore = tx.objectStore('sharedAreaSyncQueue');
  const projectStore = tx.objectStore('projects');
  const current = await queueStore.get(input.key);

  if (current && input.confirmedPurgedAt) {
    const project = await projectStore.get(current.localProjectId);
    const area = project?.areas.find((entry) => entry.id === current.areaId);
    if (!area?.purgedAt || new Date(area.purgedAt).toISOString() !== input.confirmedPurgedAt || area.locations.length > 0) {
      await tx.done;
      return { stillPending: true };
    }
  }
  if (current) {
    if (current.clientId === input.clientId && current.revision === input.revision) {
      await queueStore.delete(input.key);
    } else if (current.baseVersion < input.areaVersion) {
      await queueStore.put({
        ...current,
        baseVersion: input.areaVersion,
        basePublishedAt: input.publishedAt,
        attemptCount: 0,
        blockedByConflict: false,
        lastError: null,
        lastErrorCode: null,
      });
    }

    const project = await projectStore.get(current.localProjectId);
    if (project) {
      const area = project.areas.find((entry) => entry.id === current.areaId);
      if (area) {
        const currentAreaVersion = area.sharedVersion ?? 0;
        const publishedAt = new Date(input.publishedAt);
        if (
          input.areaVersion >= currentAreaVersion
          && !Number.isNaN(publishedAt.getTime())
        ) {
          area.sharedVersion = input.areaVersion;
          const currentAreaPublishedAt = area.sharedPublishedAt?.getTime() ?? 0;
          if (publishedAt.getTime() >= currentAreaPublishedAt) {
            area.sharedPublishedAt = publishedAt;
          }
          const currentProjectPublishedAt = project.sharedSnapshotPublishedAt?.getTime() ?? 0;
          if (publishedAt.getTime() > currentProjectPublishedAt) {
            project.sharedSnapshotPublishedAt = publishedAt;
          }
        }
        await projectStore.put(project);
      }
    }
  }

  await tx.done;
  const stillPending = Boolean(await db.get('sharedAreaSyncQueue', input.key));
  reportSharedSyncQueueChanged();
  return { stillPending };
}

export async function recordPendingSharedAreaSyncFailure(
  key: string,
  clientId: string,
  message: string,
  blockedByConflict = false,
  lastErrorCode: string | null = null
) {
  const db = await getDB();
  const tx = db.transaction('sharedAreaSyncQueue', 'readwrite');
  const store = tx.objectStore('sharedAreaSyncQueue');
  const current = await store.get(key);
  if (current?.clientId === clientId) {
    await store.put({
      ...current,
      attemptCount: current.attemptCount + 1,
      blockedByConflict,
      readyAfterConflictReview: false,
      lastError: message,
      lastErrorCode,
    });
  }
  await tx.done;
  reportSharedSyncQueueChanged();
}

export async function rebasePendingSharedAreaSyncsForReview(
  inputs: ReadonlyArray<PendingSharedAreaSyncInput>
): Promise<PendingSharedAreaSyncRecord[]> {
  if (inputs.length === 0) return [];
  const db = await getDB();
  const tx = db.transaction('sharedAreaSyncQueue', 'readwrite');
  const store = tx.objectStore('sharedAreaSyncQueue');
  const records: PendingSharedAreaSyncRecord[] = [];
  const uniqueInputs = [...new Map(
    inputs.map((input) => [
      `${input.localProjectId}:${input.sharedProjectId}:${input.areaId}`,
      input,
    ])
  ).values()];

  for (const input of uniqueInputs) {
    const key = `${input.localProjectId}:${input.sharedProjectId}:${input.areaId}`;
    const existing = await store.get(key);
    const record: PendingSharedAreaSyncRecord = {
      key,
      localProjectId: input.localProjectId,
      sharedProjectId: input.sharedProjectId,
      areaId: input.areaId,
      baseVersion: input.baseVersion,
      basePublishedAt: input.basePublishedAt,
      clientId: uuidv4(),
      revision: (existing?.revision ?? 0) + 1,
      attemptCount: 0,
      blockedByConflict: true,
      readyAfterConflictReview: true,
      queuedAt: existing?.queuedAt ?? new Date(),
      lastError: 'Team updates were merged. Review this area, then tap Sync Team Projects.',
    };
    await store.put(record);
    records.push(record);
  }

  await tx.done;
  reportSharedSyncQueueChanged();
  return records;
}

/** Explicit user retry: keep unreviewed version conflicts paused and preserve each write's identity/base. */
export async function resumeReviewedPendingSharedAreaSyncs(localProjectId: string, areaId?: string) {
  const db = await getDB();
  const tx = db.transaction('sharedAreaSyncQueue', 'readwrite');
  const store = tx.objectStore('sharedAreaSyncQueue');
  const records = await store.index('by-local-project').getAll(localProjectId);
  let resumed = 0;

  for (const record of records) {
    if (areaId && record.areaId !== areaId) continue;
    if (!record.blockedByConflict || (!record.readyAfterConflictReview && isPendingSharedSyncVersionConflict(record))) continue;
    await store.put({
      ...record,
      attemptCount: 0,
      blockedByConflict: false,
      readyAfterConflictReview: false,
      lastError: null,
      lastErrorCode: null,
    });
    resumed += 1;
  }

  await tx.done;
  if (resumed > 0) reportSharedSyncQueueChanged();
  return resumed;
}

export async function discardPendingSharedAreaSync(key: string) {
  const db = await getDB();
  await db.delete('sharedAreaSyncQueue', key);
  reportSharedSyncQueueChanged();
}

export async function clearPendingSharedAreaSyncsForProject(
  localProjectId: string,
  expectedRecords?: ReadonlyArray<Pick<PendingSharedAreaSyncRecord, 'key' | 'clientId' | 'revision'>>
) {
  const db = await getDB();
  const tx = db.transaction('sharedAreaSyncQueue', 'readwrite');
  const store = tx.objectStore('sharedAreaSyncQueue');
  if (expectedRecords) {
    for (const expected of expectedRecords) {
      const current = await store.get(expected.key);
      if (
        current?.localProjectId === localProjectId
        && current.clientId === expected.clientId
        && current.revision === expected.revision
      ) {
        await store.delete(expected.key);
      }
    }
  } else {
    const keys = await store.index('by-local-project').getAllKeys(localProjectId);
    await Promise.all(keys.map((key) => store.delete(key)));
  }
  await tx.done;
  reportSharedSyncQueueChanged();
}

/** Detach the latest stored metadata atomically; never rewrite saved media or
 * overwrite edits made while the remote backup/access change was in flight. */
export async function detachSavedSharedProject(localProjectId: string, sharedProjectId: string) {
  await runLocalPersistence(async () => {
    const db = await getDB();
    const tx = db.transaction(['projects', 'syncMetadata', 'sharedAreaSyncQueue', 'sharedProjectMetadataSyncQueue'], 'readwrite');
    try {
      const project = await tx.objectStore('projects').get(localProjectId);
      if (!project || project.deletedAt || project.sharedProjectId !== sharedProjectId) {
        throw new Error('The local project or its team link changed. Your current data was kept.');
      }
      const detached = detachLocalSharedProject(project);
      detached.updatedAt = new Date();
      await tx.objectStore('projects').put(detached);
      await markPendingProjectInStore(tx.objectStore('syncMetadata'), localProjectId);
      for (const name of ['sharedAreaSyncQueue', 'sharedProjectMetadataSyncQueue'] as const) {
        const store = tx.objectStore(name);
        const keys = await store.index('by-local-project').getAllKeys(localProjectId);
        await Promise.all(keys.map((key) => store.delete(key)));
      }
      await tx.done;
    } catch (error) {
      try { tx.abort(); } catch {}
      await tx.done.catch(() => {});
      throw error;
    }
  });
  reportSharedSyncQueueChanged();
}

export async function clearPendingSharedSyncsForProject(localProjectId: string) {
  const db = await getDB();
  const tx = db.transaction(
    ['sharedAreaSyncQueue', 'sharedProjectMetadataSyncQueue'],
    'readwrite'
  );
  const areaStore = tx.objectStore('sharedAreaSyncQueue');
  const metadataStore = tx.objectStore('sharedProjectMetadataSyncQueue');
  const [areaKeys, metadataKeys] = await Promise.all([
    areaStore.index('by-local-project').getAllKeys(localProjectId),
    metadataStore.index('by-local-project').getAllKeys(localProjectId),
  ]);
  await Promise.all([
    ...areaKeys.map((key) => areaStore.delete(key)),
    ...metadataKeys.map((key) => metadataStore.delete(key)),
  ]);
  await tx.done;
  reportSharedSyncQueueChanged();
}

export function createProject(name: string, address: string = '', inspector: string = ''): Project {
  const now = new Date();
  return {
    id: uuidv4(),
    projectName: name,
    oneDriveFolderName: sanitizeOneDriveFolderNamePart(name, 'project'),
    address,
    date: now,
    inspector,
    gcName: '',
    gcSignoff: '',
    areas: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function createArea(
  projectId: string,
  name: string,
  sortOrder: number,
  options?: {
    areaTypeKey?: AreaTypeKey;
    unitType?: ApartmentUnitType | FacadeOrientation | '';
    customAreaName?: string;
    areaNumber?: string;
    facadeLevel?: string;
    elevationDrawingId?: string;
  }
): Area {
  const now = new Date();
  return {
    id: uuidv4(),
    projectId,
    name,
    areaTypeKey: options?.areaTypeKey,
    unitType: options?.unitType || undefined,
    customAreaName: options?.customAreaName?.trim() || undefined,
    areaNumber: options?.areaNumber?.trim() || undefined,
    facadeLevel: options?.facadeLevel?.trim() || undefined,
    elevationDrawingId: options?.elevationDrawingId?.trim() || undefined,
    sortOrder,
    isComplete: false,
    notes: '',
    locations: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function createLocation(
  areaId: string,
  name: string,
  sortOrder: number,
  options?: {
    isCustom?: boolean;
  }
): Location {
  const now = new Date();
  return {
    id: uuidv4(),
    areaId,
    name,
    isCustom: options?.isCustom,
    sortOrder,
    items: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function createItem(
  locationId: string,
  name: string,
  sortOrder: number,
  options?: { isCustom?: boolean }
): Item {
  const now = new Date();
  return {
    id: uuidv4(),
    locationId,
    name,
    isCustom: options?.isCustom ?? false,
    sortOrder,
    checkpoints: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function createCheckpoint(
  itemId: string,
  name: string,
  sortOrder: number,
  options?: { isCustom?: boolean; isElevationIssue?: boolean; sourceCheckpointId?: string }
): Checkpoint {
  const now = new Date();
  return {
    id: uuidv4(),
    itemId,
    name,
    isCustom: options?.isCustom ?? false,
    isElevationIssue: options?.isElevationIssue,
    sourceCheckpointId: options?.sourceCheckpointId,
    status: 'pending',
    fixStatus: 'pending',
    issueState: 'none',
    comments: '',
    sortOrder,
    photos: [],
    files: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function createPhotoAttachment(
  checkpointId: string,
  imageData: string,
  thumbnail?: string
): PhotoAttachment {
  return {
    id: uuidv4(),
    checkpointId,
    imageData,
    ...(thumbnail ? { thumbnail } : {}),
    createdAt: new Date(),
  };
}

export function createFileAttachment(
  checkpointId: string,
  data: string,
  name: string,
  mimeType: string,
  size: number
): FileAttachment {
  return {
    id: uuidv4(),
    checkpointId,
    data,
    name,
    mimeType,
    size,
    createdAt: new Date(),
  };
}
