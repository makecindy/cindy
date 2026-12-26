import i18next from 'i18next';
import zh from '../../../renderer/i18n/locales/zh-CN/common.json';
import { beforeAll as setUpLocale } from 'vitest';
setUpLocale(async () => {
  await i18next.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zh } },
    interpolation: { escapeValue: false },
  });
});
import { describe, expect, it } from 'vitest';
import { miniLocalSendFailure } from '../tasks';
import { createIpcError } from '../../../shared/ipc-errors';
import { miniSendErrorText } from '../../../renderer/cat-mini-text';
import { SHADOWED_COMPANION_INPUT_MESSAGE } from '../../../shared/companionCloud';

describe('desktop cat send failures are explained', () => {
  it('names a companion that now runs on its main computer', () => {
    expect(
      i18next.t(
        miniLocalSendFailure({
          errorCode: 'AGENT_NOT_READY',
          message: SHADOWED_COMPANION_INPUT_MESSAGE,
        }),
      ),
    ).toContain('主电脑');
  });

  it('maps host error codes to actionable text', () => {
    expect(i18next.t(miniLocalSendFailure({ errorCode: 'HOST_NOT_READY' }))).toBe(
      '伙伴暂时还没准备好，请稍后重试',
    );
    expect(i18next.t(miniLocalSendFailure({ errorCode: 'NOT_FOUND' }))).toContain('找不到');
    expect(i18next.t(miniLocalSendFailure({ errorCode: 'SOMETHING_NEW' }))).toBe('发送失败');
  });

  it('unwraps Electron IPC errors for the floating notice and keeps the draft hint', () => {
    const ipc = new Error(
      "Error invoking remote method 'cat-mini:action': Error: [DELIVERY_FAILED] 伙伴所在的电脑已离线，连上后再发",
    );
    expect(miniSendErrorText(ipc)).toBe('伙伴所在的电脑已离线，连上后再发（草稿已保留）');
    expect(miniSendErrorText(ipc, true)).toBe('伙伴所在的电脑已离线，连上后再发（可重发语音）');
    expect(miniSendErrorText(createIpcError('INVALID_PARAMS', '消息内容无效'))).toBe('消息内容无效（草稿已保留）');
    expect(miniSendErrorText(new Error('internal path'))).toBe('发送失败（草稿已保留）');
    expect(miniSendErrorText(undefined)).toBe('发送失败（草稿已保留）');
  });
});
