import { describe, expect, it } from 'vitest';
import {
  LOCKED_SECURE_WEB_PREFERENCES,
  createSecureWebPreferences,
} from '../secureWebPreferences.js';

// 测试价值
// - 生产入口与可观察结果：apps/desktop/src/main/security/secureWebPreferences.ts 的 createSecureWebPreferences；
//   所有调用方拿到的 BrowserWindow webPreferences 必然包含全部 10 项显式安全配置且不能被覆盖降级。
// - Bug／规则依据：审计中发现 bootstrap-electron.ts、voice-input/global.ts、electronSandboxAdapter.ts
//   漏写了 6–10 项安全字段（依赖 Electron 默认值）；用类型与运行时工厂替代散文清单。
// - 现有覆盖缺口：此前缺少共享安全工厂与对应防降级单测。
// - 最小失败输入：传入运行时强制绕过类型的危险覆盖（nodeIntegration: true / enableBlinkFeatures）。
// - tier：unit（纯函数，无 Electron 运行时依赖）。

describe('createSecureWebPreferences', () => {
  it('populates all 10 explicit Electron security fields while preserving safe overrides', () => {
    const prefs = createSecureWebPreferences({
      preload: '/app/preload.js',
      backgroundThrottling: false,
      spellcheck: false,
      partition: 'persist:test',
    });

    expect(prefs).toEqual({
      preload: '/app/preload.js',
      backgroundThrottling: false,
      spellcheck: false,
      partition: 'persist:test',
      ...LOCKED_SECURE_WEB_PREFERENCES,
    });
  });

  it('cannot be weakened at runtime even if callers cast around TypeScript', () => {
    const hostile = {
      preload: '/app/preload.js',
      sandbox: false,
      contextIsolation: false,
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      nodeIntegrationInWorker: true,
      webSecurity: false,
      allowRunningInsecureContent: true,
      experimentalFeatures: true,
      plugins: true,
      navigateOnDragDrop: true,
      enableBlinkFeatures: 'ExecCommandInJavaScript',
    } as unknown as Parameters<typeof createSecureWebPreferences>[0];

    const prefs = createSecureWebPreferences(hostile);

    expect(prefs.sandbox).toBe(true);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
    expect(prefs.nodeIntegrationInSubFrames).toBe(false);
    expect(prefs.nodeIntegrationInWorker).toBe(false);
    expect(prefs.webSecurity).toBe(true);
    expect(prefs.allowRunningInsecureContent).toBe(false);
    expect(prefs.experimentalFeatures).toBe(false);
    expect(prefs.plugins).toBe(false);
    expect(prefs.navigateOnDragDrop).toBe(false);
    expect('enableBlinkFeatures' in prefs).toBe(false);
  });
});
