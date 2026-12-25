import { describe, expect, it } from 'vitest';
import { subscriptionAccountErrorKey } from '../subscriptionAccountErrors';

describe('plugin subscription login errors', () => {
  it.each([
    ['plugin_login_failed', 'pluginLoginFailed'],
    ['plugin_login_unconfirmed', 'pluginLoginUnconfirmed'],
    ['login_invalid_secret', 'pluginLoginInvalidSecret'],
    ['timeout', 'pluginLoginTimeout'],
    ['plugin_login_failed: fixture detail', 'failed'],
    ['login_failed', 'failed'],
  ])('maps only exact local error details for %s', (detail, key) => {
    const error = new Error(`[SUBSCRIPTION_ACCOUNT_FAILED] ${detail}`);
    expect(subscriptionAccountErrorKey(error)).toBe(`subscriptionAccounts.${key}`);
  });
});

it.each([
  ['codex_config_invalid', 'codexConfigInvalid'],
  ['codex_cli_exited', 'codexCliExited'],
  ['codex_rpc_error', 'codexRpcError'],
  ['codex_auth_mode_apikey', 'codexAuthModeApiKey'],
])('maps the fixed Codex failure %s', (reason, key) => {
  expect(subscriptionAccountErrorKey(new Error(`[SUBSCRIPTION_ACCOUNT_FAILED] ${reason}`)))
    .toBe(`subscriptionAccounts.${key}`);
});
