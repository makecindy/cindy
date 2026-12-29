import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectAnalyticsSettings } from '../analyticsSettingsCore';

describe('legacy consent migration window guards', () => {
  const authSource = readFileSync(resolve(process.cwd(), 'src/main/authManager.ts'), 'utf8').replace(
    /\r\n/g,
    '\n',
  );
  const serviceSource = readFileSync(
    resolve(process.cwd(), 'src/main/analyticsSettingsService.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('hasNoPersistedAuthCredentials 覆盖 initialize 会消费的两个凭证 key', () => {
    const start = authSource.indexOf('export function hasNoPersistedAuthCredentials(): boolean {');
    expect(start).toBeGreaterThan(-1);
    const body = authSource.slice(start, authSource.indexOf('\n}\n', start));

    expect(body).toContain('isPersistedSecretAbsent(AUTH_SESSION_KEY)');
    expect(body).toContain('isPersistedSecretAbsent(LEGACY_RESOURCE_REFRESH_TOKEN_KEY)');
    expect(body).toContain('&&');
  });

  it('hasNoPersistedAuthCredentials 复用 isPersistedSecretAbsent,不自造 existsSync 判定', () => {
    const start = authSource.indexOf('export function hasNoPersistedAuthCredentials(): boolean {');
    const body = authSource.slice(start, authSource.indexOf('\n}\n', start));

    expect(body).not.toContain('existsSync');
    expect(body).not.toContain('readSafe');
    expect(body).not.toContain('readPersistedAuthSession');
  });

  it('冷启动关窗必须先过凭证闸,探测失败时保留窗口', () => {
    const start = serviceSource.indexOf('function closeMigrationWindowOrLog(): void {');
    expect(start).toBeGreaterThan(-1);
    const body = serviceSource.slice(start, serviceSource.indexOf('\n}\n', start));

    expect(body).toContain('if (!authManager.hasNoPersistedAuthCredentials())');
    expect(body.indexOf('hasNoPersistedAuthCredentials')).toBeLessThan(
      body.indexOf('sealMigrationWindowOrLog()'),
    );
    expect(body).toContain('keeping migration window open');
  });

  it('进入本地模式时直接封窗,不经过凭证探测闸', () => {
    const start = serviceSource.indexOf('export function initAnalyticsSettingsService(');
    expect(start).toBeGreaterThan(-1);
    const body = serviceSource.slice(start, serviceSource.indexOf('ipcMain.handle(', start));

    expect(body).toContain('if (authManager.isLocalMode()) sealMigrationWindowOrLog();');
    expect(body).not.toContain('closeMigrationWindowOrLog');
    const applyIndex = body.indexOf('applyPermissionChange()');
    expect(applyIndex).toBeGreaterThan(-1);
    expect(body.indexOf('sealMigrationWindowOrLog()')).toBeLessThan(applyIndex);
    const applyStart = serviceSource.indexOf('function applyPermissionChange(');
    expect(applyStart).toBeGreaterThan(-1);
    const applyBody = serviceSource.slice(applyStart, serviceSource.indexOf('\n}\n', applyStart));
    expect(applyBody).toContain('broadcastSettingsChange();');
  });

  it('上报结论叠加本地模式运行时闸,且不写盘', () => {
    const start = serviceSource.indexOf('function isReportingAllowedNow(): boolean {');
    expect(start).toBeGreaterThan(-1);
    const body = serviceSource.slice(start, serviceSource.indexOf('\n}\n', start));

    expect(body).toMatch(
      /^function isReportingAllowedNow\(\): boolean \{\s*return\s+isAnalyticsAllowed\(\)\s*&&\s*!authManager\.isLocalMode\(\);\s*$/,
    );
    expect(body).not.toContain('setAnalyticsEnabled');
    expect(body).not.toContain('writePatch');

    const payloadStart = serviceSource.indexOf(
      'export function analyticsSettingsPayload(): AnalyticsSettingsPayload {',
    );
    expect(payloadStart).toBeGreaterThan(-1);
    const payloadBody = serviceSource.slice(
      payloadStart,
      serviceSource.indexOf('\n}\n', payloadStart),
    );
    expect(payloadBody).toMatch(
      /\{\s*return\s+projectAnalyticsSettings\(\s*readAnalyticsSettings\(\),\s*isAnalyticsEnabledCustomized\(\),\s*isReportingAllowedNow\(\),/,
    );
    expect(payloadBody).not.toContain('setAnalyticsEnabled');
    expect(payloadBody).not.toContain('writePatch');
  });

  it('投影保留第三参的运行时许可，不从统计偏好推导或改写许可', () => {
    for (const analyticsEnabled of [false, true]) {
      const settings = Object.freeze({ privacyConsentAccepted: true, analyticsEnabled });
      for (const allowed of [false, true]) {
        const projected = projectAnalyticsSettings(settings, false, allowed, () => 'current', error => {
          throw error;
        });
        expect(projected).toMatchObject({ privacyConsentAccepted: true, analyticsEnabled, allowed });
      }
    }
  });

  it('auth 订阅在 quit 与测试重置时都会退订', () => {
    expect(serviceSource).toContain('unsubscribeAuthState = authManager.onAuthStateChange(');

    const quitStart = serviceSource.indexOf("onQuit('analytics-settings', () => {");
    const quitBody = serviceSource.slice(quitStart, serviceSource.indexOf('});', quitStart));
    expect(quitBody).toContain('unsubscribeAuthState?.();');
    expect(quitBody).toContain('unsubscribeAuthState = null;');

    const resetStart = serviceSource.indexOf('resetForTests(): void {');
    const resetBody = serviceSource.slice(resetStart, serviceSource.indexOf('},', resetStart));
    expect(resetBody).toContain('unsubscribeAuthState?.();');

    expect(serviceSource.indexOf('ipcRegistered = true;')).toBeLessThan(
      serviceSource.indexOf('unsubscribeAuthState = authManager.onAuthStateChange('),
    );
  });
});
