import { describe, expect, it } from 'vitest';

import {
  ENDPOINT_MANIFEST_DIALOG_COPY,
  buildEndpointManifestDiagnosticsText,
  buildEndpointManifestDialogContent,
  formatEndpointManifestVisibleError,
  type EndpointManifestDialogLocale,
} from '../endpointManifestDialogCopy';

const LOCALES = Object.keys(ENDPOINT_MANIFEST_DIALOG_COPY) as EndpointManifestDialogLocale[];

function stripAllowedLatin(text: string): string {
  return text.replace(/\{\{\w+\}\}/g, ' ').replace(/Cindy|Proxy/g, ' ');
}

describe('端点清单弹框文案', () => {
  it('全部语言 key 集合一致且无空值', () => {
    const reference = Object.keys(ENDPOINT_MANIFEST_DIALOG_COPY['zh-CN']).sort();
    for (const locale of LOCALES) {
      const copy = ENDPOINT_MANIFEST_DIALOG_COPY[locale];
      expect(Object.keys(copy).sort(), `${locale} key 集合`).toEqual(reference);
      for (const [key, value] of Object.entries(copy)) {
        expect(value.trim(), `${locale}.${key} 不得为空`).not.toBe('');
      }
    }
  });

  it('动态文案保留自己的占位符', () => {
    for (const locale of LOCALES) {
      const copy = ENDPOINT_MANIFEST_DIALOG_COPY[locale];
      expect(copy.offlineHint).toContain('{{savedAt}}');
      expect(copy.errorLine).toContain('{{error}}');
    }
  });

  it('CJK 语言的文案不夹带英文句子(不再中英混排)', () => {
    for (const locale of ['zh-CN', 'zh-TW', 'ja', 'ko'] as const) {
      for (const [key, value] of Object.entries(ENDPOINT_MANIFEST_DIALOG_COPY[locale])) {
        const leftover = stripAllowedLatin(value);
        expect(/[A-Za-z]{3,}/.test(leftover), `${locale}.${key} 夹带英文:${value}`).toBe(false);
      }
    }
  });

  it('恢复正式版与离线启动同时可选时，默认操作仍为重试，取消仍为退出', () => {
    for (const locale of LOCALES) {
      const content = buildEndpointManifestDialogContent({
        locale,
        kind: 'network',
        reason: 'fetch-failed',
        offlineSavedAt: '2026/7/29 06:22',
        recoveryAvailable: true,
      });
      expect(content.choices).toEqual(['retry', 'copy-diagnostics', 'offline', 'recover-stable', 'exit']);
      expect(content.buttons[3]).toBe(ENDPOINT_MANIFEST_DIALOG_COPY[locale].recoverStableButton);
      expect(content.choices[content.defaultId]).toBe('retry');
      expect(content.choices[content.cancelId]).toBe('exit');
    }
  });

  it('网络失败 + 有缓存:复制诊断与离线出口都出现,choices 与 buttons 对齐', () => {
    const content = buildEndpointManifestDialogContent({
      locale: 'zh-CN',
      kind: 'network',
      reason: 'fetch-failed:ERR_CONNECTION_RESET',
      offlineSavedAt: '2026/7/29 06:22',
    });
    const copy = ENDPOINT_MANIFEST_DIALOG_COPY['zh-CN'];
    expect(content.buttons).toEqual([
      copy.retryButton,
      copy.copyDiagnosticsButton,
      copy.offlineButton,
      copy.quitButton,
    ]);
    expect(content.choices).toEqual(['retry', 'copy-diagnostics', 'offline', 'exit']);
    expect(content.buttons).toHaveLength(content.choices.length);
    expect(content.defaultId).toBe(0);
    expect(content.cancelId).toBe(3);
    expect(content.message).toBe(copy.networkTitle);
    expect(content.detail).toContain(copy.networkBody);
    expect(content.detail).toContain('ERR_CONNECTION_RESET');
    expect(content.detail).toContain('2026/7/29 06:22');
  });

  it('网络失败但没有缓存:不出现离线按钮', () => {
    const content = buildEndpointManifestDialogContent({
      locale: 'en',
      kind: 'network',
      reason: 'fetch-failed:ERR_CONNECTION_RESET',
      offlineSavedAt: null,
    });
    expect(content.choices).toEqual(['retry', 'copy-diagnostics', 'exit']);
    expect(content.detail).toContain(ENDPOINT_MANIFEST_DIALOG_COPY.en.noSavedConfigurationHint);
    expect(content.detail).not.toContain(
      ENDPOINT_MANIFEST_DIALOG_COPY.en.offlineHint.split('{{')[0],
    );
  });

  it('配置事故即使有缓存也不给离线出口', () => {
    const content = buildEndpointManifestDialogContent({
      locale: 'zh-CN',
      kind: 'config',
      reason: 'invalid-json',
      offlineSavedAt: '2026/7/29 06:22',
    });
    expect(content.choices).toEqual(['retry', 'copy-diagnostics', 'exit']);
    expect(content.message).toBe(ENDPOINT_MANIFEST_DIALOG_COPY['zh-CN'].configTitle);
    expect(content.detail).toContain(ENDPOINT_MANIFEST_DIALOG_COPY['zh-CN'].configBody);
    expect(content.detail).not.toContain('2026/7/29 06:22');
  });

  it('可见文案展示简短错误信息,不暴露来源、诊断或本机路径', () => {
    const content = buildEndpointManifestDialogContent({
      locale: 'zh-CN',
      kind: 'network',
      reason: 'fetch-failed:ERR_CONNECTION_RESET',
      source: 'https://cdn.example.com/endpoint.json',
      diagnosis: 'proxy=DIRECT dns=ok(1.2.3.4)',
      logPath: '/Users/example/Library/Logs/Cindy/capture.json',
      offlineSavedAt: null,
    });
    expect(content.detail).not.toContain('{{');
    expect(content.detail).toContain(ENDPOINT_MANIFEST_DIALOG_COPY['zh-CN'].networkBody);
    expect(content.detail).toContain('错误信息：ERR_CONNECTION_RESET');
    expect(content.detail).not.toContain('fetch-failed:');
    expect(content.detail).not.toContain('cdn.example.com');
    expect(content.detail).not.toContain('proxy=DIRECT');
    expect(content.detail).not.toContain('/Users/example');
    expect(content.diagnosticsText).toContain('ERR_CONNECTION_RESET');
    expect(content.diagnosticsText).toContain('cdn.example.com');
    expect(content.diagnosticsText).toContain('proxy=DIRECT');
    expect(content.diagnosticsText).toContain('/Users/example');
  });

  it('可见错误去掉 fetch-failed 包装,配置错误保持原值', () => {
    expect(formatEndpointManifestVisibleError('fetch-failed:ERR_CONNECTION_RESET')).toBe(
      'ERR_CONNECTION_RESET',
    );
    expect(formatEndpointManifestVisibleError('invalid-json')).toBe('invalid-json');
  });

  it('诊断文本缺失可选字段时使用 n/a,不留 undefined', () => {
    const text = buildEndpointManifestDiagnosticsText({
      kind: 'config',
      reason: 'invalid-json',
    });
    expect(text).not.toContain('undefined');
    expect(text).toContain('reason=invalid-json');
    expect(text).toContain('source=n/a');
  });

  it('复制失败时展示可见失败反馈,不误报为已复制', () => {
    const content = buildEndpointManifestDialogContent({
      locale: 'zh-CN',
      kind: 'network',
      reason: 'fetch-failed:ERR_CONNECTION_RESET',
      copyStatus: 'failed',
      offlineSavedAt: null,
    });

    expect(content.detail).toContain(ENDPOINT_MANIFEST_DIALOG_COPY['zh-CN'].copyFailedHint);
    expect(content.detail).not.toContain(ENDPOINT_MANIFEST_DIALOG_COPY['zh-CN'].copiedHint);
  });
});
