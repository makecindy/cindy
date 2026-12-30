import { describe, expect, it } from 'vitest';

import {
  channelEnforcesTurnPolicyForMode,
  isUnconditionalTurnPolicyChannel,
  isWechatUnsupportedPermissionMode,
  OWNER_BYPASS_OPTIONAL_TURN_POLICY_CHANNELS,
  UNCONDITIONAL_TURN_POLICY_CHANNELS,
  WECHAT_UNSUPPORTED_PERMISSION_MODES,
} from '../imDefaultSettings';

describe('imDefaultSettings turn policy contracts', () => {
  it('allows bypassPermissions on personal wechat while keeping acceptEdits unsupported', () => {
    expect(WECHAT_UNSUPPORTED_PERMISSION_MODES).toEqual(['acceptEdits']);
    expect(isWechatUnsupportedPermissionMode('acceptEdits')).toBe(true);
    expect(isWechatUnsupportedPermissionMode('bypassPermissions')).toBe(false);
    expect(isWechatUnsupportedPermissionMode('auto')).toBe(false);
  });

  it('treats personal wechat as owner-bypass-optional rather than unconditional', () => {
    expect(UNCONDITIONAL_TURN_POLICY_CHANNELS).toEqual([]);
    expect(OWNER_BYPASS_OPTIONAL_TURN_POLICY_CHANNELS).toEqual(['wechat']);
    expect(isUnconditionalTurnPolicyChannel('wechat')).toBe(false);

    expect(channelEnforcesTurnPolicyForMode('wechat', 'bypassPermissions')).toBe(false);
    expect(channelEnforcesTurnPolicyForMode('wechat', 'auto')).toBe(true);
    expect(channelEnforcesTurnPolicyForMode('wechat', 'ask')).toBe(true);
    expect(channelEnforcesTurnPolicyForMode('wechat', 'default')).toBe(true);
    expect(channelEnforcesTurnPolicyForMode('wechat', 'acceptEdits')).toBe(true);
    expect(channelEnforcesTurnPolicyForMode('wechat', 'plan')).toBe(true);
    expect(channelEnforcesTurnPolicyForMode('wechat')).toBe(true);

    expect(channelEnforcesTurnPolicyForMode('feishu', 'auto')).toBe(false);
    expect(channelEnforcesTurnPolicyForMode('telegram', 'auto')).toBe(false);
    expect(channelEnforcesTurnPolicyForMode('dingtalk', 'auto')).toBe(false);
  });
});
