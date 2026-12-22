import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InteractionDecision } from '@cindy/maker-core';
import type { InteractiveCardSpec } from '@cindy/im';
import { setMainLocale } from '../../../i18n.desktop';
afterEach(() => setMainLocale('en'));
import { createQuestionCard, type QuestionRequest } from '../questionCard';

function fixture(questions: QuestionRequest['questions']) {
  let settle!: (answer: InteractionDecision) => void;
  const controls = { answer: vi.fn(), settled: new Promise<InteractionDecision>(r => { settle = r; }) };
  const frames: Array<{ card: InteractiveCardSpec; closed: boolean }> = [];
  const card = createQuestionCard({ kind: 'ask_user_question', requestId: 'q', questions }, controls,
    async (value, closed) => { frames.push({ card: value, closed }); });
  const click = (suffix: string) => card.click(frames.at(-1)!.card.buttons!.find(b => b.id.endsWith(suffix))!.id);
  return { card, controls, frames, click, settle };
}

describe('async question choices', () => {
  it('keeps all 24 Pi select buttons and accepts a literal OK as the only answer', async () => {
    const options = Array.from({ length: 24 }, (_, i) => ({ label: `Color ${i + 1}` }));
    const f = fixture([{ question: 'Color?', options, answerConstraints: { required: false } }]);
    await f.card.ready;
    expect(f.frames[0].card.buttons?.map(button => button.label)).toEqual(
      options.map(({ label }, i) => `1·${i + 1} ${label}`),
    );
    expect(await f.card.replyText('OK')).toBe(true);
    expect(await f.card.replyText('late')).toBe(false);
    expect(f.controls.answer).toHaveBeenCalledExactlyOnceWith({ kind: 'ask_user_question', answers: { 'Color?': 'OK' } });
  });

  it('keeps the empty submit action for an optional enum', async () => {
    const f = fixture([{ id: 'color', question: 'Color?', options: [{ label: 'Red' }],
      answerConstraints: { required: false, choices: ['Red'] } }]);
    await f.card.ready;
    expect(await f.click(':submit')).toBe(true);
    expect(f.controls.answer).toHaveBeenCalledExactlyOnceWith({ kind: 'ask_user_question', answers: { color: '' } });
  });

  it('allows optional fields to stay empty, including an entirely optional form', async () => {
    const f = fixture([{ id: 'name', question: 'Name?' },
      { id: 'note', question: 'Note?', answerConstraints: { required: false } }]);
    await f.card.ready;
    await f.card.replyText('1: Cindy');
    expect(await f.card.submit()).toBe(true);
    expect(f.controls.answer).toHaveBeenCalledWith({ kind: 'ask_user_question', answers: { name: 'Cindy', note: '' } });
    const optional = fixture([{ id: 'note', question: 'Note?', answerConstraints: { required: false } }]);
    await optional.card.ready;
    expect(optional.frames[0].card.buttons!.some(b => b.id.endsWith(':submit'))).toBe(true);
    expect(await optional.card.replyText('OK')).toBe(true);
    expect(optional.controls.answer).toHaveBeenCalledWith({ kind: 'ask_user_question', answers: { note: '' } });
  });
  it('validates the decoded option label rather than its number and preserves the previous valid answer', async () => {
    const f = fixture([{ id: 'mode', question: 'Mode?', options: [{ label: 'Personal' }, { label: 'No' }],
      answerConstraints: { required: true, choices: ['Personal', 'No'], minLength: 3 } },
      { id: 'note', question: 'Note?', answerConstraints: { required: false } }]);
    await f.card.ready;
    expect(await f.card.replyText('1: 1')).toBe(true);
    expect(await f.card.replyText('1: 2')).toBe(false);
    expect(await f.card.submit()).toBe(true);
    expect(f.controls.answer).toHaveBeenCalledWith({ kind: 'ask_user_question', answers: { mode: 'Personal', note: '' } });
  });
  it.each(['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'fr', 'es', 'de', 'pt-PT', 'pt-BR', 'zh-Hant-x-lzh', 'zh-Hans-x-lzh'] as const)(
    'renders instructions and submit controls in %s', async locale => {
      setMainLocale(locale);
      const f = fixture([{ question: 'Choose', multiSelect: true, options: [{ label: 'A' }] }]);
      await f.card.ready;
      expect(f.frames[0].card.body).not.toContain('imBot.text.');
      expect(f.frames[0].card.buttons!.at(-1)!.label).not.toContain('imBot.text.');
    });
  it('uses stable question IDs, requires all questions and serializes multi-select as the native UI does', async () => {
    const f = fixture([
      { id: 'format', question: 'Format?', options: [{ label: 'PDF' }, { label: 'Text' }] },
      { id: 'languages', question: 'Languages?', multiSelect: true, options: [{ label: 'English' }, { label: 'Chinese' }] },
    ]);
    await f.card.ready;
    expect(await f.click(':submit')).toBe(false);
    await f.click(':0:0');
    expect(await f.click(':submit')).toBe(false);
    await f.click(':1:0');
    await f.click(':1:1');
    expect(f.controls.answer).not.toHaveBeenCalled();
    expect(await f.click(':submit')).toBe(true);
    expect(f.controls.answer).toHaveBeenCalledExactlyOnceWith({ kind: 'ask_user_question', answers: {
      format: 'PDF', languages: '["English","Chinese"]',
    } });
    expect(f.frames.at(-1)!.closed).toBe(false);
    expect(f.frames.at(-1)!.card.buttons).toEqual([]);
    f.settle(f.controls.answer.mock.calls[0][0]);
    await vi.waitFor(() => expect(f.frames.at(-1)!.closed).toBe(true));
  });
  it('rejects stale revisions, lets users uncheck choices and ignores clicks after App answers', async () => {
    const f = fixture([{ question: 'Choose', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }]);
    await f.card.ready;
    const stale = f.frames[0].card.buttons![1].id;
    await f.click(':0:0');
    expect(await f.card.click(stale)).toBe(false);
    await f.click(':0:0');
    expect(await f.click(':submit')).toBe(false);
    const live = f.frames.at(-1)!.card.buttons![0].id;
    f.settle({ kind: 'ask_user_question', answers: { Choose: '["B"]' } });
    await vi.waitFor(() => expect(f.frames.at(-1)!.closed).toBe(true));
    expect(await f.card.click(live)).toBe(false);
    expect(f.controls.answer).not.toHaveBeenCalled();
  });
  it('maps text option numbers to the same multi-select answer as buttons', async () => {
    const f = fixture([{ id: 'format', question: 'Formats?', multiSelect: true, options: [{ label: 'PDF' }, { label: 'Text' }] }]);
    await f.card.ready;
    await f.card.replyText('1,2');
    expect(f.controls.answer).not.toHaveBeenCalled();
    await f.card.submit();
    expect(f.controls.answer).toHaveBeenCalledExactlyOnceWith({ kind: 'ask_user_question', answers: { format: '["PDF","Text"]' } });
    f.settle(f.controls.answer.mock.calls[0][0]);
  });
  it('accepts quoted free text and combines numbered answers with button choices', async () => {
    const f = fixture([{ id: 'format', question: 'Format?', options: [{ label: 'PDF' }] },
      { id: 'notes', question: 'Any constraints?' }]);
    await f.card.ready;
    await f.click(':0:0');
    expect(await f.card.replyText('ambiguous unnumbered text')).toBe(false);
    expect(await f.card.replyText('2: Keep it short')).toBe(true);
    expect(f.controls.answer).not.toHaveBeenCalled();
    await f.click(':submit');
    expect(f.controls.answer).toHaveBeenCalledExactlyOnceWith({ kind: 'ask_user_question', answers: {
      format: 'PDF', notes: 'Keep it short',
    } });
    const single = fixture([{ id: 'name', question: 'Name?' }]);
    await single.card.ready;
    expect(await single.card.replyText('Cindy')).toBe(true);
    expect(await single.card.replyText('Duplicate')).toBe(false);
    expect(single.controls.answer).toHaveBeenCalledExactlyOnceWith({ kind: 'ask_user_question', answers: { name: 'Cindy' } });
  });
  it('does not accept options violating server-authored constraints', async () => {
    const f = fixture([{ question: 'Choose', options: [{ label: 'A' }], answerConstraints: { required: true, minLength: 2 } }]);
    await f.card.ready;
    expect(await f.click(':0:0')).toBe(false);
    expect(f.controls.answer).not.toHaveBeenCalled();
  });
  it('single-select sends exactly once and abort removes its keyboard', async () => {
    const f = fixture([{ question: 'Choose', options: [{ label: 'A' }] }]);
    await f.card.ready;
    const button = f.frames[0].card.buttons![0].id;
    await f.card.click(button);
    expect(await f.card.click(button)).toBe(false);
    expect(f.controls.answer).toHaveBeenCalledOnce();
    f.settle({ kind: 'ask_user_question', answers: {} });
    await vi.waitFor(() => expect(f.frames.at(-1)).toMatchObject({ closed: true, card: { buttons: [] } }));
  });
});

describe('submitting before every question is answered', () => {
  it('names the unanswered questions on the card and keeps it answerable', async () => {
    const f = fixture([
      { id: 'platform', question: 'Platforms?', multiSelect: true, options: [{ label: 'Android' }, { label: 'iOS' }] },
      { id: 'source', question: 'Source?', options: [{ label: 'release' }, { label: 'custom' }] },
    ]);
    await f.card.ready;
    await f.click(':0:0');
    const shown = f.frames.length;
    expect(await f.click(':submit')).toBe(false);
    expect(f.frames).toHaveLength(shown + 1);
    expect(f.frames.at(-1)!.card.body).toContain('Not answered yet: question 2');
    expect(f.frames.at(-1)!.card.buttons!.some(b => b.id.endsWith(':submit'))).toBe(true);
    expect(f.controls.answer).not.toHaveBeenCalled();

    await f.click(':1:0');
    expect(f.frames.at(-1)!.card.body).not.toContain('Not answered yet');
    expect(await f.click(':submit')).toBe(true);
    expect(f.controls.answer).toHaveBeenCalledOnce();
  });

  it('asks for a choice when the only question has none', async () => {
    const f = fixture([{ question: 'Platforms?', multiSelect: true, options: [{ label: 'Android' }, { label: 'iOS' }] }]);
    await f.card.ready;
    expect(await f.click(':submit')).toBe(false);
    expect(f.frames.at(-1)!.card.body).toContain('No answer yet');
    expect(f.controls.answer).not.toHaveBeenCalled();
  });
});

describe('closing a card with the final answer', () => {
  it('writes the final answer once', async () => {
    const f = fixture([{ id: 'env', question: 'Where?', options: [{ label: 'Staging' }, { label: 'Production' }] }]);
    await f.card.ready;
    await f.click(':0:0');
    f.settle(f.controls.answer.mock.calls[0][0]);
    await vi.waitFor(() => expect(f.frames.at(-1)!.closed).toBe(true));
    expect(f.frames.at(-1)!.card.body.split('Selected: Staging')).toHaveLength(2);
  });

  it('shows the answer given in the App rather than an unsubmitted choice on the card', async () => {
    const f = fixture([{ id: 'langs', question: 'Languages?', multiSelect: true, options: [{ label: 'English' }, { label: 'Chinese' }] }]);
    await f.card.ready;
    await f.click(':0:0');
    f.settle({ kind: 'ask_user_question', answers: { langs: '["Chinese"]' } });
    await vi.waitFor(() => expect(f.frames.at(-1)!.closed).toBe(true));
    expect(f.frames.at(-1)!.card.body).toContain('Selected: Chinese');
    expect(f.frames.at(-1)!.card.body).not.toContain('Selected: English');
  });
});

describe('question card layout', () => {
  it('lays choices out as a list', async () => {
    const f = fixture([{ question: 'Pick a long option', options: [
      { label: 'A fairly long first option label' }, { label: 'Another fairly long option label' },
    ] }]);
    await f.card.ready;
    expect(f.frames[0].card.buttonLayout).toBe('list');
  });

  it('includes option previews with indentation preserved and caps total card bytes', async () => {
    const multi = fixture([{
      question: 'Send update?',
      options: [
        { label: 'Send', preview: '    const ok = true;\nLine two' },
        { label: 'Skip' },
      ],
    }]);
    await multi.card.ready;
    expect(multi.frames[0].card.body).toContain('>     const ok = true;\n> Line two');

    const frames: InteractiveCardSpec[] = [];
    const controls = { answer: vi.fn(), settled: new Promise<InteractionDecision>(() => {}) };
    const single = createQuestionCard(
      {
        kind: 'ask_user_question',
        requestId: 'q-single-preview',
        questions: [{
          question: 'Send update?',
          options: [
            { label: 'Send', preview: '    indented line\nDraft line 2' },
            { label: 'Edit first' },
          ],
        }],
      },
      controls,
      async (card) => { frames.push(card); },
      undefined,
      { single: true },
    );
    await single.ready;
    expect(frames[0].body).toContain('**Send**');
    expect(frames[0].body).toContain('>     indented line\n> Draft line 2');

    const huge = '汉'.repeat(15_000);
    const oversized = fixture([{
      question: 'Pick one?',
      options: [
        { label: 'Option A', preview: huge },
        { label: 'Option B', preview: huge },
        { label: 'Option C', preview: huge },
        { label: 'Option D', preview: huge },
      ],
    }]);
    await oversized.card.ready;
    const body = oversized.frames[0].card.body;
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThan(10_000);
    expect(body).toContain('truncated');
  });
});
