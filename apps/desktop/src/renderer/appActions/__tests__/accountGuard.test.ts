// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { electron as realElectron, guarded, trackRun } from '../error';

type Fake = { platform: string; section: { write: (value: number) => Promise<number>; nested: { write: (value: number) => Promise<number> } } };
const electron = () => realElectron() as unknown as Fake;

const write = vi.fn(async (value: number) => value);

beforeEach(() => {
  vi.resetAllMocks();
  setDataOwnerGeneration('account-a', 1);
  Object.assign(window, { electronAPI: { platform: 'darwin', section: { write, nested: { write } } } });
});

describe('an action that started under one account', () => {
  it('reaches the API, including objects it kept for later, while the account is unchanged', async () => {
    const release = trackRun();
    const section = electron().section;
    await expect(section.write(1)).resolves.toBe(1);
    await expect(electron().section.nested.write(2)).resolves.toBe(2);
    expect(electron().platform).toBe('darwin');
    release();
  });

  it('cannot use the API, even through a kept object, after the account was switched', () => {
    const release = trackRun();
    const section = electron().section;
    setDataOwnerGeneration('account-b', 2);
    expect(() => section.write(3)).toThrow(expect.objectContaining({ code: 'OWNER_CHANGED' }));
    expect(() => electron()).toThrow(expect.objectContaining({ code: 'OWNER_CHANGED' }));
    expect(write).not.toHaveBeenCalled();
    release();
    expect(electron().platform).toBe('darwin');
  });

  it('stops write helpers too', () => {
    const release = trackRun();
    const helper = vi.fn();
    setDataOwnerGeneration('account-b', 2);
    expect(() => guarded(helper)()).toThrow(expect.objectContaining({ code: 'OWNER_CHANGED' }));
    expect(helper).not.toHaveBeenCalled();
    release();
  });
});
