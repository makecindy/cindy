import { describe, expect, it } from 'vitest';
import {
  LOCKED_SECURE_WEB_PREFERENCES,
  createSecureWebPreferences,
} from '../secureWebPreferences.js';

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
