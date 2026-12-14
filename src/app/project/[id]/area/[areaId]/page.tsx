'use client';

import { AREA_LOCKING_ENABLED } from '@/lib/collaboration/areaLocking';

import { saveRecoverableAreaNote } from '@/features/inspection/captureRecovery';
import { releaseSharedArea } from '@/features/collaboration/releaseSharedArea';
import { prepareSharedInspectionArea } from '@/features/inspection/prepareSharedInspectionArea';
import { AreaUnavailableError, loadInspectionArea } from '@/features/inspection/loadInspectionArea';
import AppErrorFallback from '@/components/AppErrorFallback';
import AttachmentRecoveryNotice from '@/components/inspection/AttachmentRecoveryNotice';
import {
  CHECKPOINT_COMMENT_HISTORY_STORAGE_KEY,
  getCheckpointRecentComments,
  parseCheckpointCommentHistory,
  rememberCheckpointComment,
  type CheckpointCommentHistory,
} from '@/features/inspection/checkpointCommentHistory';
import { clearAreaReturnTarget, rememberAreaReturnTarget } from '@/lib/areaReturnPosition';
import { formatFloorLabel, getProjectFloorLevels, normalizeFloorLabel } from '@/lib/unitFloors';

import { addCheckpointRule } from '@/lib/checkpointRules';

import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { useRouter, useParams } from 'next/navigation';
import {
  Project,
  Area,
  Checkpoint,
  getCheckpointIssueState,
  isAreaInspectionComplete,
} from '@/types';
import {
  getProjectForArea,
  getProjectMetadata,
  getPendingSharedAreaSyncsForProject,
  saveProjectMetadataWithSharedSync,
  saveProjectArea,
  saveCheckpointInspectionChange,
  saveProjectAreaMetadataOnly,
  type UnreadableAttachment,
  createPhotoAttachment,
  createFileAttachment,
  createLocation,
  createItem,
  createCheckpoint,
} from '@/lib/db';
import { cacheProjectPreview, getCachedProjectPreview } from '@/lib/projectNavigationCache';
import { readLocalStorage, writeLocalStorage } from '@/lib/browserStorage';
import AreaEditorModal from '@/components/AreaEditorModal';
import AppConfirmDialog from '@/components/AppConfirmDialog';
import AppPromptDialog from '@/components/AppPromptDialog';
import {
  areaHasRecordedActivity,
  buildAreaName,
  buildFacadeLevelOptions,
  compareLevelNames,
  getFacadeInspectionLevels,
  getAreaFormValue,
  getAreaTitle,
  isApartmentArea,
  splitFacadeLevels,
  upsertFacadeElevationDrawing,
  type AreaTypeKey,
} from '@/lib/areas';
import {
  buildElevationMarkerReferenceMap,
  buildElevationMarkerReferences,
} from '@/lib/elevationMarkers';
import { applyTemplateToArea } from '@/lib/template';
import { getAreaReturnPath } from '@/lib/projectNavigation';
import {
  hasPendingSyncState,
  queuePendingSync,
} from '@/lib/pendingSync';
import { getInspectionAreaMetrics } from '@/features/inspection/inspectionMetrics';
import {
  CUSTOM_ITEMS_LOCATION_NAME,
  OTHER_LOCATION_NAME,
  checkpointHasFacadeListContent,
  checkpointHasStoredMedia,
  dedupeInspectionHierarchy,
  facadeAreaNeedsTemplateRefresh,
  itemHasStoredMedia,
  locationHasFacadeListContent,
  locationHasRecordedActivity,
  locationHasStoredMedia,
} from '@/features/inspection/inspectionContent';
import { useMicrosoftAuth } from '@/contexts/MicrosoftAuthContext';
import { useCollaborationAuth } from '@/contexts/CollaborationAuthContext';
import { useSyncStatus } from '@/contexts/SyncStatusContext';
import { useAppSettings } from '@/contexts/AppSettingsContext';
import {
  getActiveSharedProjectAreaClaims,
  isSharedAreaClaimBlockedError,
  shouldBlockSharedAreaEdits,
  getCollaborationErrorMessage,
  TEAM_PROJECTS_SIGNIN_HINT,
  getSharedProjectSnapshotMetadata,
  flushPendingSharedAreaSyncs,
  isSharedSnapshotNewer,
  releaseSharedProjectArea,
  resumePendingSharedAreaSyncs,
  SHARED_AREA_SYNC_EVENT,
  subscribeToSharedProjectAreaSnapshotChanges,
  subscribeToSharedProjectAreaClaimChanges,
  subscribeToSharedProjectSnapshotChanges,
  type SharedAreaSyncEventDetail,
} from '@/lib/collaboration';
import AreaNotesCard from '@/components/inspection/AreaNotesCard';
import CustomItemComposer from '@/components/inspection/CustomItemComposer';
import FacadeElevationViewer, {
  type FacadeElevationSelection,
} from '@/components/inspection/FacadeElevationViewer';
import ReadOnlyArea from '@/components/inspection/ReadOnlyArea';
import InspectionLocationCard from '@/components/inspection/InspectionLocationCard';
import CaptureRecovery from '@/features/inspection/CaptureRecoveryPanel';
import { saveRecoverableNote, saveRecoverablePhotos } from '@/features/inspection/captureRecovery';
import { getCapturedIssueChange } from '@/lib/checkpointCapture';
import { nextInspectionPosition, type InspectionPosition } from '@/features/inspection/inspectionPosition';
import {
  ArrowLeft,
  ChevronsDown,
  ChevronsUp,
  MoreVertical,
  Trash2,
} from 'lucide-react';

const RECENT_AREA_TYPES_STORAGE_KEY = 'punchlist-recent-area-types';

function inspectionNamesMatch(left: string, right: string) {
  const normalize = (value: string) => value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  return normalize(left) === normalize(right);
}

type ConfirmDialogState = {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
};

type PromptDialogState = {
  title: string;
  label: string;
  initialValue: string;
  confirmLabel?: string;
  onConfirm: (value: string) => void | Promise<void>;
};

type CheckpointReviewState = 'pending' | 'ok' | 'open' | 'resolved' | 'verified';
type ScheduleSyncOptions = { fullSync?: boolean };
type SharedAreaLockProblem =
  | { kind: 'blocked'; message: string }
  | { kind: 'lost'; message: string }
  | null;

const SHARED_AREA_LOCK_BLOCKED_MESSAGE =
  'Someone else is working in this area. Wait until they release it, or go back and pick another area.';
const SHARED_AREA_LOCK_LOST_MESSAGE =
  'Team lock unavailable. Work stays on this device until sync. Others may edit this area; check for conflicts.';

export default function AreaDetailPage() {
  const params = useParams<{ id: string; areaId: string }>();
  const id = Array.isArray(params.id) ? params.id[0] : params.id;
  const areaId = Array.isArray(params.areaId) ? params.areaId[0] : params.areaId;
  useEffect(() => { rememberAreaReturnTarget(id, areaId); }, [id, areaId]);
  const router = useRouter();
  const cachedProject = useMemo(() => getCachedProjectPreview(id), [id]);
  const cachedArea = cachedProject?.areas.find((entry) => entry.id === areaId && !entry.deletedAt) ?? null;
  const [project, setProject] = useState<Project | null>(() => (cachedArea ? cachedProject : null));
  const [area, setArea] = useState<Area | null>(() => cachedArea);
  const [loading, setLoading] = useState(true);
  const [areaLoadError, setAreaLoadError] = useState<Error | null>(null);
  const [unreadableAttachments, setUnreadableAttachments] = useState<UnreadableAttachment[]>([]);
  const [mediaRecoveryError, setMediaRecoveryError] = useState<Error | undefined>();
  const [retryingMedia, setRetryingMedia] = useState(false);
  const unreadableMediaRef = useRef(false);
  const loadRequestRef = useRef(0);
  const [expandedLocations, setExpandedLocations] = useState<Set<string>>(new Set());
  const [expandedItems, setExpandedItems] = useState<Set<string>>(new Set());
  const [bulkExpansionMode, setBulkExpansionMode] = useState<'collapsed' | 'expanded'>('collapsed');
  const [collapsedCheckpointIds, setCollapsedCheckpointIds] = useState<Set<string>>(new Set());
  const [generalNotesExpanded, setGeneralNotesExpanded] = useState(false);
  const [showToInspect, setShowToInspect] = useState(false);
  const [expandedCheckpoint, setExpandedCheckpoint] = useState<{
    locationId: string;
    itemId: string;
    checkpointId: string;
  } | null>(null);
  const [commentText, setCommentText] = useState('');
  const [commentHistory, setCommentHistory] = useState<CheckpointCommentHistory>({});
  const [showEditArea, setShowEditArea] = useState(false);
  const [showHeaderMenu, setShowHeaderMenu] = useState(false);
  const [deleteMode, setDeleteMode] = useState(false);
  const [selectedLocationIds, setSelectedLocationIds] = useState<Set<string>>(new Set());
  const [areaForm, setAreaForm] = useState(getAreaFormValue());
  const [recentAreaTypeKeys, setRecentAreaTypeKeys] = useState<AreaTypeKey[]>([]);
  const [customItemName, setCustomItemName] = useState('');
  const [showCustomItemComposer, setShowCustomItemComposer] = useState(false);
  const [customSubareaName, setCustomSubareaName] = useState('');
  const [showCustomSubareaComposer, setShowCustomSubareaComposer] = useState(false);
  const [editingCustomItem, setEditingCustomItem] = useState<{ locationId: string; itemId: string } | null>(null);
  const [customItemTargetLocationId, setCustomItemTargetLocationId] = useState<string | null>(null);
  const [checkpointAllUnits, setCheckpointAllUnits] = useState(false);
  const [customCheckpointName, setCustomCheckpointName] = useState('');
  const [showCustomCheckpointComposer, setShowCustomCheckpointComposer] = useState(false);
  const [customCheckpointTarget, setCustomCheckpointTarget] = useState<{
    locationId: string;
    itemId: string;
  } | null>(null);
  const [editingCustomCheckpoint, setEditingCustomCheckpoint] = useState<{
    locationId: string;
    itemId: string;
    checkpointId: string;
  } | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [noteSaveError, setNoteSaveError] = useState<string | null>(null);
  const pendingNotesRef = useRef(new Map<string, { locationId: string; itemId: string; checkpointId: string; value: string }>());
  const commentHistoryRef = useRef<CheckpointCommentHistory>({});
  const [inspectionNotice, setInspectionNotice] = useState<string | null>(null);
  const [areaClaimError, setAreaClaimError] = useState<string | null>(null);
  const [claimingArea, setClaimingArea] = useState(false);
  const [releasingAreaClaim, setReleasingAreaClaim] = useState(false);
  const [hasAreaClaim, setHasAreaClaim] = useState(false);
  const [areaClaimProblem, setAreaClaimProblem] = useState<SharedAreaLockProblem>(null);
  const [showAreaClaimNotice, setShowAreaClaimNotice] = useState(false);
  const [areaClaimRetryNonce, setAreaClaimRetryNonce] = useState(0);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const [promptDialog, setPromptDialog] = useState<PromptDialogState | null>(null);
  const [generalNotes, setGeneralNotes] = useState('');
  const [returnToHome, setReturnToHome] = useState(false);
  const notesTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deletingAreaRef = useRef(false);
  const notesDraftRef = useRef('');
  const commentDraftRef = useRef('');
  const projectRef = useRef<Project | null>(null);
  const areaRef = useRef<Area | null>(null);
  const areaClaimProblemRef = useRef<SharedAreaLockProblem>(null);
  const scheduleSyncRef = useRef<(projectId?: string, options?: ScheduleSyncOptions) => void>(() => {});
  const loadDataRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const listRef = useRef<HTMLElement | null>(null);
  const itemRefs = useRef(new Map<string, HTMLDivElement | null>());
  const locationRefs = useRef(new Map<string, HTMLDivElement | null>());
  const headerMenuRef = useRef<HTMLDivElement | null>(null);
  const topMenuActionHandlerRef = useRef<((event: Event) => void) | null>(null);
  const { isReady, isSignedIn } = useMicrosoftAuth();
  const collaborationAuth = useCollaborationAuth();
  const {
    localSaveStatus,
    localSaveError,
    clearSharedUpdateAvailable,
    markSharedUpdateAvailable,
    setRetryAt,
    setStatus: setSyncStatus,
  } = useSyncStatus();
  const { inspectionShowOnlyIssues, setInspectionShowOnlyIssues, quickSort } = useAppSettings();

  useEffect(() => {
    projectRef.current = project;
    areaRef.current = area;
    areaClaimProblemRef.current = areaClaimProblem;
    scheduleSyncRef.current = scheduleSync;
    loadDataRef.current = loadData;
  });

  useEffect(() => {
    if (!collaborationAuth.isSignedIn) return;
    resumePendingSharedAreaSyncs();
  }, [collaborationAuth.isSignedIn]);

  useEffect(() => {
    function handleSharedAreaSync(event: Event) {
      const detail = (event as CustomEvent<SharedAreaSyncEventDetail>).detail;
      const currentProject = projectRef.current;
      const currentArea = areaRef.current;
      if (
        !detail
        || !currentProject
        || !currentArea
        || detail.localProjectId !== currentProject.id
        || detail.areaId !== currentArea.id
      ) {
        return;
      }

      if (detail.status === 'conflict') {
        markSharedUpdateAvailable(currentProject.id);
        return;
      }
      if (!detail.areaVersion || !detail.publishedAt) return;
      const publishedAt = new Date(detail.publishedAt);
      if (Number.isNaN(publishedAt.getTime())) return;
      const currentAreaVersion = currentArea.sharedVersion ?? 0;
      if (detail.areaVersion >= currentAreaVersion) {
        currentArea.sharedVersion = detail.areaVersion;
        if ((currentArea.sharedPublishedAt?.getTime() ?? 0) <= publishedAt.getTime()) {
          currentArea.sharedPublishedAt = publishedAt;
        }
        if ((currentProject.sharedSnapshotPublishedAt?.getTime() ?? 0) < publishedAt.getTime()) {
          currentProject.sharedSnapshotPublishedAt = publishedAt;
        }
      }
      setProject({ ...currentProject, areas: [...currentProject.areas] });
      setArea({ ...currentArea });
    }

    window.addEventListener(SHARED_AREA_SYNC_EVENT, handleSharedAreaSync as EventListener);
    return () => {
      window.removeEventListener(SHARED_AREA_SYNC_EVENT, handleSharedAreaSync as EventListener);
    };
  }, [markSharedUpdateAvailable]);

  function sharedAreaEditsAreBlocked() {
    return unreadableMediaRef.current || Boolean(projectRef.current?.sharedProjectId && shouldBlockSharedAreaEdits(
      hasAreaClaim,
      areaClaimProblemRef.current?.kind ?? null
    ));
  }

  function canEditSharedArea() {
    return !sharedAreaEditsAreBlocked();
  }

  function replaceCheckpointCommentDraft(value: string) {
    commentDraftRef.current = value;
    setCommentText(value);
  }

  function trackCheckpointCommentDraft(value: string) {
    if (!canEditSharedArea()) return;
    commentDraftRef.current = value;
    if (expandedCheckpoint) {
      void persistCheckpointComment(expandedCheckpoint.locationId, expandedCheckpoint.itemId, expandedCheckpoint.checkpointId, value, false).catch(() => {});
    }
  }

  function handleCheckpointCommentChange(locationId: string, itemId: string, checkpointId: string, value: string) {
    if (bulkExpansionMode === 'expanded') {
      if (canEditSharedArea()) {
        void persistCheckpointComment(locationId, itemId, checkpointId, value, false).catch(() => {});
      }
      return;
    }
    trackCheckpointCommentDraft(value);
  }

  function retrySharedAreaClaim() {
    setAreaClaimProblem(null);
    setAreaClaimError(null);
    setClaimingArea(true);
    setAreaClaimRetryNonce((value) => value + 1);
  }

  useEffect(() => {
    if (project) {
      cacheProjectPreview(project);
    }
  }, [project]);

  const persistGeneralNotes = useCallback(async (value: string) => {
    const currentProject = projectRef.current;
    const currentArea = areaRef.current;
    if (!currentProject || !currentArea) return;
    const targetArea = currentProject.areas.find((entry) => entry.id === currentArea.id);
    if (!targetArea) return;
    if ((targetArea.notes ?? '') === value) return;
    try {
      if (!await saveRecoverableAreaNote(currentProject.id, targetArea.id, value, targetArea.notes ?? '')) return;
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : 'General notes could not be saved. Keep this page open and retry.');
      throw error;
    }
    targetArea.notes = value;
    targetArea.updatedAt = new Date();
    scheduleSyncRef.current(currentProject.id);
    setProject({ ...currentProject, areas: [...currentProject.areas] });
    setArea({ ...targetArea });
  }, []);

  useEffect(() => {
    if (!id || !areaId) {
      setAreaLoadError(new AreaUnavailableError('The project or area address is incomplete. Open it again from the project list.'));
      setLoading(false);
      return;
    }
    void loadDataRef.current();
    const savedCommentHistory = parseCheckpointCommentHistory(
      readLocalStorage(CHECKPOINT_COMMENT_HISTORY_STORAGE_KEY)
    );
    commentHistoryRef.current = savedCommentHistory;
    setCommentHistory(savedCommentHistory);
    const savedRecentAreaTypes = readLocalStorage(RECENT_AREA_TYPES_STORAGE_KEY);
    if (savedRecentAreaTypes) {
      try {
        setRecentAreaTypeKeys(JSON.parse(savedRecentAreaTypes) as AreaTypeKey[]);
      } catch (error) {
        console.error('Failed to parse recent area types:', error);
      }
    }
    return () => { loadRequestRef.current += 1; };
  }, [id, areaId]);

  useEffect(() => {
    function handleProjectSynced(event: Event) {
      if ((event as CustomEvent<{ projectId?: string }>).detail?.projectId === id) {
        void loadDataRef.current();
      }
    }
    window.addEventListener('punchlist-project-synced', handleProjectSynced);
    return () => window.removeEventListener('punchlist-project-synced', handleProjectSynced);
  }, [id]);

  useEffect(() => {
    return () => {
      if (notesTimerRef.current) {
        clearTimeout(notesTimerRef.current);
        void persistGeneralNotes(notesDraftRef.current).catch(() => {});
      }
    };
  }, [persistGeneralNotes]);

  useEffect(() => {
    if (!isReady || loading) return;
    if (!isSignedIn) {
      setRetryAt(null);
      setSyncStatus(hasPendingSyncState() ? 'pending' : 'idle');
      return;
    }

    setRetryAt(null);
    setSyncStatus(hasPendingSyncState() ? 'pending' : 'idle');
  }, [isReady, isSignedIn, loading, setRetryAt, setSyncStatus]);

  useEffect(() => {
    if (!showHeaderMenu) return;

    function handleDocumentClick(event: MouseEvent) {
      if (!headerMenuRef.current?.contains(event.target as Node)) {
        setShowHeaderMenu(false);
      }
    }

    document.addEventListener('click', handleDocumentClick);
    return () => {
      document.removeEventListener('click', handleDocumentClick);
    };
  }, [showHeaderMenu]);

  useEffect(() => {
    const value = area?.notes ?? '';
    setGeneralNotes(value);
    notesDraftRef.current = value;
  }, [area?.id, area?.notes]);

  useEffect(() => {
    function handleTopMenuAction(event: Event) {
      topMenuActionHandlerRef.current?.(event);
    }

    window.addEventListener('punchlist-home-menu-action', handleTopMenuAction as EventListener);
    return () => {
      window.removeEventListener('punchlist-home-menu-action', handleTopMenuAction as EventListener);
    };
  }, []);

  useLayoutEffect(() => {
    if (!project) return;
    window.dispatchEvent(new CustomEvent('punchlist-home-menu-state', {
      detail: {
        context: 'area',
        showTrash: false,
        canAddArea: true,
        hasProjects: true,
        hasAreaGroups: false,
        isSingleProject: true,
        singleProjectId: project.id,
        singleProjectName: project.projectName,
        selectionMode: false,
        isSharedProject: !!project.sharedProjectId,
        sharedProjectId: project.sharedProjectId,
        hasTeamUpdates: false,
        isCreatingJoinCode: false,
        isLoadingSharedMembers: false,
        isDisconnectingSharedProject: false,
      },
    }));
  }, [project]);

  useEffect(() => {
    setAreaForm(getAreaFormValue(area));
    if (area && window.location.hash === '#edit') {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
      setShowEditArea(true);
    }
  }, [area]);

  useEffect(() => {
    if (!collaborationAuth.isSignedIn || !project?.sharedProjectId || !area?.id) return;

    const localProjectId = project.id;
    const activeSharedProjectId = project.sharedProjectId;

    const unsubscribeSnapshotChanges = subscribeToSharedProjectSnapshotChanges(
      activeSharedProjectId,
      (change) => {
        const currentProject = projectRef.current;
        if (!currentProject || currentProject.id !== localProjectId) return;
        if (!change.publishedAt || isSharedSnapshotNewer(currentProject, change.publishedAt)) {
          markSharedUpdateAvailable(localProjectId);
        }
      }
    );
    const unsubscribeAreaChanges = subscribeToSharedProjectAreaSnapshotChanges(
      activeSharedProjectId,
      (change) => {
        const currentProject = projectRef.current;
        if (!currentProject || currentProject.id !== localProjectId) return;
        if (!change.publishedAt || isSharedSnapshotNewer(currentProject, change.publishedAt)) {
          markSharedUpdateAvailable(localProjectId);
        }
      },
      area.id
    );

    return () => {
      unsubscribeSnapshotChanges();
      unsubscribeAreaChanges();
    };
  }, [
    area?.id,
    collaborationAuth.isSignedIn,
    collaborationAuth.user?.id,
    markSharedUpdateAvailable,
    project?.id,
    project?.sharedProjectId,
  ]);

  useEffect(() => {
    const sharedProjectId = project?.sharedProjectId;
    const currentAreaId = area?.id;
    const localProjectId = project?.id;
    if (!AREA_LOCKING_ENABLED || !sharedProjectId || !currentAreaId) {
      setAreaClaimError(null);
      setAreaClaimProblem(null);
      setHasAreaClaim(false);
      setClaimingArea(false);
      return;
    }

    if (unreadableAttachments.length) {
      setAreaClaimError(null);
      setAreaClaimProblem(null);
      setHasAreaClaim(false);
      setClaimingArea(false);
      return;
    }

    if (!collaborationAuth.isSignedIn) {
      setAreaClaimError(TEAM_PROJECTS_SIGNIN_HINT);
      setAreaClaimProblem({ kind: 'lost', message: TEAM_PROJECTS_SIGNIN_HINT });
      setHasAreaClaim(false);
      setClaimingArea(false);
      return;
    }

    let cancelled = false;
    setClaimingArea(true);
    setAreaClaimError(null);
    setAreaClaimProblem(null);
    setHasAreaClaim(false);

    void (async () => {
      // Another browser using this account may already have sent newer work.
      // Refresh before enabling edits; pending local captures require review.
      const result = await prepareSharedInspectionArea(localProjectId!, sharedProjectId, currentAreaId, () => !cancelled);
      if (cancelled) return;
      if (result === 'updated') await loadDataRef.current();
      if (result === 'review') markSharedUpdateAvailable(localProjectId!);
    })()
      .then(() => {
        if (!cancelled) {
          setAreaClaimError(null);
          setAreaClaimProblem(null);
          setHasAreaClaim(true);
          resumePendingSharedAreaSyncs();
        }
      })
      .catch((error) => {
        if (cancelled) return;
        const message = getCollaborationErrorMessage(error, 'Could not claim this shared area.');
        const blocked = isSharedAreaClaimBlockedError(error);
        setAreaClaimError(message);
        setHasAreaClaim(false);
        setAreaClaimProblem({
          kind: blocked ? 'blocked' : 'lost',
          message: blocked ? SHARED_AREA_LOCK_BLOCKED_MESSAGE : `${SHARED_AREA_LOCK_LOST_MESSAGE} ${message}`,
        });
      })
      .finally(() => {
        if (!cancelled) {
          setClaimingArea(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [area?.id, areaClaimRetryNonce, collaborationAuth.isSignedIn, project?.id, project?.sharedProjectId, markSharedUpdateAvailable, unreadableAttachments.length]);

  useEffect(() => {
    const sharedProjectId = project?.sharedProjectId;
    const currentAreaId = area?.id;
    const userId = collaborationAuth.user?.id;
    if (!AREA_LOCKING_ENABLED || !sharedProjectId || !currentAreaId || !userId || !hasAreaClaim) return;
    let active = true;
    const unsubscribe = subscribeToSharedProjectAreaClaimChanges(sharedProjectId, () => {
      void getActiveSharedProjectAreaClaims(sharedProjectId).then((claims) => {
        if (!active) return;
        const current = claims.find((claim) => claim.areaId === currentAreaId);
        if (current?.claimedByUserId === userId) return;
        setHasAreaClaim(false);
        setAreaClaimProblem({
          kind: 'blocked',
          message: 'Your team lock was released. Work already saved on this device remains here. Sync and review it before editing this area again.',
        });
      }).catch((error) => console.info('Could not refresh this area lock:', error));
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [area?.id, collaborationAuth.user?.id, hasAreaClaim, project?.sharedProjectId]);

  useEffect(() => {
    if (!areaClaimProblem) return;
    setShowAreaClaimNotice(true);
    setSyncError(null);
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement) {
      activeElement.blur();
    }
    const noticeTimer = setTimeout(() => setShowAreaClaimNotice(false), 8000);
    return () => clearTimeout(noticeTimer);
  }, [areaClaimProblem]);

  useEffect(() => {
    if (!syncError) return;
    const noticeTimer = setTimeout(() => setSyncError(null), 8000);
    return () => clearTimeout(noticeTimer);
  }, [syncError]);

  const visibleLocations = useMemo(
    () =>
      area
        ? area.locations.filter(
            (location) => location.name.trim().toLowerCase() !== OTHER_LOCATION_NAME.toLowerCase()
          )
        : [],
    [area]
  );

  const customItemsLocation = useMemo(
    () =>
      visibleLocations.find(
        (location) => location.name.trim().toLowerCase() === CUSTOM_ITEMS_LOCATION_NAME.toLowerCase()
      ) ?? null,
    [visibleLocations]
  );

  const standardLocations = useMemo(
    () =>
      visibleLocations
        .filter((location) => location.name.trim().toLowerCase() !== CUSTOM_ITEMS_LOCATION_NAME.toLowerCase())
        .sort((a, b) => compareLevelNames(a.name, b.name)),
    [visibleLocations]
  );

  async function loadData() {
    if (!id || !areaId) return;
    const request = ++loadRequestRef.current;
    const isCurrent = () => request === loadRequestRef.current;
    try {
      const { project: nextProject, area: areaData, returnToHome: nextReturnToHome, unreadableAttachments: unreadable, mediaError } = await loadInspectionArea(id, areaId);
      if (!isCurrent()) return;
      unreadableMediaRef.current = unreadable.length > 0;
      setUnreadableAttachments(unreadable);
      setMediaRecoveryError(mediaError);
      if (unreadable.length) {
        // A display preview must never run template migrations or save blank
        // attachment payloads. All sync and export paths keep strict reads.
        setReturnToHome(nextReturnToHome);
        setAreaLoadError(null);
        setProject(nextProject);
        setArea(areaData);
        return;
      }
      let inspectionHierarchyChanged = dedupeInspectionHierarchy(areaData);
      const normalizedLocations = areaData.locations.filter(
        (location) => location.name.trim().toLowerCase() !== OTHER_LOCATION_NAME.toLowerCase()
      );
      if (normalizedLocations.length !== areaData.locations.length) {
        areaData.locations = normalizedLocations.map((location, index) => ({
          ...location,
          sortOrder: index,
        }));
        inspectionHierarchyChanged = true;
      }
      if (facadeAreaNeedsTemplateRefresh(areaData)) {
        applyTemplateToArea(areaData, { preserveExisting: true });
        inspectionHierarchyChanged = true;
      }
      if (inspectionHierarchyChanged) {
        await saveProjectAreaMetadataOnly(nextProject, areaData.id);
        scheduleSync(nextProject.id);
      }
      if (!isCurrent()) return;
      setReturnToHome(nextReturnToHome);
      setAreaLoadError(null);
      setProject(nextProject);
      setArea(areaData);
      if (collaborationAuth.isSignedIn && nextProject.sharedProjectId) {
        // The local inspection can open while the optional cloud check runs.
        void getSharedProjectSnapshotMetadata(nextProject.sharedProjectId).then((metadata) => {
          if (!isCurrent()) return;
          if (metadata && isSharedSnapshotNewer(nextProject, metadata.publishedAt)) {
            markSharedUpdateAvailable(nextProject.id);
          } else {
            clearSharedUpdateAvailable(nextProject.id);
          }
        }).catch((error) => console.info('Shared update check skipped:', error));
      }
    } catch (error) {
      console.error('Failed to load data:', error);
      if (isCurrent()) setAreaLoadError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (isCurrent()) { setLoading(false); setRetryingMedia(false); }
    }
  }

  const areaDerived = useMemo(() => {
    if (!area) return null;
    return getInspectionAreaMetrics(visibleLocations);
  }, [area, visibleLocations]);

  const elevationMarkerRefsByCheckpoint = useMemo(
    () =>
      area
        ? buildElevationMarkerReferenceMap(area, {
            drawingId: area.elevationDrawingId,
            issuesOnly: true,
          })
        : new Map(),
    [area]
  );

  const filteredCustomItemsLocation = useMemo(() => {
    if (!customItemsLocation) return null;
    if (area?.areaTypeKey === 'facade' && inspectionShowOnlyIssues) {
      return locationHasFacadeListContent(customItemsLocation, area.elevationDrawingId)
        ? customItemsLocation
        : null;
    }
    if (!inspectionShowOnlyIssues) return customItemsLocation;
    return (areaDerived?.locationMetrics.get(customItemsLocation.id)?.stats.issues ?? 0) > 0
      ? customItemsLocation
      : null;
  }, [area?.areaTypeKey, area?.elevationDrawingId, customItemsLocation, inspectionShowOnlyIssues, areaDerived]);

  const filteredStandardLocations = useMemo(
    () => {
      if (area?.areaTypeKey === 'facade') {
        if (!inspectionShowOnlyIssues) return standardLocations;

        return standardLocations.filter((location) =>
          locationHasFacadeListContent(location, area.elevationDrawingId)
        );
      }

      return inspectionShowOnlyIssues
        ? standardLocations.filter(
            (location) => (areaDerived?.locationMetrics.get(location.id)?.stats.issues ?? 0) > 0
          )
        : standardLocations;
    },
    [area?.areaTypeKey, area?.elevationDrawingId, inspectionShowOnlyIssues, standardLocations, areaDerived]
  );

  const sortedStandardLocations = useMemo(() => {
    const locations = showToInspect ? filteredStandardLocations.filter((location) => !location.reviewedAt) : filteredStandardLocations;
    if (locations.some((location) => location.sectionLabel)) return [...locations].sort((a, b) => a.sortOrder - b.sortOrder);
    return [...locations].sort((a, b) => {
      const levelCompare = compareLevelNames(a.name, b.name);
      if (levelCompare !== 0) return levelCompare;
      if (inspectionShowOnlyIssues && quickSort === 'issues') {
        const difference = (areaDerived?.locationMetrics.get(b.id)?.stats.issues ?? 0) - (areaDerived?.locationMetrics.get(a.id)?.stats.issues ?? 0);
        if (difference) return difference;
      }
      return a.sortOrder - b.sortOrder;
    });
  }, [areaDerived, filteredStandardLocations, inspectionShowOnlyIssues, quickSort, showToInspect]);

  const getBulkExpandableItems = useCallback((targetLocation: Area['locations'][number]) => {
    const itemMetrics = areaDerived?.itemMetrics ?? new Map();
    const showFacadeRelevantItemsOnly = area?.areaTypeKey === 'facade' && inspectionShowOnlyIssues;

    function shouldShowCheckpoint(checkpoint: Checkpoint) {
      if (showFacadeRelevantItemsOnly && !checkpointHasFacadeListContent(checkpoint, area?.elevationDrawingId)) {
        return false;
      }
      return !inspectionShowOnlyIssues || getCheckpointIssueState(checkpoint) !== 'none';
    }

    if (showFacadeRelevantItemsOnly) {
      return targetLocation.items.filter((item) => item.checkpoints.some(shouldShowCheckpoint));
    }

    return inspectionShowOnlyIssues
      ? targetLocation.items.filter((item) => (itemMetrics.get(item.id)?.stats.issues ?? 0) > 0)
      : targetLocation.items;
  }, [area?.areaTypeKey, area?.elevationDrawingId, areaDerived?.itemMetrics, inspectionShowOnlyIssues]);

  const hasFacadeListContent = useMemo(
    () =>
      area?.areaTypeKey === 'facade'
        ? visibleLocations.some((location) =>
            locationHasFacadeListContent(location, area.elevationDrawingId)
          )
        : false,
    [area?.areaTypeKey, area?.elevationDrawingId, visibleLocations]
  );

  function findCheckpoint(locationId: string, itemId: string, checkpointId: string): Checkpoint | null {
    if (!area) return null;
    const location = area.locations.find((l) => l.id === locationId);
    if (!location) return null;
    const item = location.items.find((i) => i.id === itemId);
    if (!item) return null;
    return item.checkpoints.find((c) => c.id === checkpointId) || null;
  }

  function syncAreaCompletion(targetArea: Area) {
    targetArea.isComplete = isAreaInspectionComplete(targetArea);
    targetArea.updatedAt = new Date();
  }

  async function updateCheckpointReviewState(
    locationId: string,
    itemId: string,
    checkpointId: string,
    nextState: CheckpointReviewState | 'pending'
  ) {
    if (!canEditSharedArea()) return;
    if (!project || !area) return;

    const checkpoint = findCheckpoint(locationId, itemId, checkpointId);
    if (!checkpoint) return;

    const change: Pick<Checkpoint, 'issueState' | 'status' | 'fixStatus'> = nextState === 'pending'
      ? { issueState: 'none', status: 'pending', fixStatus: 'pending' }
      : nextState === 'ok'
        ? { issueState: 'none', status: 'ok', fixStatus: 'pending' }
        : { issueState: nextState, status: 'needsReview', fixStatus: nextState === 'verified' ? 'verified' : nextState === 'resolved' ? 'fixed' : 'pending' };
    try {
      await saveCheckpointInspectionChange(project.id, area.id, checkpointId, change);
      Object.assign(checkpoint, change, { updatedAt: new Date() });
      syncAreaCompletion(area);
      scheduleSync(project.id);
      setArea({ ...area });
      setSyncError(null);
    } catch {
      setSyncError('Could not save this status. Please try again.');
      throw new Error('Status was not saved.');
    }
  }

  async function persistCheckpointComment(
    locationId: string,
    itemId: string,
    checkpointId: string,
    value: string,
    rememberRecent = true
  ) {
    if (!project || !area) return;

    const checkpoint = findCheckpoint(locationId, itemId, checkpointId);
    if (!checkpoint) return;
    if (rememberRecent && value.trim()) {
      const storedHistory = readLocalStorage(CHECKPOINT_COMMENT_HISTORY_STORAGE_KEY);
      const nextHistory = rememberCheckpointComment(
        storedHistory === null ? commentHistoryRef.current : parseCheckpointCommentHistory(storedHistory),
        project.id,
        checkpointId,
        value
      );
      commentHistoryRef.current = nextHistory;
      setCommentHistory(nextHistory);
      writeLocalStorage(CHECKPOINT_COMMENT_HISTORY_STORAGE_KEY, JSON.stringify(nextHistory));
    }
    if (checkpoint.comments === value && !pendingNotesRef.current.has(checkpointId)) return;
    pendingNotesRef.current.set(checkpointId, { locationId, itemId, checkpointId, value });
    try {
      const committed = await saveRecoverableNote(project.id, area.id, checkpointId, value, checkpoint.comments, { immediate: rememberRecent });
      if (!committed) return;
      Object.assign(checkpoint, getCapturedIssueChange(checkpoint, {
        hasNewNote: Boolean(value.trim()) && value !== checkpoint.comments,
      }));
      checkpoint.comments = value;
      checkpoint.updatedAt = new Date();
      syncAreaCompletion(area);
      if (pendingNotesRef.current.get(checkpointId)?.value === value) {
        pendingNotesRef.current.delete(checkpointId);
      }
      if (pendingNotesRef.current.size === 0) setNoteSaveError(null);
      scheduleSync(project.id);
    } catch {
      setNoteSaveError('Your latest note could not be saved. Keep this page open and retry.');
      throw new Error('Note was not saved.');
    }

    setArea({ ...area });
  }

  async function saveAreaChanges(options: { skipResetConfirm?: boolean; skipFacadeConfirm?: boolean } = {}) {
    if (!canEditSharedArea()) return;
    if (!project || !area) return;

    const targetArea = project.areas.find((entry) => entry.id === area.id);
    if (!targetArea) return;

    const originalForm = getAreaFormValue(targetArea);
    const originalTypeKey = targetArea.areaTypeKey;
    const originalUnitType = targetArea.unitType;
    const originalAreaNumber = targetArea.areaNumber;
    const originalUnitFloor = targetArea.unitFloor;
    const originalElevationDrawingId = targetArea.elevationDrawingId;
    const originalFacadeLevels = getFacadeInspectionLevels(targetArea);
    const originalFacadeLevel = originalFacadeLevels.join(',');
    const hadRecordedActivityBeforeTemplateChange = areaHasRecordedActivity(targetArea);
    let removedLocationsWithActivity: Area['locations'] = [];
    const previousFloor = normalizeFloorLabel(originalUnitFloor);
    const nextFloor = normalizeFloorLabel(areaForm.unitFloor);
    let areaNumber = areaForm.areaNumber.trim();
    if (previousFloor && previousFloor !== nextFloor && areaNumber === originalAreaNumber &&
        areaForm.areaTypeKey !== 'apartment_unit' && areaForm.areaTypeKey !== 'facade') {
      const prefix = formatFloorLabel(previousFloor);
      if (areaNumber === prefix || areaNumber.startsWith(prefix + ' - ')) {
        const suffix = areaNumber.slice(prefix.length).replace(/^ - /, '');
        areaNumber = [nextFloor && formatFloorLabel(nextFloor), suffix].filter(Boolean).join(' - ');
      }
    }
    const nextName = buildAreaName({ ...areaForm, areaNumber });
    targetArea.name = nextName;
    targetArea.areaTypeKey = areaForm.areaTypeKey;
    targetArea.unitType = areaForm.unitType || undefined;
    targetArea.customAreaName = areaForm.customAreaName.trim() || undefined;
    targetArea.areaNumber = areaNumber || undefined;
    targetArea.unitFloor = areaForm.areaTypeKey === 'facade' ? undefined : normalizeFloorLabel(areaForm.unitFloor);
    targetArea.facadeLevel = areaForm.facadeLevel.trim() || undefined;
    targetArea.elevationDrawingId =
      areaForm.areaTypeKey === 'facade' ? areaForm.elevationDrawingId || undefined : undefined;

    const templateChanged =
      originalForm.areaTypeKey !== areaForm.areaTypeKey ||
      originalForm.unitType !== areaForm.unitType ||
      (areaForm.areaTypeKey === 'facade' && originalAreaNumber !== (areaForm.areaNumber.trim() || undefined));
    const facadeLevelsChanged =
      areaForm.areaTypeKey === 'facade' &&
      originalTypeKey === 'facade' &&
      originalFacadeLevel !== areaForm.facadeLevel.trim();
    if (templateChanged) {
      if (
        hadRecordedActivityBeforeTemplateChange &&
        !options.skipResetConfirm
      ) {
        targetArea.name = area.name;
        targetArea.areaTypeKey = originalTypeKey;
        targetArea.unitType = originalUnitType;
        targetArea.customAreaName = area.customAreaName;
        targetArea.areaNumber = area.areaNumber;
        targetArea.unitFloor = originalUnitFloor;
        targetArea.facadeLevel = originalFacadeLevel;
        targetArea.elevationDrawingId = originalElevationDrawingId;
        setConfirmDialog({
          title: 'Reset Area Checklist',
          message: 'Changing this area will reset checklist issues, comments, and images for this unit. Continue?',
          confirmLabel: 'Continue',
          danger: true,
          onConfirm: async () => {
            setConfirmDialog(null);
            await saveAreaChanges({ skipResetConfirm: true });
          },
        });
        return;
      }
      applyTemplateToArea(targetArea);
    } else if (facadeLevelsChanged) {
      const nextLevels = new Set(splitFacadeLevels(areaForm.facadeLevel));
      const removedActiveLevels = originalFacadeLevels.filter((level) => !nextLevels.has(level));
      removedLocationsWithActivity = targetArea.locations.filter(
        (location) => removedActiveLevels.includes(location.name) && locationHasRecordedActivity(location)
      );

      if (
        removedLocationsWithActivity.length > 0 &&
        !options.skipFacadeConfirm
      ) {
        targetArea.name = area.name;
        targetArea.areaTypeKey = originalTypeKey;
        targetArea.unitType = originalUnitType;
        targetArea.customAreaName = area.customAreaName;
        targetArea.areaNumber = area.areaNumber;
        targetArea.unitFloor = originalUnitFloor;
        targetArea.facadeLevel = originalFacadeLevel;
        targetArea.elevationDrawingId = originalElevationDrawingId;
        setConfirmDialog({
          title: 'Remove Facade Floors',
          message: `Removing ${removedLocationsWithActivity.map((location) => location.name).join(', ')} will delete recorded checklist information for those floors. Continue?`,
          confirmLabel: 'Continue',
          danger: true,
          onConfirm: async () => {
            setConfirmDialog(null);
            await saveAreaChanges({ skipFacadeConfirm: true });
          },
        });
        return;
      }

      applyTemplateToArea(targetArea, { preserveExisting: true });
    }

    const shouldUseFullSave =
      Boolean(areaForm.pendingElevationDrawing) ||
      (templateChanged && hadRecordedActivityBeforeTemplateChange) ||
      removedLocationsWithActivity.some(locationHasStoredMedia);

    upsertFacadeElevationDrawing(project, areaForm.pendingElevationDrawing);
    syncAreaCompletion(targetArea);
    targetArea.updatedAt = new Date();
    if (shouldUseFullSave) {
      await saveProjectArea(project, targetArea.id, { includeElevationDrawings: true });
    } else {
      await saveProjectAreaMetadataOnly(project, targetArea.id);
    }
    scheduleSync(project.id);

    const nextRecentAreaTypeKeys = [
      areaForm.areaTypeKey,
      ...recentAreaTypeKeys.filter((key) => key !== areaForm.areaTypeKey),
    ].slice(0, 8);
    setRecentAreaTypeKeys(nextRecentAreaTypeKeys);
    writeLocalStorage(RECENT_AREA_TYPES_STORAGE_KEY, JSON.stringify(nextRecentAreaTypeKeys));

    setProject({ ...project, areas: [...project.areas] });
    setArea({ ...targetArea });
    setShowEditArea(false);
  }

  async function handleSubmitCustomItem() {
    if (!canEditSharedArea()) return;
    if (!project || !area || !customItemName.trim()) return;

    const targetArea = project.areas.find((entry) => entry.id === area.id);
    if (!targetArea) return;

    const trimmedName = customItemName.trim();
    if (editingCustomItem) {
      const targetLocation = targetArea.locations.find((location) => location.id === editingCustomItem.locationId);
      const targetItem = targetLocation?.items.find((item) => item.id === editingCustomItem.itemId);
      if (!targetLocation || !targetItem) return;
      if (
        targetLocation.items.some(
          (item) => item.id !== targetItem.id && inspectionNamesMatch(item.name, trimmedName)
        )
      ) {
        setInspectionNotice(`An item named “${trimmedName}” already exists here.`);
        return;
      }

      targetItem.name = trimmedName;
      syncAreaCompletion(targetArea);
      await saveProjectAreaMetadataOnly(project, targetArea.id);
      scheduleSync(project.id);

      setCustomItemName('');
      setEditingCustomItem(null);
      setShowCustomItemComposer(false);
      setProject({ ...project, areas: [...project.areas] });
      setArea({ ...targetArea });
      return;
    }

    let targetLocation = customItemTargetLocationId
      ? targetArea.locations.find((location) => location.id === customItemTargetLocationId) ?? null
      : null;

    if (!targetLocation) {
      targetLocation = targetArea.locations.find((location) => location.name === CUSTOM_ITEMS_LOCATION_NAME) ?? null;
    }

    if (!targetLocation) {
      targetLocation = createLocation(targetArea.id, CUSTOM_ITEMS_LOCATION_NAME, targetArea.locations.length);
      targetArea.locations.push(targetLocation);
      targetArea.locations.forEach((location, index) => {
        location.sortOrder = index;
      });
    }

    if (targetLocation.items.some((item) => inspectionNamesMatch(item.name, trimmedName))) {
      setInspectionNotice(`An item named “${trimmedName}” already exists here.`);
      return;
    }

    const item = createItem(targetLocation.id, trimmedName, targetLocation.items.length, { isCustom: true });
    targetLocation.items.push(item);
    targetLocation.items.forEach((entry, index) => {
      entry.sortOrder = index;
    });
    syncAreaCompletion(targetArea);

    await saveProjectAreaMetadataOnly(project, targetArea.id);
    scheduleSync(project.id);

    setCustomItemName('');
    setEditingCustomItem(null);
    setCustomItemTargetLocationId(null);
    setShowCustomItemComposer(false);
    setExpandedLocations(new Set([targetLocation.id]));
    setExpandedItems(new Set([item.id]));
    setExpandedCheckpoint(null);
    replaceCheckpointCommentDraft('');
    setProject({ ...project, areas: [...project.areas] });
    setArea({ ...targetArea });
  }

  async function handleSubmitCustomSubarea() {
    if (!canEditSharedArea()) return;
    if (!project || !area || !customSubareaName.trim()) return;

    const targetArea = project.areas.find((entry) => entry.id === area.id);
    if (!targetArea) return;

    const trimmedName = customSubareaName.trim();
    if (targetArea.locations.some((location) => inspectionNamesMatch(location.name, trimmedName))) {
      setInspectionNotice(`A sub-area named “${trimmedName}” already exists here.`);
      return;
    }

    const location = createLocation(targetArea.id, trimmedName, targetArea.locations.length, {
      isCustom: true,
    });
    targetArea.locations.push(location);
    targetArea.locations.forEach((entry, index) => {
      entry.sortOrder = index;
    });

    syncAreaCompletion(targetArea);
    await saveProjectAreaMetadataOnly(project, targetArea.id);
    scheduleSync(project.id);

    setCustomSubareaName('');
    setShowCustomSubareaComposer(false);
    setExpandedLocations(new Set([location.id]));
    setExpandedItems(new Set());
    setProject({ ...project, areas: [...project.areas] });
    setArea({ ...targetArea });
  }

  function handleEditCustomItem(locationId: string, itemId: string, currentName: string) {
    if (!canEditSharedArea()) return;
    setEditingCustomItem({ locationId, itemId });
    setCustomItemTargetLocationId(locationId);
    setCustomItemName(currentName);
    setShowCustomItemComposer(false);
  }

  function handleCancelCustomItemEdit() {
    setCustomItemName('');
    setEditingCustomItem(null);
    setCustomItemTargetLocationId(null);
  }

  async function handleSubmitCustomCheckpoint() {
    if (!canEditSharedArea()) return;
    if (!project || !area || !customCheckpointTarget || !customCheckpointName.trim()) return;

    const targetArea = project.areas.find((entry) => entry.id === area.id);
    const targetLocation = targetArea?.locations.find((location) => location.id === customCheckpointTarget.locationId);
    const targetItem = targetLocation?.items.find((item) => item.id === customCheckpointTarget.itemId);
    if (!targetArea || !targetLocation || !targetItem) return;

    if (editingCustomCheckpoint) {
      const checkpoint = targetItem.checkpoints.find((entry) => entry.id === editingCustomCheckpoint.checkpointId);
      if (!checkpoint) return;

      const trimmedName = customCheckpointName.trim();
      if (
        targetItem.checkpoints.some(
          (entry) => entry.id !== checkpoint.id && inspectionNamesMatch(entry.name, trimmedName)
        )
      ) {
        setInspectionNotice(`A sub-item named “${trimmedName}” already exists here.`);
        return;
      }

      checkpoint.name = trimmedName;
      checkpoint.updatedAt = new Date();

      syncAreaCompletion(targetArea);
      await saveProjectAreaMetadataOnly(project, targetArea.id);
      scheduleSync(project.id);

      setCustomCheckpointName('');
      setShowCustomCheckpointComposer(false);
      setCustomCheckpointTarget(null);
      setEditingCustomCheckpoint(null);
      setProject({ ...project, areas: [...project.areas] });
      setArea({ ...targetArea });
      return;
    }

    if (checkpointAllUnits) {
      try {
        await handleCreatePhotoCheckpoint(customCheckpointTarget.locationId, customCheckpointTarget.itemId, customCheckpointName, true);
        setCustomCheckpointName(''); setShowCustomCheckpointComposer(false); setCustomCheckpointTarget(null); setCheckpointAllUnits(false);
      } catch (error) { setInspectionNotice(error instanceof Error ? error.message : 'Could not create checkpoint.'); }
      return;
    }

    const trimmedName = customCheckpointName.trim();
    if (targetItem.checkpoints.some((checkpoint) => inspectionNamesMatch(checkpoint.name, trimmedName))) {
      setInspectionNotice(`A sub-item named “${trimmedName}” already exists here.`);
      return;
    }

    const checkpoint = createCheckpoint(
      targetItem.id,
      trimmedName,
      targetItem.checkpoints.length,
      { isCustom: true }
    );
    checkpoint.issueState = 'open';
    checkpoint.status = 'needsReview';
    checkpoint.fixStatus = 'pending';
    targetItem.checkpoints.push(checkpoint);
    targetItem.checkpoints.forEach((entry, index) => {
      entry.sortOrder = index;
    });

    syncAreaCompletion(targetArea);
    await saveProjectAreaMetadataOnly(project, targetArea.id);
    scheduleSync(project.id);

    setCustomCheckpointName('');
    setShowCustomCheckpointComposer(false);
    setCustomCheckpointTarget(null);
    setEditingCustomCheckpoint(null);
    setProject({ ...project, areas: [...project.areas] });
    setArea({ ...targetArea });
  }

  async function handleEditCustomCheckpoint(
    locationId: string,
    itemId: string,
    checkpointId: string,
    currentName: string
  ) {
    if (!canEditSharedArea()) return;
    setCustomCheckpointTarget({ locationId, itemId });
    setCustomCheckpointName(currentName);
    setEditingCustomCheckpoint({ locationId, itemId, checkpointId });
    setShowCustomCheckpointComposer(false);
  }

  function handleCancelCustomCheckpointEdit() {
    setCustomCheckpointName('');
    setCustomCheckpointTarget(null);
    setEditingCustomCheckpoint(null);
  }

  async function handleDeleteCustomCheckpoint(locationId: string, itemId: string, checkpointId: string) {
    if (!canEditSharedArea()) return;
    if (!project || !area) return;

    const targetArea = project.areas.find((entry) => entry.id === area.id);
    const targetLocation = targetArea?.locations.find((location) => location.id === locationId);
    const targetItem = targetLocation?.items.find((item) => item.id === itemId);
    if (!targetArea || !targetLocation || !targetItem) return;

    const removedCheckpoint = targetItem.checkpoints.find((checkpoint) => checkpoint.id === checkpointId);
    const removedStoredMedia = removedCheckpoint ? checkpointHasStoredMedia(removedCheckpoint) : false;
    targetItem.checkpoints = targetItem.checkpoints.filter((checkpoint) => checkpoint.id !== checkpointId);
    targetItem.checkpoints.forEach((checkpoint, index) => {
      checkpoint.sortOrder = index;
    });

    if (targetItem.checkpoints.length === 0 && targetItem.isCustom) {
      targetLocation.items = targetLocation.items.filter((item) => item.id !== itemId);
      targetLocation.items.forEach((item, index) => {
        item.sortOrder = index;
      });
      setExpandedItems((prev) => {
        const next = new Set(prev);
        next.delete(itemId);
        return next;
      });
      if (targetLocation.items.length === 0 && targetLocation.name === CUSTOM_ITEMS_LOCATION_NAME) {
        targetArea.locations = targetArea.locations.filter((location) => location.id !== targetLocation.id);
        targetArea.locations.forEach((location, index) => {
          location.sortOrder = index;
        });
        setExpandedLocations((prev) => {
          const next = new Set(prev);
          next.delete(locationId);
          return next;
        });
      }
    }

    if (expandedCheckpoint?.checkpointId === checkpointId) {
      setExpandedCheckpoint(null);
      replaceCheckpointCommentDraft('');
    }
    if (editingCustomCheckpoint?.checkpointId === checkpointId) {
      setCustomCheckpointName('');
      setShowCustomCheckpointComposer(false);
      setCustomCheckpointTarget(null);
      setEditingCustomCheckpoint(null);
    }

    syncAreaCompletion(targetArea);
    if (removedStoredMedia) {
      await saveProjectArea(project, targetArea.id);
    } else {
      await saveProjectAreaMetadataOnly(project, targetArea.id);
    }
    scheduleSync(project.id);
    setProject({ ...project, areas: [...project.areas] });
    setArea({ ...targetArea });
  }

  async function handleDeleteCustomItem(locationId: string, itemId: string) {
    if (!canEditSharedArea()) return;
    if (!project || !area) return;

    const targetArea = project.areas.find((entry) => entry.id === area.id);
    const targetLocation = targetArea?.locations.find((location) => location.id === locationId);
    if (!targetArea || !targetLocation) return;

    const removedItem = targetLocation.items.find((item) => item.id === itemId);
    const removedStoredMedia = removedItem ? itemHasStoredMedia(removedItem) : false;
    targetLocation.items = targetLocation.items.filter((item) => item.id !== itemId);
    targetLocation.items.forEach((item, index) => {
      item.sortOrder = index;
    });
    if (targetLocation.items.length === 0 && targetLocation.name === CUSTOM_ITEMS_LOCATION_NAME) {
      targetArea.locations = targetArea.locations.filter((location) => location.id !== targetLocation.id);
      targetArea.locations.forEach((location, index) => {
        location.sortOrder = index;
      });
    }

    if (expandedCheckpoint?.itemId === itemId) {
      setExpandedCheckpoint(null);
      replaceCheckpointCommentDraft('');
    }
    setExpandedItems((prev) => {
      const next = new Set(prev);
      next.delete(itemId);
      return next;
    });

    syncAreaCompletion(targetArea);
    if (removedStoredMedia) {
      await saveProjectArea(project, targetArea.id);
    } else {
      await saveProjectAreaMetadataOnly(project, targetArea.id);
    }
    scheduleSync(project.id);
    setProject({ ...project, areas: [...project.areas] });
    setArea({ ...targetArea });
  }

  async function handleEditCustomLocation(locationId: string, currentName: string) {
    if (!canEditSharedArea()) return;
    if (!project || !area) return;

    setPromptDialog({
      title: 'Edit Item',
      label: 'Item name',
      initialValue: currentName,
      confirmLabel: 'Save',
      onConfirm: async (value) => {
        setPromptDialog(null);
        await renameCustomLocation(locationId, currentName, value);
      },
    });
  }

  async function renameCustomLocation(locationId: string, currentName: string, value: string) {
    if (!canEditSharedArea()) return;
    if (!project || !area) return;

    const nextName = value.trim();
    if (!nextName || nextName === currentName) return;

    const targetArea = project.areas.find((entry) => entry.id === area.id);
    const targetLocation = targetArea?.locations.find((location) => location.id === locationId);
    if (!targetArea || !targetLocation) return;

    targetLocation.name = nextName;
    targetLocation.updatedAt = new Date();

    syncAreaCompletion(targetArea);
    await saveProjectAreaMetadataOnly(project, targetArea.id);
    scheduleSync(project.id);
    setProject({ ...project, areas: [...project.areas] });
    setArea({ ...targetArea });
  }

  async function handleDeleteCustomLocation(locationId: string) {
    if (!canEditSharedArea()) return;
    if (!project || !area) return;

    const targetArea = project.areas.find((entry) => entry.id === area.id);
    if (!targetArea) return;

    const removedLocation = targetArea.locations.find((location) => location.id === locationId);
    const removedStoredMedia = removedLocation ? locationHasStoredMedia(removedLocation) : false;
    targetArea.locations = targetArea.locations.filter((location) => location.id !== locationId);
    targetArea.locations.forEach((location, index) => {
      location.sortOrder = index;
    });

    setExpandedLocations((prev) => {
      const next = new Set(prev);
      next.delete(locationId);
      return next;
    });
    setSelectedLocationIds((prev) => {
      const next = new Set(prev);
      next.delete(locationId);
      return next;
    });

    syncAreaCompletion(targetArea);
    if (removedStoredMedia) {
      await saveProjectArea(project, targetArea.id);
    } else {
      await saveProjectAreaMetadataOnly(project, targetArea.id);
    }
    scheduleSync(project.id);
    setProject({ ...project, areas: [...project.areas] });
    setArea({ ...targetArea });
  }

  const toggleLocationSelection = useCallback((locationId: string) => {
    setSelectedLocationIds((prev) => {
      const next = new Set(prev);
      if (next.has(locationId)) next.delete(locationId);
      else next.add(locationId);
      return next;
    });
  }, []);

  function cancelSelectionMode() {
    setDeleteMode(false);
    setSelectedLocationIds(new Set());
  }

  async function handleDeleteSelectedLocations() {
    if (!canEditSharedArea()) return;
    if (!project || !area) return;
    if (selectedLocationIds.size === 0) {
      cancelSelectionMode();
      return;
    }

    const targetArea = project.areas.find((entry) => entry.id === area.id);
    if (!targetArea) return;

    targetArea.locations = targetArea.locations.filter((location) => !selectedLocationIds.has(location.id));
    targetArea.locations.forEach((location, index) => {
      location.sortOrder = index;
    });

    syncAreaCompletion(targetArea);
    await saveProjectArea(project, targetArea.id);
    scheduleSync(project.id);

    setExpandedLocations(new Set());
    setExpandedItems(new Set());
    setExpandedCheckpoint(null);
    replaceCheckpointCommentDraft('');
    setDeleteMode(false);
    setSelectedLocationIds(new Set());
    setProject({ ...project, areas: [...project.areas] });
    setArea({ ...targetArea });
  }

  async function handleAddPhoto(
    locationId: string,
    itemId: string,
    checkpointId: string,
    imageData: string,
    thumbnail?: string
  ) {
    if (!canEditSharedArea()) return;
    if (!project || !area) return;

    const checkpoint = findCheckpoint(locationId, itemId, checkpointId);
    if (!checkpoint) return;

    await handleAddPhotos(locationId, itemId, checkpointId, [{ imageData, thumbnail }]);
  }

  async function handleAddPhotos(
    locationId: string,
    itemId: string,
    checkpointId: string,
    photos: Array<{ imageData: string; thumbnail?: string; id?: string }>
  ) {
    if (!canEditSharedArea()) throw new Error('This area is locked. Your photos have not been attached.');
    if (!project || !area) throw new Error('The inspection is not ready.');
    const checkpoint = findCheckpoint(locationId, itemId, checkpointId);
    if (!checkpoint) throw new Error('This checkpoint is no longer available.');
    const attachments = photos.map((photo) => ({
      ...createPhotoAttachment(checkpointId, photo.imageData, photo.thumbnail),
      ...(photo.id ? { id: photo.id } : {}),
    }));
    await saveRecoverablePhotos(project.id, area.id, checkpointId, attachments);
    const existing = new Set(checkpoint.photos.map((photo) => photo.id));
    Object.assign(checkpoint, getCapturedIssueChange(checkpoint, {
      hasNewPhoto: attachments.some((photo) => !existing.has(photo.id)),
    }));
    checkpoint.photos.push(...attachments.filter((photo) => !existing.has(photo.id)));
    checkpoint.updatedAt = new Date();
    syncAreaCompletion(area);
    scheduleSync(project.id);
    setArea({ ...area });
  }

  async function handleCreatePhotoCheckpoint(locationId: string, itemId: string, name: string, allUnits = false) {
    if (!canEditSharedArea()) throw new Error('This area is locked.');
    if (!project || !area) throw new Error('The inspection is not ready.');
    const item = area.locations.find((entry) => entry.id === locationId)?.items.find((entry) => entry.id === itemId);
    if (!item) throw new Error('This item is no longer available.');
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Enter a checkpoint name.');
    if (item.checkpoints.some((entry) => inspectionNamesMatch(entry.name, trimmed))) {
      throw new Error(`A checkpoint named “${trimmed}” already exists. Choose it above.`);
    }
    if (allUnits) {
      if (!isApartmentArea(area)) throw new Error('Project-wide checkpoint rules apply to apartment units.');
      const current = await getProjectMetadata(project.id);
      if (!current) throw new Error('The project is no longer available.');
      const room = area.locations.find((entry) => entry.id === locationId)!;
      addCheckpointRule(current, { room: room.name, item: item.name, name: trimmed });
      await saveProjectMetadataWithSharedSync(current);
      project.checkpointRules = current.checkpointRules;
      addCheckpointRule(project, { room: room.name, item: item.name, name: trimmed });
      const refreshed = await getProjectForArea(project.id, area.id);
      if (!refreshed) throw new Error('Could not reload the saved checkpoint.');
      const refreshedArea = refreshed.areas.find((entry) => entry.id === area.id)!;
      const checkpoint = refreshedArea.locations.find((entry) => entry.id === locationId)!.items.find((entry) => entry.id === itemId)!.checkpoints.find((entry) => inspectionNamesMatch(entry.name, trimmed))!;
      await saveCheckpointInspectionChange(project.id, area.id, checkpoint.id, { status: 'needsReview', issueState: 'open', fixStatus: 'pending' });
      Object.assign(checkpoint, { status: 'needsReview', issueState: 'open', fixStatus: 'pending' });
      syncAreaCompletion(refreshedArea);
      // Keep this callback's captured item in step with the saved deterministic checkpoint.
      const capturedCheckpoint = item.checkpoints.find((entry) => entry.id === checkpoint.id);
      if (capturedCheckpoint) Object.assign(capturedCheckpoint, checkpoint);
      else item.checkpoints.push(checkpoint);
      scheduleSync(project.id);
      setProject(refreshed);
      setArea(refreshedArea);
      return { id: checkpoint.id, name: checkpoint.name };
    }
    const checkpoint = createCheckpoint(item.id, trimmed, item.checkpoints.length, { isCustom: true });
    checkpoint.status = 'needsReview';
    checkpoint.issueState = 'open';
    checkpoint.fixStatus = 'pending';
    item.checkpoints.push(checkpoint);
    syncAreaCompletion(area);
    try { await saveProjectAreaMetadataOnly(project, area.id); }
    catch (error) {
      item.checkpoints = item.checkpoints.filter((entry) => entry.id !== checkpoint.id);
      syncAreaCompletion(area);
      throw error;
    }
    scheduleSync(project.id);
    setArea({ ...area });
    return { id: checkpoint.id, name: checkpoint.name };
  }

  async function handleUndoDroppedPhotos(locationId: string, itemId: string, checkpointId: string, ids: string[]) {
    if (!canEditSharedArea()) throw new Error('This area is locked.');
    if (!project || !area) throw new Error('The inspection is not ready.');
    const checkpoint = findCheckpoint(locationId, itemId, checkpointId);
    if (!checkpoint) throw new Error('The checkpoint is no longer available.');
    const removed = new Set(ids);
    await saveCheckpointInspectionChange(project.id, area.id, checkpointId, {}, [], { removePhotoIds: ids });
    checkpoint.deletedPhotoIds = [...new Set([...(checkpoint.deletedPhotoIds ?? []), ...ids])];
    checkpoint.photos = checkpoint.photos.filter((photo) => !removed.has(photo.id));
    checkpoint.updatedAt = new Date();
    scheduleSync(project.id);
    setArea({ ...area });
  }

  async function handleDeletePhoto(
    locationId: string,
    itemId: string,
    checkpointId: string,
    photoId: string
  ) {
    if (!canEditSharedArea()) return;
    if (!project || !area) return;

    const checkpoint = findCheckpoint(locationId, itemId, checkpointId);
    if (!checkpoint) return;

    checkpoint.deletedPhotoIds = [...new Set([...(checkpoint.deletedPhotoIds ?? []), photoId])];
    checkpoint.photos = checkpoint.photos.filter((p) => p.id !== photoId);
    checkpoint.updatedAt = new Date();
    syncAreaCompletion(area);
    await saveProjectArea(project, area.id);
    scheduleSync(project.id);
    setArea({ ...area });
  }

  async function handleAddFiles(
    locationId: string,
    itemId: string,
    checkpointId: string,
    files: Array<{ data: string; name: string; mimeType: string; size: number }>
  ) {
    if (!canEditSharedArea()) return;
    if (!project || !area || files.length === 0) return;

    const checkpoint = findCheckpoint(locationId, itemId, checkpointId);
    if (!checkpoint) return;
    checkpoint.files = checkpoint.files ?? [];

    for (const fileInput of files) {
      checkpoint.files.push(
        createFileAttachment(
          checkpointId,
          fileInput.data,
          fileInput.name,
          fileInput.mimeType,
          fileInput.size
        )
      );
    }
    checkpoint.updatedAt = new Date();
    syncAreaCompletion(area);
    await saveProjectArea(project, area.id);
    scheduleSync(project.id);
    setArea({ ...area });
  }

  async function handleDeleteFile(
    locationId: string,
    itemId: string,
    checkpointId: string,
    fileId: string
  ) {
    if (!canEditSharedArea()) return;
    if (!project || !area) return;

    const checkpoint = findCheckpoint(locationId, itemId, checkpointId);
    if (!checkpoint) return;

    checkpoint.deletedFileIds = [...new Set([...(checkpoint.deletedFileIds ?? []), fileId])];
    checkpoint.files = (checkpoint.files ?? []).filter((f) => f.id !== fileId);
    checkpoint.updatedAt = new Date();
    syncAreaCompletion(area);
    await saveProjectArea(project, area.id);
    scheduleSync(project.id);
    setArea({ ...area });
  }

  topMenuActionHandlerRef.current = (event: Event) => {
    const customEvent = event as CustomEvent<{ action: string }>;
    const detail = customEvent.detail;
    if (!detail) return;

    if (detail.action === 'sync-now') {
      void (async () => {
        await closeExpandedCheckpoint();
        if (pendingNotesRef.current.size > 0) {
          throw new Error('A note is still saving. Wait for it to finish before syncing.');
        }
        if (notesTimerRef.current) {
          clearTimeout(notesTimerRef.current);
          notesTimerRef.current = null;
        }
        if (notesDraftRef.current !== (area?.notes ?? '')) {
          await persistGeneralNotes(notesDraftRef.current);
        }
        window.dispatchEvent(new CustomEvent('punchlist-sync-current-project', { detail: { projectId: id } }));
      })().catch((error) => setSyncError(error instanceof Error ? error.message : 'Save this area before syncing.'));
    }
  };

  async function handleBackToProject() {
    if (!project) return;
    setSyncError(null);
    try {
      await closeExpandedCheckpoint();
      if (pendingNotesRef.current.size > 0) {
        throw new Error('A note is still saving. Wait for it to finish or retry the note save before leaving.');
      }
      if (notesTimerRef.current) {
        clearTimeout(notesTimerRef.current);
        notesTimerRef.current = null;
      }
      if (notesDraftRef.current !== (area?.notes ?? '')) {
        await persistGeneralNotes(notesDraftRef.current);
      }
      router.push(getAreaReturnPath(project.id, returnToHome));
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : 'Save this area before leaving.');
    }
  }

  async function handleReleaseAreaClaim() {
    if (!project?.sharedProjectId || !area || releasingAreaClaim) return;

    setReleasingAreaClaim(true);
    setSyncError(null);
    try {
      await closeExpandedCheckpoint();
      if (pendingNotesRef.current.size > 0) {
        throw new Error('A note is still saving. Wait for it to finish before releasing this area.');
      }
      if (notesTimerRef.current) {
        clearTimeout(notesTimerRef.current);
        notesTimerRef.current = null;
        await persistGeneralNotes(notesDraftRef.current);
      }
      await releaseSharedArea({ localProjectId: project.id, sharedProjectId: project.sharedProjectId, areaId: area.id });
      setHasAreaClaim(false);
      setAreaClaimError(null);
      router.push(getAreaReturnPath(project.id, returnToHome));
    } catch (error) {
      console.error('Failed to release shared area claim:', error);
      setSyncError(getCollaborationErrorMessage(error, 'Failed to release this shared area lock.'));
    } finally {
      setReleasingAreaClaim(false);
    }
  }

  async function handleDeleteArea() {
    if (!project || !area || !canEditSharedArea() || deletingAreaRef.current) return;
    deletingAreaRef.current = true;
    try {
      await closeExpandedCheckpoint();
      if (pendingNotesRef.current.size > 0) {
        throw new Error('A note is still saving. Retry the note save before deleting this area.');
      }
      if (notesTimerRef.current) {
        clearTimeout(notesTimerRef.current);
        notesTimerRef.current = null;
        await persistGeneralNotes(notesDraftRef.current);
      }

      const deletedAt = new Date();
      const nextProject = {
        ...project,
        areas: project.areas.map((entry) => entry.id === area.id
          ? { ...entry, deletedAt, updatedAt: deletedAt }
          : entry),
      };
      await saveProjectAreaMetadataOnly(nextProject, area.id);
      cacheProjectPreview(nextProject);
      scheduleSync(project.id);
      setConfirmDialog(null);
      clearAreaReturnTarget(project.id, area.id);
      if (project.sharedProjectId && hasAreaClaim) {
        void flushPendingSharedAreaSyncs(project.id)
          .then(async () => {
            const remaining = await getPendingSharedAreaSyncsForProject(project.id);
            if (remaining.some((record) => record.areaId === area.id)) return;
            await releaseSharedProjectArea(project.sharedProjectId!, area.id, project.id);
          })
          .catch((error) => console.info('Area deletion or lock release is pending. Sync this project to retry:', error));
      }
      router.replace(getAreaReturnPath(project.id, returnToHome));
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : 'Could not delete this area. Please try again.');
    } finally {
      deletingAreaRef.current = false;
    }
  }

  function handleGeneralNotesChange(value: string) {
    if (!canEditSharedArea()) return;
    notesDraftRef.current = value;
    if (notesTimerRef.current) {
      clearTimeout(notesTimerRef.current);
    }
    void persistGeneralNotes(value).catch(() => { /* The retained draft and error remain visible. */ });
  }

  function scrollTargetToListAnchor(getTarget: () => HTMLElement | null | undefined) {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const scroller = listRef.current;
        const target = getTarget();
        if (!scroller || !target) return;

        const scrollerRect = scroller.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const scrollerPaddingTop = Number.parseFloat(window.getComputedStyle(scroller).paddingTop) || 0;
        const targetTop = scrollerRect.top + scrollerPaddingTop;

        scroller.scrollTo({
          top: scroller.scrollTop + targetRect.top - targetTop,
          behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
        });
      });
    });
  }

  function scrollLocationToListAnchor(locationId: string) {
    scrollTargetToListAnchor(() => locationRefs.current.get(locationId));
  }

  function scrollItemToListAnchor(itemId: string) {
    scrollTargetToListAnchor(() => itemRefs.current.get(itemId));
  }

  function scheduleSync(projectId?: string, options?: ScheduleSyncOptions) {
    queuePendingSync(projectId, options);
    setSyncStatus('pending');
    // The storage transaction already includes the durable team queue entry.
    resumePendingSharedAreaSyncs();
  }

  async function closeExpandedCheckpoint() {
    if (!expandedCheckpoint) return;
    await persistCheckpointComment(
      expandedCheckpoint.locationId,
      expandedCheckpoint.itemId,
      expandedCheckpoint.checkpointId,
      commentDraftRef.current
    );
    setExpandedCheckpoint(null);
    replaceCheckpointCommentDraft('');
  }

  async function toggleLocation(locationId: string) {
    if (expandedLocations.has(locationId)) {
      await closeExpandedCheckpoint();
      if (bulkExpansionMode === 'expanded') {
        const targetLocation = [
          ...sortedStandardLocations,
          ...(filteredCustomItemsLocation ? [filteredCustomItemsLocation] : []),
        ].find((entry) => entry.id === locationId);
        const targetItemIds = new Set((targetLocation ? getBulkExpandableItems(targetLocation) : []).map((item) => item.id));
        setExpandedLocations((current) => {
          const next = new Set(current);
          next.delete(locationId);
          return next;
        });
        setExpandedItems((current) => {
          const next = new Set(current);
          targetItemIds.forEach((itemId) => next.delete(itemId));
          return next;
        });
      } else {
        setExpandedLocations(new Set());
        setExpandedItems(new Set());
      }
    } else {
      await closeExpandedCheckpoint();
      if (bulkExpansionMode === 'expanded') {
        const targetLocation = [
          ...sortedStandardLocations,
          ...(filteredCustomItemsLocation ? [filteredCustomItemsLocation] : []),
        ].find((entry) => entry.id === locationId);
        setExpandedLocations((current) => new Set([...current, locationId]));
        setExpandedItems((current) => new Set([
          ...current,
          ...(targetLocation ? getBulkExpandableItems(targetLocation).map((item) => item.id) : []),
        ]));
      } else {
        setExpandedLocations(new Set([locationId]));
        setExpandedItems(new Set());
        setGeneralNotesExpanded(false);
      }
      scrollLocationToListAnchor(locationId);
    }
  }

  async function toggleGeneralNotes() {
    if (generalNotesExpanded) {
      setGeneralNotesExpanded(false);
      return;
    }

    await closeExpandedCheckpoint();
    if (bulkExpansionMode !== 'expanded') {
      setExpandedLocations(new Set());
      setExpandedItems(new Set());
    }
    setGeneralNotesExpanded(true);
  }

  async function toggleItem(itemId: string) {
    setShowCustomCheckpointComposer(false);
    setCustomCheckpointName('');
    setCustomCheckpointTarget(null);
    setEditingCustomCheckpoint(null);

    if (expandedItems.has(itemId)) {
      await closeExpandedCheckpoint();
      if (bulkExpansionMode === 'expanded') {
        setExpandedItems((current) => {
          const next = new Set(current);
          next.delete(itemId);
          return next;
        });
      } else {
        setExpandedItems(new Set());
      }
    } else {
      await closeExpandedCheckpoint();
      if (bulkExpansionMode === 'expanded') {
        setExpandedItems((current) => new Set([...current, itemId]));
      } else {
        setExpandedItems(new Set([itemId]));
      }
      scrollItemToListAnchor(itemId);
    }
  }

  async function handleToggleBulkExpansion() {
    setShowCustomCheckpointComposer(false);
    setCustomCheckpointName('');
    setCustomCheckpointTarget(null);
    setEditingCustomCheckpoint(null);
    await closeExpandedCheckpoint();

    if (bulkExpansionMode === 'expanded') {
      setExpandedLocations(new Set());
      setExpandedItems(new Set());
      setCollapsedCheckpointIds(new Set());
      setGeneralNotesExpanded(false);
      setBulkExpansionMode('collapsed');
      return;
    }

    const visibleExpandableLocations = [
      ...sortedStandardLocations,
      ...(filteredCustomItemsLocation ? [filteredCustomItemsLocation] : []),
    ];
    setExpandedLocations(new Set(sortedStandardLocations.map((location) => location.id)));
    setExpandedItems(
      new Set(
        visibleExpandableLocations.flatMap((location) =>
          getBulkExpandableItems(location).map((item) => item.id)
        )
      )
    );
    setGeneralNotesExpanded(true);
    setCollapsedCheckpointIds(new Set());
    setBulkExpansionMode('expanded');
  }

  async function openElevationSelection({
    locationId,
    itemId,
    checkpointId,
    xPercent,
    yPercent,
    customItemName,
    customCheckpointName,
  }: FacadeElevationSelection) {
    if (!canEditSharedArea()) return;
    if (!project || !area?.elevationDrawingId) return;

    setShowCustomCheckpointComposer(false);
    setCustomCheckpointName('');
    setCustomCheckpointTarget(null);
    setEditingCustomCheckpoint(null);
    await closeExpandedCheckpoint();

    const targetArea = project.areas.find((entry) => entry.id === area.id);
    const targetLocation = targetArea?.locations.find((location) => location.id === locationId);
    if (!targetArea || !targetLocation) return;

    let targetItem = targetLocation.items.find((item) => item.id === itemId);
    let sourceCheckpoint = targetItem?.checkpoints.find((entry) => entry.id === checkpointId);
    let issueName = sourceCheckpoint?.name;
    let sourceCheckpointId = sourceCheckpoint?.sourceCheckpointId ?? sourceCheckpoint?.id;
    const trimmedCustomItemName = customItemName?.trim();
    const trimmedCustomCheckpointName = customCheckpointName?.trim();

    if (trimmedCustomItemName && trimmedCustomCheckpointName) {
      const customTargetItem =
        targetLocation.items.find(
          (item) => item.isCustom && item.name.trim().toLowerCase() === trimmedCustomItemName.toLowerCase()
        ) ??
        createItem(targetLocation.id, trimmedCustomItemName, targetLocation.items.length, {
          isCustom: true,
        });

      if (!targetLocation.items.some((item) => item.id === customTargetItem.id)) {
        targetLocation.items.push(customTargetItem);
      }
      targetLocation.items.forEach((entry, index) => {
        entry.sortOrder = index;
      });
      targetItem = customTargetItem;
      sourceCheckpoint = undefined;
      issueName = trimmedCustomCheckpointName;
      sourceCheckpointId = undefined;
    }

    if (!targetItem || !issueName) return;

    const checkpoint = createCheckpoint(targetItem.id, issueName, targetItem.checkpoints.length, {
      isCustom: Boolean(trimmedCustomItemName && trimmedCustomCheckpointName),
      isElevationIssue: true,
      sourceCheckpointId,
    });
    checkpoint.elevationMarker = {
      drawingId: area.elevationDrawingId,
      xPercent,
      yPercent,
    };
    checkpoint.issueState = 'open';
    checkpoint.status = 'needsReview';
    checkpoint.fixStatus = 'pending';
    checkpoint.updatedAt = new Date();
    targetItem.checkpoints.push(checkpoint);
    targetItem.checkpoints.forEach((entry, index) => {
      entry.sortOrder = index;
    });
    syncAreaCompletion(targetArea);
    await saveProjectAreaMetadataOnly(project, targetArea.id);
    scheduleSync(project.id);
    setProject({ ...project, areas: [...project.areas] });
    setArea({ ...targetArea });

    setExpandedLocations(new Set([locationId]));
    setExpandedItems(new Set([targetItem.id]));
    setExpandedCheckpoint({ locationId, itemId: targetItem.id, checkpointId: checkpoint.id });
    replaceCheckpointCommentDraft(checkpoint.comments);

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        itemRefs.current.get(targetItem.id)?.scrollIntoView({
          block: 'start',
          behavior: 'smooth',
        });
      });
    });
  }

  async function toggleCheckpoint(
    locationId: string,
    itemId: string,
    checkpointId: string,
    comments: string
  ) {
    if (bulkExpansionMode === 'expanded') {
      setCollapsedCheckpointIds((current) => {
        const next = new Set(current);
        if (next.has(checkpointId)) next.delete(checkpointId);
        else next.add(checkpointId);
        return next;
      });
      return;
    }
    const isSameCheckpoint =
      expandedCheckpoint?.locationId === locationId &&
      expandedCheckpoint?.itemId === itemId &&
      expandedCheckpoint?.checkpointId === checkpointId;

    await closeExpandedCheckpoint();

    if (isSameCheckpoint) {
      return;
    }

    setExpandedCheckpoint({ locationId, itemId, checkpointId });
    replaceCheckpointCommentDraft(comments);
  }

  const activeLocation = area?.locations.find((location) => location.id === expandedCheckpoint?.locationId)
    ?? area?.locations.find((location) => location.id === [...expandedLocations].at(-1));
  const activeItem = activeLocation?.items.find((item) => item.id === expandedCheckpoint?.itemId)
    ?? activeLocation?.items.find((item) => item.id === [...expandedItems].at(-1));

  async function advanceInspection(step: 'item' | 'room') {
    if (!area) return;
    try { await closeExpandedCheckpoint(); } catch { return; }
    const current: InspectionPosition | null = activeLocation ? { areaId: area.id, locationId: activeLocation.id, itemId: activeItem?.id } : null;
    const next = nextInspectionPosition(area, current, step);
    if (!next) { setInspectionNotice('You have reached the end of this area. Review any unfinished rooms before leaving.'); return; }
    setInspectionNotice(null);
    setInspectionShowOnlyIssues(false);
    setShowToInspect(false);
    setExpandedLocations(new Set([next.locationId]));
    setExpandedItems(new Set(next.itemId ? [next.itemId] : []));
    setGeneralNotesExpanded(false);
    if (next.itemId) scrollItemToListAnchor(next.itemId); else scrollLocationToListAnchor(next.locationId);
  }

  async function reviewLocation(locationId: string) {
    if (!project || !area || !canEditSharedArea()) return;
    try {
      await closeExpandedCheckpoint();
      const nextArea = { ...area, locations: area.locations.map((location) => location.id === locationId ? { ...location, reviewedAt: location.reviewedAt ? undefined : new Date().toISOString() } : location) };
      syncAreaCompletion(nextArea);
      const nextProject = { ...project, areas: project.areas.map((entry) => entry.id === area.id ? nextArea : entry) };
      await saveProjectAreaMetadataOnly(nextProject, area.id);
      setProject(nextProject);
      setArea(nextArea);
      scheduleSync(project.id);
    } catch { setSyncError('Could not save room review. Please try again.'); }
  }

  if (loading) {
    return (
      <div className="flex min-h-[100dvh] items-center justify-center bg-[var(--background)]">
        <div className="h-9 w-9 animate-spin rounded-full border-2 border-black/10 border-t-[var(--accent)] dark:border-t-[var(--accent)]" />
      </div>
    );
  }

  if (areaLoadError || !project || !area) {
    return <AppErrorFallback
      title="Could not open this area"
      message={areaLoadError instanceof AreaUnavailableError ? areaLoadError.message
        : areaLoadError?.message.includes('opening saved photos and files')
          ? 'A saved photo or file could not be opened. Your saved inspection and pending changes have been kept. Try again while online. Keep this browser’s saved data intact.'
        : 'This area could not finish opening on this device. Try again. If it keeps happening, copy the error details.'}
      error={areaLoadError ?? undefined}
      onRetry={() => { setLoading(true); void loadDataRef.current(); }}
    />;
  }

  const areaTitle = getAreaTitle(area);
  const elevationDrawing = area.elevationDrawingId
    ? project.facadeElevationDrawings?.find((drawing) => drawing.id === area.elevationDrawingId) ?? null
    : null;

  const visibleAreaClaimProblem = AREA_LOCKING_ENABLED && project.sharedProjectId ? areaClaimProblem : null;
  const areaEditingLocked = unreadableAttachments.length > 0 || Boolean(project.sharedProjectId && shouldBlockSharedAreaEdits(
    hasAreaClaim,
    visibleAreaClaimProblem?.kind ?? null
  ));
  const supportsInlineLocationCustomItems = true;
  const supportsCustomSubareas = isApartmentArea(area) && !deleteMode && !areaEditingLocked;
  const supportsGlobalCustomItems = !supportsInlineLocationCustomItems && !deleteMode && !areaEditingLocked;
  const flattenSingleStairsLocation =
    !deleteMode && !isApartmentArea(area) && sortedStandardLocations.length === 1;
  const canReleaseAreaClaim = Boolean(
    AREA_LOCKING_ENABLED && project.sharedProjectId &&
    hasAreaClaim &&
    !unreadableAttachments.length &&
    !claimingArea &&
    !areaClaimError &&
    !areaClaimProblem
  );
  const sharedAreaClaimLabel = visibleAreaClaimProblem
    ? visibleAreaClaimProblem.kind === 'blocked'
      ? 'In use by someone else'
      : 'Working on this device; team lock unavailable'
    : areaClaimError
    ? 'Could not lock this area for you'
    : releasingAreaClaim
      ? 'Releasing your lock…'
      : claimingArea
        ? 'Locking this area for you…'
      : '';

  return (
    <div className="app-page flex h-full flex-col overflow-hidden" data-layout="list">
      <header className="header-stable shrink-0 border-b z-20">
        <div className="page-header-surface mx-auto flex min-h-[4.9rem] w-full max-w-6xl items-center px-4 py-3 sm:px-5">
          <div className="flex w-full items-center gap-3">
            <button
              type="button"
              onClick={() => void handleBackToProject()}
              aria-label="Back to project"
              className="flex h-10 w-10 items-center justify-center soft-control rounded-[1rem] text-gray-600 transition hover:bg-white dark:text-gray-300 dark:hover:bg-white/[0.08]"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div className="min-w-0 flex flex-1 flex-col">
              <h1 className="truncate text-[1.12rem] font-semibold tracking-[-0.02em] text-gray-900 dark:text-white">
                {areaTitle}
              </h1>
              {project.sharedProjectId && sharedAreaClaimLabel && (
                <div className="mt-1 flex items-center gap-2 text-xs font-medium text-gray-500 dark:text-gray-400">
                  <span className="truncate">{sharedAreaClaimLabel}</span>
                  {visibleAreaClaimProblem && (
                    <button type="button" onClick={retrySharedAreaClaim} className="shrink-0 underline underline-offset-2">
                      Try again
                    </button>
                  )}
                </div>
              )}
            </div>

            {canReleaseAreaClaim && (
              <button
                type="button"
                onClick={() => void handleReleaseAreaClaim()}
                disabled={releasingAreaClaim}
                className="h-10 shrink-0 rounded-xl bg-emerald-700 px-3 text-xs font-semibold text-white disabled:opacity-60"
              >
                {releasingAreaClaim ? 'Finishing…' : 'Release'}
              </button>
            )}

            <div ref={headerMenuRef} className="relative">
              <button
                onClick={() => setShowHeaderMenu((current) => !current)}
                className="flex h-10 w-10 items-center justify-center soft-control rounded-[1rem] text-gray-500 transition hover:bg-white hover:text-gray-700 dark:text-gray-400 dark:hover:bg-white/[0.08] dark:hover:text-gray-200"
                aria-label="Area actions"
              >
                <MoreVertical className="w-4 h-4" />
              </button>
              {showHeaderMenu && (
                <div className="menu-surface absolute right-0 top-[calc(100%+0.6rem)] z-40 w-[14rem] rounded-[1.5rem] p-2">
                  <div className="space-y-1">
                    <button
                      onClick={() => {
                        setShowHeaderMenu(false);
                        if (areaEditingLocked) return;
                        setAreaForm(getAreaFormValue(area));
                        setShowEditArea(true);
                      }}
                      disabled={areaEditingLocked}
                      className="flex w-full items-center gap-3 rounded-[1rem] px-3 py-2.5 text-left text-[0.98rem] text-gray-700 transition hover:bg-black/[0.04] disabled:opacity-50 dark:text-gray-200 dark:hover:bg-white/[0.06]"
                    >
                      <MoreVertical className="h-4 w-4" />
                      Edit area
                    </button>
                    <button
                      onClick={() => {
                        setShowHeaderMenu(false);
                        void handleToggleBulkExpansion();
                      }}
                      className="flex w-full items-center gap-3 rounded-[1rem] px-3 py-2.5 text-left text-[0.98rem] text-gray-700 transition hover:bg-black/[0.04] dark:text-gray-200 dark:hover:bg-white/[0.06]"
                    >
                      {bulkExpansionMode === 'expanded' ? (
                        <ChevronsUp className="h-4 w-4" />
                      ) : (
                        <ChevronsDown className="h-4 w-4" />
                      )}
                      {bulkExpansionMode === 'expanded' ? 'Collapse all' : 'Expand all'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowHeaderMenu(false);
                        if (areaEditingLocked) return;
                        const unit = isApartmentArea(area);
                        setConfirmDialog({
                          title: unit ? 'Delete unit?' : 'Delete area?',
                          message: `Move “${areaTitle}” to Trash? You can restore it from the project's Trash.`,
                          confirmLabel: unit ? 'Delete unit' : 'Delete area',
                          danger: true,
                          onConfirm: handleDeleteArea,
                        });
                      }}
                      disabled={areaEditingLocked}
                      className="flex w-full items-center gap-3 rounded-[1rem] px-3 py-2.5 text-left text-[0.98rem] text-red-600 transition hover:bg-red-500/[0.08] disabled:opacity-50 dark:text-red-400"
                    >
                      <Trash2 className="h-4 w-4" />
                      {isApartmentArea(area) ? 'Delete unit' : 'Delete area'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
        {deleteMode && (
          <div className="header-row mx-auto w-full max-w-6xl sm:px-5">
            <div className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300 min-w-0">
              <button
                onClick={cancelSelectionMode}
                className="flex h-10 items-center justify-center rounded-full px-4 text-sm font-medium text-gray-600 transition hover:bg-black/[0.04] dark:text-gray-300 dark:hover:bg-white/[0.06]"
              >
                Cancel
              </button>
              <button
                onClick={() => void handleDeleteSelectedLocations()}
                disabled={selectedLocationIds.size === 0 || areaEditingLocked}
                className="accent-text accent-tint hover:accent-tint-strong flex h-10 w-10 items-center justify-center rounded-full transition disabled:opacity-40"
                aria-label="Delete selected sub-areas"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-2">
          <div className="flex gap-1" role="group" aria-label="Inspection view">
            {(['All', 'To inspect', 'Issues'] as const).map((label) => {
              const selected = label === 'Issues' ? inspectionShowOnlyIssues : label === 'To inspect' ? showToInspect : !showToInspect && !inspectionShowOnlyIssues;
              return <button key={label} type="button" aria-pressed={selected} className={`h-9 rounded-lg px-2.5 text-xs font-medium ${selected ? 'accent-bg text-white' : 'soft-control'}`} onClick={() => { setShowToInspect(label === 'To inspect'); setInspectionShowOnlyIssues(label === 'Issues'); }}>{label}</button>;
            })}
          </div>
          <span className="text-xs text-gray-500 dark:text-gray-400">{area.locations.filter((location) => location.reviewedAt).length} / {area.locations.length} rooms reviewed</span>
          <p className="h-5 w-full truncate text-sm font-medium leading-5">
            {activeLocation?.name}{activeLocation && activeItem ? ` › ${activeItem.name}` : ''}
          </p>
        </div>
      </header>

      {unreadableAttachments.length > 0 && (
        <AttachmentRecoveryNotice key={project.id} projectId={project.id} attachments={unreadableAttachments} error={mediaRecoveryError} retrying={retryingMedia} onRetry={() => { setRetryingMedia(true); void loadDataRef.current(); }} />
      )}

      {areaClaimError && !visibleAreaClaimProblem && (
        <div className="shrink-0 border-b border-transparent bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-100">
          {areaClaimError}
        </div>
      )}

      {visibleAreaClaimProblem && showAreaClaimNotice && (
        <div
          className="shrink-0 border-b border-transparent bg-amber-50 px-4 py-2 text-sm text-amber-950 dark:bg-amber-400/10 dark:text-amber-100"
          aria-live="assertive"
        >
          <div className="mx-auto flex w-full max-w-6xl flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p className="min-w-0 flex-1 font-medium">{visibleAreaClaimProblem.message}</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={retrySharedAreaClaim}
                className="inline-flex h-9 items-center justify-center rounded-full bg-amber-700 px-3 text-xs font-semibold text-white transition hover:bg-amber-800 dark:bg-amber-200 dark:text-amber-950 dark:hover:bg-amber-100"
              >
                Try again
              </button>
            </div>
          </div>
        </div>
      )}

      {promptDialog && (
        <AppPromptDialog
          title={promptDialog.title}
          label={promptDialog.label}
          initialValue={promptDialog.initialValue}
          confirmLabel={promptDialog.confirmLabel}
          onCancel={() => setPromptDialog(null)}
          onConfirm={(value) => void promptDialog.onConfirm(value)}
        />
      )}

      {(noteSaveError || localSaveStatus === 'error') && (
        <div className="shrink-0 px-4 py-2 text-xs" role="alert">
          {noteSaveError ? (
            <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 text-red-700 dark:text-red-300">
              <span>{noteSaveError}</span>
              <button type="button" className="min-h-11 rounded-xl px-4 font-semibold" onClick={() => {
                for (const note of pendingNotesRef.current.values()) {
                  void persistCheckpointComment(note.locationId, note.itemId, note.checkpointId, note.value).catch(() => {});
                }
              }}>Retry save</button>
            </div>
          ) : (
            <p className="mx-auto max-w-6xl text-red-700 dark:text-red-300">Save needs attention: {localSaveError ?? 'retry the last action'}</p>
          )}
        </div>
      )}

      {syncError && (
        <div className="shrink-0 border-b border-transparent bg-white/70 px-4 py-2 text-sm text-gray-700 dark:bg-white/[0.03] dark:text-gray-200">
          {syncError}
        </div>
      )}

      {inspectionNotice && (
        <div className="shrink-0 border-b border-transparent bg-emerald-50 px-4 py-2 text-sm font-medium text-emerald-900 dark:bg-emerald-400/10 dark:text-emerald-100" aria-live="polite">
          {inspectionNotice}
        </div>
      )}

      {/* Inspection Items */}
      <main
        ref={listRef}
        className="flex-1 min-h-0 overflow-y-scroll overscroll-y-contain touch-pan-y px-4 py-4 sm:px-5"
      >
        <CaptureRecovery projectId={project.id} area={area} canEdit={!areaEditingLocked} beforeRestore={closeExpandedCheckpoint} onRestored={async () => {
          const restored = await getProjectForArea(project.id, area.id);
          if (restored) { setProject(restored); setArea(restored.areas.find((entry) => entry.id === area.id) ?? null); scheduleSync(project.id); }
        }} />
        {areaEditingLocked ? <ReadOnlyArea area={area} unreadableAttachments={unreadableAttachments} /> : <div className="list-stack mx-auto min-h-[calc(100%+1px)] w-full max-w-6xl">
          {!deleteMode && area.areaTypeKey === 'facade' && elevationDrawing && (
            <FacadeElevationViewer
              drawing={elevationDrawing}
              locations={area.locations}
              markers={buildElevationMarkerReferences(area, {
                drawingId: elevationDrawing.id,
                issuesOnly: true,
              })}
              onOpenSelection={openElevationSelection}
            />
          )}
          {!deleteMode &&
            area.areaTypeKey === 'facade' &&
            elevationDrawing &&
            inspectionShowOnlyIssues &&
            !hasFacadeListContent && (
              <div className="empty-state-card rounded-[1.4rem] px-4 py-4 text-sm font-medium text-gray-500 dark:text-gray-300">
                No marked facade issues yet.
              </div>
            )}
          {supportsGlobalCustomItems && !editingCustomItem && (
            <CustomItemComposer
              open={showCustomItemComposer}
              value={customItemName}
              submitLabel={editingCustomItem ? 'Save' : 'Add'}
              onOpen={() => setShowCustomItemComposer(true)}
              onClose={() => {
                setShowCustomItemComposer(false);
                setCustomItemName('');
                setEditingCustomItem(null);
                setCustomItemTargetLocationId(null);
              }}
              onChange={setCustomItemName}
              onSubmit={() => void handleSubmitCustomItem()}
            />
          )}
          {sortedStandardLocations.map((location, index) => {
            const prevLabel = index > 0 ? sortedStandardLocations[index - 1].sectionLabel : undefined;
            const showSectionHeader = location.sectionLabel && location.sectionLabel !== prevLabel;
            const standardItems = location.items.filter((item) => !item.isCustom);
            const primaryStandardItem =
              standardItems.length === 1 &&
              standardItems[0].name.trim().toLowerCase() === location.name.trim().toLowerCase()
                ? standardItems[0]
                : null;
            return (
            <div
              key={location.id}
              ref={(node) => {
                locationRefs.current.set(location.id, node);
              }}
            >
              {showSectionHeader && (
                <div className="px-1 pb-1 pt-3 text-xs font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">
                  {location.sectionLabel}
                </div>
              )}
              <InspectionLocationCard
                onCreatePhotoCheckpoint={handleCreatePhotoCheckpoint}
                onDropPhotos={handleAddPhotos}
                onUndoDroppedPhotos={handleUndoDroppedPhotos}
                areaLabel={areaTitle}
                onReviewLocation={reviewLocation}
                location={location}
                locationMetric={areaDerived?.locationMetrics.get(location.id)}
                itemMetrics={areaDerived?.itemMetrics ?? new Map()}
                elevationMarkerRefsByCheckpoint={elevationMarkerRefsByCheckpoint}
                showFacadeRelevantItemsOnly={area.areaTypeKey === 'facade' && inspectionShowOnlyIssues}
                deleteMode={deleteMode}
                isSelected={selectedLocationIds.has(location.id)}
                onToggleSelection={toggleLocationSelection}
                showOnlyIssues={inspectionShowOnlyIssues}
                expandedItems={expandedItems}
                isExpanded={!deleteMode && (flattenSingleStairsLocation || expandedLocations.has(location.id))}
                alwaysExpanded={!deleteMode && flattenSingleStairsLocation}
                hideHeader={!deleteMode && flattenSingleStairsLocation}
                onToggleLocation={toggleLocation}
                onToggleItem={toggleItem}
                onEditCustomLocation={handleEditCustomLocation}
                onDeleteCustomLocation={handleDeleteCustomLocation}
                onToggleCheckpoint={({ locationId, itemId, checkpointId, comments }) =>
                  void toggleCheckpoint(locationId, itemId, checkpointId, comments)
                }
                onCommentBlur={(locationId, itemId, checkpointId, value) =>
                  persistCheckpointComment(locationId, itemId, checkpointId, value)
                }
                onUpdateCheckpointStatus={(locationId, itemId, checkpointId, nextState) =>
                  updateCheckpointReviewState(locationId, itemId, checkpointId, nextState)
                }
                expandedCheckpointId={expandedCheckpoint?.checkpointId ?? null}
                expandAllCheckpoints={bulkExpansionMode === 'expanded'}
                collapsedCheckpointIds={collapsedCheckpointIds}
                commentText={commentText}
                getRecentComments={(checkpoint) =>
                  getCheckpointRecentComments(commentHistory, project.id, checkpoint.id)
                }
                onCommentChange={handleCheckpointCommentChange}
                onAddPhoto={handleAddPhoto}
                onAddPhotos={handleAddPhotos}
                onAddFiles={handleAddFiles}
                onDeletePhoto={handleDeletePhoto}
                onDeleteFile={handleDeleteFile}
                registerItemRef={(itemId, node) => {
                  itemRefs.current.set(itemId, node);
                }}
                editingCustomItemId={editingCustomItem?.locationId === location.id ? editingCustomItem.itemId : null}
                editingCustomItemName={customItemName}
                onEditingCustomItemChange={setCustomItemName}
                onSaveCustomItemEdit={() => void handleSubmitCustomItem()}
                onCancelCustomItemEdit={handleCancelCustomItemEdit}
                onEditCustomItem={handleEditCustomItem}
                onDeleteCustomItem={handleDeleteCustomItem}
                editingCustomCheckpointId={editingCustomCheckpoint?.itemId && editingCustomCheckpoint.locationId === location.id ? editingCustomCheckpoint.checkpointId : null}
                editingCustomCheckpointName={customCheckpointName}
                onEditingCustomCheckpointChange={setCustomCheckpointName}
                onSaveCustomCheckpointEdit={() => void handleSubmitCustomCheckpoint()}
                onCancelCustomCheckpointEdit={handleCancelCustomCheckpointEdit}
                onEditCustomCheckpoint={handleEditCustomCheckpoint}
                onDeleteCustomCheckpoint={handleDeleteCustomCheckpoint}
                renderCheckpointAddControl={
                  supportsInlineLocationCustomItems
                    ? (locationId, itemId) => (
                        <CustomItemComposer
                          open={
                            showCustomCheckpointComposer &&
                            customCheckpointTarget?.locationId === locationId &&
                            customCheckpointTarget?.itemId === itemId
                          }
                          value={customCheckpointName}
                          options={!editingCustomCheckpoint && isApartmentArea(area) ? <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={checkpointAllUnits} onChange={(event) => setCheckpointAllUnits(event.target.checked)} />Add to matching room and item in all existing and future units</label> : undefined}
                          triggerLabel="Add checkpoint"
                          valuePlaceholder="Sub-item name"
                          submitLabel={editingCustomCheckpoint ? 'Save' : 'Add'}
                          onOpen={() => {
                            setCustomCheckpointTarget({ locationId, itemId });
                            setCustomCheckpointName('');
                            setCheckpointAllUnits(false);
                            setEditingCustomCheckpoint(null);
                            setShowCustomCheckpointComposer(true);
                          }}
                          onClose={() => {
                            setShowCustomCheckpointComposer(false);
                            setCustomCheckpointName('');
                            setCustomCheckpointTarget(null);
                            setEditingCustomCheckpoint(null);
                          }}
                          onChange={setCustomCheckpointName}
                          onSubmit={() => void handleSubmitCustomCheckpoint()}
                        />
                      )
                    : undefined
                }
                addItemControl={
                  supportsInlineLocationCustomItems && !editingCustomItem ? (
                    <CustomItemComposer
                      open={
                        primaryStandardItem
                          ? showCustomCheckpointComposer &&
                            customCheckpointTarget?.locationId === location.id &&
                            customCheckpointTarget?.itemId === primaryStandardItem.id
                          : showCustomItemComposer && customItemTargetLocationId === location.id
                      }
                      value={primaryStandardItem ? customCheckpointName : customItemName}
                      valuePlaceholder={primaryStandardItem ? 'Item name' : undefined}
                      submitLabel={primaryStandardItem ? (editingCustomCheckpoint ? 'Save' : 'Add') : editingCustomItem ? 'Save' : 'Add'}
                      onOpen={() => {
                        if (primaryStandardItem) {
                          setCustomCheckpointTarget({ locationId: location.id, itemId: primaryStandardItem.id });
                          setCustomCheckpointName('');
                          setEditingCustomCheckpoint(null);
                          setShowCustomCheckpointComposer(true);
                        } else {
                          setCustomItemTargetLocationId(location.id);
                          setEditingCustomItem(null);
                          setCustomItemName('');
                          setShowCustomItemComposer(true);
                        }
                      }}
                      onClose={() => {
                        if (primaryStandardItem) {
                          setShowCustomCheckpointComposer(false);
                          setCustomCheckpointName('');
                          setCustomCheckpointTarget(null);
                          setEditingCustomCheckpoint(null);
                        } else {
                          setShowCustomItemComposer(false);
                          setCustomItemTargetLocationId(null);
                          setCustomItemName('');
                          setEditingCustomItem(null);
                        }
                      }}
                      onChange={primaryStandardItem ? setCustomCheckpointName : setCustomItemName}
                      onSubmit={() => void (primaryStandardItem ? handleSubmitCustomCheckpoint() : handleSubmitCustomItem())}
                    />
                  ) : null
                }
              />
            </div>
            );
          })}
          {supportsCustomSubareas ? (
            <CustomItemComposer
              open={showCustomSubareaComposer}
              value={customSubareaName}
              triggerLabel="Add room"
              valuePlaceholder="Subarea name"
              submitLabel="Add"
              onOpen={() => setShowCustomSubareaComposer(true)}
              onClose={() => {
                setShowCustomSubareaComposer(false);
                setCustomSubareaName('');
              }}
              onChange={setCustomSubareaName}
              onSubmit={() => void handleSubmitCustomSubarea()}
            />
          ) : null}
          {!deleteMode && filteredCustomItemsLocation && (
            <InspectionLocationCard
                onCreatePhotoCheckpoint={handleCreatePhotoCheckpoint}
                onDropPhotos={handleAddPhotos}
                onUndoDroppedPhotos={handleUndoDroppedPhotos}
              key={filteredCustomItemsLocation.id}
              location={filteredCustomItemsLocation}
              locationMetric={areaDerived?.locationMetrics.get(filteredCustomItemsLocation.id)}
              itemMetrics={areaDerived?.itemMetrics ?? new Map()}
              elevationMarkerRefsByCheckpoint={elevationMarkerRefsByCheckpoint}
              showFacadeRelevantItemsOnly={area.areaTypeKey === 'facade' && inspectionShowOnlyIssues}
              showOnlyIssues={inspectionShowOnlyIssues}
              expandedItems={expandedItems}
              isExpanded
              alwaysExpanded
              hideHeader
              onToggleLocation={toggleLocation}
              onToggleItem={toggleItem}
              onToggleCheckpoint={({ locationId, itemId, checkpointId, comments }) =>
                void toggleCheckpoint(locationId, itemId, checkpointId, comments)
              }
              onCommentBlur={(locationId, itemId, checkpointId, value) =>
                persistCheckpointComment(locationId, itemId, checkpointId, value)
              }
              onUpdateCheckpointStatus={(locationId, itemId, checkpointId, nextState) =>
                updateCheckpointReviewState(locationId, itemId, checkpointId, nextState)
              }
              expandedCheckpointId={expandedCheckpoint?.checkpointId ?? null}
              expandAllCheckpoints={bulkExpansionMode === 'expanded'}
              collapsedCheckpointIds={collapsedCheckpointIds}
              commentText={commentText}
              getRecentComments={(checkpoint) =>
                getCheckpointRecentComments(commentHistory, project.id, checkpoint.id)
              }
              onCommentChange={handleCheckpointCommentChange}
              onAddPhoto={handleAddPhoto}
              onAddPhotos={handleAddPhotos}
              onAddFiles={handleAddFiles}
              onDeletePhoto={handleDeletePhoto}
              onDeleteFile={handleDeleteFile}
              registerItemRef={(itemId, node) => {
                itemRefs.current.set(itemId, node);
              }}
              editingCustomItemId={editingCustomItem?.locationId === filteredCustomItemsLocation.id ? editingCustomItem.itemId : null}
              editingCustomItemName={customItemName}
              onEditingCustomItemChange={setCustomItemName}
              onSaveCustomItemEdit={() => void handleSubmitCustomItem()}
              onCancelCustomItemEdit={handleCancelCustomItemEdit}
              onEditCustomItem={handleEditCustomItem}
              onDeleteCustomItem={handleDeleteCustomItem}
              editingCustomCheckpointId={
                editingCustomCheckpoint?.locationId === filteredCustomItemsLocation.id
                  ? editingCustomCheckpoint.checkpointId
                  : null
              }
              editingCustomCheckpointName={customCheckpointName}
              onEditingCustomCheckpointChange={setCustomCheckpointName}
              onSaveCustomCheckpointEdit={() => void handleSubmitCustomCheckpoint()}
              onCancelCustomCheckpointEdit={handleCancelCustomCheckpointEdit}
              onEditCustomCheckpoint={handleEditCustomCheckpoint}
              onDeleteCustomCheckpoint={handleDeleteCustomCheckpoint}
            />
          )}
          {!deleteMode && (
            <AreaNotesCard
              key={area.id}
              value={generalNotes}
              isExpanded={generalNotesExpanded}
              onToggle={() => void toggleGeneralNotes()}
              onChange={handleGeneralNotesChange}
              onBlur={(value) => {
                if (notesTimerRef.current) {
                  clearTimeout(notesTimerRef.current);
                }
                notesDraftRef.current = value;
                void persistGeneralNotes(value).catch(() => {});
              }}
            />
          )}
          <div className="mt-auto pt-1" />
        </div>}
      </main>
      <nav hidden={areaEditingLocked} aria-label="Continue inspection" className="area-bottom-nav relative shrink-0 z-20 border-t border-black/5 bg-[var(--background)] px-4 pb-[calc(env(safe-area-inset-bottom)+0.25rem)] pt-2 dark:border-white/10">
        <div className="mx-auto flex max-w-6xl gap-2">
          <button type="button" className="min-h-12 flex-1 rounded-xl soft-control px-3 text-sm font-semibold" onClick={() => void advanceInspection('item')}>Next item →</button>
          <button type="button" className="min-h-12 flex-1 rounded-xl accent-bg px-3 text-sm font-semibold text-white" onClick={() => void advanceInspection('room')}>Next room →</button>
        </div>
      </nav>

      <AreaEditorModal
        key={showEditArea ? `edit-${area.id}` : 'closed'}
        open={showEditArea && !areaEditingLocked}
        title="Edit Area"
        value={areaForm}
        recentAreaTypeKeys={recentAreaTypeKeys}
        facadeLevelOptions={buildFacadeLevelOptions(project)}
        projectFloorLevels={getProjectFloorLevels(project)}
        facadeElevationDrawings={project.facadeElevationDrawings ?? []}
        enableFacadeLevelBatch
        lockAreaType
        onChange={setAreaForm}
        onClose={() => {
          setAreaForm(getAreaFormValue(area));
          setShowEditArea(false);
        }}
        onSubmit={() => void saveAreaChanges()}
        submitLabel="Save"
      />
      {confirmDialog && (
        <AppConfirmDialog
          title={confirmDialog.title}
          message={confirmDialog.message}
          confirmLabel={confirmDialog.confirmLabel}
          danger={confirmDialog.danger}
          onCancel={() => setConfirmDialog(null)}
          onConfirm={() => void confirmDialog.onConfirm()}
        />
      )}
    </div>
  );
}
