import { describe, expect, it } from 'vitest';
import { RETURN_TRAFFIC_LOG_SCOPE } from '@cindy/agent-net';
import { isAllowedScope } from '../../log-upload/sourceAllowlist';

describe('Agent-Net return traffic log', () => {
  it('stays on this computer', () => {
    expect(isAllowedScope(RETURN_TRAFFIC_LOG_SCOPE)).toBe(false);
  });
});
