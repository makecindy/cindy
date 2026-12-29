import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { isComposerAttachmentDrag } from '@/lib/composerDrop';
import { isSessionLinkDropTarget } from '@/lib/sessionLinkDrop';
import { importCindyFile } from '@/cindy-brain/importCindyFile';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  classifyGlobalDropPath,
  markGlobalDropIntercepted,
} from '@/lib/globalDropIntercept';
import { createLogger } from '@/lib/logger';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { openNewTaskInProject } from '@/features/cc-agent/lib/newTaskEntry';
import { CINDY_MIME_TYPE, SHARE_MIME_TYPE } from '../../../shared/fileTypes';

const log = createLogger('GlobalDropImportListener');

type DragHint = 'cindy' | 'share';

export interface GlobalDropImportListenerProps {
  onOpenShareImport: (filePath: string) => void;
}

export function GlobalDropImportListener({
  onOpenShareImport,
}: GlobalDropImportListenerProps) {
  const [dragHint, setDragHint] = useState<DragHint | null>(null);
  const dragDepthRef = useRef(0);
  const interceptRef = useRef(false);
  const navigate = useNavigate();
  const { key: locationKey } = useLocation();
  const dropRevision = useRef(0);
  useLayoutEffect(() => () => { dropRevision.current += 1; }, [locationKey]);
  const { t } = useTranslation();
  const openPluginPanel = useCallback(
    (ghostId: string) => navigate(`/plugins?panel=${encodeURIComponent(ghostId)}`),
    [navigate],
  );
  const openThemes = useCallback(() => navigate('/settings?tab=appearance'), [navigate]);

  useEffect(() => {
    if (isSecondaryWindow()) return;
    let disposed = false;
    const consumePending = async () => {
      if (!getDataOwnerGeneration().dataOwnerId) return;
      const pending = await window.electronAPI.ghosts.peekPendingInstall();
      if (!disposed && pending) {
        await importCindyFile(pending, {
          t,
          openPluginPanel,
          openThemes,
        });
      }
    };
    const consume = () => {
      void consumePending().catch((err) => log.warn('consume pending cindy install failed', err));
    };
    const unsubscribeInstall = window.electronAPI.ghosts.onInstallRequested(consume);
    const unsubscribeOwner = subscribeDataOwnerGeneration(consume);
    consume();
    return () => {
      disposed = true;
      unsubscribeOwner();
      unsubscribeInstall();
    };
  }, [openPluginPanel, openThemes, t]);

  useEffect(() => {
    const hintForDrag = (dt: DataTransfer | null): DragHint | null => {
      if (!dt || dt.items.length !== 1) return null;
      const item = dt.items[0];
      if (item.kind !== 'file') return null;
      if (item.type === CINDY_MIME_TYPE) return 'cindy';
      if (item.type === SHARE_MIME_TYPE) return 'share';
      return null;
    };
    const resetDragState = () => {
      dragDepthRef.current = 0;
      interceptRef.current = false;
      setDragHint(null);
    };
    const routeComposerDrag = (e: DragEvent) => {
      if (!isComposerAttachmentDrag(e.dataTransfer)) return false;
      if (!isSessionLinkDropTarget(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
      }
      return true;
    };
    const onDragEnterCapture = (e: DragEvent) => {
      if (routeComposerDrag(e)) return;
      dragDepthRef.current += 1;
      const hint = hintForDrag(e.dataTransfer);
      if (hint) {
        interceptRef.current = true;
        setDragHint(hint);
      }
      if (interceptRef.current) e.stopPropagation();
    };
    const onDragLeaveCapture = (e: DragEvent) => {
      if (routeComposerDrag(e)) return;
      if (interceptRef.current) e.stopPropagation();
      if (dragDepthRef.current > 0) dragDepthRef.current -= 1;
      if (dragDepthRef.current === 0) {
        interceptRef.current = false;
        setDragHint(null);
      }
    };
    const onDragOverCapture = (e: DragEvent) => {
      if (routeComposerDrag(e)) return;
      if (!interceptRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const classifyDrop = (path: string, allowDirectory: boolean) => {
      const revision = dropRevision.current;
      const owner = getDataOwnerGeneration();
      void window.electronAPI.localDb.sessionShare
        .classifyPath({ path })
        .then((res) => {
          if (revision !== dropRevision.current || !isDataOwnerGenerationCurrent(owner)) return;
          if (res.kind === 'share') {
            onOpenShareImport(path);
          } else if (allowDirectory && res.kind === 'directory') {
            openNewTaskInProject(navigate, { deviceId: null, workingDir: path });
          }
        })
        .catch((err) => log.warn('classify dropped path failed', err));
    };
    const onDropCapture = (e: DragEvent) => {
      if (routeComposerDrag(e)) return;
      resetDragState();
      const files = e.dataTransfer?.files;
      if (files?.length) dropRevision.current += 1;
      if (!files || files.length !== 1) return;
      let path = '';
      try {
        path = window.electronAPI.getFilePath(files[0]);
      } catch {
        return;
      }
      if (!path) return;
      const kind = classifyGlobalDropPath(path);
      if (!kind) return;
      e.preventDefault();
      markGlobalDropIntercepted(e);
      if (kind === 'cindy') {
        void importCindyFile(path, {
          t,
          openPluginPanel,
          openThemes,
        });
        return;
      }
      classifyDrop(path, false);
    };
    const onDragOver = (e: DragEvent) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      const files = e.dataTransfer?.files;
      if (!files || files.length !== 1) return;
      let path = '';
      try {
        path = window.electronAPI.getFilePath(files[0]);
      } catch {
        return;
      }
      if (!path) return;
      if (path.toLowerCase().endsWith('.cindy')) return;
      classifyDrop(path, true);
    };
    window.addEventListener('dragenter', onDragEnterCapture, true);
    window.addEventListener('dragleave', onDragLeaveCapture, true);
    window.addEventListener('dragover', onDragOverCapture, true);
    window.addEventListener('drop', onDropCapture, true);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnterCapture, true);
      window.removeEventListener('dragleave', onDragLeaveCapture, true);
      window.removeEventListener('dragover', onDragOverCapture, true);
      window.removeEventListener('drop', onDropCapture, true);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, [confirm, navigate, onOpenShareImport, openPluginPanel, openThemes, t]);

  return (
    <>
      {dragHint && (
        <div
          className="pointer-events-none fixed inset-0 z-[100] flex items-center justify-center animate-fade-in"
          style={{
            backgroundColor: 'var(--drop-overlay-bg)',
            border: '2px dashed var(--drop-overlay-border)',
          }}
        >
          <div
            className="rounded-full border px-4 py-2 text-13"
            style={{
              backgroundColor: 'var(--surface-elevated)',
              borderColor: 'var(--border-default)',
              color: 'var(--text-primary)',
            }}
          >
            {t(dragHint === 'cindy' ? 'globalDrop.cindyHint' : 'globalDrop.cshareHint')}
          </div>
        </div>
      )}
    </>
  );
}
