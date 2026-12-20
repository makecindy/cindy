import { describe, expect, it, vi } from 'vitest';
import { captureGroupTaskReturn, type GroupTaskReturnTarget } from '../groupTaskReturn.js';

function fixture() {
  let current = true;
  let owner = 'owner';
  let card: GroupTaskReturnTarget | null = { roomId: 'room', botId: 'actor', requesterId: 'requester' };
  const members = [
    { id: 'owner', kind: 'human', state: 'joined' },
    { id: 'actor', kind: 'bot', state: 'joined', ownerActorId: 'owner' },
    { id: 'requester', kind: 'human', state: 'joined' },
  ];
  const readMembers = vi.fn(async () => members);
  const ports = {
    current: () => current, selfId: () => owner,
    target: (task: string, opener: string) => task === 'child' && opener === 'opener' ? card : null,
    canPostAsBot: (actor: string, bot: string) => actor === 'actor' && bot === 'local-bot',
    members: readMembers,
  };
  return { ports, members, readMembers, capture: () => captureGroupTaskReturn(ports, 'child', 'opener', 'local-bot'),
    changeOwner: () => { owner = 'other'; }, dispose: () => { current = false; },
    removeCard: () => { card = null; }, moveCard: () => { card = { ...card!, roomId: 'other' }; } };
}

describe('host-proven group task returns', () => {
  it('revalidates membership without granting owner tool authority', async () => {
    const f = fixture();
    const proof = f.capture()!;
    await proof.validate();
    proof.assertCurrent();
    expect(f.readMembers).toHaveBeenCalledExactlyOnceWith('room');
    f.members[1]!.state = 'left';
    await expect(proof.validate()).rejects.toThrow('GROUP_TASK_RETURN_UNAVAILABLE');
  });

  it.each([
    ['unrelated task', 'other', 'opener', 'local-bot'],
    ['unrelated opener', 'child', 'other', 'local-bot'],
    ['different companion', 'child', 'opener', 'other'],
  ])('refuses %s before reading the group', (_case, task, opener, bot) => {
    const f = fixture();
    expect(captureGroupTaskReturn(f.ports, task!, opener!, bot!)).toBeNull();
    expect(f.readMembers).not.toHaveBeenCalled();
  });

  it.each(['changeOwner', 'dispose', 'removeCard', 'moveCard'] as const)('revokes a captured return after %s', async change => {
    const f = fixture();
    const proof = f.capture()!;
    f[change]();
    expect(() => proof.assertCurrent()).toThrow('GROUP_TASK_RETURN_UNAVAILABLE');
    await expect(proof.validate()).rejects.toThrow('GROUP_TASK_RETURN_UNAVAILABLE');
    expect(f.readMembers).not.toHaveBeenCalled();
  });

  it.each(['owner', 'actor', 'requester'])('refuses when %s has left', async actor => {
    const f = fixture();
    f.members.find(m => m.id === actor)!.state = 'left';
    await expect(f.capture()!.validate()).rejects.toThrow('GROUP_TASK_RETURN_UNAVAILABLE');
  });

  it('fails closed on unavailable membership or ownership transfer', async () => {
    const f = fixture();
    const proof = f.capture()!;
    f.readMembers.mockRejectedValueOnce(new Error('offline'));
    await expect(proof.validate()).rejects.toThrow('offline');
    f.members[1]!.ownerActorId = 'other';
    await expect(proof.validate()).rejects.toThrow('GROUP_TASK_RETURN_UNAVAILABLE');
  });

  it('checks account and card again after a pending membership read', async () => {
    const f = fixture();
    let release!: () => void;
    f.readMembers.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(f.members); }));
    const check = f.capture()!.validate();
    f.changeOwner();
    release();
    await expect(check).rejects.toThrow('GROUP_TASK_RETURN_UNAVAILABLE');
  });
});
