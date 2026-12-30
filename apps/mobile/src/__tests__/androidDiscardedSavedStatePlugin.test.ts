import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { discardMainActivitySavedState } = require('../../plugins/with-android-discarded-saved-state.js') as {
  discardMainActivitySavedState: (source: string) => string;
};
const { expo } = require('../../app.json') as { expo: { plugins: Array<string | [string, unknown]> } };

const TAR_BLOCK = 512;

function readExpoTemplateMainActivity(): string {
  const archive = gunzipSync(readFileSync(require.resolve('expo/template.tgz')));
  const field = (start: number, length: number) =>
    archive.toString('utf8', start, start + length).split('\0')[0]!.trim();
  for (let offset = 0; offset + TAR_BLOCK <= archive.length;) {
    const size = Number.parseInt(field(offset + 124, 12) || '0', 8);
    const body = offset + TAR_BLOCK;
    if (field(offset, 100).endsWith('/MainActivity.kt')) return archive.toString('utf8', body, body + size);
    offset = body + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  throw new Error('MainActivity.kt is missing from the Expo template');
}

describe('with-android-discarded-saved-state', () => {
  it('empties the saved state of the Expo MainActivity after the framework has written it', () => {
    const source = readExpoTemplateMainActivity();
    expect(source).not.toContain('onSaveInstanceState');

    const patched = discardMainActivitySavedState(source);
    const classBody = patched.slice(patched.indexOf('class MainActivity'));

    expect(classBody).toMatch(
      /^class MainActivity[^\n]*\{\n {2}override fun onSaveInstanceState\(outState: android\.os\.Bundle\) \{\n {4}super\.onSaveInstanceState\(outState\)\n {4}outState\.clear\(\)\n {2}\}\n/,
    );
    expect(discardMainActivitySavedState(patched)).toBe(patched);
  });

  it('refuses to discard state that MainActivity would restore', () => {
    const restoring = readExpoTemplateMainActivity().replace('super.onCreate(null)', 'super.onCreate(savedInstanceState)');
    expect(() => discardMainActivitySavedState(restoring)).toThrow('expected super.onCreate(null)');
  });

  it('refuses to add a second onSaveInstanceState override', () => {
    const overridden = readExpoTemplateMainActivity().replace(
      'class MainActivity : ReactActivity() {\n',
      'class MainActivity : ReactActivity() {\n  override fun onSaveInstanceState(outState: Bundle) = Unit\n',
    );
    expect(() => discardMainActivitySavedState(overridden)).toThrow('already overrides onSaveInstanceState');
  });

  it('is registered for the Android build', () => {
    expect(expo.plugins).toContain('./plugins/with-android-discarded-saved-state');
  });
});
