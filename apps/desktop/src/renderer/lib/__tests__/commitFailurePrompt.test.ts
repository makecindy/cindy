import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttachedFile } from '@/lib/fileTypes';

vi.mock('@/state/newMakerDraft', () => ({ resetDraftWorkspaceTargets: vi.fn() }));

import {
  buildCommitFailurePrompt,
  condenseCommitFailureOutput,
  prefillCommitFailureDraft,
} from '@/lib/commitFailurePrompt';
import {
  clearDraft,
  getDraft,
  plainTextToTiptapDoc,
  registerDraftFlush,
  saveDraft,
} from '@/lib/composerDraftStore';

const DRAFT_KEY = 'commit-failure-task';
const t = ((key: string) => key) as unknown as TFunction;
const draftText = () => JSON.stringify(getDraft(DRAFT_KEY)?.text ?? null);

afterEach(() => clearDraft(DRAFT_KEY));

describe('condenseCommitFailureOutput', () => {
  it('drops terminal styling, progress and passing steps but keeps the failure', () => {
    const output = condenseCommitFailureOutput(
      [
        '\u001b[36m[STARTED]\u001b[39m Preparing',
        '[COMPLETED] Preparing',
        '⠋ Running checks',
        '✔ format',
        'Progress 10%\rProgress 100%',
        'npm notice New version available',
        '(node:42) [DEP0001] DeprecationWarning: old call',
        '\u001b[31msrc/cart.ts:12 error\u001b[39m missing import',
        '    at run (/work/demo/node_modules/tool/index.js:1:1)',
        '',
        '',
        '',
        'retrying',
        'retrying',
        'hook failed',
      ].join('\r\n'),
    );

    expect(output).toBe('src/cart.ts:12 error missing import\n\nretrying\nhook failed');
  });

  it('keeps coverage percentages that explain the failure', () => {
    expect(condenseCommitFailureOutput('Statements : 62% ( 10/16 )')).toBe('Statements : 62% ( 10/16 )');
  });

  it('keeps the output when every line looks like noise', () => {
    expect(condenseCommitFailureOutput('✔ format')).toBe('✔ format');
  });

  it('keeps an early error and the final lines of a very long output within the limit', () => {
    const lines = Array.from({ length: 20_000 }, (_, index) => `checking module ${index}`);
    lines[300] = 'src/early.ts: error TS2304: Cannot find name';
    lines.push('hook exited with code 1');

    const output = condenseCommitFailureOutput(lines.join('\n'));

    expect(output).toContain('src/early.ts: error TS2304: Cannot find name');
    expect(output.endsWith('hook exited with code 1')).toBe(true);
    expect(output).toContain('[…]');
    expect(output.length).toBeLessThan(6_500);
  });

  it('hides credentials even when terminal styling splits them', () => {
    const output = condenseCommitFailureOutput('error: token=\u001b[31mdemo-\u001b[39mplaceholder rejected');

    expect(output).toContain('[REDACTED]');
    expect(output).not.toContain('placeholder');
  });
});

describe('commit failure handoff', () => {
  it('fences output that already contains a code fence', () => {
    const prompt = buildCommitFailurePrompt(t, 'error in README\n```ts\nbroken\n```');

    expect(prompt).toContain('\n\n````text\nerror in README');
    expect(prompt.endsWith('\n````')).toBe(true);
  });

  it('fills an empty composer', () => {
    prefillCommitFailureDraft(t, DRAFT_KEY, 'lint error');

    expect(getDraft(DRAFT_KEY)?.text).toEqual(
      plainTextToTiptapDoc(buildCommitFailurePrompt(t, 'lint error')),
    );
  });

  it('appends after text the composer has not saved yet and keeps attachments', () => {
    const attachments: AttachedFile[] = [
      {
        id: 'a1',
        name: 'log.txt',
        path: '/work/demo/log.txt',
        ext: '.txt',
        size: 16,
        category: 'text',
        mimeType: 'text/plain',
      },
    ];
    const unregister = registerDraftFlush(DRAFT_KEY, () =>
      saveDraft(DRAFT_KEY, { text: plainTextToTiptapDoc('unfinished note'), attachments }),
    );

    prefillCommitFailureDraft(t, DRAFT_KEY, 'lint error');
    unregister();

    expect(draftText().indexOf('unfinished note')).toBeGreaterThan(-1);
    expect(draftText().indexOf('unfinished note')).toBeLessThan(draftText().indexOf('lint error'));
    expect(getDraft(DRAFT_KEY)?.attachments).toBe(attachments);
  });

  it('keeps attachments without prepending an empty paragraph when existing text is blank', () => {
    const attachments: AttachedFile[] = [
      {
        id: 'a2',
        name: 'screen.png',
        path: '/work/demo/screen.png',
        ext: '.png',
        size: 128,
        category: 'image',
        mimeType: 'image/png',
      },
    ];
    saveDraft(DRAFT_KEY, {
      text: { type: 'doc', content: [{ type: 'paragraph' }] },
      attachments,
    });

    prefillCommitFailureDraft(t, DRAFT_KEY, 'lint error');

    expect(getDraft(DRAFT_KEY)?.text).toEqual(
      plainTextToTiptapDoc(buildCommitFailurePrompt(t, 'lint error')),
    );
    expect(getDraft(DRAFT_KEY)?.attachments).toBe(attachments);
  });

  it('names the selected repository when repoPath is provided', () => {
    const tWithParams = ((key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key) as unknown as TFunction;

    const withRepo = buildCommitFailurePrompt(tWithParams, 'lint error', 'services/billing-api');
    const withoutRepo = buildCommitFailurePrompt(tWithParams, 'lint error');

    expect(withRepo).toContain('rightSidebar.review.commit.agentPromptRepo:{"repoPath":"services/billing-api"}');
    expect(withoutRepo).not.toContain('agentPromptRepo');
  });
});
