import { describe, expect, it } from 'vitest';
import { ALL_ENGINE_KINDS, type EngineKind } from '../../../types/common.js';
import { TurnDispatchRejectedError } from '../../base-agent.js';
import {
  assertLiteralTextSupportedForEngine,
  hasLeadingSlashUserContent,
  LITERAL_SLASH_TEXT_PREFIX,
  neutralizeLiteralSlashText,
  resolveLiteralTextStrategy,
  supportsLiteralLeadingSlash,
} from '../literal-text.js';

describe('literal-text cross-engine policy', () => {
  it('exhaustively maps every EngineKind and fails closed for ACP leading slash text', () => {
    const strategies: Record<EngineKind, ReturnType<typeof resolveLiteralTextStrategy>> = {
      'claude-code': 'claude-code-prefix',
      codex: 'codex-skip-skill',
      pi: 'pi-escape-leading-slash',
      acp: 'acp-fail-closed',
    };
    for (const kind of ALL_ENGINE_KINDS) {
      expect(resolveLiteralTextStrategy(kind)).toBe(strategies[kind]);
      expect(supportsLiteralLeadingSlash(kind)).toBe(kind !== 'acp');
    }

    expect(() => assertLiteralTextSupportedForEngine('claude-code', '/compact explain')).not.toThrow();
    expect(() => assertLiteralTextSupportedForEngine('codex', '/learn explain')).not.toThrow();
    expect(() => assertLiteralTextSupportedForEngine('pi', '/pi remove npm:example')).not.toThrow();
    expect(() => assertLiteralTextSupportedForEngine('acp', 'Explain /compact')).not.toThrow();
    expect(() => assertLiteralTextSupportedForEngine('acp', '/compact explain')).toThrow(TurnDispatchRejectedError);
    expect(() => assertLiteralTextSupportedForEngine(
      'acp',
      '[Side chat context]\n\n/compact explain',
      '/compact explain',
    )).toThrow(TurnDispatchRejectedError);
  });

  it('detects and neutralizes leading slash text across string and block content', () => {
    expect(hasLeadingSlashUserContent('/compact explain')).toBe(true);
    expect(hasLeadingSlashUserContent('  /clear')).toBe(true);
    expect(hasLeadingSlashUserContent('Explain /compact')).toBe(false);
    expect(hasLeadingSlashUserContent([
      { type: 'image', path: '/tmp/a.png' },
      { type: 'text', text: '   ' },
      { type: 'text', text: '/compact explain' },
    ])).toBe(true);
    expect(hasLeadingSlashUserContent([
      { type: 'text', text: 'Explain /compact' },
      { type: 'text', text: '/compact' },
    ])).toBe(false);

    expect(neutralizeLiteralSlashText('/compact explain')).toBe(`${LITERAL_SLASH_TEXT_PREFIX}\n\n/compact explain`);
    expect(neutralizeLiteralSlashText('Explain /compact')).toBe('Explain /compact');
  });
});
