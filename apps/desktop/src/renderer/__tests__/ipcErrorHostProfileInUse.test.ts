import { describe, expect, it } from 'vitest';

import { createIpcError } from '../../shared/ipc-errors';
import { hostProfileInUseI18nKey, mapIpcErrorToI18nKey } from '../../shared/ipcError';
import { SUPPORTED_LOCALES } from '../../shared/locale';
import { createMainI18n } from '../../main/i18n';
import { providerManagementErrorKey } from '@/features/provider-group/providerManagement';
import { i18n } from '@/i18n';

const WRAP = (text: string) => new Error(`Error invoking remote method 'maker:sessions:set-model': Error: ${text}`);
const KEYS = ['logic.errors.hostProfileInUseByDesktop', 'logic.errors.hostProfileInUseByDesktopRetry',
  'logic.errors.hostProfileInUseByDesktopAtStart', 'ipcError.PRECONDITION_FAILED', 'ipcError.DEVICE_LINK_NOT_CONNECTED'];

describe('mapIpcErrorToI18nKey · a Host refusal while a desktop app uses its data', () => {
  it('maps the marked refusal in every form it reaches a caller', () => {
    const running = 'HOST_PROFILE_IN_USE_BY_DESKTOP: In use by the desktop app.';
    const atStart = 'HOST_PROFILE_IN_USE_BY_DESKTOP_AT_START: Quit that app, then restart the Host.';
    for (const err of [new Error(`[PRECONDITION_FAILED] ${running}`), WRAP(`[PRECONDITION_FAILED] ${running}`),
      createIpcError('PRECONDITION_FAILED', running), `[PRECONDITION_FAILED] ${running}`]) {
      expect(mapIpcErrorToI18nKey(err)).toBe('logic.errors.hostProfileInUseByDesktopRetry');
    }
    for (const err of [new Error(`[PRECONDITION_FAILED] ${atStart}`), WRAP(`[PRECONDITION_FAILED] ${atStart}`),
      createIpcError('PRECONDITION_FAILED', atStart)]) {
      expect(mapIpcErrorToI18nKey(err)).toBe('logic.errors.hostProfileInUseByDesktopAtStart');
    }
    expect(hostProfileInUseI18nKey(WRAP(`[PRECONDITION_FAILED] ${running}`), 'send')).toBe('logic.errors.hostProfileInUseByDesktop');
    expect(hostProfileInUseI18nKey(WRAP(`[PRECONDITION_FAILED] ${atStart}`), 'send')).toBe('logic.errors.hostProfileInUseByDesktopAtStart');
  });

  it('leaves every other error on the key it had before', () => {
    const cases: Array<[unknown, string, { namespace?: string; fallback?: string }?]> = [
      [new Error('[PRECONDITION_FAILED] The Host account is not ready'), 'ipcError.PRECONDITION_FAILED'],
      [WRAP('[PRECONDITION_FAILED] The Host account is not ready'), 'ipcError.PRECONDITION_FAILED'],
      [new Error('[PRECONDITION_FAILED] blocked: see HOST_PROFILE_IN_USE_BY_DESKTOP: docs'), 'ipcError.PRECONDITION_FAILED'],
      [new Error('[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOPX: not the marker'), 'ipcError.PRECONDITION_FAILED'],
      [new Error('[INTERNAL] HOST_PROFILE_IN_USE_BY_DESKTOP: x'), 'ipcError.INTERNAL'],
      [createIpcError('NOT_FOUND', 'Source task is unavailable'), 'ipcError.NOT_FOUND'],
      [WRAP('[PERMISSION_DENIED] The Host refused this window'), 'ipcError.PERMISSION_DENIED'],
      [new Error('PRECONDITION_FAILED HOST_PROFILE_IN_USE_BY_DESKTOP: no brackets'), 'ipcError.unknown'],
      [WRAP('network down'), 'ipcError.unknown'],
      ['not an error', 'ipcError.unknown'],
      [new Error('[NOT_FOUND] gone'), 'settings.x.NOT_FOUND', { namespace: 'settings.x' }],
      [new Error('plain'), 'settings.fallback', { fallback: 'settings.fallback' }],
    ];
    for (const [err, key, options] of cases) expect(mapIpcErrorToI18nKey(err, options)).toBe(key);
  });

  it('has the words in all 12 languages, read the way the renderer and main each read them', async () => {
    await i18n.loadLanguages([...SUPPORTED_LOCALES]);
    expect(mapIpcErrorToI18nKey(new Error('[DEVICE_LINK_NOT_CONNECTED] Provider share authority unavailable')))
      .toBe('ipcError.DEVICE_LINK_NOT_CONNECTED');
    expect(providerManagementErrorKey(WRAP('[DEVICE_LINK_NOT_CONNECTED] Provider share authority unavailable'), false))
      .toBe('ipcError.DEVICE_LINK_NOT_CONNECTED');
    for (const locale of SUPPORTED_LOCALES) {
      const main = createMainI18n(() => [locale]);
      const internal = i18n.getResource(locale, 'common', 'ipcError.INTERNAL');
      for (const key of KEYS) {
        const text = i18n.getResource(locale, 'common', key);
        expect(typeof text === 'string' && text.trim().length > 0, `${locale} ${key} in the renderer`).toBe(true);
        expect(i18n.getFixedT(locale)(key)).toBe(text);
        expect(main.t(key), `${locale} ${key} in main`).toBe(text);
        if (key === 'ipcError.DEVICE_LINK_NOT_CONNECTED') expect(text).not.toBe(internal);
      }
    }
  });
});
