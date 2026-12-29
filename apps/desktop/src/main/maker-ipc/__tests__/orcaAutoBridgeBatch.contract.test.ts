import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Orca auto-bridge batch trust-boundary wiring', () => {
  const here = resolve(__dirname, '..');
  const register = readFileSync(resolve(here, 'register.ts'), 'utf8');
  const dispatcher = readFileSync(resolve(here, 'orcaInterAgentDispatcher.ts'), 'utf8');

  it('stamps autoBridge only at the host auto-bridge entry', () => {
    expect(register).toMatch(
      /sendAutoBridgeToLead:[\s\S]*?autoBridge:\s*true[\s\S]*?return \{\s*accepted: result\.ok,[\s\S]*?\.\.\.\(!result\.ok && result\.reportRejected \? \{ reportRejected: true as const \} : \{\}\),?\s*\};/,
    );
    expect(register.match(/autoBridge:\s*true/g)).toHaveLength(1);
  });

  it('stamps origin.autoBridge only when the caller passes autoBridge (not for manual reports)', () => {
    expect(dispatcher).toMatch(/\.\.\.\(params\.autoBridge \? \{ autoBridge: true \} : \{\}\)/);
  });

  it('strips wire-supplied autoBridge batch marks from orca origins at the input boundary', () => {
    expect(register).toMatch(
      /normalized\.origin\?\.kind === 'orca'[\s\S]*?delete origin\.autoBridge;[\s\S]*?delete origin\.autoBridgeBatchCount;[\s\S]*?normalized\.origin = origin;/,
    );
  });
});
