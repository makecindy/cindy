// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EditWorkerPopover } from '../EditWorkerPopover';
import type { WorkerInfo } from '../hooks/useWorkers';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      if (key === 'orca.createWorker.templates.developer.name') return '开发';
      if (key === 'orca.createWorker.templates.reviewer.name') return '审查';
      return key;
    },
  }),
}));

function worker(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    workerId: 'worker-1',
    sessionId: 'worker-session-1',
    role: 'developer',
    agent: 'codex',
    model: 'gpt-5.5',
    effort: 'high',
    label: 'developer-2',
    status: 'idle',
    focused: true,
    idleSince: null,
    ...overrides,
  };
}

describe('EditWorkerPopover', () => {
  afterEach(() => {
    cleanup();
  });

  it('prefills the current role and label, and closes without saving when nothing changed', () => {
    const onSave = vi.fn(async () => true);
    const onClose = vi.fn();
    render(
      <EditWorkerPopover open worker={worker()} onClose={onClose} onSave={onSave} />,
    );

    const labelInput = screen.getByPlaceholderText('orca.editWorker.labelPlaceholder');
    expect((labelInput as HTMLInputElement).value).toBe('developer-2');

    fireEvent.click(screen.getByRole('button', { name: 'orca.editWorker.submit' }));
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('submits only the role the user changed, so a concurrent label rename survives', async () => {
    const onSave = vi.fn(async () => true);
    const { rerender } = render(
      <EditWorkerPopover open worker={worker()} onClose={vi.fn()} onSave={onSave} />,
    );

    fireEvent.click(screen.getByRole('button', { name: '审查' }));
    rerender(
      <EditWorkerPopover
        open
        worker={worker({ label: 'lead-renamed' })}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.editWorker.submit' }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({ role: 'reviewer' });
    });
  });

  it('shows localized names for built-in role buttons', () => {
    render(<EditWorkerPopover open worker={worker()} onClose={vi.fn()} onSave={vi.fn(async () => true)} />);
    expect(screen.getByRole('button', { name: '开发' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '审查' })).toBeTruthy();
  });

  it.each(['', '   '])('omits a blank label (%j) when changing roles', async (label) => {
    const onSave = vi.fn(async () => true);
    const onClose = vi.fn();
    const { rerender } = render(
      <EditWorkerPopover open worker={worker()} onClose={onClose} onSave={onSave} />,
    );

    fireEvent.change(screen.getByPlaceholderText('orca.editWorker.labelPlaceholder'), {
      target: { value: label },
    });
    expect(screen.queryByText('orca.editWorker.labelInvalid')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '审查' }));
    rerender(
      <EditWorkerPopover open worker={worker({ label: 'lead-renamed' })} onClose={onClose} onSave={onSave} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.editWorker.submit' }));

    await waitFor(() => expect(onSave.mock.calls).toStrictEqual([[{ role: 'reviewer' }]]));
  });

  it('closes without submitting when only the label was cleared', () => {
    const onSave = vi.fn(async () => true);
    const onClose = vi.fn();
    render(<EditWorkerPopover open worker={worker()} onClose={onClose} onSave={onSave} />);

    fireEvent.change(screen.getByPlaceholderText('orca.editWorker.labelPlaceholder'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'orca.editWorker.submit' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('accepts a custom role', async () => {
    const onSave = vi.fn(async () => true);
    const { rerender } = render(
      <EditWorkerPopover open worker={worker()} onClose={vi.fn()} onSave={onSave} />,
    );

    rerender(
      <EditWorkerPopover
        open
        worker={worker({ workerId: 'worker-2', role: '前端负责人' })}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );
    const customRoleInput = screen.getByPlaceholderText('orca.createWorker.customRolePlaceholder');
    expect((customRoleInput as HTMLInputElement).value).toBe('前端负责人');
    fireEvent.change(customRoleInput, { target: { value: '前端负责人2' } });
    fireEvent.click(screen.getByRole('button', { name: 'orca.editWorker.submit' }));
    await waitFor(() => {
      expect(onSave).toHaveBeenLastCalledWith({ role: '前端负责人2' });
    });
  });

  it('blocks saving when the custom role is only whitespace', () => {
    render(
      <EditWorkerPopover open worker={worker()} onClose={vi.fn()} onSave={vi.fn(async () => true)} />,
    );

    fireEvent.change(screen.getByPlaceholderText('orca.createWorker.customRolePlaceholder'), {
      target: { value: '   ' },
    });
    expect(
      (screen.getByRole('button', { name: 'orca.editWorker.submit' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('blocks saving on an invalid label and reports it inline', () => {
    render(
      <EditWorkerPopover open worker={worker()} onClose={vi.fn()} onSave={vi.fn(async () => true)} />,
    );

    fireEvent.change(screen.getByPlaceholderText('orca.editWorker.labelPlaceholder'), {
      target: { value: '前端' },
    });
    expect(screen.getByText('orca.editWorker.labelInvalid')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'orca.editWorker.submit' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('stays open when saving fails', async () => {
    const onSave = vi.fn(async () => false);
    render(
      <EditWorkerPopover open worker={worker()} onClose={vi.fn()} onSave={onSave} />,
    );

    fireEvent.click(screen.getByRole('button', { name: '审查' }));
    fireEvent.click(screen.getByRole('button', { name: 'orca.editWorker.submit' }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    expect(
      (screen.getByPlaceholderText('orca.editWorker.labelPlaceholder') as HTMLInputElement).value,
    ).toBe('developer-2');
  });

  it('keeps in-progress edits across worker projection refreshes', () => {
    const onSave = vi.fn(async () => true);
    const { rerender } = render(
      <EditWorkerPopover open worker={worker()} onClose={vi.fn()} onSave={onSave} />,
    );
    fireEvent.change(screen.getByPlaceholderText('orca.editWorker.labelPlaceholder'), {
      target: { value: 'my-label' },
    });

    rerender(<EditWorkerPopover open worker={worker()} onClose={vi.fn()} onSave={onSave} />);
    expect(
      (screen.getByPlaceholderText('orca.editWorker.labelPlaceholder') as HTMLInputElement).value,
    ).toBe('my-label');
  });

  it('closes through the header affordance', () => {
    const onClose = vi.fn();
    render(
      <EditWorkerPopover open worker={worker()} onClose={onClose} onSave={vi.fn(async () => true)} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'orca.editWorker.closeAria' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
