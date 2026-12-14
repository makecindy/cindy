import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OPENING_GREETING_CACHE_MAX_ENTRIES,
  OPENING_GREETING_CACHE_MIN_BYTES,
  clearOpeningGreetingAudioCache,
  configureOpeningGreetingAudioCacheDir,
  getCachedOpeningGreetingAudio,
  openingGreetingGuideSignature,
  storeCachedOpeningGreetingAudio,
  syncOpeningGreetingAudioCacheSignature,
} from '../openingGreetingCache.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-greeting-cache-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  configureOpeningGreetingAudioCacheDir(null);
  clearOpeningGreetingAudioCache();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('openingGreetingCache', () => {
  it('persists greeting PCM across memory resets without writing raw keys or greeting text to disk', () => {
    const dir = makeTempDir();
    configureOpeningGreetingAudioCacheDir(() => dir);
    const key = [
      'qwen-audio-realtime',
      'xd',
      '',
      'https://gw.example',
      'qwen-audio-3.1-realtime-flash',
      '',
      'Cherry',
      '1.1',
      'rev:v1',
      'Dash，我在。',
    ].join('\0');
    const pcm = Buffer.alloc(OPENING_GREETING_CACHE_MIN_BYTES + 1200, 0x2a);

    storeCachedOpeningGreetingAudio(key, pcm, 1_000);
    clearOpeningGreetingAudioCache({ includeDisk: false });

    const indexRaw = fs.readFileSync(path.join(dir, 'index.json'), 'utf8');
    expect(indexRaw).not.toContain('gw.example');
    expect(indexRaw).not.toContain('Dash');
    expect(indexRaw).not.toContain('Cherry');

    const loaded = getCachedOpeningGreetingAudio(key, 2_000);
    expect(loaded).toEqual(pcm);
  });

  it('keeps disk greeting audio across restarts until the catalog signature changes', () => {
    const dir = makeTempDir();
    const key = 'signature-scoped-greeting';
    const pcm = Buffer.alloc(OPENING_GREETING_CACHE_MIN_BYTES, 0x3c);
    configureOpeningGreetingAudioCacheDir(() => dir);
    storeCachedOpeningGreetingAudio(key, pcm, 1_000);

    configureOpeningGreetingAudioCacheDir(() => dir);
    syncOpeningGreetingAudioCacheSignature('sig-a');
    expect(getCachedOpeningGreetingAudio(key, 2_000)).toEqual(pcm);

    configureOpeningGreetingAudioCacheDir(() => dir);
    syncOpeningGreetingAudioCacheSignature('sig-a');
    expect(getCachedOpeningGreetingAudio(key, 3_000)).toEqual(pcm);

    syncOpeningGreetingAudioCacheSignature('sig-b');
    expect(getCachedOpeningGreetingAudio(key, 4_000)).toBeUndefined();
  });

  it('evicts oldest entries beyond bounded LRU limit and deletes evicted files on disk', () => {
    const dir = makeTempDir();
    configureOpeningGreetingAudioCacheDir(() => dir);
    const total = OPENING_GREETING_CACHE_MAX_ENTRIES + 2;
    for (let i = 0; i < total; i += 1) {
      storeCachedOpeningGreetingAudio(
        `key-${i}`,
        Buffer.alloc(OPENING_GREETING_CACHE_MIN_BYTES, i + 1),
        1_000 + i * 10,
      );
    }

    clearOpeningGreetingAudioCache({ includeDisk: false });
    expect(getCachedOpeningGreetingAudio('key-0', 5_000)).toBeUndefined();
    expect(getCachedOpeningGreetingAudio('key-1', 5_000)).toBeUndefined();
    for (let i = 2; i < total; i += 1) {
      expect(getCachedOpeningGreetingAudio(`key-${i}`, 5_000)).toEqual(
        Buffer.alloc(OPENING_GREETING_CACHE_MIN_BYTES, i + 1),
      );
    }
    const pcmFiles = fs.readdirSync(dir).filter((name) => name.endsWith('.pcm'));
    expect(pcmFiles).toHaveLength(OPENING_GREETING_CACHE_MAX_ENTRIES);
  });

  it('invalidates corrupted PCM files and expired entries cleanly', () => {
    const dir = makeTempDir();
    configureOpeningGreetingAudioCacheDir(() => dir);
    const pcm = Buffer.alloc(OPENING_GREETING_CACHE_MIN_BYTES, 0x44);

    storeCachedOpeningGreetingAudio('corrupt-key', pcm, 1_000);
    clearOpeningGreetingAudioCache({ includeDisk: false });
    const pcmFile = fs.readdirSync(dir).find((name) => name.endsWith('.pcm'));
    expect(pcmFile).toBeDefined();
    fs.writeFileSync(path.join(dir, pcmFile!), Buffer.alloc(OPENING_GREETING_CACHE_MIN_BYTES, 0x99));
    expect(getCachedOpeningGreetingAudio('corrupt-key', 2_000)).toBeUndefined();
    expect(fs.existsSync(path.join(dir, pcmFile!))).toBe(false);

    storeCachedOpeningGreetingAudio('ttl-key', pcm, 1_000);
    clearOpeningGreetingAudioCache({ includeDisk: false });
    const thirtyOneDaysMs = 31 * 24 * 60 * 60 * 1000;
    expect(getCachedOpeningGreetingAudio('ttl-key', 1_000 + thirtyOneDaysMs)).toBeUndefined();
  });

  it('isolates cache directories across owners and supports full disk invalidation', () => {
    const ownerADir = makeTempDir();
    const ownerBDir = makeTempDir();
    let activeDir: string | null = ownerADir;
    configureOpeningGreetingAudioCacheDir(() => activeDir);
    const pcmA = Buffer.alloc(OPENING_GREETING_CACHE_MIN_BYTES, 0x11);
    const pcmB = Buffer.alloc(OPENING_GREETING_CACHE_MIN_BYTES, 0x22);

    storeCachedOpeningGreetingAudio('shared-key', pcmA, 1_000);
    activeDir = ownerBDir;
    expect(getCachedOpeningGreetingAudio('shared-key', 2_000)).toBeUndefined();
    storeCachedOpeningGreetingAudio('shared-key', pcmB, 2_000);

    activeDir = ownerADir;
    expect(getCachedOpeningGreetingAudio('shared-key', 3_000)).toEqual(pcmA);

    clearOpeningGreetingAudioCache();
    expect(getCachedOpeningGreetingAudio('shared-key', 4_000)).toBeUndefined();
    expect(fs.readdirSync(ownerADir)).toEqual([]);

    activeDir = ownerBDir;
    expect(getCachedOpeningGreetingAudio('shared-key', 5_000)).toEqual(pcmB);
  });

  it('derives distinct guide signatures when revision or voice guide content changes', () => {
    const base = {
      voices: [{ id: 'Cherry', name: 'Cherry' }],
      defaultVoiceId: 'Cherry',
      speed: { min: 0.5, max: 2, default: 1.1 },
      tools: { supported: true },
      inputTranscription: { supported: false },
    };
    expect(openingGreetingGuideSignature(undefined)).toBe('');
    expect(openingGreetingGuideSignature({ ...base, revision: 'rev-1' })).toBe('rev:rev-1');
    expect(openingGreetingGuideSignature({ ...base, revision: 'rev-2' })).toBe('rev:rev-2');
    const sig1 = openingGreetingGuideSignature(base);
    const sig2 = openingGreetingGuideSignature({
      ...base,
      speed: { min: 0.5, max: 1.5, default: 1.0 },
    });
    expect(sig1).toMatch(/^sig:[a-f0-9]{16}$/);
    expect(sig1).not.toBe(sig2);
  });
});
