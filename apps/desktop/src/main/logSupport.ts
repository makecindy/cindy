import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { app, dialog, shell, type MenuItemConstructorOptions } from 'electron';

import { createLogger, getLogDir } from './logger';
import { t } from './i18n.desktop';

const log = createLogger('log-support');

/** Uses the active logger destination, including isolated/dev instances; requires no auth or DB. */
export async function openLogsDirectory(): Promise<{ success: boolean }> {
  try {
    const directory = getLogDir() || path.join(app.getPath('userData'), 'logs');
    await mkdir(directory, { recursive: true });
    const error = await shell.openPath(directory);
    if (error) {
      log.warn('could not open logs directory', error);
      return { success: false };
    }
    return { success: true };
  } catch (error) {
    log.warn('could not open logs directory', error);
    return { success: false };
  }
}

/**
 * Self-help recovery entry for damaged/unverifiable PI Subagent state blocking login.
 * Derives the path solely from userData (never renderer input) and opens the
 * nearest existing non-symlink directory without mutating or deleting user files.
 */
export async function openSubagentRunsDirectory(): Promise<{ success: boolean }> {
  try {
    const userData = app.getPath('userData');
    const candidates = [
      path.join(userData, 'pi-agent-home', 'runtime', 'pi-subagent-runs'),
      path.join(userData, 'pi-agent-home', 'runtime'),
      path.join(userData, 'pi-agent-home'),
      userData,
    ];
    let target: string | null = null;
    for (const candidate of candidates) {
      try {
        const stat = await lstat(candidate);
        if (!stat.isSymbolicLink() && stat.isDirectory()) {
          target = candidate;
          break;
        }
      } catch {
        // Walk up to the nearest existing directory without mutating user data.
      }
    }
    if (!target) {
      log.warn('could not locate subagent runs directory');
      return { success: false };
    }
    const error = await shell.openPath(target);
    if (error) {
      log.warn('could not open subagent runs directory', error);
      return { success: false };
    }
    return { success: true };
  } catch (error) {
    log.warn('could not open subagent runs directory', error);
    return { success: false };
  }
}

/** Native escape hatch: remains usable when the renderer cannot receive menu commands. */
export function createOpenLogsMenuItem(): MenuItemConstructorOptions {
  return {
    label: t('credentialStore.dialog.openLogs'),
    click: () => {
      void (async () => {
        const result = await openLogsDirectory();
        if (!result.success) {
          await dialog.showMessageBox({
            type: 'error',
            title: t('logSupport.title'),
            message: t('settings.about.openLogsDirError'),
            buttons: [t('logSupport.close')],
          });
        }
      })().catch((error) => log.warn('could not show logs directory error', error));
    },
  };
}
