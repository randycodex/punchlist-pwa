'use client';

import { getCollaborationDeviceId } from '@/lib/collaboration/deviceIdentity';
import { SyncDetails } from './SyncDetails';
import { useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createPortal } from 'react-dom';
import { useMicrosoftAuth } from '@/contexts/MicrosoftAuthContext';
import { useCollaborationAuth } from '@/contexts/CollaborationAuthContext';
import { useSyncStatus } from '@/contexts/SyncStatusContext';
import { useAppSettings } from '@/contexts/AppSettingsContext';
import {
  getAllProjects,
  getPendingSharedAreaSyncsForProject,
  getPendingSharedProjectMetadataSyncForProject,
  getProjectMetadata,
  saveReviewedSharedProject,
  SHARED_SYNC_QUEUE_CHANGED_EVENT,
  summarizePendingSharedSyncs,
  type SharedSyncQueueSummary,
} from '@/lib/db';
import { hasPendingSyncState, queuePendingSync } from '@/lib/pendingSync';
import { mergePersonalProjectsFromOneDrive } from '@/lib/oneDriveSync';
import { runManualOneDriveSync } from '@/features/sync/runManualOneDriveSync';
import { syncSharedProject } from '@/features/sync/syncSharedProject';
import {
  formatPendingSharedPullMessage,
  formatPendingSharedPullSuccessMessage,
  type PendingSharedPullState,
} from '@/features/collaboration/manualSharedPull';
import { getCachedProjectName } from '@/lib/projectNavigationCache';
import {
  getCollaborationProfileDisplayName,
  getCollaborationProfileInitials,
  getActiveSharedProjectAreaClaimSummaries,
  getSharedProjectAccess,
  getCollaborationErrorMessage,
  startSharedProjectRecoveryBackupSync,
  releaseAbandonedSharedProjectArea,
  resumePendingSharedAreaSyncs,
  resumePendingSharedProjectMetadataSyncs,
} from '@/lib/collaboration';
import type { CollaborationAreaClaimSummary } from '@/lib/collaboration';
import CollaborationAvatar from '@/components/CollaborationAvatar';
import UserProfileModal from '@/components/UserProfileModal';
import AppMessageDialog from '@/components/AppMessageDialog';
import AppConfirmDialog from '@/components/AppConfirmDialog';
import ListSortMenu, { type ListSortOption } from '@/components/ListSortMenu';
import { type AreaListViewMode } from '@/features/projects/areaListView';
import {
  Activity,
  ArchiveRestore,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CloudUpload,
  CloudDownload,
  Loader2,
  FileDown,
  KeyRound,
  ListChecks,
  LogIn,
  LogOut,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  PlusSquare,
  RefreshCw,
  Share2,
  Trash2,
  UserRound,
  UserPlus,
  Users,
} from 'lucide-react';

const projectTitleCache = new Map<string, string>();
const sharedProjectAccessCache = new Map<
  string,
  { isActiveMember: boolean; isOwner: boolean; hasError: boolean }
>();

type SortOption = ListSortOption;
type HomeMenuState = {
  syncing?: boolean;
  context?: 'home' | 'project' | 'area';
  sortOption: SortOption;
  areaViewMode: AreaListViewMode;
  showTrash: boolean;
  canAddArea: boolean;
  hasProjects: boolean;
  hasAreaGroups?: boolean;
  showOnlyAreaIssues?: boolean;
  isSingleProject: boolean;
  singleProjectId?: string;
  singleProjectName: string;
  selectionMode?: boolean;
  isSharedProject?: boolean;
  sharedProjectId?: string;
  hasTeamUpdates?: boolean;
  isCreatingJoinCode?: boolean;
  isLoadingSharedMembers?: boolean;
  isDisconnectingSharedProject?: boolean;
};

function setAppMenuOpenAttribute(open: boolean) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (open) {
    root.dataset.appMenuOpen = 'true';
  } else {
    delete root.dataset.appMenuOpen;
  }
}

export default function PersistentTopBar() {
  const pathname = usePathname();
  const router = useRouter();
  const {
    ensureAccessToken,
    isReady,
    isSignedIn,
    signIn: signInToMicrosoft,
    signOut: signOutOfMicrosoft,
  } = useMicrosoftAuth();
  const collaborationAuth = useCollaborationAuth();
  const {
    homeShowOnlyIssues,
    projectShowOnlyIssues,
    setHomeShowOnlyIssues,
    setProjectShowOnlyIssues,
  } = useAppSettings();
  const {
    clearSharedUpdateAvailable,
    markSharedUpdateAvailable,
    localSaveError,
    localSaveStatus,
    retryInSeconds,
    sharedSyncSummary,
    sharedTransferStatus,
    setStatus: setSyncStatus,
    setSyncConflicts,
    status,
  } = useSyncStatus();
  const hasQueuedSync = status === 'pending' && hasPendingSyncState();
  const displayStatus = status === 'pending' && !hasQueuedSync ? 'idle' : status;
  const displayRetryInSeconds = hasQueuedSync ? retryInSeconds : 0;
  const showAuth = pathname === '/';
  const [loadedProjectTitle, setLoadedProjectTitle] = useState({ projectId: '', title: '' });
  const [showHomeMenu, setShowHomeMenu] = useState(false);
  const [isDesktop, setIsDesktop] = useState(false);
  const pendingMenuActionRef = useRef<{
    projectId: string;
    ready: boolean;
    detail: { action: string; sort?: SortOption; areaViewMode?: AreaListViewMode; isSharedProjectOwner?: boolean };
  } | null>(null);
  const [accessRetry, setAccessRetry] = useState(0);
  const [checkingAccess, setCheckingAccess] = useState(false);
  const [areAreaGroupsCollapsed, setAreAreaGroupsCollapsed] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  const [showProfile, setShowProfile] = useState(false);
  const [infoDialog, setInfoDialog] = useState<{ title: string; message: string } | null>(null);
  const [pendingProjectPull, setPendingProjectPull] = useState<PendingSharedPullState | null>(null);
  const [projectSyncing, setProjectSyncing] = useState(false);
  const projectSyncingRef = useRef(false);
  const projectSyncHandlerRef = useRef<() => Promise<void>>(async () => {});
  const [projectSyncSummary, setProjectSyncSummary] = useState<SharedSyncQueueSummary>({
    pendingCount: 0,
    conflictCount: 0,
    lastConflictError: null,
  });
  const [showRecoverLocks, setShowRecoverLocks] = useState(false);
  const [recoverClaims, setRecoverClaims] = useState<CollaborationAreaClaimSummary[]>([]);
  const [recoverAreaNames, setRecoverAreaNames] = useState<Map<string, string>>(new Map());
  const [recoverLoading, setRecoverLoading] = useState(false);
  const [recoverError, setRecoverError] = useState('');
  const [recoverConfirm, setRecoverConfirm] = useState<CollaborationAreaClaimSummary | null>(null);
  const [recoverBusy, setRecoverBusy] = useState(false);
  const [sharedProjectAccessSnapshot, setSharedProjectAccessSnapshot] = useState<{
    projectId: string;
    userId: string;
    isActiveMember: boolean;
    isOwner: boolean;
    hasError: boolean;
  } | null>(null);
  const [homeMenuState, setHomeMenuState] = useState<HomeMenuState>({
    context: 'home',
    sortOption: 'alphabetical',
    areaViewMode: 'grouped',
    showTrash: false,
    canAddArea: false,
    hasProjects: false,
    isSingleProject: false,
    singleProjectName: '',
    selectionMode: false,
  });
  const menuRef = useRef<HTMLDivElement | null>(null);
  const sharedProjectAccess = useMemo(() => {
    const sharedProjectId = homeMenuState.sharedProjectId;
    const userId = collaborationAuth.user?.id;
    if (!collaborationAuth.isSignedIn || !sharedProjectId || !userId) {
      return { isReady: false, isActiveMember: false, isOwner: false, hasError: false };
    }
    if (sharedProjectAccessSnapshot?.projectId === sharedProjectId && sharedProjectAccessSnapshot.userId === userId) {
      return {
        isReady: true,
        isActiveMember: sharedProjectAccessSnapshot.isActiveMember,
        isOwner: sharedProjectAccessSnapshot.isOwner,
        hasError: sharedProjectAccessSnapshot.hasError,
      };
    }
    const cached = sharedProjectAccessCache.get(`${userId}:${sharedProjectId}`);
    if (cached) {
      return { isReady: true, ...cached };
    }
    return { isReady: false, isActiveMember: false, isOwner: false, hasError: false };
  }, [
    collaborationAuth.isSignedIn,
    collaborationAuth.user?.id,
    homeMenuState.sharedProjectId,
    sharedProjectAccessSnapshot,
  ]);
  const projectId = useMemo(() => {
    if (!pathname.startsWith('/project/')) {
      return '';
    }
    const segments = pathname.split('/').filter(Boolean);
    return segments[1] ?? '';
  }, [pathname]);
  const syncProjectId = projectId || (
    showAuth && homeMenuState.isSingleProject && !homeMenuState.showTrash
      ? homeMenuState.singleProjectId ?? ''
      : ''
  );
  const isAreaRoute = useMemo(() => {
    const segments = pathname.split('/').filter(Boolean);
    return segments[0] === 'project' && segments[2] === 'area';
  }, [pathname]);
  const isReviewRoute = useMemo(() => {
    const segments = pathname.split('/').filter(Boolean);
    return segments[0] === 'project' && segments[2] === 'review';
  }, [pathname]);
  const showAppMenuControl = showAuth || Boolean(projectId) || showHomeMenu;
  const cachedProjectTitle = projectId
    ? getCachedProjectName(projectId) ?? projectTitleCache.get(projectId)
    : undefined;
  const resolvedProjectTitle = cachedProjectTitle
    ?? (loadedProjectTitle.projectId === projectId ? loadedProjectTitle.title : '');
  const currentProjectTitle =
    homeMenuState.context === 'project' && homeMenuState.singleProjectName
      ? homeMenuState.singleProjectName
      : resolvedProjectTitle;

  useEffect(() => {
    if (collaborationAuth.isSignedIn) {
      resumePendingSharedAreaSyncs();
      resumePendingSharedProjectMetadataSyncs();
      return startSharedProjectRecoveryBackupSync();
    }
  }, [collaborationAuth.isSignedIn]);

  useEffect(() => {
    if (!syncProjectId) return;
    let active = true;
    setProjectSyncSummary({ pendingCount: 0, conflictCount: 0, lastConflictError: null });

    async function refreshProjectSyncSummary() {
      try {
        const [areas, metadata] = await Promise.all([
          getPendingSharedAreaSyncsForProject(syncProjectId),
          getPendingSharedProjectMetadataSyncForProject(syncProjectId),
        ]);
        if (active) setProjectSyncSummary(summarizePendingSharedSyncs([...areas, ...(metadata ? [metadata] : [])]));
      } catch (error) {
        console.info('Project sync status is temporarily unavailable:', error);
      }
    }

    void refreshProjectSyncSummary();
    window.addEventListener(SHARED_SYNC_QUEUE_CHANGED_EVENT, refreshProjectSyncSummary);
    return () => {
      active = false;
      window.removeEventListener(SHARED_SYNC_QUEUE_CHANGED_EVENT, refreshProjectSyncSummary);
    };
  }, [syncProjectId]);

  async function handleProjectSync() {
    if (!syncProjectId || projectSyncingRef.current) return;
    projectSyncingRef.current = true;
    setProjectSyncing(true);
    closeHomeMenuOnMobile();
    setInfoDialog(null);
    setSyncStatus('syncing');
    let syncStage = 'loading the saved project';
    try {
      const project = await getProjectMetadata(syncProjectId);
      if (!project || project.deletedAt) throw new Error('This project is no longer available on this device.');

      if (project.sharedProjectId) {
        if (!collaborationAuth.isSignedIn || !collaborationAuth.user) {
          throw new Error('Enable Team Projects before syncing this shared project.');
        }
        syncStage = 'syncing team changes';
        const result = await syncSharedProject(syncProjectId, collaborationAuth.user.id);
        if (result.status === 'review') {
          setPendingProjectPull(result.pull);
          setSyncStatus('error');
          return;
        }
        if (result.status === 'pending') {
          setSyncStatus('pending');
          window.dispatchEvent(new CustomEvent('punchlist-project-synced', { detail: { projectId: syncProjectId } }));
          setInfoDialog({ title: 'Sync This Project', message: `${project.projectName}: ${result.message}` });
          return;
        }
        if (result.sharedUpdatesAvailable) markSharedUpdateAvailable(syncProjectId);
        else clearSharedUpdateAvailable(syncProjectId);
        window.dispatchEvent(new CustomEvent('punchlist-project-synced', { detail: { projectId: syncProjectId } }));
        queuePendingSync(syncProjectId);
        setSyncStatus('pending');
        setInfoDialog({ title: 'Sync This Team Project',
          message: `${project.projectName}: your team changes were sent${result.releasedAreaCount ? `; ${result.releasedAreaCount} area${result.releasedAreaCount === 1 ? '' : 's'} released` : ''}. ${result.sharedUpdatesAvailable ? 'Use Get Team Updates to review remaining changes. ' : result.receivedUpdates ? 'Team updates downloaded. ' : 'Team updates checked. '}A separate OneDrive backup is queued for the background. Use OneDrive Sync / Backup to check or retry the backup.` });
        window.dispatchEvent(new Event('punchlist-team-sync-completed'));
        return;
      }

      syncStage = 'signing in to Microsoft';
      const token = await ensureAccessToken({ interactive: true });
      if (!token) {
        setSyncStatus('needs-auth');
        setInfoDialog({ title: 'Sync This Project', message: "Sign in to Microsoft to back up this project's JSON and photos to OneDrive." });
        return;
      }
      syncStage = 'checking the OneDrive copy';
      const merged = project.sharedProjectId
        ? { forceBackupProjectIds: [], archivedLocalProjectIds: [], updatedLocalProjectIds: [] }
        : await mergePersonalProjectsFromOneDrive(token, [syncProjectId]);
      syncStage = 'backing up to OneDrive';
      const result = await runManualOneDriveSync({
        ensureAccessToken: async () => token,
        projectIds: [syncProjectId],
        forceProjectIds: merged.forceBackupProjectIds,
        scope: 'selected',
      });
      window.dispatchEvent(new CustomEvent('punchlist-project-synced', { detail: { projectId: syncProjectId } }));
      if (result.status === 'success') {
        setSyncConflicts([]);
        setSyncStatus(hasPendingSyncState() ? 'pending' : 'idle');
        setInfoDialog({
          title: 'Sync This Project',
          message: merged.archivedLocalProjectIds.includes(syncProjectId)
            ? `${project.projectName}: the newer OneDrive copy shows this project was archived. This device moved it to Trash.`
            : `${project.projectName}: JSON and photos backed up in OneDrive/PunchList${merged.updatedLocalProjectIds.includes(syncProjectId) ? '; newer changes from OneDrive added' : ''}.`,
        });
      } else {
        if (result.status === 'conflict') setSyncConflicts(result.conflicts);
        setSyncStatus(result.status === 'needs-auth' ? 'needs-auth' : result.status === 'error' || result.status === 'conflict' ? 'error' : 'pending');
        setInfoDialog({
          title: 'Sync This Project',
          message: 'message' in result ? result.message : 'Sign in to Microsoft to back up this project.',
        });
      }
    } catch (error) {
      setSyncStatus('error');
      setInfoDialog({
        title: 'Sync This Project',
        message: `${syncStage === 'syncing team changes' ? '' : `Could not finish sync while ${syncStage}. `}${getCollaborationErrorMessage(error, 'Your work is saved on this device. Try sync again.')}`,
      });
    } finally {
      projectSyncingRef.current = false;
      setProjectSyncing(false);
    }
  }

  projectSyncHandlerRef.current = handleProjectSync;
  useEffect(() => {
    if (!syncProjectId) return;
    function handleProjectSyncRequest(event: Event) {
      const requestedProjectId = (event as CustomEvent<{ projectId?: string }>).detail?.projectId;
      if (requestedProjectId === syncProjectId) void projectSyncHandlerRef.current();
    }
    window.addEventListener('punchlist-sync-current-project', handleProjectSyncRequest);
    return () => window.removeEventListener('punchlist-sync-current-project', handleProjectSyncRequest);
  }, [syncProjectId]);

  async function confirmProjectPull() {
    if (!pendingProjectPull || projectSyncingRef.current) return;
    const pull = pendingProjectPull;
    setPendingProjectPull(null);
    projectSyncingRef.current = true;
    setProjectSyncing(true);
    setSyncStatus('syncing');
    const mergeStage = 'saving your copy and applying team updates';
    try {
      if (!await saveReviewedSharedProject(pull.resolutionProject, pull.localProject, pull.preservedLocalAreaIds, pull.preservedLocalProjectMetadata)) {
        throw new Error('Local work changed after this merge was prepared. Your current project was kept. Get team updates again to review a fresh merge.');
      }
      clearSharedUpdateAvailable(pull.localProject.id);
      window.dispatchEvent(new CustomEvent('punchlist-project-synced', { detail: { projectId: pull.localProject.id } }));
      setSyncStatus('pending');
      setInfoDialog({ title: 'Sync This Project', message: formatPendingSharedPullSuccessMessage(pull) });
    } catch (error) {
      setSyncStatus('error');
      setInfoDialog({
        title: 'Sync This Project',
        message: `Could not finish updating while ${mergeStage}. ${getCollaborationErrorMessage(error, 'Could not merge team data. Your project remains on this device.')}`,
      });
    } finally {
      projectSyncingRef.current = false;
      setProjectSyncing(false);
    }
  }

  const syncButtonClasses = {
    idle: 'text-gray-700 hover:bg-black/[0.04] dark:text-gray-300 dark:hover:bg-white/[0.05]',
    syncing: 'animate-pulse bg-sky-100 text-sky-700 hover:bg-sky-100 dark:bg-sky-400/15 dark:text-sky-200',
    pending: 'text-gray-700 hover:bg-black/[0.04] dark:text-gray-300 dark:hover:bg-white/[0.05]',
    'needs-auth': 'bg-red-50 text-red-600 hover:bg-red-100 dark:bg-red-400/10 dark:text-red-300 dark:hover:bg-red-400/15',
    error: 'bg-red-50 text-red-600 hover:bg-red-100 dark:bg-red-400/10 dark:text-red-300 dark:hover:bg-red-400/15',
  } as const;

  const syncButtonLabel = {
    idle: 'Sync personal and team projects, then release your team areas',
    syncing: 'Syncing projects now',
    pending: 'Sync personal and team projects, then release your team areas',
    'needs-auth': 'Sign in to sync projects',
    error: 'Project sync needs attention',
  } as const;
  const syncButtonIcons = {
    idle: RefreshCw,
    syncing: RefreshCw,
    pending: RefreshCw,
    'needs-auth': KeyRound,
    error: Activity,
  } as const;

  useEffect(() => {
    let cancelled = false;

    async function loadProjectTitle() {
      if (!projectId) {
        if (!cancelled) setLoadedProjectTitle({ projectId: '', title: '' });
        return;
      }

      const cachedTitle = getCachedProjectName(projectId) ?? projectTitleCache.get(projectId);
      if (cachedTitle !== undefined) {
        if (!cancelled) {
          setLoadedProjectTitle({ projectId, title: cachedTitle });
        }
      }

      try {
        const project = await getProjectMetadata(projectId);
        if (!cancelled) {
          const nextTitle = project?.projectName ?? '';
          projectTitleCache.set(projectId, nextTitle);
          setLoadedProjectTitle({ projectId, title: nextTitle });
        }
      } catch {
        if (!cancelled) {
          setLoadedProjectTitle({ projectId, title: '' });
        }
      }
    }

    void loadProjectTitle();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  useEffect(() => {
    if (projectId && homeMenuState.context === 'project' && homeMenuState.singleProjectName) {
      projectTitleCache.set(projectId, homeMenuState.singleProjectName);
    }
  }, [homeMenuState.context, homeMenuState.singleProjectName, projectId]);

  function setHomeMenuOpen(open: boolean) {
    // Apply the open attribute in the same turn as the click so mobile CSS
    // (top bar / drawer chrome) does not paint one frame without it.
    setAppMenuOpenAttribute(open);
    setShowHomeMenu(open);
  }

  function closeHomeMenuOnMobile() {
    if (window.matchMedia('(max-width: 767px)').matches) {
      setHomeMenuOpen(false);
    }
  }

  useEffect(() => {
    const media = window.matchMedia('(min-width: 768px)');
    function updateDesktopMode() {
      setIsDesktop(media.matches);
      if (!media.matches && isAreaRoute) {
        setAppMenuOpenAttribute(false);
        setShowHomeMenu(false);
      }
    }
    updateDesktopMode();
    media.addEventListener('change', updateDesktopMode);
    return () => media.removeEventListener('change', updateDesktopMode);
  }, [isAreaRoute]);

  useEffect(() => {
    if (!showHomeMenu) return;

    function handleDesktopMenuKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && window.matchMedia('(min-width: 768px)').matches) {
        setHomeMenuOpen(false);
      }
    }

    document.addEventListener('keydown', handleDesktopMenuKeyDown);
    return () => {
      document.removeEventListener('keydown', handleDesktopMenuKeyDown);
    };
  }, [showHomeMenu]);

  useEffect(() => {
    let cancelled = false;
    const sharedProjectId = homeMenuState.sharedProjectId;
    const userId = collaborationAuth.user?.id;

    if (!showHomeMenu || !collaborationAuth.isSignedIn || !sharedProjectId || !userId) {
      return () => {
        cancelled = true;
      };
    }

    setCheckingAccess(true);
    void getSharedProjectAccess(sharedProjectId, userId)
      .then((access) => {
        if (cancelled) return;
        const next = {
          projectId: sharedProjectId,
          userId,
          isActiveMember: access.isActiveMember,
          isOwner: access.isOwner,
          hasError: false,
        };
        sharedProjectAccessCache.set(`${userId}:${sharedProjectId}`, {
          isActiveMember: next.isActiveMember,
          isOwner: next.isOwner,
          hasError: next.hasError,
        });
        setSharedProjectAccessSnapshot(next);
      })
      .catch((error) => {
        console.error('Failed to verify shared project access:', error);
        if (cancelled) return;
        const next = {
          projectId: sharedProjectId,
          userId,
          isActiveMember: false,
          isOwner: false,
          hasError: true,
        };
        sharedProjectAccessCache.delete(`${userId}:${sharedProjectId}`);
        setSharedProjectAccessSnapshot(next);
      }).finally(() => { if (!cancelled) setCheckingAccess(false); });

    return () => {
      cancelled = true;
    };
  }, [
    collaborationAuth.isSignedIn,
    collaborationAuth.user?.id,
    homeMenuState.sharedProjectId,
    showHomeMenu,
    accessRetry,
  ]);

  async function handleMicrosoftAuthAction() {
    if (!isSignedIn) {
      await signInToMicrosoft();
      return;
    }

    await collaborationAuth.signOut();
    await signOutOfMicrosoft();
  }

  useEffect(() => {
    setAppMenuOpenAttribute(showHomeMenu);
    return () => {
      setAppMenuOpenAttribute(false);
    };
  }, [showHomeMenu]);

  useEffect(() => {
    function handleHomeMenuState(event: Event) {
      const customEvent = event as CustomEvent<Partial<HomeMenuState>>;
      if (customEvent.detail) {
        const pending = pendingMenuActionRef.current;
        if (pending && customEvent.detail.context === 'project' && customEvent.detail.singleProjectId === pending.projectId) {
          pending.ready = true;
        }
        setHomeMenuState((current) => ({ ...current, ...customEvent.detail }));
      }
    }

    window.addEventListener('punchlist-home-menu-state', handleHomeMenuState as EventListener);
    return () => {
      window.removeEventListener('punchlist-home-menu-state', handleHomeMenuState as EventListener);
    };
  }, []);

  useEffect(() => {
    const pending = pendingMenuActionRef.current;
    if (!pending?.ready) return;
    pendingMenuActionRef.current = null;
    window.dispatchEvent(new CustomEvent('punchlist-home-menu-action', { detail: pending.detail }));
  }, [homeMenuState]);

  useEffect(() => {
    function handleAreaGroupsState(event: Event) {
      const customEvent = event as CustomEvent<{ allCollapsed?: boolean }>;
      setAreAreaGroupsCollapsed(customEvent.detail?.allCollapsed === true);
    }

    window.addEventListener('punchlist-area-groups-state', handleAreaGroupsState as EventListener);
    return () => {
      window.removeEventListener('punchlist-area-groups-state', handleAreaGroupsState as EventListener);
    };
  }, []);

  useEffect(() => {
    function handleCloseHomeMenuOnMobile() {
      if (window.matchMedia('(max-width: 767px)').matches) {
        setHomeMenuOpen(false);
      }
    }

    window.addEventListener('punchlist-close-home-menu-on-mobile', handleCloseHomeMenuOnMobile);
    return () => {
      window.removeEventListener('punchlist-close-home-menu-on-mobile', handleCloseHomeMenuOnMobile);
    };
  }, []);

  function dispatchHomeAction(action: string, sort?: SortOption, areaViewMode?: AreaListViewMode) {
    const detail = {
      action,
      sort,
      areaViewMode,
      isSharedProjectOwner: action === 'disconnect-shared-project' ? sharedProjectAccess.isOwner : undefined,
    };
    // Area pages handle sync locally so pending notes finish saving first.
    // Other project actions run once the project page has registered its menu.
    if (projectId && (isAreaRoute || isReviewRoute) && action !== 'sync-now' && action !== 'clear-trash') {
      pendingMenuActionRef.current = { projectId, detail, ready: false };
      router.push(`/project/${projectId}`);
      return;
    }
    window.dispatchEvent(new CustomEvent('punchlist-home-menu-action', { detail }));
  }

  async function openRecoverLocks() {
    const sharedProjectId = homeMenuState.sharedProjectId;
    if (!sharedProjectId || !sharedProjectAccess.isOwner) return;
    closeHomeMenuOnMobile();
    setShowRecoverLocks(true);
    setRecoverLoading(true);
    setRecoverError('');
    try {
      const [claims, projects] = await Promise.all([
        getActiveSharedProjectAreaClaimSummaries(sharedProjectId), getAllProjects(),
      ]);
      const local = projects.find((entry) => !entry.deletedAt && entry.sharedProjectId === sharedProjectId);
      setRecoverAreaNames(new Map(local?.areas.map((area) => [area.id, area.name]) ?? []));
      setRecoverClaims(claims.filter((claim) => claim.claimedByUserId !== collaborationAuth.user?.id || claim.deviceId !== getCollaborationDeviceId()));
    } catch (error) {
      setRecoverError(error instanceof Error ? error.message : 'Could not load area locks.');
    } finally {
      setRecoverLoading(false);
    }
  }

  async function confirmRecoverLock() {
    const claim = recoverConfirm;
    const sharedProjectId = homeMenuState.sharedProjectId;
    if (!claim || !sharedProjectId || recoverBusy) return;
    setRecoverBusy(true);
    setRecoverError('');
    try {
      const released = await releaseAbandonedSharedProjectArea(sharedProjectId, claim.areaId, claim.id);
      setRecoverConfirm(null);
      setRecoverClaims((current) => current.filter((entry) => entry.id !== claim.id));
      if (!released) setRecoverError('That lock changed before it could be released. Reopen recovery to see the current holder.');
    } catch (error) {
      setRecoverConfirm(null);
      setRecoverError(error instanceof Error ? error.message : 'Could not release this area lock.');
    } finally {
      setRecoverBusy(false);
    }
  }

  function startHomeSync(action: 'sync-now' | 'onedrive-sync') {
    if (localSaveStatus === 'error') {
      setInfoDialog({ title: 'Local save needs attention', message: `This device could not save the latest change. Keep the app open and try the action again.${localSaveError ? `\n\n${localSaveError}` : ''}` });
      return;
    }
    dispatchHomeAction(action);
  }

  function renderSyncButton() {
    const label = localSaveStatus === 'error'
      ? 'Local save needs attention'
      : displayRetryInSeconds > 0 && !syncProjectId
      ? `Sync team projects now. OneDrive available in ${displayRetryInSeconds} seconds`
      : syncProjectId && displayStatus !== 'syncing'
        ? homeMenuState.sharedProjectId ? 'Sync this team project, release sent areas, and back up to OneDrive' : 'Sync and back up this personal project with OneDrive'
        : syncButtonLabel[displayStatus];
    const shortLabel = localSaveStatus === 'error'
      ? 'Save error'
      : projectSyncing || displayStatus === 'syncing'
        ? 'Syncing…'
        : syncProjectId
          ? homeMenuState.sharedProjectId ? 'Sync This Team Project' : 'OneDrive Sync / Backup'
          : 'Sync Team Projects';
    const SyncIcon = localSaveStatus === 'error'
      ? Activity
      : displayRetryInSeconds > 0 && !syncProjectId
        ? CloudUpload
        : syncButtonIcons[displayStatus];
    const buttonClasses = homeMenuState.hasTeamUpdates && displayStatus !== 'syncing'
      ? 'bg-sky-100 text-sky-700 hover:bg-sky-200 dark:bg-sky-400/20 dark:text-sky-100 dark:hover:bg-sky-400/30'
      : localSaveStatus === 'error'
      ? syncButtonClasses.error
      : syncButtonClasses[displayStatus];

    return (
      <button
        type="button"
        onClick={() => {
          if (localSaveStatus === 'error') {
            setInfoDialog({
              title: 'Local save needs attention',
              message: `This device could not save the latest change. Keep the app open and try the action again.${localSaveError ? `\n\n${localSaveError}` : ''}`,
            });
            return;
          }
          if (syncProjectId && !isAreaRoute) void handleProjectSync();
          else dispatchHomeAction('sync-now');
        }}
        disabled={homeMenuState.syncing || projectSyncing || displayStatus === 'syncing' || sharedTransferStatus !== null}
        className={`${syncMenuRowBaseClass} ${buttonClasses}`}
        aria-label={label}
        title={label}
      >
        <SyncIcon className={`h-4 w-4 shrink-0 ${displayStatus === 'syncing' && displayRetryInSeconds === 0 ? 'animate-spin' : ''}`} />
        <span>{shortLabel}</span>
      </button>
    );
  }

  function renderSharedSyncIndicator() {
    const summary = syncProjectId ? projectSyncSummary : sharedSyncSummary;
    if (summary.pendingCount === 0) {
      const state = localSaveStatus === 'error' ? 'Save error' : !online ? 'Offline'
        : localSaveStatus !== 'saved' ? 'Saving…' : hasQueuedSync ? 'Queued' : 'Saved';
      return <button className="h-11 px-1 text-xs font-semibold" aria-label={state + ' · Sync details'}
        onClick={() => setDetailsOpen(true)}>{state}</button>;
    }

    const needsReview = summary.conflictCount > 0;
    const count = needsReview
      ? summary.conflictCount
      : summary.pendingCount;
    const label = needsReview
      ? `${count} team update${count === 1 ? '' : 's'} need review.${summary.lastConflictError ? ` ${summary.lastConflictError}` : ''}`
      : `${count} team change${count === 1 ? '' : 's'} waiting to send`;
    const shortLabel = needsReview ? 'Review changes' : `${count} waiting`;
    const SharedSyncIcon = needsReview ? Activity : CloudUpload;
    const classes = needsReview
      ? 'bg-red-50 text-red-600 hover:bg-red-100 dark:bg-red-400/10 dark:text-red-300 dark:hover:bg-red-400/15'
      : 'bg-violet-50 text-violet-700 hover:bg-violet-100 dark:bg-violet-400/10 dark:text-violet-200 dark:hover:bg-violet-400/15';

    return (
      <button
        type="button"
        onClick={() => {
          closeHomeMenuOnMobile();
          setDetailsOpen(true);
        }}
        className={`flex h-10 min-w-10 shrink-0 items-center justify-center gap-2 rounded-[1rem] px-2.5 transition ${classes}`}
        aria-live="polite"
        aria-label={label}
        title={label}
      >
        <SharedSyncIcon className={`h-4 w-4 ${needsReview ? '' : 'animate-pulse'}`} />
        <span className="text-xs font-bold leading-none sm:hidden">{needsReview ? '!' : count}</span>
        <span className="hidden text-xs font-bold leading-none tracking-normal sm:inline">{shortLabel}</span>
      </button>
    );
  }

  const menuCardClass = 'app-menu-card overflow-hidden rounded-[1.1rem] px-2 py-1 md:px-2.5 md:py-1.5';
  const menuGroupShellClass = 'app-menu-group px-1 py-0.5 md:py-1';
  const menuGroupLabelClass = 'px-2 pb-1.5 pt-1 text-[11px] font-semibold uppercase tracking-[0.18em] text-gray-500 dark:text-gray-400';
  const menuListGridClass = 'app-menu-list grid grid-cols-2 gap-2 px-1 pb-1';
  const menuRowClass = 'flex min-h-10 min-w-0 items-center gap-2 rounded-full bg-black/[0.08] px-3 py-2 text-left text-[13px] font-medium leading-tight text-gray-800 transition-colors hover:bg-black/[0.12] dark:bg-white/[0.08] dark:text-gray-200 dark:hover:bg-white/[0.12]';
  const syncMenuRowBaseClass = `${menuRowClass} disabled:cursor-default`;
  const disabledMenuRowClass = `${menuRowClass} disabled:cursor-default disabled:opacity-60`;
  return (
    <div className="persistent-top-bar relative z-30 md:border-b">
      {detailsOpen && <SyncDetails projectId={syncProjectId || undefined} online={online} signedIn={isSignedIn}
        close={() => setDetailsOpen(false)} sync={() => {
          if (syncProjectId && !isAreaRoute) void handleProjectSync();
          else dispatchHomeAction('sync-now');
        }} />}
      <div className="top-bar-surface mx-auto flex h-14 w-full max-w-6xl items-center justify-between px-4 sm:px-5">
        <div className="flex min-w-0 items-center gap-3">
          <Link
            href="/"
            aria-label="Go to projects"
            className="flex shrink-0 items-center transition"
            onClick={() => {
              if (showAuth || homeMenuState.context === 'project') {
                window.dispatchEvent(new CustomEvent('punchlist-home-menu-action', { detail: { action: 'clear-trash' } }));
              }
            }}
          >
            <Image
              src="/uai-logo.png"
              unoptimized
              alt="UAI Logo"
              width={337}
              height={184}
              className="h-8 w-auto object-contain"
              priority
            />
          </Link>
          {!showAuth && isAreaRoute && currentProjectTitle && (
            <div className="min-w-0 truncate text-sm font-semibold text-gray-900 dark:text-white">
              {currentProjectTitle}
            </div>
          )}
        </div>
        {showAppMenuControl && isReady && (isDesktop || !homeMenuState.showTrash || isAreaRoute) && (
          <div ref={menuRef} className="app-menu-top-actions relative flex items-center gap-2">
            {projectSyncing || homeMenuState.syncing || sharedTransferStatus === 'pulling' ? (
              <div role="status" aria-live="polite" aria-busy="true"
                className="flex h-10 shrink-0 items-center gap-2 rounded-[1rem] bg-sky-100 px-3 text-sm font-medium text-sky-800 dark:bg-sky-400/15 dark:text-sky-100">
                <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                {sharedTransferStatus === 'pulling' && !projectSyncing && !homeMenuState.syncing
                  ? 'Getting updates…'
                  : 'Syncing…'}
              </div>
            ) : renderSharedSyncIndicator()}
            {(isDesktop || (!isAreaRoute && !isReviewRoute)) && (
              <div className="relative h-10 w-10">
                <button
                  type="button"
                  onClick={() => setHomeMenuOpen(!showHomeMenu)}
                  className="flex h-10 w-10 items-center justify-center rounded-[1rem] bg-transparent text-gray-500 transition hover:bg-black/[0.04] hover:text-gray-900 dark:text-gray-300 dark:hover:bg-white/[0.06] dark:hover:text-white"
                  aria-label={showHomeMenu ? 'Close app menu' : 'Open app menu'}
                  aria-pressed={showHomeMenu}
                  title={showHomeMenu ? 'Close app menu' : 'Open app menu'}
                >
                  {showHomeMenu ? <PanelRightClose className="h-5 w-5" /> : <PanelRightOpen className="h-5 w-5" />}
                </button>
                {!isAreaRoute && !isReviewRoute && homeMenuState.isSingleProject &&
                  !homeMenuState.showTrash &&
                  !homeMenuState.selectionMode && (
                  <button
                    type="button"
                    onClick={() => {
                      if (projectId) setProjectShowOnlyIssues(!projectShowOnlyIssues);
                      else setHomeShowOnlyIssues(!homeShowOnlyIssues);
                    }}
                    className={`absolute top-[4.5rem] flex h-10 touch-manipulation items-center rounded-full px-3 text-sm font-medium transition ${
                      homeMenuState.areaViewMode !== 'all' && homeMenuState.hasAreaGroups
                        ? 'right-12'
                        : 'right-0'
                    } ${
                      homeMenuState.showOnlyAreaIssues
                        ? 'accent-tint accent-text'
                        : 'soft-control text-gray-500 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white'
                    }`}
                    aria-label={homeMenuState.showOnlyAreaIssues ? 'Show all areas' : 'Show only areas with issues'}
                    aria-pressed={homeMenuState.showOnlyAreaIssues === true}
                  >
                    <span className="text-[0.92rem] font-medium">Issues</span>
                  </button>
                )}
                {!isAreaRoute && !isReviewRoute && homeMenuState.areaViewMode !== 'all' &&
                  homeMenuState.hasAreaGroups &&
                  !homeMenuState.showTrash &&
                  !homeMenuState.selectionMode && (
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new Event('punchlist-toggle-area-groups'))}
                    className="soft-control absolute right-0 top-[4.5rem] flex h-10 w-10 items-center justify-center rounded-[1rem] text-gray-500 transition hover:text-gray-900 dark:text-gray-300 dark:hover:text-white"
                    aria-label={areAreaGroupsCollapsed ? 'Expand all area groups' : 'Collapse all area groups'}
                    title={areAreaGroupsCollapsed ? 'Expand all area groups' : 'Collapse all area groups'}
                  >
                    {areAreaGroupsCollapsed
                      ? <ChevronDown className="h-5 w-5" />
                      : <ChevronUp className="h-5 w-5" />}
                  </button>
                )}
              </div>
            )}
            {(isDesktop || !isAreaRoute) && showHomeMenu && createPortal((
              <div
                className="app-menu-drawer menu-surface fixed right-0 z-[120] flex flex-col overflow-hidden border-y-0 border-r-0 p-0 md:top-0 md:h-[100dvh]"
                role="dialog"
                aria-modal="false"
                aria-label="App menu"
              >
                <div className="hidden justify-end px-3 pt-2 md:flex">
                  <button
                    type="button"
                    onClick={() => setHomeMenuOpen(false)}
                    className="soft-control flex h-10 w-10 items-center justify-center rounded-[1rem]"
                    aria-label="Close app menu"
                    title="Close app menu"
                  >
                    <PanelRightClose className="h-5 w-5" />
                  </button>
                </div>
                <div className="app-menu-scroll min-h-0 flex-1 overflow-y-auto overscroll-y-contain touch-pan-y px-3 pt-1 md:pb-[calc(env(safe-area-inset-bottom)+1rem)] md:pt-[calc(env(safe-area-inset-top)+0.5rem)]">
                  {homeMenuState.hasProjects && (
                    <div className={menuGroupShellClass}>
                      <div className={menuCardClass}>
                        <div className="app-menu-sort-content px-1 pb-1">
                          <div className="grid grid-cols-4 gap-2">
                            <div className="col-span-4">
                              <ListSortMenu
                                value={homeMenuState.sortOption}
                                onChange={(option) => {
                                  if (showAuth) {
                                    dispatchHomeAction(`quick-sort:${option}`);
                                  } else {
                                    dispatchHomeAction('sort', option);
                                  }
                                }}
                              />
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                {homeMenuState.isSingleProject && (
                  <div className={menuGroupShellClass}>
                    <div className={menuCardClass}>
                      <div className={menuGroupLabelClass}>Current Project</div>
                      <div className={menuListGridClass}>
                        <button onClick={() => dispatchHomeAction('edit-project')} className={menuRowClass}>
                          <Pencil className="h-4 w-4 shrink-0" />
                          Edit
                        </button>
                        {!showAuth && isSignedIn && renderSyncButton()}
                        {homeMenuState.canAddArea && (
                          <button
                            onClick={() => {
                              const enteringSelectionMode = !homeMenuState.selectionMode;
                              dispatchHomeAction('toggle-selection');
                              if (enteringSelectionMode && window.matchMedia('(max-width: 767px)').matches) {
                                setHomeMenuOpen(false);
                              }
                            }}
                            className={menuRowClass}
                          >
                            <CheckCircle2 className="h-4 w-4 shrink-0" />
                            {homeMenuState.selectionMode ? 'Cancel Selection' : 'Manage Areas'}
                          </button>
                        )}
                        <button onClick={() => dispatchHomeAction('export-project')} className={menuRowClass}>
                          <FileDown className="h-4 w-4 shrink-0" />
                          Export
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {homeMenuState.isSingleProject && collaborationAuth.isSignedIn && (
                  <div className={menuGroupShellClass}>
                    <div className={menuCardClass}>
                      <div className={menuGroupLabelClass}>Team</div>
                      <div className={menuListGridClass}>
                        {homeMenuState.isSharedProject && homeMenuState.singleProjectId && (
                          <Link href={`/project/${homeMenuState.singleProjectId}/review`} onClick={closeHomeMenuOnMobile} className={menuRowClass}>
                            <ListChecks className="h-4 w-4 shrink-0" />
                            Review activity
                          </Link>
                        )}
                        {!homeMenuState.isSharedProject && (
                          <button
                            onClick={() => dispatchHomeAction('share-project')}
                            className={menuRowClass}
                          >
                            <Share2 className="h-4 w-4 shrink-0" />
                            Share with Team
                          </button>
                        )}
                        {homeMenuState.isSingleProject && homeMenuState.isSharedProject && (!sharedProjectAccess.isReady || sharedProjectAccess.isActiveMember || sharedProjectAccess.hasError) && (
                          <>
                            <button
                              onClick={() => dispatchHomeAction('pull-shared-project')}
                              title="Download the team's latest changes and photos onto this device"
                              disabled={homeMenuState.syncing || projectSyncing || sharedTransferStatus !== null}
                              className={disabledMenuRowClass}
                            >
                              <CloudDownload
                                className={`h-4 w-4 shrink-0 ${sharedTransferStatus === 'pulling' ? 'animate-spin' : ''}`}
                              />
                              {sharedTransferStatus === 'pulling' ? 'Getting updates…' : 'Get Team Updates'}
                            </button>
                            <button
                              onClick={() => dispatchHomeAction('invite-people')}
                              disabled={!!homeMenuState.isCreatingJoinCode}
                              className={disabledMenuRowClass}
                            >
                              <UserPlus className="h-4 w-4 shrink-0" />
                              {homeMenuState.isCreatingJoinCode ? 'Preparing…' : 'Invite'}
                            </button>
                            <button
                              onClick={() => dispatchHomeAction('shared-members')}
                              disabled={!!homeMenuState.isLoadingSharedMembers}
                              className={disabledMenuRowClass}
                            >
                              <Users className="h-4 w-4 shrink-0" />
                              {homeMenuState.isLoadingSharedMembers ? 'Loading…' : 'Members'}
                            </button>
                            <button onClick={() => dispatchHomeAction('shared-backups')} className={menuRowClass}>
                              <ArchiveRestore className="h-4 w-4 shrink-0" />
                              Team Backups
                            </button>
                            {sharedProjectAccess.isOwner && (
                              <button onClick={() => void openRecoverLocks()} className={menuRowClass}>
                                <KeyRound className="h-4 w-4 shrink-0" />
                                Recover area locks
                              </button>
                            )}
                            {sharedProjectAccess.isReady && sharedProjectAccess.isActiveMember && (
                              <button
                                onClick={() => dispatchHomeAction('disconnect-shared-project')}
                                disabled={!!homeMenuState.isDisconnectingSharedProject}
                                className={disabledMenuRowClass}
                              >
                                <LogOut className="h-4 w-4 shrink-0" />
                                {homeMenuState.isDisconnectingSharedProject
                                  ? sharedProjectAccess.isOwner ? 'Stopping…' : 'Leaving…'
                                  : sharedProjectAccess.isOwner ? 'Stop sharing for everyone' : 'Leave Team Project'}
                              </button>
                            )}
                          </>
                        )}
                        {homeMenuState.isSharedProject && sharedProjectAccess.hasError && (
                          <div className="col-span-2 px-2 py-2 text-xs text-amber-700 dark:text-amber-300">
                            <p>Team access could not be checked. Your project is still connected; this does not mean your access was removed.</p>
                            <button type="button" disabled={checkingAccess}
                              className="mt-2 rounded-full px-3 py-2 font-semibold underline disabled:opacity-50"
                              onClick={() => setAccessRetry((value) => value + 1)}>
                              {checkingAccess ? 'Checking team access…' : 'Retry access check'}
                            </button>
                          </div>
                        )}
                        {homeMenuState.isSingleProject &&
                          homeMenuState.isSharedProject &&
                          sharedProjectAccess.isReady &&
                          !sharedProjectAccess.hasError &&
                          !sharedProjectAccess.isActiveMember && (
                          <>
                            <div className="col-span-2 px-2 py-2 text-xs text-amber-700 dark:text-amber-300">
                              This device has a team copy that is not active for your account. Reconnect the team project or keep it as a local-only copy.
                            </div>
                            <button
                              onClick={() => dispatchHomeAction('my-shared-projects')}
                              className={menuRowClass}
                            >
                              <Users className="h-4 w-4 shrink-0" />
                              Reconnect Team Project
                            </button>
                            <button
                              onClick={() => dispatchHomeAction('unlink-inactive-shared-project')}
                              className={menuRowClass}
                            >
                              <LogOut className="h-4 w-4 shrink-0" />
                              Keep Local Only
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                {showAuth && (
                  <div className={menuGroupShellClass}>
                    <div className={menuCardClass}>
                      <div className={menuGroupLabelClass}>Projects</div>
                      <div className={menuListGridClass}>
                        {showAuth && (
                          <button onClick={() => dispatchHomeAction('new-project')} className={menuRowClass}>
                            <PlusSquare className="h-4 w-4 shrink-0" />
                            New Project
                          </button>
                        )}
                        {showAuth && isSignedIn && (
                          <>
                            <button type="button" onClick={() => startHomeSync('sync-now')}
                              disabled={homeMenuState.syncing || projectSyncing || displayStatus === 'syncing' || sharedTransferStatus !== null}
                              className={syncMenuRowBaseClass}>
                              <CloudUpload className="h-4 w-4 shrink-0" />
                              {homeMenuState.syncing ? 'Sync in progress…' : 'Sync Team Projects'}
                            </button>
                            <button type="button" onClick={() => startHomeSync('onedrive-sync')}
                              disabled={homeMenuState.syncing || projectSyncing || displayStatus === 'syncing' || sharedTransferStatus !== null}
                              className={syncMenuRowBaseClass}
                              title="Back up all projects to OneDrive and restore personal projects">
                              <CloudUpload className="h-4 w-4 shrink-0" />
                              OneDrive Sync / Backup
                            </button>
                          </>
                        )}
                        {showAuth &&
                          isSignedIn &&
                          collaborationAuth.canUseCollaboration &&
                          !collaborationAuth.isSignedIn && (
                            <button
                              type="button"
                              onClick={() => void collaborationAuth.signIn()}
                              disabled={!collaborationAuth.isReady || collaborationAuth.isSigningIn}
                              className={disabledMenuRowClass}
                            >
                              <Users className="h-4 w-4 shrink-0" />
                              {collaborationAuth.isSigningIn ? 'Enabling…' : 'Enable Team Projects'}
                            </button>
                          )}
                        {collaborationAuth.isSignedIn && (
                          <button onClick={() => dispatchHomeAction('my-shared-projects')} className={menuRowClass}>
                            <Users className="h-4 w-4 shrink-0" />
                            Team Projects
                          </button>
                        )}
                        {showAuth && (
                          <button onClick={() => dispatchHomeAction('toggle-trash')} className={menuRowClass}>
                            <Trash2 className="h-4 w-4 shrink-0" />
                            Trash
                          </button>
                        )}
                        {showAuth &&
                          isSignedIn &&
                          !collaborationAuth.isSignedIn &&
                          collaborationAuth.errorMessage && (
                            <div className="col-span-2 px-2 py-1 text-xs text-red-600 dark:text-red-300">
                              {collaborationAuth.errorMessage}
                            </div>
                          )}
                      </div>
                    </div>
                  </div>
                )}
                <div className={menuGroupShellClass}>
                  <div className={menuCardClass}>
                    <div className={menuGroupLabelClass}>Account</div>
                    <div className={menuListGridClass}>
                      {collaborationAuth.isSignedIn && (
                        <button
                          onClick={() => {
                            setShowProfile(true);
                          }}
                          className={menuRowClass}
                        >
                          {collaborationAuth.profile ? (
                            <CollaborationAvatar
                              name={getCollaborationProfileDisplayName(collaborationAuth.profile) || 'Your account'}
                              src={collaborationAuth.profile.avatarUrl}
                              initials={getCollaborationProfileInitials(collaborationAuth.profile)}
                              size="xs"
                            />
                          ) : (
                            <UserRound className="h-4 w-4 shrink-0" />
                          )}
                          Profile
                        </button>
                      )}
                      {!isSignedIn ? (
                        <button onClick={() => void handleMicrosoftAuthAction()} className={menuRowClass}>
                          <LogIn className="h-4 w-4 shrink-0" />
                          Sign In
                        </button>
                      ) : !collaborationAuth.isSignedIn ? (
                        <button onClick={() => void handleMicrosoftAuthAction()} className={menuRowClass}>
                          <LogOut className="h-4 w-4 shrink-0" />
                          Sign Out
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
                </div>
              </div>
            ), document.body)}
          </div>
        )}
      </div>
      {showRecoverLocks && typeof document !== 'undefined' && createPortal(
        <div className="modal-overlay fixed inset-0 z-[150] flex items-center justify-center p-4">
          <div className="modal-panel max-h-[82dvh] w-full max-w-md overflow-y-auto rounded-[1.9rem] p-6" role="dialog" aria-modal="true" aria-labelledby="recover-locks-title">
            <h2 id="recover-locks-title" className="text-xl font-semibold">Recover area locks</h2>
            <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">For a teammate or another device that has left an area locked. Sync and release it on that device first when possible.</p>
            {recoverLoading ? <p className="mt-5 text-sm">Loading locks…</p> : recoverClaims.length === 0 ? (
              <p className="mt-5 text-sm">No areas are locked by other teammates or devices.</p>
            ) : (
              <div className="mt-5 space-y-2">
                {recoverClaims.map((claim) => (
                  <div key={claim.id} className="soft-control flex items-center justify-between gap-3 rounded-xl p-3">
                    <div className="min-w-0 text-sm">
                      <p className="truncate font-semibold">{recoverAreaNames.get(claim.areaId) ?? `Area ${claim.areaId.slice(0, 8)}`}</p>
                      <p className="truncate text-gray-500 dark:text-gray-400">{claim.claimedByDisplayName || claim.claimedByEmail || 'Team member'}</p>
                      <p className="text-xs text-gray-500 dark:text-gray-400">Claimed {claim.claimedAt.toLocaleString()}</p>
                    </div>
                    <button type="button" onClick={() => setRecoverConfirm(claim)} className="shrink-0 rounded-xl bg-amber-500/15 px-3 py-2 text-xs font-semibold text-amber-800 dark:text-amber-200">Release</button>
                  </div>
                ))}
              </div>
            )}
            {recoverError && <p className="mt-4 text-sm text-red-600 dark:text-red-300" role="alert">{recoverError}</p>}
            <button type="button" onClick={() => setShowRecoverLocks(false)} className="soft-control mt-5 w-full rounded-xl px-4 py-3 text-sm font-semibold">Done</button>
          </div>
        </div>, document.body
      )}
      {recoverConfirm && (
        <AppConfirmDialog
          title="Release teammate's lock?"
          message={`Release the lock on ${recoverAreaNames.get(recoverConfirm.areaId) ?? 'this area'} held by ${recoverConfirm.claimedByDisplayName || recoverConfirm.claimedByEmail || 'a teammate'}?\n\nTheir unsent changes stay on their device and may need review when they sync. Confirm with them first if possible.`}
          confirmLabel={recoverBusy ? 'Releasing…' : 'Release lock'}
          danger
          onCancel={() => { if (!recoverBusy) setRecoverConfirm(null); }}
          onConfirm={() => void confirmRecoverLock()}
        />
      )}
      {pendingProjectPull && (
        <AppConfirmDialog
          title="Review Team Updates"
          message={formatPendingSharedPullMessage(pendingProjectPull)}
          confirmLabel="Apply Team Updates"
          onCancel={() => setPendingProjectPull(null)}
          onConfirm={() => void confirmProjectPull()}
        />
      )}
      <UserProfileModal open={showProfile} onClose={() => setShowProfile(false)} onSignOut={() => {
        setShowProfile(false);
        void handleMicrosoftAuthAction();
      }} />
      {infoDialog && (
        <AppMessageDialog
          title={infoDialog.title}
          message={infoDialog.message}
          onClose={() => setInfoDialog(null)}
        />
      )}
    </div>
  );
}
