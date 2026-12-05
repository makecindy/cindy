/**
 * 伙伴自有企业微信连接的扫码授权 IPC。
 *
 * 凭证只在 main 内流转: 扫码成功后直接 addBotImConnection, renderer 只拿
 * 验证链接 / 轮次与最终状态。取消发生在建连过程中时会回滚刚建好的连接。
 */
import { BrowserWindow, ipcMain } from 'electron';
import { pollWecomAppRegistration, requestWecomAppRegistration } from '@cindy/im';

import { createLogger } from '../../logger';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { throwIpcError } from '../../utils/ipcValidate';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState';
import type {
  BotImWecomRegistrationBeginResult,
  BotImWecomRegistrationStatus,
} from '../../../shared/botImConnection';
import { getJson } from '../host';
import {
  addBotImConnection,
  readBotProfileStatus,
  removeBotImConnection,
} from './botImConnectionRuntime';
import {
  cancelWecomConnectionRegistration,
  startWecomConnectionRegistration,
} from './botImWecomRegistration';

const log = createLogger('im:bot-connections');

let registered = false;

export function registerBotImWecomRegistrationIpc(): void {
  if (registered) return;
  registered = true;
  ipcMain.handle('botImConnection:wecom-registration-begin', (event, payload) => {
    assertTrustedAppRendererEvent(event);
    return beginBotImWecomRegistration(payload);
  });
  ipcMain.handle('botImConnection:wecom-registration-cancel', (event, payload) => {
    assertTrustedAppRendererEvent(event);
    const runId = (payload as { runId?: unknown } | null)?.runId;
    cancelWecomConnectionRegistration(typeof runId === 'number' ? runId : undefined);
    return { ok: true };
  });
}

async function beginBotImWecomRegistration(
  payload: unknown,
): Promise<BotImWecomRegistrationBeginResult> {
  const p = payload as { botId?: unknown } | null;
  const botId = typeof p?.botId === 'string' ? p.botId.trim() : '';
  if (!botId) throwIpcError('INVALID_PARAMS', 'botId is required');

  const status = await readBotProfileStatus(botId);
  if (status === null) throwIpcError('NOT_FOUND', 'BOT_NOT_FOUND');
  if (status !== 'active') throwIpcError('PRECONDITION_FAILED', 'BOT_INACTIVE: ' + status);

  const ownerKey = activeOwnerScopeKey();
  const stillOwner = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerKey;

  const result = await startWecomConnectionRegistration({
    request: () => requestWecomAppRegistration(getJson),
    poll: (scode) => pollWecomAppRegistration(getJson, scode),
    isCurrent: stillOwner,
    onStatus: broadcastStatus,
    commit: async (success, isCurrent) => {
      const { connection } = await addBotImConnection(
        {
          botId,
          channel: 'wecom',
          wecomBotId: success.botId,
          secret: success.secret,
        },
        { shouldProceed: isCurrent },
      );
      if (isCurrent()) return;
      await removeBotImConnection(connection.id).catch((error: unknown) => {
        log.warn('rollback cancelled wecom bot connection failed: ' + String(error));
      });
      throw new Error('CANCELLED');
    },
  });
  if (!result.ok) {
    if (result.error === 'CANCELLED') {
      throwIpcError('PRECONDITION_FAILED', 'CANCELLED');
    }
    throwIpcError('INTERNAL', result.error ?? 'WECOM_REGISTRATION_BEGIN_FAILED');
  }
  return result;
}

function broadcastStatus(status: BotImWecomRegistrationStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send('botImConnection:wecom-registration-status', status);
    }
  }
}
