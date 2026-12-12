import { describe, expect, it } from 'vitest';

import {
  hasEnabledSlackPlugin,
  PUBLIC_SLACK_PLUGIN_ID,
  SLACK_OAUTH_BROKER_SLUG,
} from '../slackPlugin.js';

describe('slackPlugin helpers', () => {
  it('defines the public Slack plugin ID and broker slug', () => {
    expect(PUBLIC_SLACK_PLUGIN_ID).toBe('slack');
    expect(SLACK_OAUTH_BROKER_SLUG).toBe('slack');
  });

  it('detects whether the public Slack plugin is enabled', () => {
    expect(hasEnabledSlackPlugin([])).toBe(false);
    expect(hasEnabledSlackPlugin([{ id: 'slack', enabled: false }])).toBe(false);
    expect(hasEnabledSlackPlugin([{ id: 'cindy-slack', enabled: true }])).toBe(false);
    expect(hasEnabledSlackPlugin([{ id: 'slack', enabled: true }])).toBe(true);
    expect(hasEnabledSlackPlugin([{ id: 'slack' }])).toBe(true);
  });
});
