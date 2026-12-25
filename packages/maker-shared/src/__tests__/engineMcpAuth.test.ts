import { describe, expect, it } from 'vitest';
import { engineMcpAuthTextKey, parseEngineMcpAuthNotices, type EngineMcpAuthNotice } from '../engineMcpAuth.js';

const notice: EngineMcpAuthNotice = {
  id: '0123456789abcdef0123456789abcdef', service: 'docs', engine: 'codex', reason: 'expired',
  state: 'needs-login', action: 'login', computer: null, overSsh: false, loginFailed: false, sessionIds: ['one'],
};

describe('engine MCP authorization wire notices', () => {
  it.each([undefined, null, [], {}, { notices: 'x' }, { notices: [null, {}] },
    { notices: [{ ...notice, service: '' }] }, { notices: [{ ...notice, state: 'future' }] },
    { notices: [{ ...notice, engine: 'future' }] }, { notices: [{ ...notice, id: 'x' }] }])(
    'shows nothing for an unknown or empty reply %#', raw => {
      expect(parseEngineMcpAuthNotices(raw)).toEqual([]);
    });

  it('keeps valid notices beside ones this version cannot show', () => {
    expect(parseEngineMcpAuthNotices({ notices: [{ ...notice, action: 'future' }, { ...notice, extra: 1 }] })).toEqual([notice]);
  });

  it.each([
    [{}, 'login'], [{ loginFailed: true }, 'loginFailed'], [{ state: 'waiting', action: 'none' }, 'waiting'],
    [{ state: 'reopen-task', action: 'none' }, 'reopen'], [{ action: 'other-computer', loginFailed: true }, 'otherComputer'],
    [{ action: 'start-task', loginFailed: true }, 'startTask'],
  ] as const)('chooses the text for %j', (patch, key) => {
    expect(engineMcpAuthTextKey({ ...notice, ...patch } as EngineMcpAuthNotice)).toBe(key);
  });
});
