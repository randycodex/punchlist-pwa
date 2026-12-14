'use client';

import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { useMicrosoftAuth } from '@/contexts/MicrosoftAuthContext';
import { useCollaborationAuth } from '@/contexts/CollaborationAuthContext';
import { useSyncStatus } from '@/contexts/SyncStatusContext';
import {
  createProject, getAllProjects, saveDownloadedProjectIfUnchanged,
} from '@/lib/db';
import { hasProjectCaptureDrafts } from '@/lib/captureJournal';
import {
  getSharedProjectSnapshot, listMySharedProjects,
} from '@/lib/collaboration';
import { findPreferredLocalSharedProject } from '@/features/collaboration/sharedProjectDirectoryLocal';
import {
  loadPendingSyncState, restorePendingSyncStateFromDurableStorage,
  pausePendingSyncAutoRetry,
} from '@/lib/pendingSync';
import { mergePersonalProjectsFromOneDrive, restoreMissingProjectsFromOneDrive } from '@/lib/oneDriveSync';
import { runManualOneDriveSync } from './runManualOneDriveSync';
import { refreshSharedProject } from './refreshSharedProject';
import { flushPendingSharedAreaSyncs } from '@/lib/collaboration/sharedAreaSyncQueue';
import { flushPendingSharedProjectMetadataSyncs } from '@/lib/collaboration/sharedProjectMetadataSyncQueue';
import { registerLocalMediaRecovery } from '@/lib/localMediaRecovery';
import { recoverLocalTeamAttachments } from './recoverLocalTeamAttachments';
import { createRefreshScheduler } from './refreshScheduler';
import { SHARED_UPDATE_AVAILABLE_EVENT } from '@/lib/collaboration/sharedUpdateEvents';

// Browser databases are independent. Use the existing account cloud stores as
// the bridge, without automatically resolving conflicting or unsent work.
export default function AccountSync() {
  const pathname = usePathname();
  const microsoft = useMicrosoftAuth();
  const collaboration = useCollaborationAuth();
  const sync = useSyncStatus();
  const latest = useRef({ pathname, microsoft, collaboration, sync });
  useEffect(() => { latest.current = { pathname, microsoft, collaboration, sync }; });

  useEffect(() => {
    const userId = collaboration.user?.id;
    const email = microsoft.accountEmail;
    if (!collaboration.isSignedIn || !userId) return;
    let active = true;
    const canApply = () => active && latest.current.collaboration.isSignedIn
      && latest.current.collaboration.user?.id === userId && latest.current.microsoft.accountEmail === email;
    const unregister = registerLocalMediaRecovery((projectId, areaId) =>
      recoverLocalTeamAttachments(projectId, canApply, areaId));
    return () => { active = false; unregister(); };
  }, [collaboration.isSignedIn, collaboration.user?.id, microsoft.accountEmail]);

  useEffect(() => {
    let active = true;
    let running = false;
    let nextDiscovery = 0;
    let lastActivity = Date.now();
    const changedProjects = new Set<string>();
    let retryAfter = 0;
    let oneDriveRunning = false;
    let oneDriveRetryAfter = 0;
    const manualTransferInProgress = () => latest.current.sync.status === 'syncing'
      || Boolean(latest.current.sync.sharedTransferStatus);

    function notify(projectId: string) {
      window.dispatchEvent(new CustomEvent('punchlist-project-synced', { detail: { projectId } }));
    }

    // OneDrive may take minutes on a weak connection. Its independent lifecycle
    // must not hold up the next team refresh or team-sync completion.
    async function runOneDrive(state: typeof latest.current, sameAccount: () => boolean, canPull: () => boolean) {
      if (oneDriveRunning || !sameAccount() || !navigator.onLine || document.visibilityState === 'hidden'
        || manualTransferInProgress()
        || Date.now() < oneDriveRetryAfter) return;
      oneDriveRunning = true;
      try {
        if (!state.microsoft.isSignedIn || !sameAccount()) return;
        const pending = loadPendingSyncState();
        const discover = canPull() && Date.now() >= nextDiscovery;
        if (!pending.projectIds.length && !discover) return;
        const token = await state.microsoft.ensureAccessToken({ interactive: false });
        if (!token || !sameAccount()) return;
        const projects = await getAllProjects();
        const dirty = new Set(pending.projectIds);
        // Send dirty projects first. A paused queue must not starve clean projects.
        async function backUpPending(accessToken: string) {
          if (!sameAccount() || pending.autoRetryPaused
            || manualTransferInProgress()
            || (pending.retryNotBefore && new Date(pending.retryNotBefore).getTime() > Date.now())) return;
          const queuedIds = projects.filter((project) => dirty.has(project.id)
            && (!project.sharedProjectId || !project.deletedAt)).map((project) => project.id);
          if (!queuedIds.length) return;
          const result = await runManualOneDriveSync({ ensureAccessToken: async () => accessToken,
            scope: 'selected', projectIds: queuedIds });
          if (!sameAccount() || manualTransferInProgress()) return;
          if (result.status === 'conflict') {
            state.sync.setSyncConflicts(result.conflicts);
            pausePendingSyncAutoRetry();
          }
          state.sync.setStatus(result.status === 'success'
            ? loadPendingSyncState().projectIds.length || loadPendingSyncState().fullSyncNeeded ? 'pending' : 'idle'
            : result.status === 'needs-auth' ? 'needs-auth' : 'pending');
          if (result.status !== 'success') oneDriveRetryAfter = Date.now() + 60_000;
        }
        await backUpPending(token);
        if (discover && canPull() && navigator.onLine && !document.hidden) {
          nextDiscovery = Date.now() + 180_000;
          const personal = projects.filter((project) => !project.sharedProjectId && !project.deletedAt);
          if (canPull() && !pending.fullSyncNeeded) {
            const cleanIds: string[] = [];
            for (const project of personal) {
              if (!dirty.has(project.id) && !await hasProjectCaptureDrafts(project.id)) cleanIds.push(project.id);
            }
            if (cleanIds.length) {
              const merged = await mergePersonalProjectsFromOneDrive(token, cleanIds, { canApply: canPull });
              [...merged.updatedLocalProjectIds, ...merged.archivedLocalProjectIds].forEach(notify);
            }
          }
          if (canPull()) {
            const restored = await restoreMissingProjectsFromOneDrive(token, { downloadOnly: true, canApply: canPull });
            restored.restoredProjectIds.forEach(notify);
          }
        }
      } catch (error) {
        oneDriveRetryAfter = Date.now() + 60_000;
        console.info('Account backup deferred; local work was kept:', error);
      } finally { oneDriveRunning = false; }
    }

    async function run() {
      const state = latest.current;
      if (!active || running || !navigator.onLine || document.visibilityState === 'hidden'
        || state.sync.status === 'syncing' || state.sync.sharedTransferStatus
        || state.sync.localSaveStatus !== 'saved' || Date.now() < retryAfter) return;
      if (!state.microsoft.isSignedIn && !state.collaboration.isSignedIn) return;
      running = true;
      const accountEmail = state.microsoft.accountEmail;
      const userId = state.collaboration.user?.id;
      const sameAccount = () => active && latest.current.microsoft.accountEmail === accountEmail
        && latest.current.collaboration.user?.id === userId;
      // Pulls may refresh list pages; editors retain their in-memory working
      // copy. An area also checks for a clean download before its initial load.
      const canPull = () => sameAccount()
        && latest.current.pathname === state.pathname
        && (state.pathname === '/' || /^\/project\/[^/]+\/?$/.test(state.pathname))
        && latest.current.sync.status !== 'syncing'
        && !latest.current.sync.sharedTransferStatus
        && !(document.activeElement instanceof HTMLElement
          && (document.activeElement.matches('input, textarea, select') || document.activeElement.isContentEditable));
      try {
        await restorePendingSyncStateFromDurableStorage();
        if (state.collaboration.isSignedIn && sameAccount()) {
          try {
            await flushPendingSharedAreaSyncs();
            if (sameAccount()) await flushPendingSharedProjectMetadataSyncs();
          } catch (error) { console.info('Saved Team changes remain queued:', error); }
        }

        if (state.collaboration.isSignedIn && userId && canPull()) {
          try {
            const targets = [...changedProjects];
            changedProjects.clear();
            const home = state.pathname === '/';
            let projects = home && !targets.length ? await getAllProjects() : [];
            if (home && !targets.length) {
              for (const entry of await listMySharedProjects()) {
                if (!canPull()) break;
                // Reconnection, Trash, ID collisions, and local detached work
                // require the existing explicit review flow.
                if (findPreferredLocalSharedProject(projects, entry)
                  || projects.some((project) => project.id === entry.localProjectId)) continue;
                const seed = { ...createProject(entry.projectName), id: entry.localProjectId,
                  sharedProjectId: entry.projectId, sharedProjectLinkedAt: new Date() };
                try {
                  const downloaded = await getSharedProjectSnapshot(seed);
                  if (await saveDownloadedProjectIfUnchanged(downloaded.project, null, { canApply: canPull })) {
                    projects = [...projects, downloaded.project];
                    notify(downloaded.project.id);
                  }
                } catch (error) { console.info('Team project download deferred:', error); }
              }
            }
            const ids = home
              ? targets.length ? targets : projects.filter(p => !p.deletedAt && p.sharedProjectId).map(p => p.id)
              : [state.pathname.split('/')[2]];
            for (const projectId of ids) {
              if (!canPull()) break;
              try {
                const result = await refreshSharedProject(projectId, canPull);
                if (result === 'review') state.sync.markSharedUpdateAvailable(projectId, { refresh: false });
                if (result === 'current' || result === 'updated') state.sync.clearSharedUpdateAvailable(projectId);
                if (result === 'updated') notify(projectId);
              } catch (error) { console.info('Team project refresh deferred:', error); }
            }
          } catch (error) {
            console.info('Team refresh deferred; personal sync can continue:', error);
          }
        }
        void runOneDrive(state, sameAccount, canPull);
      } catch (error) {
        retryAfter = Date.now() + 60_000;
        console.info('Account sync deferred; local work was kept:', error);
      } finally { running = false; }
    }

    const scheduler = createRefreshScheduler(run);
    const schedule = () => scheduler.schedule(3_000);
    const refreshSoon = () => scheduler.schedule();
    schedule();
    const activity = () => { lastActivity = Date.now(); };
    const realtime = (event: Event) => {
      const id = (event as CustomEvent<{ projectId?: string }>).detail?.projectId;
      if (id) changedProjects.add(id);
      refreshSoon();
    };
    const resume = () => {
      if (navigator.onLine && document.visibilityState !== 'hidden') {
        activity();
        scheduler.schedule(0);
      }
    };
    let lastPoll = Date.now();
    const interval = setInterval(() => {
      const now = Date.now();
      const cadence = now - lastActivity < 120_000 ? 60_000 : 180_000;
      if (navigator.onLine && document.visibilityState !== 'hidden' && now - lastPoll >= cadence) {
        lastPoll = now;
        refreshSoon();
      }
    }, 60_000);
    window.addEventListener('pointerdown', activity);
    window.addEventListener('keydown', activity);
    window.addEventListener('online', resume);
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('punchlist-local-save-status', schedule);
    window.addEventListener(SHARED_UPDATE_AVAILABLE_EVENT, realtime);
    window.addEventListener('punchlist-team-sync-completed', refreshSoon);
    return () => {
      active = false;
      scheduler.dispose();
      clearInterval(interval);
      window.removeEventListener('pointerdown', activity);
      window.removeEventListener('keydown', activity);
      window.removeEventListener('online', resume);
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('punchlist-local-save-status', schedule);
      window.removeEventListener(SHARED_UPDATE_AVAILABLE_EVENT, realtime);
      window.removeEventListener('punchlist-team-sync-completed', refreshSoon);
    };
  }, [microsoft.isSignedIn, microsoft.accountEmail, collaboration.isSignedIn, collaboration.user?.id]);
  return null;
}
