import { activeOwnerScopeKey, ownerScopedUserDataPath, isAppSessionBoundaryPending } from '../appSessionState.js';
import { BrowserWindow, dialog, type WebContents } from 'electron';
import { inArray, isNull, and } from 'drizzle-orm';
import { DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS as limits } from '@cindy/mcps';
import type { QuotaDetails } from '../../shared/autoCreation.js';
import { t } from '../i18n.desktop.js';
import { sessions } from '../localDb/schema.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile } from './override-settings-file.js';

function validDaily(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

const log = desktopMakerLogger.child('auto-creation');
const defaults = { daily: limits.callerDailyLimit, hostDaily: limits.hostDailyLimit };
export const autoCreationStore = createOverrideSettingsFile<Pick<QuotaDetails, 'daily' | 'hostDaily'>>({
  filePath: () => ownerScopedUserDataPath('auto-creation.json'),
  scopeKey: activeOwnerScopeKey,
  label: 'auto-creation', log,
  defaults,
  normalize(raw) {
    const { daily, hostDaily } = (raw ?? {}) as Record<string, unknown>;
    return {
      daily: daily === null || validDaily(daily) ? daily : limits.callerDailyLimit,
      hostDaily: validDaily(hostDaily) ? hostDaily : limits.hostDailyLimit,
    };
  },
});

export async function autoCreationDialog(sender: WebContents, input: Record<string, unknown>): Promise<QuotaDetails> {
  const owner = BrowserWindow.fromWebContents(sender);
  if (!owner) throwIpcError('INVALID_PARAMS', 'Missing window');
  const id = input.sessionId === undefined ? undefined : requireString(input.sessionId, 'sessionId');
  const { daily, hostDaily } = input;
  if ((hostDaily !== undefined && (!validDaily(hostDaily) || daily !== undefined)) ||
      (daily !== undefined && daily !== null && !validDaily(daily))) throwIpcError('INVALID_PARAMS', 'Invalid daily limit');
  const scope = activeOwnerScopeKey();
  const assertWritable = () => {
    if (isAppSessionBoundaryPending() || scope !== activeOwnerScopeKey()) throw new Error('Account changed');
  };
  try {
    assertWritable();
    const current = autoCreationStore.read();
    const change = hostDaily !== undefined ? { hostDaily } : daily !== undefined ? { daily } : undefined;
    if (change && (hostDaily !== undefined ? hostDaily !== current.hostDaily : daily !== current.daily)) {
      const next = { ...current, ...change };
      const answer = await dialog.showMessageBox(owner, {
        type: 'warning', defaultId: 0, cancelId: 0,
        buttons: [t('settings.autoCreation.cancel'), t('settings.autoCreation.apply')],
        message: daily === null ? t('settings.autoCreation.confirmOff')
          : t(hostDaily !== undefined ? 'settings.autoCreation.confirmHost' : 'settings.autoCreation.confirm').replace('{{limit}}', String(hostDaily ?? daily)),
        detail: t('settings.autoCreation.warning').replace('{{host}}', String(next.hostDaily))
          .replace('{{caller}}', next.daily === null ? t('settings.autoCreation.disabled') : String(next.daily)),
      });
      if (answer.response === 1) await autoCreationStore.writePatchAtomic(change, { assertWritable });
    }
    const { getDesktopSendToSessionCreateBreaker } = await import('../mcp-integrations/mcp-providers.js');
    const breaker = getDesktopSendToSessionCreateBreaker();
    const db = tryGetDbClient();
    const ids = breaker.recentCallers();
    const rows = db && ids.length ? await db.drizzle.select({ id: sessions.id, title: sessions.title }).from(sessions)
      .where(and(inArray(sessions.id, ids), isNull(sessions.archivedAt), isNull(sessions.hiddenAt))) : [];
    assertWritable();
    return { ...autoCreationStore.read(), defaults, sessions: rows,
      ...breaker.snapshot(rows.some(row => row.id === id) ? id : undefined) };
  } catch {
    log.warn('Automatic task creation settings unavailable');
    throwIpcError('INTERNAL', 'Automatic task creation settings unavailable');
  }
}
