import { describe, expect, it, vi } from 'vitest';
import type { SessionShareExportOutcome } from '../../session-share/sessionShareExportCore';
import { continuationPrompt } from '../continuationPromptCore';
import type { IncomingMove } from '../journal';
import { leftBehindSummary, queuedForMove, readLeftBehind, type LeftBehind } from '../leftBehindCore';
import { lighterMove, type MoveLoad } from '../moveLoadCore';
import { TargetAnswerError } from '../moveRetryCore';
import { packConversation, type ConversationScope } from '../packConversationCore';
import type { SourceSession } from '../sourceInspectionCore';

describe('choosing what a move can go without', () => {
  const steps = (code: string, packed: Parameters<typeof lighterMove>[2], answered = true) => {
    const taken: MoveLoad[] = [];
    let load: MoveLoad = {};
    for (;;) {
      const next = lighterMove(load, answered ? new TargetAnswerError(code) : new Error(code), packed);
      if (!next) return taken;
      taken.push(next);
      load = { ...load, ...next };
      expect(taken.length).toBeLessThan(10);
    }
  };
  const whole = { partial: true } as const;
  const changes = { partial: true, changesOnly: true } as const;

  it('makes room with the files that can be made again before it gives up the rest', () => {
    expect(steps('MIGRATION_NO_SPACE', whole)).toEqual([{ files: 'essential' }, { files: 'none' }]);
    expect(steps('MIGRATION_NO_SPACE', changes)).toEqual([{ files: 'none' }]);
    expect(steps('MIGRATION_NO_MEMORY', whole)).toEqual([
      { textOnly: true }, { noImages: true }, { files: 'essential' }, { files: 'none' },
    ]);
  });

  it('gives up the Git history before the files', () => {
    for (const code of ['MIGRATION_REPOSITORY_UNAVAILABLE', 'MIGRATION_INVALID_BUNDLE', 'MIGRATION_FAILED'])
      expect(steps(code, changes)).toEqual([{ wholeFolder: true }, { noHistory: true }, { files: 'none' }]);
    expect(steps('MIGRATION_TARGET_NOT_EMPTY', whole)).toEqual([{ noHistory: true }, { files: 'none' }]);
  });

  it('leaves moving files behind only after the source kept changing', () => {
    expect(steps('MIGRATION_WORKSPACE_CHANGED', whole, false)).toEqual([{ leaveChanging: true }]);
    expect(steps('MIGRATION_INCOMPLETE_CONTEXT', whole)).toEqual([{ textOnly: true }]);
  });

  it.each([
    'MIGRATION_ACCESS_REVOKED', 'MIGRATION_CANNOT_CANCEL', 'MIGRATION_ID_CONFLICT', 'MIGRATION_UNSUPPORTED',
    'MIGRATION_CANCELLED', 'MIGRATION_TIMEOUT', 'MIGRATION_TARGET_BUSY', 'MIGRATION_TARGET_UNKNOWN',
  ])('never packs less because of %s', (code) => {
    expect(steps(code, changes)).toEqual([]);
    expect(steps(code, whole, false)).toEqual([]);
  });

  it('packs less for a lost connection or an older target only as it did before', () => {
    expect(steps('MIGRATION_FAILED', whole, false)).toEqual([]);
    expect(steps('MIGRATION_NO_SPACE', {})).toEqual([]);
    expect(steps('MIGRATION_REPOSITORY_UNAVAILABLE', {})).toEqual([{ wholeFolder: true }]);
  });
});

describe('packing a conversation that does not go along whole', () => {
  const member = (id: string, extra: Partial<SourceSession> = {}) =>
    ({ id, agentKind: 'cc', agentDeviceId: null, ...extra }) as SourceSession;
  const ok = (extra: Partial<Extract<SessionShareExportOutcome, { status: 'ok' }>> = {}): SessionShareExportOutcome => ({
    status: 'ok', unpackedBytes: 1, filePath: 'x', fidelity: 'full', missingTranscripts: [],
    mediaMissing: 0, mediaDropped: 0, orcaWorkers: 0, ...extra,
  });
  const run = (
    members: SourceSession[],
    answer: (scope: ConversationScope) => SessionShareExportOutcome,
    input: Partial<Parameters<typeof packConversation>[0]> = {},
  ) => {
    const scopes: Array<{ textOnly: string[]; noImages: boolean }> = [];
    const packed = packConversation(
      { members, load: {}, partial: true, maxTranscripts: 2, ...input },
      {
        assertCurrent() {},
        packingLess() {},
        oversize: () => new Error('MIGRATION_NO_MEMORY'),
        export: async (scope) => {
          scopes.push({ textOnly: [...scope.textOnly], noImages: scope.noImages });
          return answer(scope);
        },
      },
    );
    return { packed, scopes };
  };
  const oversize = (mediaBytes: number): SessionShareExportOutcome =>
    ({ status: 'oversize', totalBytes: 100, mediaBytes, limitBytes: 50 });

  it('turns only the member whose history is missing into text', async () => {
    const { packed, scopes } = run([member('lead'), member('worker')], ({ textOnly }) =>
      textOnly.has('worker') ? ok({ fidelity: 'partial' }) : ok({ fidelity: 'partial', membersWithoutTranscript: ['worker'] }));
    expect([...(await packed).textOnly]).toEqual(['worker']);
    expect(scopes).toHaveLength(2);
  });

  it('drops images alone when that is enough, and the history first when it is not', async () => {
    const images = run([member('lead')], ({ noImages }) => (noImages ? ok({ mediaDropped: 3 }) : oversize(60)));
    expect(await images.packed).toMatchObject({ images: 3 });
    expect(images.scopes.map((scope) => scope.noImages)).toEqual([false, true]);
    const both = run([member('lead')], ({ noImages, textOnly }) =>
      noImages && textOnly.size ? ok({ fidelity: 'db-only', mediaDropped: 1 }) : oversize(10));
    await both.packed;
    expect(both.scopes).toEqual([
      { textOnly: [], noImages: false }, { textOnly: ['lead'], noImages: false }, { textOnly: ['lead'], noImages: true },
    ]);
  });

  it('refuses only when not even the text fits', async () => {
    await expect(run([member('lead')], () => oversize(0)).packed).rejects.toThrow('MIGRATION_NO_MEMORY');
  });

  it('keeps the strict rules for a copy or an older target', async () => {
    const strict = { partial: false };
    await expect(run([member('lead')], () => oversize(60), strict).packed).rejects.toThrow('MIGRATION_NO_MEMORY');
    await expect(run([member('lead')], () => ok({ missingTranscripts: ['a'], membersWithoutTranscript: ['lead'] }), strict).packed)
      .rejects.toThrow('MIGRATION_INCOMPLETE_CONTEXT');
    await expect(run([member('lead')], () => ok({ mediaDropped: 1 }), strict).packed)
      .rejects.toThrow('MIGRATION_INCOMPLETE_CONTEXT');
  });

  it('does not mistake a cancelled move for a history it cannot read', async () => {
    const pack = vi.fn();
    await expect(packConversation(
      { members: [member('lead')], load: {}, partial: true, maxTranscripts: 2 },
      {
        assertCurrent() { throw new Error('MIGRATION_CANCELLED'); },
        packingLess: pack,
        oversize: () => new Error('unused'),
        export: async () => { throw new Error('broken history'); },
      },
    )).rejects.toThrow('MIGRATION_CANCELLED');
    expect(pack).not.toHaveBeenCalled();
  });
});

describe('telling the next agent what stayed behind', () => {
  const move = (left: LeftBehind): IncomingMove =>
    ({ autoContinue: true, sourceDeviceName: 'Laptop', sourceWorkingDir: '/old/app', left }) as IncomingMove;
  const left: LeftBehind = {
    projects: [
      {
        folder: '/old/app',
        files: 'all',
        repository: { url: 'https://git.example.test/app.git', branch: 'main', commit: 'a'.repeat(40), unpushed: 2 },
      },
      { folder: '/old/lib', files: 'rebuildable', rebuildable: { total: 30, folders: ['node_modules'] } },
    ],
    skipped: { total: 2, entries: [{ path: 'secret', code: 'MIGRATION_FILE_UNREADABLE' }] },
    images: 1,
    queued: { messages: [{ text: 'run the tests', files: 1 }, { text: 'ship it', member: 'Docs' }], unlisted: 1 },
  };

  it('survives the trip and a round through the manifest', () => {
    expect(readLeftBehind(JSON.parse(JSON.stringify(left)))).toEqual(left);
    expect(readLeftBehind(undefined)).toBeUndefined();
  });

  it.each([
    { projects: 'x' },
    { projects: [{ folder: '' }] },
    { projects: [{ folder: '/a', files: 'some' }] },
    { projects: [{ folder: '/a', repository: { commit: 'HEAD; rm' } }] },
    { skipped: { total: -1, entries: [] } },
    { skipped: { total: 1, entries: Array.from({ length: 21 }, () => ({ path: 'a', code: 'b' })) } },
    { images: 'many' },
    { queued: { messages: [{ text: 'x'.repeat(20_001) }] } },
  ])('rejects a malformed note %#', (value) => {
    expect(() => readLeftBehind(value)).toThrow('MIGRATION_INVALID_MANIFEST');
  });

  it('names every gap, where to get it, and the messages that were waiting', () => {
    const text = continuationPrompt(move(left), 'Studio', '/new/app');
    for (const part of [
      'project folder only in part',
      'The files of /old/app did not come along',
      'https://git.example.test/app.git (branch main, commit ' + 'a'.repeat(40) + ')',
      '2 commits were never pushed',
      'From /old/lib, 30 folders were left out because the project was too large: node_modules, and more',
      '2 files or folders could not be copied: secret, and more',
      '1 image from the conversation did not come along',
      '1. run the tests [1 attached file stayed on the other computer]',
      '2. (for the worker "Docs") ship it',
      '1 more waiting message could not be brought along',
    ])
      expect(text).toContain(part);
  });

  it('shows the user a short count of the same gaps', () => {
    expect(leftBehindSummary(left)).toEqual({ files: 'all', history: true, entries: 2, images: 1, queued: 1 });
    expect(leftBehindSummary({ queued: { messages: [{ text: 'hi' }] } })).toBeUndefined();
  });

  it('bounds the waiting messages and counts the ones it cannot carry', () => {
    const many = queuedForMove(Array.from({ length: 60 }, (_, index) => ({ text: `message ${index}` })), 1)!;
    expect(many.messages).toHaveLength(50);
    expect(many.unlisted).toBe(11);
    expect(queuedForMove([{ text: 'x'.repeat(20_001) }, { text: 'short' }])).toEqual({
      messages: [{ text: 'short' }], unlisted: 1,
    });
    expect(queuedForMove([])).toBeUndefined();
  });
});
