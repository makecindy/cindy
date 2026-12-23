import { describe, expect, it } from 'vitest';

import { enterControl, exitControl, getControlScope, isInControl } from '../controlState';

describe('controlState key semantics', () => {
  it('group lane and owner open_id are distinct keys — exit must use the enter key', () => {
    enterControl('bot1', 'g/oc_chat/omt_t1');
    expect(isInControl('bot1', 'g/oc_chat/omt_t1')).toBe(true);
    expect(isInControl('bot1', 'ou_owner')).toBe(false);

    exitControl('bot1', 'ou_owner');
    expect(isInControl('bot1', 'g/oc_chat/omt_t1')).toBe(true);

    exitControl('bot1', 'g/oc_chat/omt_t1');
    expect(isInControl('bot1', 'g/oc_chat/omt_t1')).toBe(false);
  });

  it('same identity across bots stays independent', () => {
    enterControl('bot1', 'ou_owner');
    expect(isInControl('bot1', 'ou_owner')).toBe(true);
    expect(isInControl('bot2', 'ou_owner')).toBe(false);
    exitControl('bot1', 'ou_owner');
    expect(isInControl('bot1', 'ou_owner')).toBe(false);
  });

  it('thread-model scope is returned separately from the lock itself', () => {
    enterControl('bot1', 'ou_owner', 'omt_anchor');
    expect(isInControl('bot1', 'ou_owner')).toBe(true);
    expect(getControlScope('bot1', 'ou_owner')).toBe('omt_anchor');
    exitControl('bot1', 'ou_owner');
    expect(isInControl('bot1', 'ou_owner')).toBe(false);
    expect(getControlScope('bot1', 'ou_owner')).toBeNull();
  });
});
