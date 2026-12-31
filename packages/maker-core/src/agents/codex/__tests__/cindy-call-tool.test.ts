import { expect, it } from 'vitest';
import { unwrapCindyCallToolEnvelope, unwrapProgressiveCallTool } from '../cindy-call-tool.js';

it('decodes only Orca arguments once and keeps Cindy envelopes strict', () => {
  const name = 'list_workers';
  for (const [args, decoded] of [[null, {}], ['{"a":1}', { a: 1 }]] as const) {
    expect(unwrapProgressiveCallTool('cindy_orca', 'call_tool', { name, args }))
      .toEqual({ server: 'cindy_orca', name, args: decoded });
    expect(unwrapCindyCallToolEnvelope({ name, args })).toBeNull();
  }
  for (const args of ['null', '[]', '123', '', '{bad', '"{}"', [], 123]) {
    expect(unwrapProgressiveCallTool('cindy_orca', 'call_tool', { name, args })).toBeNull();
  }
});
