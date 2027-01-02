import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { action } from '../../../shared/appActions/define';
import { createAppActionsService, type AppActionOutcome } from '../service';

const actions = {
  'power.read': action('读取电源', 'read', z.strictObject({})),
  'power.update': action('修改电源', args => (args.open ? 'confirm' : 'change'), z.strictObject({ open: z.boolean() }),
    { confirmSwitch: 'open' }),
  'power.erase': action('清除电源记录', 'confirm', z.strictObject({})),
};

function setup(outcome: AppActionOutcome = { ok: true, result: { open: true } }) {
  const perform = vi.fn(async (_id: string, _args: unknown, _options: { timeoutMs: number; confirmed: boolean }) => outcome);
  const run = createAppActionsService(actions, perform, async (_id, args) => ({ ...args, room: '书房' }));
  const confirm = vi.fn(async () => true);
  const assertCurrent = vi.fn(async () => {});
  return { perform, confirm, assertCurrent,
    run: (name: string, args?: Record<string, unknown>, caller = { assertCurrent, confirm }) =>
      run({ operation: 'run', action: name, args }, caller),
    list: (query?: string) => run({ operation: 'list', query }, { assertCurrent }) };
}

describe('app actions', () => {
  it('asks the user only when the arguments make the action sensitive', async () => {
    const { run, confirm, perform } = setup();
    await expect(run('power.update', { open: false })).resolves.toMatchObject({ action: 'power.update' });
    expect(confirm).not.toHaveBeenCalled();
    await run('power.update', { open: true });
    expect(confirm).toHaveBeenCalledExactlyOnceWith('appActions.power.update.on', { open: true, room: '书房' });
    expect(perform.mock.calls).toEqual([
      ['power.update', { open: false }, { timeoutMs: 30_000, confirmed: false }],
      ['power.update', { open: true }, { timeoutMs: 30_000, confirmed: true }],
    ]);
  });

  it('does nothing when the user declines or cannot be asked', async () => {
    const { run, confirm, perform, assertCurrent } = setup();
    confirm.mockResolvedValue(false);
    await expect(run('power.update', { open: true })).resolves.toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
    await expect(run('power.update', { open: true }, { assertCurrent } as never)).resolves.toMatchObject({ ok: false, errorCode: 'CONFIRMATION_UNAVAILABLE' });
    expect(perform).not.toHaveBeenCalled();
  });

  it('does nothing when the account or task changed while the user was deciding', async () => {
    const { run, confirm, perform, assertCurrent } = setup();
    confirm.mockImplementation(async () => { assertCurrent.mockRejectedValue(new Error('OWNER_SCOPE_CHANGED')); return true; });
    await expect(run('power.update', { open: true })).rejects.toThrow('OWNER_SCOPE_CHANGED');
    expect(perform).not.toHaveBeenCalled();
  });

  it('returns the expected arguments instead of running a malformed or unknown request', async () => {
    const { run, perform } = setup();
    await expect(run('power.update', { open: 'yes' })).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_ARGS',
      schema: { properties: { open: { type: 'boolean' } } } });
    for (const name of ['power.missing', 'constructor'])
      await expect(run(name)).resolves.toMatchObject({ ok: false, errorCode: 'UNKNOWN_APP_ACTION' });
    expect(perform).not.toHaveBeenCalled();
  });

  it('never reports an action as done when it failed or its result is unknown', async () => {
    await expect(setup({ ok: false, code: 'OUTCOME_UNKNOWN' }).run('power.read')).resolves
      .toMatchObject({ ok: false, errorCode: 'OUTCOME_UNKNOWN', message: expect.stringContaining('可能已经生效') });
    await expect(setup({ ok: false, code: 'NOT_APPLIED', message: '没有生效' }).run('power.read')).resolves
      .toMatchObject({ ok: false, errorCode: 'NOT_APPLIED', message: '没有生效' });
  });

  it('finds actions by what the user would say', async () => {
    const { actions: found } = await setup().list('修改 电源') as { actions: Array<Record<string, unknown>> };
    expect(found).toEqual([expect.objectContaining({ action: 'power.update', confirmation: 'depends-on-args', schema: expect.any(Object) })]);
  });

  it('does nothing once the task was stopped, whether before or while the user was deciding', async () => {
    const { run, confirm, perform, assertCurrent } = setup();
    const stopped = new AbortController();
    stopped.abort();
    await expect(run('power.update', { open: true }, { assertCurrent, confirm, signal: stopped.signal } as never)).rejects.toThrow();
    expect(confirm).not.toHaveBeenCalled();
    const deciding = new AbortController();
    confirm.mockImplementation(async () => { deciding.abort(); return true; });
    await expect(run('power.update', { open: true }, { assertCurrent, confirm, signal: deciding.signal } as never)).rejects.toThrow();
    expect(perform).not.toHaveBeenCalled();
  });

  it('lets the task being stopped reach the running action', async () => {
    const { run, confirm, perform, assertCurrent } = setup();
    const task = new AbortController();
    await run('power.read', {}, { assertCurrent, confirm, signal: task.signal } as never);
    expect(perform).toHaveBeenCalledWith('power.read', {}, expect.objectContaining({ signal: task.signal }));
  });

  it('still says the result is unknown when the task is stopped while the action was running', async () => {
    const { run, confirm, perform, assertCurrent } = setup();
    const task = new AbortController();
    perform.mockImplementation(async () => { task.abort(); return { ok: false, code: 'OUTCOME_UNKNOWN' }; });
    await expect(run('power.read', {}, { assertCurrent, confirm, signal: task.signal } as never)).resolves
      .toMatchObject({ ok: false, errorCode: 'OUTCOME_UNKNOWN', message: expect.stringContaining('可能已经生效') });
  });
});
