import { describe, expect, it } from 'vitest';

import { createComposerVoiceDictationMarks } from '@/session/composerVoiceDictation';

describe('composer voice dictation marks', () => {
  it('marks a draft only when the voice run changed its text', () => {
    const marks = createComposerVoiceDictationMarks();
    const run = marks.beginVoiceRun('task-a', 'typed ');
    marks.noteVoiceDraft(run, 'typed ');
    expect(marks.has('task-a')).toBe(false);
    marks.noteVoiceDraft(run, 'typed hello');
    expect(marks.has('task-a')).toBe(true);
    marks.noteVoiceDraft(run, 'typed ');
    expect(marks.has('task-a')).toBe(false);
  });

  it('keeps an earlier dictation when a later run is cancelled, and resets on an emptied draft', () => {
    const marks = createComposerVoiceDictationMarks();
    marks.mark('task-a');
    const run = marks.beginVoiceRun('task-a', 'dictated');
    marks.noteVoiceDraft(run, 'dictated');
    expect(marks.has('task-a')).toBe(true);
    marks.noteDraft('task-a', 'dictated and edited');
    expect(marks.has('task-a')).toBe(true);
    marks.noteDraft('task-a', '  ');
    expect(marks.has('task-a')).toBe(false);
  });

  it('keeps the marker through appends and drops it on a whole replacement', () => {
    const marks = createComposerVoiceDictationMarks();
    marks.mark('task-a');
    marks.noteDraft('task-a', 'spoken words\n\nshared text');
    expect(marks.has('task-a')).toBe(true);
    marks.clear('task-a');
    expect(marks.has('task-a')).toBe(false);
  });

  it('keeps draft scopes apart', () => {
    const marks = createComposerVoiceDictationMarks();
    marks.noteVoiceDraft(marks.beginVoiceRun('task-a\u0000queue:q1', ''), 'spoken');
    expect(marks.has('task-a\u0000queue:q1')).toBe(true);
    expect(marks.has('task-a')).toBe(false);
    expect(marks.has('task-b')).toBe(false);
  });
});
