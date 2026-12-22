import { describe, expect, it } from 'vitest';
import { subscriptionAccountErrorKey } from '../subscriptionAccountErrors';

describe('plugin subscription login errors', () => {
  it.each([
    ['plugin_login_failed', 'pluginLoginFailed'],
    ['plugin_login_unconfirmed', 'pluginLoginUnconfirmed'],
    ['login_invalid_secret', 'pluginLoginInvalidSecret'],
    ['plugin_login_failed: fixture detail', 'failed'],
    ['login_failed', 'failed'],
  ])('maps only exact local error details for %s', (detail, key) => {
    const error = new Error(`[SUBSCRIPTION_ACCOUNT_FAILED] ${detail}`);
    expect(subscriptionAccountErrorKey(error)).toBe(`subscriptionAccounts.${key}`);
  });
});
