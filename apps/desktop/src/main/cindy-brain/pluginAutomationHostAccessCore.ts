import { eq } from 'drizzle-orm';
import { getActiveAppSession } from '../appSessionState.js';
import { getCurrentDbClientUserId, getDbClient } from '../localDb/client/current.js';
import * as localDbSchema from '../localDb/schema.js';
import type { AutomationHostChoice, PluginAutomationAccountFactory } from '../device-link/pluginAutomationHostCore.js';
import type { InstalledGhost } from '../../shared/ghost.js';
import type { AutomationHostSelectionChoice } from './deviceSyncSlot.js';

export interface AutomationHostConfirmDialog {
  title: string;
  message: string;
  confirmText: string;
  cancelText: string;
}

export interface PluginAutomationHostAccessPorts {
  account: PluginAutomationAccountFactory;
  confirm(ghost: InstalledGhost, dialog: AutomationHostConfirmDialog, current: () => boolean): Promise<boolean | null>;
  t(key: string): string;
}

export function createPluginAutomationHostAccess(ports: PluginAutomationHostAccessPorts) {
  let choiceOpen = false;
  return async function accessPluginAutomationHost(
    ghost: InstalledGhost,
    key: string,
    choice: AutomationHostSelectionChoice | null,
    current: () => boolean,
    confirm: boolean,
  ) {
    const account = ports.account(key, current);
    let role: AutomationHostChoice;
    try { role = await account.read(); }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return { ok: false, errorCode: 'AUTOMATION_SERVICE_PENDING' };
      return { ok: false, errorCode: 'AUTOMATION_HOST_UNAVAILABLE' };
    }
    if (!current()) return { ok: false, errorCode: 'SYNC_OFFLINE' };
    const toHost = (selection: AutomationHostChoice) => ({
      ...selection,
      deviceId: selection.isPrimary ? account.deviceId ?? null : selection.deviceId ?? null,
    });
    const previousHost = choice ? toHost(role) : undefined;
    if (choice) {
      if (choice.revision !== role.revision) return { ok: false, errorCode: 'HOST_CHOICE_CHANGED' };
      const { targetDeviceId, targetDeviceName, clearAnyDevice, useThisDevice, revision } = choice;
      const crossDevice = targetDeviceId !== undefined || clearAnyDevice === true;
      const select = crossDevice
        ? account.prepareCrossDeviceSelection(role, { targetDeviceId, clearAnyDevice })
        : () => account.select(revision, useThisDevice);
      if (!select) return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' };
      if (choiceOpen) return { ok: false, errorCode: 'HOST_NOT_READY' };
      choiceOpen = true;
      try {
        if (confirm) {
          const messageKey = targetDeviceId
            ? 'settings.ghosts.detail.automationHostSelectOther'
            : clearAnyDevice
              ? 'settings.ghosts.detail.automationHostClearCurrent'
              : useThisDevice
                ? 'settings.ghosts.detail.automationHostSelect'
                : 'settings.ghosts.detail.automationHostClear';
          const deviceLabel = targetDeviceName || targetDeviceId?.slice(0, 8) || '';
          const message = ports.t(messageKey).replace(/\{\{(device|name)\}\}/g,
            (_, field: string) => field === 'device' ? deviceLabel : ghost.manifest.name);
          const confirmed = await ports.confirm(ghost, {
            title: message,
            message,
            confirmText: ports.t('commonUi.confirmDialog.confirm'),
            cancelText: ports.t('commonUi.confirmDialog.cancel'),
          }, current);
          if (confirmed === null) return { ok: false, errorCode: 'HOST_NOT_READY' };
          if (!confirmed) return { ok: false, errorCode: 'CANCELLED' };
        }
        if (!current()) return { ok: false, errorCode: 'SYNC_OFFLINE' };
        try {
          role = await select();
        } catch (err) {
          const statusCode = (err as { statusCode?: number }).statusCode;
          if (statusCode === 409) return { ok: false, errorCode: 'HOST_CHOICE_CHANGED' };
          if (crossDevice && statusCode === 400) {
            return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' };
          }
          if (targetDeviceId !== undefined && statusCode === 403) {
            return { ok: false, errorCode: 'TARGET_UNAVAILABLE' };
          }
          return { ok: false, errorCode: 'AUTOMATION_HOST_RESULT_UNKNOWN' };
        }
        if (!confirm) {
          try {
            role = await account.read();
            if (!role.isPrimary) return { ok: false, errorCode: 'HOST_CHOICE_CHANGED' };
          } catch { return { ok: false, errorCode: 'AUTOMATION_HOST_RESULT_UNKNOWN' }; }
        }
      } finally { choiceOpen = false; }
    }
    if (!current()) return { ok: false, errorCode: 'SYNC_OFFLINE' };
    if (getCurrentDbClientUserId() !== getActiveAppSession().dataOwnerId) return { ok: false, errorCode: 'HOST_NOT_READY' };
    const schedules = localDbSchema.schedules;
    const rows = await getDbClient().drizzle.select({ id: schedules.id, name: schedules.name, status: schedules.status })
      .from(schedules).where(eq(schedules.primaryHostKey, key));
    const localSchedule = rows.some(r => r.status === 'active') ? 'active' : rows.some(r => r.status === 'paused') ? 'paused' : rows.length ? 'expired' : 'none';
    return { ok: true, ...toHost(role), localSchedule,
      ...(!confirm ? { schedules: rows, ...(previousHost ? { previousHost } : {}) } : {}) };
  };
}
