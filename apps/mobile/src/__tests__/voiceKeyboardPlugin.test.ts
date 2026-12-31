import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const MOBILE_ROOT = process.cwd();
const originalEnv = { ...process.env };

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
}

describe('iOS voice keyboard build isolation', () => {
  afterEach(() => {
    restoreEnv();
  });

  it('keeps production EAS profiles free of CINDY_MOBILE_VOICE_KEYBOARD and enables both CN and Global TF profiles', () => {
    const eas = JSON.parse(readFileSync(resolve(MOBILE_ROOT, 'eas.json'), 'utf8'));
    expect(eas.build.production.env?.CINDY_MOBILE_VOICE_KEYBOARD).toBeUndefined();
    expect(eas.build['production-global'].env?.CINDY_MOBILE_VOICE_KEYBOARD).toBeUndefined();
    expect(eas.build['testflight-voice-keyboard'].extends).toBe('testflight');
    expect(eas.build['testflight-voice-keyboard'].env?.CINDY_MOBILE_VOICE_KEYBOARD).toBe('1');
    expect(eas.build['testflight-global-voice-keyboard'].extends).toBe('testflight-global');
    expect(eas.build['testflight-global-voice-keyboard'].env?.CINDY_MOBILE_VOICE_KEYBOARD).toBe('1');
  });

  it('omits with-voice-keyboard from app.config.js by default and strips background audio', () => {
    delete process.env.CINDY_MOBILE_VOICE_KEYBOARD;
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = 'cn';
    const buildConfig = require(resolve(MOBILE_ROOT, 'app.config.js'));
    const config = buildConfig();
    const pluginNames = (config.plugins ?? []).map((entry: unknown) =>
      Array.isArray(entry) ? entry[0] : entry,
    );
    expect(pluginNames).not.toContain('./plugins/with-voice-keyboard');

    const withForegroundOnlyAudio = require(resolve(MOBILE_ROOT, 'plugins/with-foreground-only-audio.js'));
    const stripped = withForegroundOnlyAudio.stripBackgroundAudioMode({
      UIBackgroundModes: ['audio', 'fetch'],
    });
    expect(stripped.UIBackgroundModes).toEqual(['fetch']);
  });

  it.each([
    { region: 'cn', bundleId: 'com.xd.cindycn', scheme: 'cindycn' },
    { region: 'global', bundleId: 'com.xd.cindy', scheme: 'cindy' },
  ])('configures CindyVoiceKeyboard extension for $region when CINDY_MOBILE_VOICE_KEYBOARD=1', ({
    region,
    bundleId,
    scheme,
  }) => {
    process.env.CINDY_MOBILE_VOICE_KEYBOARD = '1';
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = region;
    const buildConfig = require(resolve(MOBILE_ROOT, 'app.config.js'));
    const config = buildConfig();
    const pluginNames = (config.plugins ?? []).map((entry: unknown) =>
      Array.isArray(entry) ? entry[0] : entry,
    );
    expect(pluginNames).toContain('./plugins/with-voice-keyboard');

    const withVoiceKeyboard = require(resolve(MOBILE_ROOT, 'plugins/with-voice-keyboard.js'));
    expect(withVoiceKeyboard.TARGET).toBe('CindyVoiceKeyboardExtension');
    const info = withVoiceKeyboard.extensionInfo(config);
    expect(info.CindyAppGroupId).toBe(`group.${bundleId}`);
    expect(info.CindyHostUrlScheme).toBe(scheme);
    expect(info.NSExtension.NSExtensionPointIdentifier).toBe('com.apple.keyboard-service');
    expect(info.NSExtension.NSExtensionAttributes.RequestsOpenAccess).toBe(true);
  });
});
