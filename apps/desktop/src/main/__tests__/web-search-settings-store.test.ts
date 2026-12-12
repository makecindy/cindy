import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info() {}, warn() {}, error() {}, debug() {} }) },
}));

import { configureUserDataDir } from '../userDataPath';
import {
  __testing,
  planWebSearchSettingsPatch,
  readWebSearchSettingsState,
  readWebSearchUrlTemplate,
  resetWebSearchSettings,
  toWebSearchSettingsWire,
  WebSearchSettingsError,
  writeWebSearchSettings,
} from '../web-search-settings-store';

const DEFAULTS = { engine: 'bing', customUrlTemplate: '' } as const;
let root = '';
const settingsFile = () => path.join(root, 'web-search-settings.json');

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-web-search-settings-'));
  configureUserDataDir(root);
});
beforeEach(() => { resetWebSearchSettings(); });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('web search settings normalize', () => {
  it('defaults to Bing with no custom template', () => {
    expect(__testing.normalize(undefined)).toEqual(DEFAULTS);
    expect(__testing.normalize({})).toEqual(DEFAULTS);
  });

  it('drops unknown engines and oversized or non-string templates', () => {
    expect(__testing.normalize({ engine: 'yahoo', customUrlTemplate: 42 })).toEqual(DEFAULTS);
    expect(__testing.normalize({ engine: 'custom', customUrlTemplate: `https://e.x/?q=%s${'x'.repeat(3000)}` }))
      .toEqual({ engine: 'custom', customUrlTemplate: '' });
  });
});

describe('planWebSearchSettingsPatch', () => {
  it('accepts presets and stores a trimmed, valid template', () => {
    expect(planWebSearchSettingsPatch(DEFAULTS, { engine: 'google' })).toEqual({ engine: 'google' });
    expect(planWebSearchSettingsPatch(DEFAULTS, { engine: 'custom', customUrlTemplate: ' https://s.example/?q=%s ' }))
      .toEqual({ engine: 'custom', customUrlTemplate: 'https://s.example/?q=%s' });
  });

  it('lets custom reuse an already saved valid template', () => {
    expect(planWebSearchSettingsPatch({ engine: 'bing', customUrlTemplate: 'https://s.example/?q=%s' }, { engine: 'custom' }))
      .toEqual({ engine: 'custom' });
  });

  it.each([
    [{ engine: 'yahoo' }, 'INVALID_ENGINE'],
    [{ engine: 'custom' }, 'INVALID_TEMPLATE:empty'],
    [{ customUrlTemplate: 'javascript:alert(1)//%s' }, 'INVALID_TEMPLATE:unsupported-protocol'],
    [{ engine: 'custom', customUrlTemplate: 'file:///etc/passwd?%s' }, 'INVALID_TEMPLATE:unsupported-protocol'],
    [{ engine: 'custom', customUrlTemplate: 'https://example.com/search' }, 'INVALID_TEMPLATE:missing-placeholder'],
  ])('rejects %j with %s', (patch, code) => {
    expect(() => planWebSearchSettingsPatch(DEFAULTS, patch)).toThrow(new WebSearchSettingsError(code as never));
  });
});

describe('web search settings persistence', () => {
  it('reads the Bing default without creating a file', () => {
    expect(readWebSearchUrlTemplate()).toBe('https://www.bing.com/search?q=%s');
    expect(toWebSearchSettingsWire(readWebSearchSettingsState())).toEqual({
      engine: 'bing', customUrlTemplate: '', isCustomized: false, defaultEngine: 'bing',
    });
    expect(fs.existsSync(settingsFile())).toBe(false);
  });

  it('persists a preset and a custom template, and the menu reads them back', () => {
    writeWebSearchSettings({ engine: 'duckduckgo' });
    expect(readWebSearchUrlTemplate()).toBe('https://duckduckgo.com/?q=%s');

    const state = writeWebSearchSettings({ engine: 'custom', customUrlTemplate: 'https://s.example/?q=%s' });
    expect(state).toMatchObject({ value: { engine: 'custom', customUrlTemplate: 'https://s.example/?q=%s' }, isCustomized: true });
    expect(JSON.parse(fs.readFileSync(settingsFile(), 'utf8')))
      .toMatchObject({ engine: 'custom', customUrlTemplate: 'https://s.example/?q=%s' });
    expect(readWebSearchUrlTemplate()).toBe('https://s.example/?q=%s');
  });

  it('keeps the previous choice when a patch is rejected', () => {
    writeWebSearchSettings({ engine: 'google' });
    expect(() => writeWebSearchSettings({ engine: 'custom', customUrlTemplate: 'javascript:%s' }))
      .toThrow(WebSearchSettingsError);
    expect(readWebSearchSettingsState().value).toEqual({ engine: 'google', customUrlTemplate: '' });
  });

  it('falls back to Bing when the file was edited to an unsafe custom template', () => {
    fs.writeFileSync(settingsFile(), JSON.stringify({ engine: 'custom', customUrlTemplate: 'javascript:alert(1)//%s' }));
    expect(readWebSearchUrlTemplate()).toBe('https://www.bing.com/search?q=%s');
  });

  it('resets to the default', () => {
    writeWebSearchSettings({ engine: 'baidu' });
    expect(resetWebSearchSettings()).toMatchObject({ value: DEFAULTS, isCustomized: false });
    expect(readWebSearchUrlTemplate()).toBe('https://www.bing.com/search?q=%s');
  });
});
