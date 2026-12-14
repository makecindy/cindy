import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/state/newMakerDraft', () => ({ resetDraftWorkspaceTargets: vi.fn() }));

import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import {
  appendQuoteToDraft,
  clearComposerVoiceDictation,
  clearDraft,
  getDraft,
  hasComposerVoiceDictation,
  markComposerVoiceDictation,
  plainTextToTiptapDoc,
  saveDraft,
} from '@/lib/composerDraftStore';
import { prefillErrorDiagnosisDraft } from '@/lib/errorDiagnosisPrompt';

function loadFillComposerWithSuggestion(): (prompt: string) => boolean {
  const source = readFileSync(resolve(__dirname, '../features/cc-agent/NewMakerDraftRoute.tsx'), 'utf8');
  const start = source.indexOf('  const fillComposerWithSuggestion = useCallback(');
  const end = source.indexOf('  const handleResolveBranchConflict = useCallback(');
  if (start < 0 || end <= start) throw new Error('fillComposerWithSuggestion not found in NewMakerDraftRoute.tsx');
  const code = ts.transpileModule(`${source.slice(start, end)}\nreturn fillComposerWithSuggestion;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const bindings: Record<string, unknown> = {
    useCallback: (fn: unknown) => fn,
    sendInFlightRef: { current: false },
    composerMutationLockedRef: { current: false },
    getComposerDraft: getDraft,
    saveComposerDraft: saveDraft,
    clearComposerVoiceDictation,
    plainTextToTiptapDoc,
    NEW_MAKER_DRAFT_KEY,
  };
  return new Function(...Object.keys(bindings), code)(...Object.values(bindings));
}

const draftText = (key: string) =>
  JSON.stringify(getDraft(key)?.text ?? null);

afterEach(() => {
  clearDraft(NEW_MAKER_DRAFT_KEY);
  clearDraft('voice-quote-task');
});

describe('voice dictation marker when something else writes the draft', () => {
  it('drops the marker when a suggestion card replaces the dictated draft', () => {
    saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('帮我查下天器'), attachments: [] });
    markComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);

    expect(loadFillComposerWithSuggestion()('找出几件你能帮我的事')).toBe(true);

    expect(draftText(NEW_MAKER_DRAFT_KEY)).toBe(JSON.stringify(plainTextToTiptapDoc('找出几件你能帮我的事')));
    expect(hasComposerVoiceDictation(NEW_MAKER_DRAFT_KEY)).toBe(false);
  });

  it('keeps the marker when a quote is appended to the dictated draft', () => {
    saveDraft('voice-quote-task', { text: plainTextToTiptapDoc('总结一下这段'), attachments: [] });
    markComposerVoiceDictation('voice-quote-task');

    appendQuoteToDraft('voice-quote-task', { text: 'quoted reply' });

    expect(draftText('voice-quote-task')).toContain('总结一下这段');
    expect(draftText('voice-quote-task')).toContain('quoted reply');
    expect(hasComposerVoiceDictation('voice-quote-task')).toBe(true);
  });

  it('keeps the marker when a diagnosis prompt is appended, drops it when it fills an empty draft', () => {
    saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('看下这个报错'), attachments: [] });
    markComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
    prefillErrorDiagnosisDraft('diagnose: boom');
    expect(draftText(NEW_MAKER_DRAFT_KEY)).toContain('看下这个报错');
    expect(hasComposerVoiceDictation(NEW_MAKER_DRAFT_KEY)).toBe(true);

    clearDraft(NEW_MAKER_DRAFT_KEY);
    markComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
    prefillErrorDiagnosisDraft('diagnose: boom');
    expect(draftText(NEW_MAKER_DRAFT_KEY)).toBe(JSON.stringify(plainTextToTiptapDoc('diagnose: boom')));
    expect(hasComposerVoiceDictation(NEW_MAKER_DRAFT_KEY)).toBe(false);
  });
});
