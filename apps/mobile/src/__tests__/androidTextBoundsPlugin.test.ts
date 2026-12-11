import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const nodeFs = require('node:fs') as typeof import('node:fs');
const { XML } = require('@expo/config-plugins') as {
  XML: {
    parseXMLAsync: (xml: string) => Promise<Record<string, unknown>>;
    format: (xml: Record<string, unknown>) => string;
  };
};
const buildExpoConfig = require('../../app.config.js') as () => {
  plugins: Array<string | [string, Record<string, unknown>]>;
};
const { disableAndroidUseBoundsForWidth } = require('../../plugins/with-android-text-bounds.js') as {
  disableAndroidUseBoundsForWidth: (xml: Record<string, unknown>) => Record<string, unknown>;
};

const ISOLATED_ENV_PATTERN = /^(?:EXPO_PUBLIC_|CINDY_|EAS_|XDT_)/i;
const DEV_ENDPOINT_MANIFEST_PATH = resolve(__dirname, '../../../../config/endpoint.dev.json');

function resolveExpoConfigForRegion(region: 'cn' | 'global' | 'dev') {
  const savedEnv = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (ISOLATED_ENV_PATTERN.test(key)) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  const originalReadFileSync = nodeFs.readFileSync;
  if (region === 'dev') {
    nodeFs.readFileSync = ((file: Parameters<typeof originalReadFileSync>[0], ...args: unknown[]) => {
      if (typeof file === 'string' && resolve(file) === DEV_ENDPOINT_MANIFEST_PATH) {
        return JSON.stringify({ schemaVersion: 1, cdnBaseUrl: 'https://example.invalid/cindy' });
      }
      return Reflect.apply(originalReadFileSync, nodeFs, [file, ...args]);
    }) as typeof nodeFs.readFileSync;
  }

  try {
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = region;
    return buildExpoConfig();
  } finally {
    nodeFs.readFileSync = originalReadFileSync;
    for (const key of Object.keys(process.env)) {
      if (ISOLATED_ENV_PATTERN.test(key)) {
        delete process.env[key];
      }
    }
    for (const [key, value] of savedEnv) {
      if (value !== undefined) {
        process.env[key] = value;
      }
    }
  }
}

describe('with-android-text-bounds', () => {
  it('adds android:useBoundsForWidth=false with tools:targetApi=35 to AppTheme and stays idempotent', async () => {
    const sample = `<resources>
  <style name="AppTheme" parent="Theme.AppCompat.DayNight.NoActionBar">
    <item name="android:editTextBackground">@drawable/rn_edit_text_material</item>
  </style>
</resources>`;
    const parsed = await XML.parseXMLAsync(sample);
    const once = disableAndroidUseBoundsForWidth(parsed);
    const twice = disableAndroidUseBoundsForWidth(once);
    const formatted = XML.format(twice);

    expect(formatted).toContain('xmlns:tools="http://schemas.android.com/tools"');
    expect(formatted).toContain('<item name="android:editTextBackground">@drawable/rn_edit_text_material</item>');
    expect(formatted).toContain('<item name="android:useBoundsForWidth" tools:targetApi="35">false</item>');
    expect(formatted.match(/android:useBoundsForWidth/g)).toHaveLength(1);
  });

  it('overwrites an existing android:useBoundsForWidth=true entry and preserves xmlns:tools', async () => {
    const sample = `<resources xmlns:tools="http://schemas.android.com/tools">
  <style name="AppTheme" parent="Theme.AppCompat.DayNight.NoActionBar">
    <item name="android:useBoundsForWidth" tools:targetApi="35">true</item>
  </style>
</resources>`;
    const parsed = await XML.parseXMLAsync(sample);
    const formatted = XML.format(disableAndroidUseBoundsForWidth(parsed));

    expect(formatted).toContain('<item name="android:useBoundsForWidth" tools:targetApi="35">false</item>');
    expect(formatted).not.toContain('>true<');
  });

  it.each(['cn', 'global', 'dev'] as const)('is registered in app.config.js for %s region', (region) => {
    const config = resolveExpoConfigForRegion(region);
    expect(config.plugins).toContain('./plugins/with-android-text-bounds');
  });
});
