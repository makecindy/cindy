import { describe, expect, it } from 'vitest';
import {
  buildRewindPreviewState,
  isCommitReadyRewindState,
  rewindCommitBindOpts,
} from '@/session/rewindPreview';

describe('rewindPreview model', () => {
  it('maps file rewind previews to the default confirm state', () => {
    const draftQuotes = [{ text: 'quoted context', sourcePath: 'docs/spec.md' }];
    const state = buildRewindPreviewState(
      'm2',
      'retry this',
      {
        canRewind: true,
        filesChanged: ['apps/mobile/App.tsx'],
        insertions: 3,
        deletions: 1,
      },
      draftQuotes,
      'ordered marked body',
    );

    expect(state).toEqual({
      kind: 'default',
      clientId: 'm2',
      draftText: 'retry this',
      draftQuotes,
      draftOrderedBody: 'ordered marked body',
      filesChanged: ['apps/mobile/App.tsx'],
      insertions: 3,
      deletions: 1,
    });
    expect(isCommitReadyRewindState(state)).toBe(true);
  });

  it('treats checkpoint soft failures as history-only rewind, matching desktop behavior', () => {
    const state = buildRewindPreviewState('m2', 'retry this', {
      canRewind: false,
      error: 'No file checkpoint found for this message',
      filesChanged: [],
    });

    expect(state).toEqual({
      kind: 'empty',
      clientId: 'm2',
      draftText: 'retry this',
      draftQuotes: [],
      note: 'No file checkpoint found for this message',
    });
    expect(isCommitReadyRewindState(state)).toBe(true);
  });

  it('blocks malformed preview payloads', () => {
    const state = buildRewindPreviewState('m2', 'retry this', { ok: true });

    expect(state.kind).toBe('error');
    expect(isCommitReadyRewindState(state)).toBe(false);
  });

  it('binds conversation-only confirmation so commit cannot restore files', () => {
    const empty = buildRewindPreviewState('m2', 'retry this', {
      canRewind: true,
      conversationOnly: true,
      filesChanged: [],
    });
    const withFiles = buildRewindPreviewState('m2', 'retry this', {
      canRewind: true,
      filesChanged: ['apps/mobile/App.tsx'],
    });

    expect(empty.kind).toBe('empty');
    expect(withFiles.kind).toBe('default');
    if (empty.kind !== 'empty' || withFiles.kind !== 'default') {
      throw new Error('unexpected rewind preview kinds');
    }
    expect(rewindCommitBindOpts(empty)).toEqual({ allowFileRestore: false });
    expect(rewindCommitBindOpts(withFiles)).toBeUndefined();
  });
  it('retains the previewed batch members in the commit acknowledgement', () => {
    const rows = [{ clientId: 'head', content: 'first' }, { clientId: 'tail', content: 'second' }];
    const state = buildRewindPreviewState('tail', 'second', { canRewind: true, queuedBatchMessages: rows });
    expect(state.kind).toBe('empty');
    if (!isCommitReadyRewindState(state)) throw new Error('not ready');
    expect(state.queuedBatchMessages).toEqual(rows);
    expect(rewindCommitBindOpts(state)).toEqual({ allowFileRestore: false, confirmedBatchClientIds: ['head', 'tail'] });
  });

});

describe('running rewind confirmation', () => {
  const runningTurn = 'a'.repeat(64);
  const preview = { canRewind: false, code: 'SESSION_RUNNING', runningTurn };
  const confirm = (payload: unknown, queuedBatch = false) => buildRewindPreviewState(
    'm2', 'retry', payload, [], 'original', undefined, { queuedBatch },
  );

  it('offers to stop only the identified turn and never restores unpreviewed files', () => {
    const state = confirm(preview);
    expect(state).toMatchObject({ kind: 'running', runningTurn, draftOrderedBody: 'original' });
    if (!isCommitReadyRewindState(state)) throw new Error('missing confirmation');
    expect(rewindCommitBindOpts(state)).toEqual({ stopIfRunning: true, allowFileRestore: false });
  });

  it('blocks batches, missing negotiation and malformed or unrelated errors', () => {
    for (const state of [
      confirm(preview, true), confirm({ ...preview, runningTurn: null }), confirm({ ...preview, queuedBatchMessages: [{}] }),
      confirm({ ...preview, runningTurn: '' }), confirm({ ...preview, code: 'PERMISSION_DENIED' }),
      confirm({ ...preview, canRewind: true }), buildRewindPreviewState('m2', 'retry', preview),
    ]) {
      expect(state.kind).toBe('error');
      expect(isCommitReadyRewindState(state)).toBe(false);
    }
  });
});
