// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkerModelField, type WorkerModelFieldProps } from '../WorkerFormFields';

const selector = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/new-chat/ModelSelector', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/new-chat/ModelSelector')>(),
  ModelSelector: (props: Record<string, unknown>) => { selector(props); return null; },
}));

afterEach(() => {
  cleanup();
  selector.mockClear();
});

it('shows the provider source in the team panel model field like the main task input', () => {
  const props = { vendorKey: 'codex', modelId: 'gpt-5.5', remoteAgent: undefined } as NonNullable<WorkerModelFieldProps['selector']>;
  render(<WorkerModelField panel selector={props} savedModelUnavailable={false} />);
  expect(selector).toHaveBeenLastCalledWith(expect.objectContaining({
    purpose: 'task-config', triggerVariant: 'field', ariaContext: 'orca.teamView.engineAndModel',
  }));
  expect(selector.mock.lastCall?.[0]).not.toHaveProperty('engineIconOnly');
});
