import { describe, expect, it } from 'vitest';

import { agentKindToVendor } from '@/components/sidebar/VendorIcon';

describe('agentKindToVendor', () => {
  it('maps pi sessions to the pi vendor mark (2026-07-30 regression)', () => {
    expect(agentKindToVendor('pi')).toBe('pi');
  });

  it('maps codex to codex and cc/claude-code/null to cc', () => {
    expect(agentKindToVendor('codex')).toBe('codex');
    expect(agentKindToVendor('cc')).toBe('cc');
    expect(agentKindToVendor('claude-code')).toBe('cc');
    expect(agentKindToVendor(null)).toBe('cc');
    expect(agentKindToVendor(undefined)).toBe('cc');
  });
});
