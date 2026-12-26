import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { BrowserWindow, type WebContents } from 'electron';
import { inArray, isNull, and } from 'drizzle-orm';
import type { QuotaDetails } from '../../shared/autoCreation.js';
import { confirmInWindow } from '../mainConfirmation.js';
import { getDesktopSendToSessionCreateBreaker } from '../mcp-integrations/mcp-providers.js';
import { t } from '../i18n.desktop.js';
import { sessions } from '../localDb/schema.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { autoCreationStore, defaults, validDaily } from './autoCreationSettingsCore.js';

const log = desktopMakerLogger.child('auto-creation');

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
  let stage = 'read';
  try {
    assertWritable();
    const current = autoCreationStore.read();
    const change = hostDaily !== undefined ? { hostDaily } : daily !== undefined ? { daily } : undefined;
    if (change && (hostDaily !== undefined ? hostDaily !== current.hostDaily : daily !== current.daily)) {
      const next = { ...current, ...change };
      stage = 'confirm';
      const confirmed = await confirmInWindow(owner, {
        cancelText: t('settings.autoCreation.cancel'),
        confirmText: t('settings.autoCreation.apply'),
        message: daily === null ? t('settings.autoCreation.confirmOff')
          : t(hostDaily !== undefined ? 'settings.autoCreation.confirmHost' : 'settings.autoCreation.confirm').replace('{{limit}}', String(hostDaily ?? daily)),
        detail: t('settings.autoCreation.warning').replace('{{host}}', String(next.hostDaily))
          .replace('{{caller}}', next.daily === null ? t('settings.autoCreation.disabled') : String(next.daily)),
      });
      stage = 'write';
      if (confirmed) await autoCreationStore.writePatchAtomic(change, { assertWritable });
    }
    stage = 'usage';
    const breaker = getDesktopSendToSessionCreateBreaker();
    const db = tryGetDbClient();
    const ids = breaker.recentCallers();
    const rows = db && ids.length ? await db.drizzle.select({ id: sessions.id, title: sessions.title }).from(sessions)
      .where(and(inArray(sessions.id, ids), isNull(sessions.archivedAt), isNull(sessions.hiddenAt))) : [];
    assertWritable();
    return { ...autoCreationStore.read(), defaults, sessions: rows,
      ...breaker.snapshot(rows.some(row => row.id === id) ? id : undefined) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    log.warn('Automatic task creation settings unavailable', {
      stage, code: typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'unexpected_error',
    });
    throwIpcError('INTERNAL', 'Automatic task creation settings unavailable');
  }
}
