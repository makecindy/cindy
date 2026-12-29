import { realpathSync, unlinkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  HOST_IPC_DOCUMENT_POLICY,
  HOST_IPC_ENTRIES,
  LEGACY_DOCUMENT_CONNECTION_CHANNELS,
  LEGACY_DOCUMENT_LIFETIME_CHANNELS,
} from '@cindy/maker-shared/host-ipc-registry';

import {
  clearWritableDirectoryPickerGrantsForTesting,
  consumeWritableDirectoryPickerGrants,
  issueWritableDirectoryPickerGrant,
  issueWritableDirectoryRecentGrant,
  requiresDocumentConnection,
  requiresDocumentLifetime,
} from '../writableDirectoryPickerGrant.js';

describe('Desktop document policy exports', () => {
  it('answer every channel from the shared contract policy', () => {
    const channels = [...LEGACY_DOCUMENT_LIFETIME_CHANNELS, ...LEGACY_DOCUMENT_CONNECTION_CHANNELS,
      ...HOST_IPC_ENTRIES.map(entry => entry.channel), 'internal:document-lifetime'];
    for (const channel of channels) {
      expect([channel, requiresDocumentConnection(channel), requiresDocumentLifetime(channel)]).toEqual([channel,
        HOST_IPC_DOCUMENT_POLICY.requiresDocumentConnection(channel), HOST_IPC_DOCUMENT_POLICY.requiresDocumentLifetime(channel)]);
    }
    expect(LEGACY_DOCUMENT_CONNECTION_CHANNELS.every(requiresDocumentConnection)).toBe(true);
    const upgraded = new Set(HOST_IPC_ENTRIES.filter(entry => entry.documentScope === 'connection').map(entry => entry.channel));
    expect(LEGACY_DOCUMENT_LIFETIME_CHANNELS.filter(requiresDocumentConnection))
      .toEqual(LEGACY_DOCUMENT_LIFETIME_CHANNELS.filter(channel => upgraded.has(channel)));
    expect(LEGACY_DOCUMENT_LIFETIME_CHANNELS.every(requiresDocumentLifetime)).toBe(true);
  });
});

describe('Main-owned writable directory picker grants', () => {
  let fixture: string;

  beforeEach(() => {
    clearWritableDirectoryPickerGrantsForTesting();
    fixture = mkdtempSync(join(tmpdir(), 'cindy-writable-picker-'));
  });

  afterEach(() => {
    clearWritableDirectoryPickerGrantsForTesting();
    rmSync(fixture, { recursive: true, force: true });
  });

  it('requires one matching, session-bound grant for every new root and consumes it once', async () => {
    const output = join(fixture, 'output');
    const second = join(fixture, 'second');
    mkdirSync(output);
    mkdirSync(second);

    await expect(consumeWritableDirectoryPickerGrants({
      scopeId: 'session-a',
      senderId: 7,
      requestedDirs: [output],
      previousDirs: [],
    })).rejects.toThrow(/system picker/i);

    await issueWritableDirectoryPickerGrant({
      scopeId: 'session-a',
      senderId: 7,
      directory: output,
    });
    await expect(consumeWritableDirectoryPickerGrants({
      scopeId: 'session-a',
      senderId: 7,
      requestedDirs: [output, second],
      previousDirs: [],
    })).rejects.toThrow(/system picker/i);
    await expect(consumeWritableDirectoryPickerGrants({
      scopeId: 'session-a',
      senderId: 7,
      requestedDirs: [output],
      previousDirs: [],
    })).resolves.toBeUndefined();
    await expect(consumeWritableDirectoryPickerGrants({
      scopeId: 'session-a',
      senderId: 7,
      requestedDirs: [output],
      previousDirs: [],
    })).rejects.toThrow(/system picker/i);
  });

  it('rejects cross-session and cross-window reuse while allowing pure revoke/retention', async () => {
    const output = join(fixture, 'output');
    mkdirSync(output);
    await issueWritableDirectoryPickerGrant({
      scopeId: 'session-a',
      senderId: 7,
      directory: output,
    });

    await expect(consumeWritableDirectoryPickerGrants({
      scopeId: 'session-b', senderId: 7, requestedDirs: [output], previousDirs: [],
    })).rejects.toThrow(/system picker/i);
    await expect(consumeWritableDirectoryPickerGrants({
      scopeId: 'session-a', senderId: 8, requestedDirs: [output], previousDirs: [],
    })).rejects.toThrow(/system picker/i);
    await expect(consumeWritableDirectoryPickerGrants({
      scopeId: 'session-a', senderId: 8, requestedDirs: [output], previousDirs: [output],
    })).resolves.toBeUndefined();
    await expect(consumeWritableDirectoryPickerGrants({
      scopeId: 'session-a', senderId: 8, requestedDirs: [], previousDirs: [output],
    })).resolves.toBeUndefined();
  });

  it('fails closed when a selected symlink or junction changes its real target', async () => {
    const first = join(fixture, 'first');
    const second = join(fixture, 'second');
    const alias = join(fixture, 'alias');
    mkdirSync(first);
    mkdirSync(second);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(first, alias, linkType);
    await issueWritableDirectoryPickerGrant({
      scopeId: 'session-a', senderId: 7, directory: alias,
    });
    rmSync(alias, { recursive: true, force: true });
    symlinkSync(second, alias, linkType);

    await expect(consumeWritableDirectoryPickerGrants({
      scopeId: 'session-a', senderId: 7, requestedDirs: [alias], previousDirs: [],
    })).rejects.toThrow(/changed after it was selected/i);
  });

  it.each([299_999, 300_000, 300_001])('classifies the five-minute boundary at %dms', async (now) => {
    const output = join(fixture, 'output');
    mkdirSync(output);
    await issueWritableDirectoryPickerGrant({ scopeId: 'draft', senderId: 7, directory: output, now: 0 });
    const request = () => consumeWritableDirectoryPickerGrants({
      scopeId: 'draft', senderId: 7, requestedDirs: [output], previousDirs: [], now,
    });
    if (now < 300_000) await expect(request()).resolves.toBeUndefined();
    else {
      await expect(request()).rejects.toMatchObject({ code: 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED' });
      await expect(request()).rejects.toMatchObject({ code: 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED' });
    }
  });

  it('retains unexpired grants after a mixed batch fails and accepts a fresh picker proof', async () => {
    const first = join(fixture, 'first');
    const second = join(fixture, 'second');
    mkdirSync(first);
    mkdirSync(second);
    await issueWritableDirectoryPickerGrant({ scopeId: 'draft', senderId: 7, directory: first, now: 0 });
    await issueWritableDirectoryPickerGrant({ scopeId: 'draft', senderId: 7, directory: second, now: 200_000 });
    const request = (requestedDirs: string[]) => consumeWritableDirectoryPickerGrants({
      scopeId: 'draft', senderId: 7, requestedDirs, previousDirs: [], now: 300_001,
    });
    await expect(request([first, second])).rejects.toMatchObject({ code: 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED' });
    await expect(request([second])).resolves.toBeUndefined();
    await issueWritableDirectoryPickerGrant({ scopeId: 'draft', senderId: 7, directory: first, now: 300_001 });
    await expect(request([first])).resolves.toBeUndefined();
  });

  it('distinguishes an unavailable directory from missing authorization', async () => {
    const output = join(fixture, 'output');
    mkdirSync(output);
    await issueWritableDirectoryPickerGrant({ scopeId: 'draft', senderId: 7, directory: output });
    rmSync(output, { recursive: true });
    await expect(consumeWritableDirectoryPickerGrants({
      scopeId: 'draft', senderId: 7, requestedDirs: [output], previousDirs: [],
    })).rejects.toMatchObject({ code: 'WRITABLE_DIRECTORY_UNAVAILABLE' });
  });

  it.each([
    { name: 'recent project', recent: true, present: true, expected: null },
    { name: 'path outside the recent list', recent: false, present: true, expected: 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED' },
    { name: 'recent project removed from disk', recent: true, present: false, expected: 'WRITABLE_DIRECTORY_UNAVAILABLE' },
    { name: 'recent project replaced by a file', recent: true, present: 'file', expected: 'WRITABLE_DIRECTORY_UNAVAILABLE' },
  ])('issues recent-list grants only for an existing recent project: $name', async ({ recent, present, expected }) => {
    const output = join(fixture, 'output');
    if (present === 'file') writeFileSync(output, '');
    else if (present) mkdirSync(output);
    const issue = issueWritableDirectoryRecentGrant({
      scopeId: 'session-a',
      senderId: 7,
      directory: output,
      isRecentProject: async (candidate) => recent && candidate === output,
    });
    const consume = () => consumeWritableDirectoryPickerGrants({
      scopeId: 'session-a', senderId: 7, requestedDirs: [output], previousDirs: [],
    });
    if (expected === null) {
      await expect(issue).resolves.toBeUndefined();
      await expect(consume()).resolves.toBeUndefined();
      return;
    }
    await expect(issue).rejects.toMatchObject({ code: expected });
    if (!present) mkdirSync(output);
    await expect(consume()).rejects.toMatchObject({ code: 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED' });
  });
});

it('pins a project selection to the displayed target and the original picker choice', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cindy-project-picker-'));
  try {
    const link = join(root, 'selection');
    const a = join(root, 'art-a'), b = join(root, 'art-b');
    mkdirSync(a);
    mkdirSync(b);
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(a, link, kind);
    const input = { senderId: 5, scopeId: 'form' };
    const target = await issueWritableDirectoryPickerGrant({ ...input, directory: link, useCanonicalPath: true });
    expect(target).toBe(realpathSync(a));
    const save = { ...input, requestedDirs: [target], previousDirs: [], projectPaths: [target] };
    await consumeWritableDirectoryPickerGrants({ ...save, checkOnly: true });
    unlinkSync(link);
    symlinkSync(b, link, kind);
    await expect(consumeWritableDirectoryPickerGrants(save)).rejects.toThrow('changed');
    await issueWritableDirectoryPickerGrant({ ...input, directory: target });
    await expect(consumeWritableDirectoryPickerGrants(save)).rejects.toThrow('changed');
  } finally {
    clearWritableDirectoryPickerGrantsForTesting();
    rmSync(root, { recursive: true, force: true });
  }
});
