import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { remoteSessionStore } from './remoteSessionStore';
import {
  applyRemoteProjectArchive,
  previewRemoteProjectArchive,
  type ProjectArchiveAction,
} from './projectArchive';

export interface RunProjectArchiveInput {
  deviceId: string;
  deviceName?: string | null;
  directory: string;
  projectTitle: string;
  action: ProjectArchiveAction;
  onCompleted?: (succeededCount: number) => void;
}

/**
 * Shared mobile workflow for whole-project archive / unarchive (`local-db:sessions:project-archive`).
 * Previews eligible & skipped tasks on the controlled host, prompts native confirmation,
 * applies sequentially, and patches `remoteSessionStore` immediately.
 */
export function useProjectArchiveAction() {
  const { t } = useTranslation();
  const { invoke } = useDeviceLink();
  const [busy, setBusy] = useState(false);
  const lockRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const run = useCallback(
    async ({ deviceId, deviceName, directory, projectTitle, action, onCompleted }: RunProjectArchiveInput) => {
      if (lockRef.current || !deviceId || !directory) return;
      const owner = getMobileAuthOwner();
      const isActive = () => mountedRef.current && isMobileAuthOwnerCurrent(owner);
      lockRef.current = true;
      setBusy(true);
      try {
        const preview = await previewRemoteProjectArchive({
          invoke,
          deviceId,
          directory,
          action,
          isCurrent: isActive,
        });
        if (!isActive()) return;
        if (!preview.ok) {
          Alert.alert(
            t('devices.list.alert.actionFailed'),
            t(
              preview.unsupported
                ? 'devices.list.projectArchive.unsupported'
                : 'devices.list.projectArchive.previewFailed',
            ),
          );
          return;
        }

        const { eligible, skippedPinned, skippedRunning, skippedAttached, dirtyWorktreeCount } =
          preview.summary;

        if (eligible.length === 0) {
          const emptyKey =
            action === 'unarchive'
              ? 'devices.list.projectArchive.unarchiveEmpty'
              : skippedRunning > 0 && skippedPinned > 0
                ? 'devices.list.projectArchive.allPinnedOrRunning'
                : skippedRunning > 0
                  ? 'devices.list.projectArchive.allRunning'
                  : skippedPinned > 0
                    ? 'devices.list.projectArchive.allPinned'
                    : 'devices.list.projectArchive.archiveEmpty';
          Alert.alert(
            t(
              action === 'archive'
                ? 'devices.list.projectArchive.archiveTitle'
                : 'devices.list.projectArchive.unarchiveTitle',
            ),
            t(emptyKey),
          );
          return;
        }

        const skipParts: string[] = [];
        if (skippedRunning > 0) {
          skipParts.push(t('devices.list.projectArchive.skipRunning', { count: skippedRunning }));
        }
        if (skippedPinned > 0) {
          skipParts.push(t('devices.list.projectArchive.skipPinned', { count: skippedPinned }));
        }
        if (skippedAttached > 0) {
          skipParts.push(t('devices.list.projectArchive.skipAttached', { count: skippedAttached }));
        }
        const skipText = skipParts.join(t('devices.list.projectArchive.skipSeparator'));
        const trimmedDevice = deviceName?.trim();
        const projectDisplay = trimmedDevice ? `${projectTitle} · ${trimmedDevice}` : projectTitle;

        let description =
          action === 'unarchive'
            ? t('devices.list.projectArchive.unarchiveDescription', {
                name: projectDisplay,
                count: eligible.length,
              })
            : skipText
              ? t('devices.list.projectArchive.archiveDescriptionWithSkip', {
                  name: projectDisplay,
                  count: eligible.length,
                  skip: skipText,
                })
              : t('devices.list.projectArchive.archiveDescription', {
                  name: projectDisplay,
                  count: eligible.length,
                });

        if (action === 'archive' && dirtyWorktreeCount > 0) {
          description += `\n\n${t('devices.list.projectArchive.dirtyWorktreeWarning', {
            count: dirtyWorktreeCount,
          })}`;
        }

        const confirmed = await new Promise<boolean>((resolve) => {
          Alert.alert(
            action === 'archive'
              ? t('devices.list.projectArchive.archiveTitle')
              : t('devices.list.projectArchive.unarchiveTitle'),
            description,
            [
              { text: t('shared.cancel'), style: 'cancel', onPress: () => resolve(false) },
              {
                text: t(
                  action === 'archive'
                    ? 'devices.list.projectArchive.archiveConfirm'
                    : 'devices.list.projectArchive.unarchiveConfirm',
                ),
                style: action === 'archive' ? 'destructive' : 'default',
                onPress: () => resolve(true),
              },
            ],
            { cancelable: true, onDismiss: () => resolve(false) },
          );
        });

        if (!confirmed || !isActive()) return;

        const result = await applyRemoteProjectArchive({
          invoke,
          deviceId,
          directory,
          action,
          members: eligible,
          isCurrent: () => isMobileAuthOwnerCurrent(owner),
          onMemberUpdated: (sessionId, nextStatus) => {
            remoteSessionStore.applySessionPatch(deviceId, sessionId, { status: nextStatus });
          },
        });
        if (!isActive()) return;

        if (result.succeededIds.length > 0) {
          onCompleted?.(result.succeededIds.length);
        }

        if (result.failedIds.length > 0) {
          Alert.alert(
            t('devices.list.alert.actionFailed'),
            t(
              action === 'archive'
                ? 'devices.list.projectArchive.archivePartialFailure'
                : 'devices.list.projectArchive.unarchivePartialFailure',
              { ok: result.succeededIds.length, fail: result.failedIds.length },
            ),
          );
        }
      } finally {
        lockRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    },
    [invoke, t],
  );

  return { busy, run };
}
