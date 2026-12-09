// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import type { UseFieldVoiceInputOptions } from '@/voice-input/useFieldVoiceInput';
import { WorkerTeamMemberFields, type WorkerTeamEditorProps } from '../WorkerTeamMemberFields';
import { WorkerTeamView } from '../WorkerTeamView';
import { createWorkerDraft, type WorkerMemberDraft } from '../workerFormDraft';
import type { WorkerTeamDraft } from '../workerTeamDraft';

const recognition = vi.hoisted(() => new Map<string, PromiseWithResolvers<string | null>>());

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, options?: { count?: number }) =>
    options?.count === undefined ? key : `${key} ${options.count}` }),
}));

vi.mock('@/voice-input/useFieldVoiceInput', async () => {
  const { useCallback, useRef, useState } = await import('react');
  return {
    useFieldVoiceInput: ({ draftKey, value, onChange }: UseFieldVoiceInputOptions) => {
      const current = useRef(onChange);
      current.current = onChange;
      const stateRef = useRef<'idle' | 'listening' | 'error'>('idle');
      const [state, setState] = useState(stateRef.current);
      const changeState = useCallback((next: typeof stateRef.current) => {
        stateRef.current = next;
        setState(next);
      }, []);
      const getState = useCallback(() => stateRef.current, []);
      const stop = useCallback(async () => {
        const text = await recognition.get(draftKey!)!.promise;
        if (text === null) {
          changeState('error');
          return null;
        }
        current.current(text, { start: 0, end: text.length, caret: text.length });
        changeState('idle');
        return text;
      }, [changeState, draftKey]);
      const cancel = useCallback(async () => changeState('idle'), [changeState]);
      return {
        getState, stop, cancel,
        isBusy: state === 'listening',
        displayText: value,
        noticeProps: { error: state === 'error' ? 'Recognition failed' : null },
        buttonProps: {
          state,
          onStart: () => {
            recognition.set(draftKey!, Promise.withResolvers<string | null>());
            changeState('listening');
            return true;
          },
          onStop: async () => { await stop(); },
        },
      };
    },
  };
});

function Editor(props: WorkerTeamEditorProps) {
  return <WorkerTeamMemberFields {...props} permission={null} model={{ selector: null, savedModelUnavailable: false }} moreSettings={null} />;
}

function Planner({ onSubmit }: { onSubmit: (members: readonly WorkerMemberDraft[]) => void }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<WorkerTeamDraft>({
    members: [
      { id: 'first', values: { ...createWorkerDraft(false), selectedRole: 'developer', initialTask: 'Draft: ' } },
      { id: 'second', values: { ...createWorkerDraft(false), selectedRole: 'reviewer', initialTask: 'Check the patch.' } },
    ],
    pinnedDevices: [],
    customRoles: [],
  });
  return (
    <Tooltip.Provider>
      <button type="button" onClick={() => setOpen(true)}>Open planner</button>
      <WorkerTeamView
        open={open}
        onClose={() => setOpen(false)}
        lead={{ name: 'Lead' }}
        draft={draft}
        onDraftChange={setDraft}
        devices={[]}
        roles={['developer', 'reviewer']}
        companions={[]}
        limits={{ activeCount: 0, softLimit: 5, hardLimit: 8 }}
        restoreMember={() => createWorkerDraft(false)}
        changeRole={(values) => values}
        validateMember={() => true}
        modelLabel={() => undefined}
        Editor={Editor}
        onSubmit={onSubmit}
      />
    </Tooltip.Provider>
  );
}

function recordForFirstMember() {
  const submit = vi.fn<(members: readonly WorkerMemberDraft[]) => void>();
  render(<Planner onSubmit={submit} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
  fireEvent.click(screen.getByTestId('collab-task-voice'));
  return submit;
}

function tasksSubmitted(submit: ReturnType<typeof recordForFirstMember>) {
  return submit.mock.calls[0]?.[0].map(({ id, values }) => [id, values.initialTask]);
}

afterEach(() => {
  cleanup();
  recognition.clear();
});

describe('team planner voice tasks', () => {
  it('waits for the full task before submitting it under the recorded member ID', async () => {
    const submit = recordForFirstMember();
    const start = screen.getByRole('button', { name: 'orca.teamView.start 2' });
    fireEvent.click(start);
    expect(submit).not.toHaveBeenCalled();
    expect((start as HTMLButtonElement).disabled).toBe(true);

    await act(async () => recognition.get('first')!.resolve('Draft: inspect the release notes.'));

    expect(submit).toHaveBeenCalledTimes(1);
    expect(tasksSubmitted(submit)).toEqual([
      ['first', 'Draft: inspect the release notes.'],
      ['second', 'Check the patch.'],
    ]);
  });

  it('finishes recording before switching the only mounted editor to another member', async () => {
    const submit = recordForFirstMember();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Draft: ');

    await act(async () => recognition.get('first')!.resolve('Draft: check the project settings.'));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Check the patch.');
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    expect(tasksSubmitted(submit)).toEqual([
      ['first', 'Draft: check the project settings.'],
      ['second', 'Check the patch.'],
    ]);
  });

  it('keeps the original editor and text when recognition fails', async () => {
    const submit = recordForFirstMember();
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    await act(async () => recognition.get('first')!.resolve(null));

    expect(submit).not.toHaveBeenCalled();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Draft: ');
    expect(screen.getByRole('dialog').isConnected).toBe(true);
  });
});
