import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_MEDIA_DOWNLOAD_SOURCES, normalizeMediaDownloadSource } from '../../../shared/mediaDownloadSources.js';
import { additionalSettingsSchemas } from '../../../shared/settingsEditableCatalog.js';
import { createMediaDownloadSourcesStore } from '../mediaDownloadSourcesCore.js';

describe('normalizeMediaDownloadSource', () => {
  it.each([
    ['img.example.com', 'img.example.com'],
    ['  IMG.Example.com ', 'img.example.com'],
    ['https://img.example.com/a/b.png?sig=1', 'img.example.com'],
    ['https://img.example.com:443', 'img.example.com'],
    ['bücher.example.com', 'xn--bcher-kva.example.com'],
  ])('accepts %s', (raw, host) => expect(normalizeMediaDownloadSource(raw)).toBe(host));

  it.each([
    '', 'localhost', 'com', '*.example.com', '127.0.0.1', '0x7f.1', '[::1]', 'nas.local', 'api.internal',
    'http://img.example.com', 'ftp://img.example.com', 'img.example.com:8443', 'user:pw@img.example.com',
    'a.example.com b.example.com', 'img.example.com.', null, 1, ['img.example.com'],
  ])('rejects %j', (raw) => expect(normalizeMediaDownloadSource(raw)).toBeNull());
});

describe('media download sources store', () => {
  let dir: string;
  const open = () => createMediaDownloadSourcesStore({ getUserDataDir: () => dir });
  const file = () => path.join(dir, 'media-download-sources.json');
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-media-sources-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('trusts nothing by default and only the exact saved domain afterwards', () => {
    const store = open();
    expect(store.read()).toEqual({ hosts: [] });
    expect(store.add('https://img.example.com/a.png')).toEqual({ hosts: ['img.example.com'] });
    expect(store.add('img.example.com')).toEqual({ hosts: ['img.example.com'] });
    expect(store.isTrusted('img.example.com')).toBe(true);
    expect(store.isTrusted('a.img.example.com')).toBe(false);
    expect(store.isTrusted('example.com')).toBe(false);
    expect(open().isTrusted('img.example.com')).toBe(true);
  });

  it('stops trusting a removed domain immediately, including in another reader', () => {
    const store = open();
    const reader = open();
    store.add('img.example.com');
    expect(reader.isTrusted('img.example.com')).toBe(true);
    expect(store.remove('img.example.com')).toEqual({ hosts: [] });
    expect(reader.isTrusted('img.example.com')).toBe(false);
  });

  it('rejects invalid or excess entries without changing the saved list', () => {
    const store = open();
    expect(() => store.add('127.0.0.1')).toThrow();
    expect(() => store.remove(undefined)).toThrow();
    for (let i = 0; i < MAX_MEDIA_DOWNLOAD_SOURCES; i += 1) store.add(`img${i}.example.com`);
    expect(() => store.add('one-more.example.com')).toThrow();
    expect(store.read().hosts).toHaveLength(MAX_MEDIA_DOWNLOAD_SOURCES);
  });

  it.each(['{broken', '[]', '{"hosts":"img.example.com"}', '{"hosts":["*.example.com","127.0.0.1",7]}'])(
    'trusts nothing when the file holds %s', (content) => {
      fs.writeFileSync(file(), content);
      expect(open().read()).toEqual({ hosts: [] });
    });

  it('is not exposed through the agent-editable settings catalog', () => {
    expect(Object.keys(additionalSettingsSchemas).filter(key => /download/i.test(key))).toEqual([]);
  });
});
