import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ACP_POLICY_REFUSAL_REASON,
  canOfferCodexHistoryRecovery,
  classifyProviderLimitMessage,
  CLAUDE_SESSION_LOGIN_MISMATCH_REASON,
  extractNonSecretErrorSignals,
  extractProviderSafetyRefusalCategory,
  GATEWAY_PROXY_TOKEN_INVALID_REASON,
  isAccountUsageLimitReachedText,
  isAcpMcpSetupErrorMessage,
  isCindyGatewayProxyTokenInvalidError,
  isClaudeSessionOwnerRefusedError,
  isGatewayProxyTokenInvalidError,
  isProviderSafetyRefusalError,
  isResponsesLiteParallelToolCallsError,
  isSafetyRefusalStopReason,
  matchesDeterministicUsageExhaustionText,
  PROVIDER_SAFETY_REFUSAL_REASON,
  redactSensitiveText,
  redactSensitiveTextDeep,
  sanitizeAcpActionRequiredText,
  parseAgentErrorCode,
  requiresAgentErrorConfigurationChange,
  parseGeminiInputRateLimit,
  pluginPoolUnavailableMessage,
  localizeSubscriptionAccountError,
} from './errorRedaction.js';

describe('controlled ACP MCP setup diagnostic', () => {
  const message = 'ACP session/new failed (-32603): [ACP_MCP_SETUP_FAILED] MCP server "Tools 503" could not initialize or sync tools, so this task did not start.';
  it.each(['', 'AcpRpcError: ', 'LAZY_CREATE_FAILED: ', 'REHYDRATE_FAILED: ', 'agent-start-failed: ', '[IPC_ERROR] LAZY_CREATE_FAILED: ', "Error invoking remote method 'maker': Error: LAZY_CREATE_FAILED: "])(
    'recognizes the diagnostic through the %j wrapper', (prefix) => {
      expect(isAcpMcpSetupErrorMessage(prefix + message)).toBe(true);
    },
  );
  it.each([
    'ACP session/new failed (-32603): Internal error',
    'ACP session/new failed (-32603): connect ECONNREFUSED',
    message.replace('session/new', 'session/prompt'),
    message.replace('-32603', '-32000'),
    message.replace('[ACP_MCP_SETUP_FAILED] ', ''),
    'MCP server "ACP_MCP_SETUP_FAILED": connection failed',
  ])('does not exempt unrelated failures (%s)', (failure) => {
    expect(isAcpMcpSetupErrorMessage(failure)).toBe(false);
  });
});

it('preserves word boundaries in multiline ACP guidance and removes bidi controls', () => {
  expect(sanitizeAcpActionRequiredText('  Run dr\u202Eoid.\r\n\tThen\t  retry.  '))
    .toBe('Run droid. Then retry.');
});

describe('MCP automatic review cause presentation', () => {
  const prefix = '[MCP_APPROVAL_AUTO_BLOCKED] Automatic approval review blocked this tool call. No user rejection was received. ';
  it.each([
    ['File-write review needs a concrete destination path.', 'MISSING_EVIDENCE'],
    ['Command review needs concrete command text.', 'MISSING_EVIDENCE'],
    ['Network review needs a concrete destination or query.', 'MISSING_EVIDENCE'],
    ['Unknown actions cannot be reviewed without concrete action details.', 'MISSING_EVIDENCE'],
    ['File-change review needs concrete paths.', 'MISSING_EVIDENCE'],
    ['User instructions changed; retry against the current request.', 'INSTRUCTIONS_CHANGED'],
    ['User instructions changed; retry against the latest authorization.', 'INSTRUCTIONS_CHANGED'],
    ['Current user instructions are not synchronized with task history; automatic authorization is blocked.', 'INSTRUCTIONS_CHANGED'],
    ['Directory permissions changed; retry with the current scope.', 'PERMISSIONS_CHANGED'],
    ['Delegated authorization changed; retry against the current scope.', 'AUTHORIZATION_CHANGED'],
    ['Plugin or task Auto authorization is no longer active.', 'AUTHORIZATION_INACTIVE'],
    ['No user request authorizes this action; only reads may run without one.', 'NO_USER_AUTHORIZATION'],
    ['Team plan exceeds the supported size; automatic authorization is blocked.', 'PLAN_TOO_LARGE'],
    ['Coordinator does not match its registered route.', 'PLAN_MISMATCH'],
    ['Worker does not match the active registered plan.', 'PLAN_MISMATCH'],
    ['Task working directory changed.', 'WORKING_DIRECTORY_CHANGED'],
    ['Host-registered delegated task scope is missing or invalid.', 'DELEGATION_MISSING'],
  ])('retains the fixed cause: %s', (cause, suffix) => {
    for (const wrapper of ['', "Error invoking remote method 'maker:send': Error: [IPC_ERROR] LAZY_CREATE_FAILED: "]) {
      const message = `${wrapper}${prefix}${cause}`;
      expect(parseAgentErrorCode(message)).toEqual({
        code: `MCP_APPROVAL_AUTO_BLOCKED_${suffix}`,
        fallback: message.slice(message.indexOf('Automatic approval')),
      });
    }
  });
  it.each([
    '',
    'Reviewer text containing /private/path and api_key=private-value',
    'User instructions changed; retry against the current request. api_key=private-value',
    'Reviewer says: User instructions changed; retry against the current request.',
  ])('keeps unknown or extended causes on generic guidance: %s', cause => {
    expect(parseAgentErrorCode(prefix + cause)?.code).toBe('MCP_APPROVAL_AUTO_BLOCKED');
  });
  it('does not infer a cause from text outside the fixed runtime envelope', () => {
    expect(parseAgentErrorCode('[MCP_APPROVAL_AUTO_BLOCKED] User instructions changed; retry against the current request.')?.code)
      .toBe('MCP_APPROVAL_AUTO_BLOCKED');
    expect(parseAgentErrorCode('[REMOTE_AGENT_INVALID] ' + prefix)?.code).toBe('REMOTE_AGENT_INVALID');
  });
});

describe('guest resume rejection guidance', () => {
  const refusal = '[REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer';
  it.each([
    refusal,
    '[REMOTE_AGENT_INVALID] This conversation cannot be resumed on this computer.',
    '[REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer.',
    `LAZY_CREATE_FAILED: ${refusal}`,
    `Error invoking remote method 'maker:send': Error: [IPC_ERROR] LAZY_CREATE_FAILED: ${refusal}`,
  ])('does not offer unchanged continuation for %s', message => {
    expect(parseAgentErrorCode(message)?.code).toBe('REMOTE_AGENT_RESUME_UNAVAILABLE');
    expect(requiresAgentErrorConfigurationChange(message)).toBe(true);
  });
  it.each([
    '[REMOTE_AGENT_INVALID] invalid request',
    '[REMOTE_AGENT_UNAUTHORIZED] this conversation cannot be resumed on this computer',
    '[REMOTE_AGENT_OFFLINE] connection timed out',
    '[REMOTE_FUTURE] this conversation cannot be resumed on this computer',
    'this conversation cannot be resumed on this computer',
  ])('preserves the existing fallback for other refusals and network errors: %s', message => {
    expect(requiresAgentErrorConfigurationChange(message)).toBe(false);
  });
});

describe('Claude session owner refusal', () => {
  const refusal = "Nothing was sent: this session can't continue on your current sign-in. To continue it here, sign in again with the account or API key it began with.";
  it.each([
    [refusal, undefined],
    [refusal.replace("can't", 'can’t'), undefined],
    ['any wording', CLAUDE_SESSION_LOGIN_MISMATCH_REASON],
  ])('recognizes the refusal from its text or its reason', (message, reason) => {
    expect(isClaudeSessionOwnerRefusedError(message, reason)).toBe(true);
  });
  it.each([
    'Nothing was sent: the request was empty.',
    `The assistant quoted: ${refusal}`,
    'Please sign in again.',
  ])('leaves other errors alone: %s', message => {
    expect(isClaudeSessionOwnerRefusedError(message)).toBe(false);
  });
});

describe('explicit Codex history recovery offer', () => {
  const message = 'stream disconnected before completion: stream closed before response.completed';
  it('offers recovery for the terminal close without classifying it as encryption failure', () => {
    expect(canOfferCodexHistoryRecovery({ message, agentKind: 'codex' })).toBe(true);
  });
  it.each([
    { running: true }, { remoteHostId: 'ssh' }, { agentDeviceId: 'worker' },
    { agentKind: 'cc' }, { message: 'Connection reset' },
    { message: 'stream disconnected before completion: timeout' },
  ])('does not offer unsupported or unrelated recovery: %s', overrides => {
    expect(canOfferCodexHistoryRecovery({ message, agentKind: 'codex', ...overrides })).toBe(false);
  });
});

describe('Responses Lite request error classification', () => {
  it('recognizes the upstream error inside a JSON envelope', () => {
    expect(isResponsesLiteParallelToolCallsError(JSON.stringify({ error: {
      message: 'X-OpenAI-Internal-Codex-Responses-Lite requires `parallel_tool_calls` to be false.',
      type: 'invalid_request_error', param: 'parallel_tool_calls', code: 'unsupported_value',
    } }))).toBe(true);
  });
  it.each(['Invalid API key', 'Unsupported effort value', 'parallel_tool_calls is unsupported', ''])('does not misclassify unrelated errors: %s', message => {
    expect(isResponsesLiteParallelToolCallsError(message)).toBe(false);
  });
});

describe('classifyProviderLimitMessage', () => {
  const body = '{"error":{"code":"rate_limit_exceeded","type":"insufficient_quota"}}';

  it.each(['status 429', 'status code \t: 429', 'API error ( 429)'])('recognizes %s around a provider response', status => {
    expect(classifyProviderLimitMessage(status + ' ' + body, false)).toBe('RATE_LIMITED');
    expect(classifyProviderLimitMessage('Request failed: ' + body + ' ' + status, false)).toBe('RATE_LIMITED');
  });

  it('keeps the quota fallback when long whitespace is followed by a missing or unrelated status', () => {
    const label = 'status' + '\t'.repeat(8192);
    expect(classifyProviderLimitMessage(label + 'unknown ' + body, false)).toBe('QUOTA_EXCEEDED');
    expect(classifyProviderLimitMessage(body + ' ' + label + '400', false)).toBe('QUOTA_EXCEEDED');
  });
});

describe('matchesDeterministicUsageExhaustionText', () => {
  it.each([
    'insufficient_quota',
    'insufficient credit balance',
    'insufficient balance',
    '{"type":"insufficient_balance_error"}',
    'insufficient funds',
    'quota exhausted for this key',
    'Your quota has been exceeded',
    'You exceeded your current quota',
    'usage limit',
    'usage_limit_reached',
    'usage_limit_exceeded',
    'usage-limit-reached',
    'account budget exhausted',
    'session budget exhausted',
    'usage budget has been exceeded',
    'ExceededBudget',
    'budget_exceeded',
    'exceeded_budget',
    '账户余额不足，请充值',
    '账户欠费',
    'You hit your spend cap set by the owner of your workspace. Ask them to raise it.',
    'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h13m2s.',
    'You have exhausted your quota',
  ])('recognizes deterministic usage exhaustion: %s', (message) => {
    expect(matchesDeterministicUsageExhaustionText(message)).toBe(true);
  });

  it.each([
    '429',
    'HTTP 429 Too Many Requests',
    'Too Many Requests',
    'rate limit exceeded',
    'retry budget exhausted',
    'retry budget exceeded',
    'exhausted daemon retry budget',
    'exceeded retry limit, last status: 429 Too Many Requests',
    'usage_limit',
    'usage-limit',
    'usage_limit_warning',
    'x-usage-limit-remaining: 4321',
    '{"error":"bad_request","usage_limit":500,"usage":12}',
    '400 {"error":{"message":"invalid parameter","param":"usage_limit"}}',
  ])('does not treat transient or retry exhaustion as usage exhaustion: %s', (message) => {
    expect(matchesDeterministicUsageExhaustionText(message)).toBe(false);
  });
});

describe('isAccountUsageLimitReachedText', () => {
  it.each([
    "You've hit your session limit · resets 1:20am (Asia/Shanghai)",
    "You've hit your Claude session limit",
    "You've hit your weekly limit",
    "You've hit your 5-hour limit",
    "You've hit your limit · resets 11pm (UTC)",
    'You’ve hit your usage limit. Try again at 11:30 PM.',
    'You have hit your ChatGPT usage limit (plus plan). Try again in ~12 min.',
    'Usage limit reached. Try again in 1h.',
    '{"error":{"type":"usage_limit_reached","resets_at":1790000000}}',
    'usageLimitExceeded',
    'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h13m2s.',
    'Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h7m52s.',
    'Third party quota exhausted',
    'The plugin engine account has reached its usage limit.',
    'You have exhausted your quota. Resets in 1h.',
  ])('recognizes an account usage limit: %s', (message) => {
    expect(isAccountUsageLimitReachedText(message)).toBe(true);
  });

  it.each([
    '',
    'HTTP 429 Too Many Requests',
    'Rate limit reached for gpt-5.5',
    "You've hit your rate limit",
    "You've hit your session limit: budget_exceeded",
    'insufficient_quota: usage limit reached',
    'Credit balance too low: individual quota reached',
    'HTTP 402: Usage limit reached',
    '402: Usage limit reached',
    'upstream error (402): Individual quota reached',
    'HTTP 402: Third-party quota reached',
    '402 Payment Required: usage limit reached',
    '{"error":{"code":"credit_balance_exhausted","message":"Usage limit reached"}}',
    'You hit your spend cap set by the owner of your workspace.',
    'Shared task limit reached',
  ])('leaves other failures to their own guidance: %s', (message) => {
    expect(isAccountUsageLimitReachedText(message)).toBe(false);
  });
});

describe('redactSensitiveText', () => {
  it('redacts LiteLLM credential fields and bearer tokens while preserving context', () => {
    const input =
      'Invalid proxy server token passed; Received API Key = sk-live-123456789; Key Hash (Token) = hash-abc; Authorization: Bearer secret-token; status=401';
    const output = redactSensitiveText(input);

    expect(output).not.toContain('sk-live-123456789');
    expect(output).not.toContain('secret-token');
    expect(output).not.toContain('hash-abc');
    expect(output).toContain('status=401');
    expect(output).toContain('[REDACTED]');
  });

  it('redacts JSON and query-string token fields', () => {
    const output = redactSensitiveText(
      '{"api_key":"abc","access_token":"def","refresh_token":"ghi"} https://example.test?token=xyz',
    );

    expect(output).not.toMatch(/abc|def|ghi|token=xyz/);
    expect(output).toContain('"api_key":[REDACTED]');
    expect(output).toContain('token=[REDACTED]');
  });

  it('redacts complete non-Bearer Authorization values', () => {
    const output = redactSensitiveText('Authorization: Basic dXNlcjpwYXNz');

    expect(output).toBe('Authorization: [REDACTED]');
    expect(output).not.toContain('dXNlcjpwYXNz');
  });

  it('redacts Cookie and Set-Cookie header values', () => {
    const output = redactSensitiveText(
      'Cookie: session=abc123; refresh=def456\nSet-Cookie: sid=ghi789; HttpOnly',
    );

    expect(output).toBe('Cookie: [REDACTED]\nSet-Cookie: [REDACTED]');
    expect(output).not.toMatch(/abc123|def456|ghi789/);
  });

  it('redacts Proxy-Authorization header values', () => {
    const output = redactSensitiveText('Proxy-Authorization: Basic dXNlcjpwYXNz');

    expect(output).toBe('Proxy-Authorization: [REDACTED]');
    expect(output).not.toContain('dXNlcjpwYXNz');
  });

  it.each([
    ['HTTP 403: The caller does not have permission', 403],
    ['{"status":403,"message":"Forbidden"}', 403],
    ['Request rejected (403): Forbidden', 403],
    ['Authorization: Bearer tok-403-x', undefined],
    ['HTTP 4030: unrelated code', undefined],
    ['Permission denied: HTTP 403', undefined],
    ['HTTP 403: Permission denied', undefined],
  ])('preserves an explicit provider access status in %s', (input, errorStatus) => {
    expect(extractNonSecretErrorSignals(input)).toEqual({
      ...(errorStatus === undefined ? {} : { errorStatus }), usageLimit: false,
    });
  });

  it.each([
    [404, '{"code":"model_not_found"}', 'model_unavailable'],
    [404, '{"error":{"code":"model_not_found"}}', 'model_unavailable'],
    [404, '{"type":"model_not_found"}', 'model_unavailable'],
    [404, '{"error":{"type":"model_not_found"}}', 'model_unavailable'],
    [404, '404 {"code":"model_not_found","type":"invalid_request_error"}', 'model_unavailable'],
    [400, '400 {"code":"model_not_found"}', 'model_unavailable'],
    [400, '400 {"type":"model_not_found"}', 'model_unavailable'],
    [404, '400 {"code":"model_not_found"}', 'upstream-http-error'],
    [400, '{"code":"model_not_found"}', 'model_unavailable'],
    [400, '{"error":{"code":"model_not_found","type":"invalid_request_error"}}', 'model_unavailable'],
    [400, '{"type":"model_not_found"}', 'model_unavailable'],
    [400, '{"error":{"type":"model_not_found"}}', 'model_unavailable'],
    [404, '{"code":"route_not_found","type":"model_not_found"}', 'route_not_found'],
    [404, '{"error":{"type":"item_not_found"}}', 'item_not_found'],
    [404, '{"error":{"type":"route_not_found"}}', 'route_not_found'],
    [400, '{"code":"route_not_found","type":"model_not_found"}', 'upstream-http-error'],
    [400, '{"message":"model_not_found"}', 'upstream-http-error'],
    [404, '{"code":"item_not_found"}', 'item_not_found'],
    [404, '{"code":"route_not_found","message":"model_not_found"}', 'route_not_found'],
    [404, '{"message":"model_not_found"}', 'upstream-http-error'],
    [404, 'model_not_found', 'upstream-http-error'],
    [502, '{"code":"model_not_found"}', 'upstream-http-error'],
  ])('classifies Cindy API status %i with body %s', (status, body, reason) => {
    expect(extractNonSecretErrorSignals(`cindy API error (${status}): ${body}`)).toEqual({
      errorStatus: status, reason, usageLimit: false,
    });
  });

  it('preserves only explicit status and quota signals', () => {
    expect(extractNonSecretErrorSignals('Authorization: Bearer tok-401-x; upstream 500')).toEqual({
      usageLimit: false,
    });
    expect(
      extractNonSecretErrorSignals('Authorization: Bearer secret-token, quota exhausted, status=429'),
    ).toEqual({ errorStatus: 429, usageLimit: true });
    expect(
      extractNonSecretErrorSignals(
        'Authorization: Bearer secret-token, "status":"401", "http_status":"429"',
      ),
    ).toEqual({ errorStatus: 401, usageLimit: false });
    expect(
      extractNonSecretErrorSignals('Authorization: Bearer secret-token, HTTP 401 Unauthorized'),
    ).toEqual({ errorStatus: 401, usageLimit: false });
    expect(
      extractNonSecretErrorSignals('Authorization: Bearer secret-token, HTTP 401: Unauthorized'),
    ).toEqual({ errorStatus: 401, usageLimit: false });
    expect(
      extractNonSecretErrorSignals('Authorization: Bearer secret-token, code 429'),
    ).toEqual({ errorStatus: 429, usageLimit: false });
    expect(
      extractNonSecretErrorSignals(
        'Authorization: Bearer secret-token, code=rate_limit_exceeded',
      ),
    ).toEqual({ usageLimit: true });
    expect(extractNonSecretErrorSignals('{"type":"insufficient_quota"}')).toEqual({
      usageLimit: true,
    });
    expect(
      extractNonSecretErrorSignals('API Error: Request rejected (429) · {"error":{"type":"usage_limit_reached"}}'),
    ).toEqual({ errorStatus: 429, usageLimit: true });
    expect(extractNonSecretErrorSignals('usage_limit_reached')).toEqual({
      usageLimit: true,
    });
    expect(extractNonSecretErrorSignals('usage-limit-exceeded')).toEqual({
      usageLimit: true,
    });
    expect(extractNonSecretErrorSignals('usage_limit')).toEqual({
      usageLimit: false,
    });
    expect(extractNonSecretErrorSignals('x-usage-limit-remaining: 4321')).toEqual({
      usageLimit: false,
    });
    expect(extractNonSecretErrorSignals('rate_limit_exceeded')).toEqual({
      usageLimit: true,
    });
  });

  it('redacts comma-delimited Authorization parameters without leaking signatures', () => {
    const output = redactSensitiveText(
      'Authorization: AWS4-HMAC-SHA256 Credential=abc, SignedHeaders=host, Signature=secret; status=401',
    );

    expect(output).toBe('Authorization: [REDACTED]; status=401');
    expect(output).not.toMatch(/Credential=abc|Signature=secret/);
  });

  it('redacts opaque custom-provider key fields', () => {
    const output = redactSensitiveText('provider failed: key=abcd1234secret');

    expect(output).toBe('provider failed: key=[REDACTED]');
    expect(output).not.toContain('abcd1234secret');
  });

  it('redacts OAuth client secret fields', () => {
    const output = redactSensitiveText('oauth client_secret=abc123 clientSecret: def456 secret=ghi789');

    expect(output).toBe('oauth client_secret=[REDACTED] clientSecret: [REDACTED] secret=[REDACTED]');
    expect(output).not.toMatch(/abc123|def456|ghi789/);
  });

  it('redacts password fields', () => {
    const output = redactSensitiveText('proxy password=abc123 password: def456 passwd=ghi789');

    expect(output).toBe('proxy password=[REDACTED] password: [REDACTED] passwd=[REDACTED]');
    expect(output).not.toMatch(/abc123|def456|ghi789/);
  });

  it('redacts gateway principals while keeping surrounding diagnostics', () => {
    const output = redactSensitiveText(
      '{"error":"ExceededBudget","principal":"aigw:v1:cindy:usr_a1b2c3","spend":12.34,"budget":10}',
    );

    expect(output).not.toContain('usr_a1b2c3');
    expect(output).toContain('aigw:[REDACTED]');
    expect(output).toContain('ExceededBudget');
    expect(output).toContain('"spend":12.34');

    const inline = redactSensitiveText('Request rejected (429): budget check failed for aigw:v1:cindy:usr_a1b2c3, retry later');
    expect(inline).not.toContain('usr_a1b2c3');
    expect(inline).toContain('aigw:[REDACTED], retry later');
  });

  it('keeps gateway principal redaction idempotent (review 反馈)', () => {
    const once = redactSensitiveText('aigw:v1:cindy:usr_a1b2c3');
    expect(once).toBe('aigw:[REDACTED]');
    expect(redactSensitiveText(once)).toBe('aigw:[REDACTED]');
    expect(redactSensitiveText(redactSensitiveText(once))).toBe('aigw:[REDACTED]');
    const inJson = redactSensitiveText(redactSensitiveText('{"principal":"aigw:v1:cindy:usr_a1b2c3"}'));
    expect(inJson).toContain('"aigw:[REDACTED]"');
  });

  it('recognizes gateway budget-exhaustion signals', () => {
    expect(
      extractNonSecretErrorSignals('Request rejected (429): ExceededBudget for aigw:v1:cindy:usr_a1b2c3'),
    ).toEqual({ errorStatus: 429, usageLimit: true });
    expect(extractNonSecretErrorSignals('{"code":"ExceededBudget"}')).toEqual({
      usageLimit: true,
    });
    expect(extractNonSecretErrorSignals('{"error":"ExceededBudget","spend":12.3}')).toEqual({
      usageLimit: true,
    });
    expect(extractNonSecretErrorSignals('{"message":"budget_exceeded"}')).toEqual({
      usageLimit: true,
    });
    expect(extractNonSecretErrorSignals('upstream said budget_exceeded, status=429')).toEqual({
      errorStatus: 429,
      usageLimit: true,
    });
    expect(
      extractNonSecretErrorSignals('{"code":"origin_gateway_timeout","status":504}'),
    ).toEqual({ usageLimit: false });
  });

  it('distinguishes the inline media budget from an account budget in the same error', () => {
    const media = 'mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824';
    expect(extractNonSecretErrorSignals(media)).toEqual({ usageLimit: false });
    expect(extractNonSecretErrorSignals(media.toUpperCase())).toEqual({ usageLimit: false });
    expect(extractNonSecretErrorSignals(`${media} | account budget exceeded`)).toEqual({ usageLimit: true });
    expect(extractNonSecretErrorSignals(`HTTP 429: ${media}`)).toEqual({ errorStatus: 429, usageLimit: false });
  });

  it('extracts parenthesized 404 status without matching token fragments', () => {
    expect(
      extractNonSecretErrorSignals(
        'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      ),
    ).toEqual({ errorStatus: 404, usageLimit: false });
    expect(extractNonSecretErrorSignals('{"status":404,"error":"NOT_FOUND"}')).toEqual({
      errorStatus: 404,
      usageLimit: false,
    });
    expect(extractNonSecretErrorSignals('Authorization: Bearer tok-404-x')).toEqual({
      usageLimit: false,
    });
  });

  it('keeps redaction idempotent for existing placeholders', () => {
    const output = 'access_token=[REDACTED] key=[REDACTED_KEY]';

    expect(redactSensitiveText(output)).toBe(output);
    expect(redactSensitiveText(redactSensitiveText('access_token=secret key=opaque-secret'))).toBe(
      'access_token=[REDACTED] key=[REDACTED]',
    );
  });
});

describe('redactSensitiveTextDeep', () => {
  const SK = 'sk-live-abcdef123456';
  const BEARER = 'Bearer eyJhbGciOiJIUzI1NiJ9.payload';
  const AIGW = 'aigw:user-9f3a2b';
  const PASSWORD = 'password=hunter2';

  it('redacts every string leaf of a nested object and preserves the shape', () => {
    expect(
      redactSensitiveTextDeep({
        message: `provider refused key=${SK}`,
        nested: { deep: { sdkError: `unauthorized ${BEARER}` } },
        reason: `principal ${AIGW} rejected`,
        sibling: 'plain diagnostic text',
      }),
    ).toEqual({
      message: 'provider refused key=[REDACTED_KEY]',
      nested: { deep: { sdkError: 'unauthorized Bearer [REDACTED]' } },
      reason: 'principal aigw:[REDACTED] rejected',
      sibling: 'plain diagnostic text',
    });
    expect(redactSensitiveTextDeep(SK)).toBe('[REDACTED_KEY]');
  });

  it('walks arrays and the objects nested inside them', () => {
    expect(redactSensitiveTextDeep([SK, { reason: AIGW }, [`x ${PASSWORD}`]])).toEqual([
      '[REDACTED_KEY]',
      { reason: 'aigw:[REDACTED]' },
      ['x password=[REDACTED]'],
    ]);
  });

  it('returns non-string leaves untouched', () => {
    const output = redactSensitiveTextDeep({
      code: 42,
      ok: true,
      nil: null,
      missing: undefined,
    });
    expect(output).toStrictEqual({ code: 42, ok: true, nil: null, missing: undefined });
    expect(Object.keys(output as Record<string, unknown>)).toEqual([
      'code',
      'ok',
      'nil',
      'missing',
    ]);
  });

  it('does not mutate the input', () => {
    const input = { message: `key=${SK}`, nested: [{ reason: AIGW }] };
    const snapshot = structuredClone(input);

    const output = redactSensitiveTextDeep(input) as typeof input;

    expect(input).toEqual(snapshot);
    expect(output).not.toBe(input);
    expect(output.nested).not.toBe(input.nested);
  });

  it('is idempotent across repeated passes', () => {
    const first = redactSensitiveTextDeep({
      message: `key=${SK} ${BEARER}`,
      reason: AIGW,
      list: [PASSWORD],
    });
    const second = redactSensitiveTextDeep(first);

    expect(second).toEqual(first);
    const serialized = JSON.stringify(second);
    expect(serialized).not.toContain('[REDACTED]]');
    expect(serialized).not.toContain('abcdef123456');
    expect(serialized).not.toContain('hunter2');
  });
});

describe('isGatewayProxyTokenInvalidError', () => {
  it('matches LiteLLM invalid proxy-token 401 copy after redaction', () => {
    expect(
      isGatewayProxyTokenInvalidError(
        'Failed to authenticate. API Error: 401 Authentication Error, Invalid proxy server token passed. Received API Key = [REDACTED], Key Hash (Token) =[REDACTED] Unable to find token in cache or `LiteLLM_VerificationTokenTable`',
      ),
    ).toBe(true);
    expect(isGatewayProxyTokenInvalidError('Invalid proxy server token passed')).toBe(true);
    expect(GATEWAY_PROXY_TOKEN_INVALID_REASON).toBe('gateway-proxy-token-invalid');
  });

  it('does not treat generic 401 or Claude.ai auth failures as gateway token loss', () => {
    expect(isGatewayProxyTokenInvalidError('401 Unauthorized')).toBe(false);
    expect(isGatewayProxyTokenInvalidError('authentication_failed')).toBe(false);
    expect(isGatewayProxyTokenInvalidError('Missing bearer')).toBe(false);
    expect(isGatewayProxyTokenInvalidError('')).toBe(false);
  });

  it('scopes Cindy gateway classification away from custom LiteLLM providers', () => {
    const message = 'Invalid proxy server token; LiteLLM_VerificationTokenTable';
    expect(
      isCindyGatewayProxyTokenInvalidError({ reason: GATEWAY_PROXY_TOKEN_INVALID_REASON }),
    ).toBe(true);
    expect(isCindyGatewayProxyTokenInvalidError({ message, providerId: null })).toBe(true);
    expect(isCindyGatewayProxyTokenInvalidError({ message, providerId: 'xd' })).toBe(true);
    expect(isCindyGatewayProxyTokenInvalidError({ message, providerId: 'custom-litellm' })).toBe(
      false,
    );
  });
});


describe('agent error envelopes shared by desktop and mobile', () => {
  it('does not offer retry for an unsupported SSH Codex source', () => {
    expect(requiresAgentErrorConfigurationChange(
      'LAZY_CREATE_FAILED: [REMOTE_CODEX_SOURCE_UNSUPPORTED] select the native connection',
    )).toBe(true);
  });
  it.each(['REMOTE_LOCAL_ONLY_PROVIDER', 'DEVICE_LINK_MEDIA_TRANSFER_FAILED', 'DEVICE_LINK_MEDIA_ACCESS_DENIED', 'DEVICE_LINK_BUSY', 'MCP_APPROVAL_CONFIRMATION_TIMEOUT', 'AUTO_REVIEW_UNAVAILABLE', 'SSH_HARNESS_SWITCH_UNSUPPORTED', 'MODEL_SELECTION_UNAVAILABLE', 'MODEL_CATALOG_UNCONFIRMED', 'HARNESS_SWITCH_NOT_READY', 'SUBSCRIPTION_ACCOUNTS_FULL'])(
    'parses %s directly and inside an IPC error', code => {
      for (const prefix of ['', '[IPC_ERROR] ', "Error invoking remote method 'maker:send': Error: ", 'LAZY_CREATE_FAILED: ']) {
        expect(parseAgentErrorCode(`${prefix}[${code}] first line\nsecond line`)).toEqual({ code, fallback: 'first line\nsecond line' });
      }
    },
  );
  it('preserves the legacy unknown-REMOTE fallback without treating arbitrary bracket text as a code', () => {
    expect(parseAgentErrorCode('[REMOTE_FUTURE] diagnostic')).toEqual({ code: 'REMOTE_FUTURE', fallback: 'diagnostic' });
    expect(parseAgentErrorCode('[REMOTE_FUTURE]')).toEqual({ code: 'REMOTE_FUTURE', fallback: '[REMOTE_FUTURE]' });
    expect(parseAgentErrorCode('[CUSTOM_ERROR] diagnostic')).toBeNull();
    expect(parseAgentErrorCode('prose containing [REMOTE_FUTURE] diagnostic')).toBeNull();
  });
});

describe('subscription account startup guidance', () => {
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(1899999999000); });
  afterEach(() => { vi.restoreAllMocks(); });
  const t = (key: string, options?: { resetAt: string }) => key + (options ? ` ${options.resetAt}` : '');
  it.each([-1, 0])('omits a reset timestamp %i ms from now', offset => {
    const message = `[SUBSCRIPTION_ACCOUNT_LIMITED] diagnostic\nresetAtMs=${Date.now() + offset}`;
    expect(localizeSubscriptionAccountError(message, t, 'zh-CN')).toBe('chat.subscriptionAccountError.limited');
  });
  it.each(['', 'LAZY_CREATE_FAILED: ', "Error invoking remote method 'send': Error: [IPC_ERROR] LAZY_CREATE_FAILED: "])(
    'keeps the limit and reset time through %s', prefix => {
      const text = localizeSubscriptionAccountError(`${prefix}[SUBSCRIPTION_ACCOUNT_LIMITED] diagnostic\nresetAtMs=1900000000000`, t, 'zh-CN');
      expect(text).toContain('chat.subscriptionAccountError.limitedUntil');
      expect(text).toContain(new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(1900000000000)));
    });
  it.each(['', '\nresetAtMs=NaN', '\nresetAtMs=-1', '\nresetAtMs=9999999999999999'])(
    'does not invent a reset time for %s', metadata => {
      expect(localizeSubscriptionAccountError(`[SUBSCRIPTION_ACCOUNT_LIMITED] diagnostic${metadata}`, t)).toBe('chat.subscriptionAccountError.limited');
    });
  it.each(['login', 'verification', 'quota', 'cooling'] as const)('keeps the old pool fallback readable for %s', reason => {
    const raw = 'LAZY_CREATE_FAILED: ' + pluginPoolUnavailableMessage(reason);
    expect(raw).toMatch(/(?:^|: Error: )No subscription account is available$/);
    expect(parseAgentErrorCode(raw)?.code).toBe('PLUGIN_ENGINE_POOL_UNAVAILABLE');
  });
  it('keeps old ambiguous failures cause-neutral and rejects unrelated messages', () => {
    const pool = 'LAZY_CREATE_FAILED: [PLUGIN_ENGINE_POOL_UNAVAILABLE] ';
    expect(localizeSubscriptionAccountError(pool + 'quota\nresetAtMs=100', t)).toBe('chat.subscriptionAccountError.poolModelLimited');
    expect(localizeSubscriptionAccountError(pool + 'login', t)).toBe('chat.subscriptionAccountError.loginRequired');
    expect(localizeSubscriptionAccountError(pool + 'verification', t)).toBe('chat.subscriptionAccountError.poolVerification');
    expect(localizeSubscriptionAccountError(pool + 'some upstream text', t)).toBe('chat.subscriptionAccountError.poolUnavailable');
    expect(localizeSubscriptionAccountError('LAZY_CREATE_FAILED: The task subscription account requires login or quota reset', t)).toBe('chat.subscriptionAccountError.legacy');
    expect(localizeSubscriptionAccountError('LAZY_CREATE_FAILED: No subscription account is available', t)).toBe('chat.subscriptionAccountError.poolUnavailable');
    expect(localizeSubscriptionAccountError('LAZY_CREATE_FAILED: [SUBSCRIPTION_POOL_MODEL_LIMITED] diagnostic\nresetAtMs=1900000000000\notherAccountSignedOut=true', t, 'zh-CN'))
      .toBe(['chat.subscriptionAccountError.poolModelLimited', 'chat.subscriptionAccountError.poolRetryUntil',
        new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(1900000000000)),
        'chat.subscriptionAccountError.poolOtherSignedOut'].join(' '));
    expect(localizeSubscriptionAccountError('An upstream diagnostic mentions quota reset', t)).toBeNull();
    expect(localizeSubscriptionAccountError('[REMOTE_FUTURE] quota reset', t)).toBeNull();
  });

  it.each(['', 'LAZY_CREATE_FAILED: ', 'REHYDRATE_FAILED: '])(
    'localizes provider-group member blocked errors distinctly from subscription account errors (%s)',
    prefix => {
      expect(localizeSubscriptionAccountError(
        `${prefix}[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The assigned provider group member is paused and no replacement is available`, t,
      )).toBe('chat.subscriptionAccountError.providerGroupMemberPaused');
      expect(localizeSubscriptionAccountError(
        `${prefix}[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The assigned provider group member was removed from the group and no replacement is available`, t,
      )).toBe('chat.subscriptionAccountError.providerGroupMemberRemoved');
      expect(localizeSubscriptionAccountError(
        `${prefix}[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] the assigned provider group member is paused or no longer available`, t,
      )).toBe('chat.subscriptionAccountError.providerGroupMemberUnavailable');
      expect(localizeSubscriptionAccountError(
        `${prefix}[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable`, t,
      )).toBe('chat.subscriptionAccountError.unavailable');
    },
  );
});

describe('remote native resume rejection', () => {
  it.each([
    '[REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer',
    'LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer',
    'REHYDRATE_FAILED: [REMOTE_AGENT_INVALID] This conversation cannot be resumed on this computer.',
    "Error invoking remote method 'maker:send': Error: [IPC_ERROR] LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer",
  ])('classifies the released-host error through %s', message => {
    expect(parseAgentErrorCode(message)?.code).toBe('REMOTE_AGENT_RESUME_UNAVAILABLE');
    expect(requiresAgentErrorConfigurationChange(message)).toBe(true);
  });
  it.each([
    '[REMOTE_AGENT_INVALID] invalid remote agent request',
    '[REMOTE_AGENT_INVALID] this shared task is not authorized on this computer',
    '[REMOTE_AGENT_INVALID] this conversation cannot be forked on this computer',
    '[REMOTE_AGENT_UNAVAILABLE] this conversation cannot be resumed on this computer',
    'this conversation cannot be resumed on this computer',
  ])('does not reinterpret a different rejection: %s', message => {
    expect(parseAgentErrorCode(message)?.code).not.toBe('REMOTE_AGENT_RESUME_UNAVAILABLE');
    expect(requiresAgentErrorConfigurationChange(message)).toBe(false);
  });
});

describe('Gemini minute-limit retry advice', () => {
  const metric = 'generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count';
  const error = { code: 429, status: 'RESOURCE_EXHAUSTED',
    message: `Quota exceeded for metric: ${metric}. Generate content input tokens per minute limit exceeded on Tier 1.`,
    details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '56s' }] };
  it('accepts the structured Google delay and excludes undated, billing and mixed quota responses', () => {
    const parse = (fields: object) => parseGeminiInputRateLimit(JSON.stringify({ error: { ...error, ...fields } }));
    expect(parse({})).toEqual({ retryDelayMs: 56_000 });
    expect(parse({ details: [] })).toEqual({ retryDelayMs: null });
    expect(parse({ message: 'Quota exceeded.', details: [...error.details, {
      '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{
        quotaMetric: metric, quotaId: 'GenerateContentPaidTierInputTokensPerModelPerMinute',
      }],
    }] })).toEqual({ retryDelayMs: 56_000 });
    expect(parse({ code: 402 })).toBeNull();
    expect(parse({ message: 'Prepaid balance exhausted' })).toBeNull();
    expect(parse({ details: [...error.details, { '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
      violations: [{ quotaMetric: metric, quotaId: 'InputTokensPerDay' }] }] })).toBeNull();
  });
});

describe('isProviderSafetyRefusalError', () => {
  it.each([
    ['stable reason', 'opaque error', PROVIDER_SAFETY_REFUSAL_REASON],
    ['Claude cybersecurity flag (exact log original)', 'This request was flagged for possible cybersecurity risk.', undefined],
    ['Claude API Error JSON cybersecurity flag', 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"This request was flagged for possible cybersecurity risk."}}', undefined],
    ['Claude SDK retry wrapper cybersecurity flag', 'SDK API request failed: This request was flagged for possible cybersecurity risk. (HTTP 400, retry 1/2)', undefined],
    [
      'Pi nested gateway JSON cybersecurity flag',
      `400: ${JSON.stringify({
        message: JSON.stringify({
          error: {
            type: 'invalid_request_error',
            message: 'This request was flagged for possible cybersecurity risk.',
          },
        }),
      })}`,
      undefined,
    ],
    ['Cindy API JSON safety code', 'cindy API error (400): {"error":{"code":"content_policy_violation","type":"model_not_found"}}', undefined],
    ['Cindy API JSON safety type', 'cindy API error (404): {"error":{"code":"model_not_found","type":"content_policy_violation"}}', undefined],
    ['OpenAI JSON code', '{"error":{"type":"invalid_request_error","code":"content_policy_violation","message":"Blocked"}}', undefined],
    ['Codex stream safety_violation JSON with status suffix', '{"type":"error","error":{"code":"safety_violation","message":"Output blocked"}} (HTTP 400)', undefined],
    ['Codex flattened output stream block', "OpenAI's safety system blocked the output stream (safety_violation).", undefined],
    ['OpenAI usage policy refusal', 'Invalid prompt: your prompt was flagged as potentially violating our usage policy.', undefined],
    ['OpenAI cybersecurity Daybreak content refusal', "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you're doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.", undefined],
    ['Anthropic content filtering policy', 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Output blocked by content filtering policy"}}', undefined],
    ['Anthropic Opus 5.5 safeguards flagged with reasoning_extraction', "API Error: Opus 5.5's safeguards flagged this message. This may be a false positive. Try rephrasing or starting a new session. Details: [reasoning_extraction]", undefined],
    ['Claude model_refusal_no_fallback JSON', JSON.stringify({ type: 'system', subtype: 'model_refusal_no_fallback', api_refusal_category: 'reasoning_extraction' }), undefined],
    ['Anthropic stop_details refusal JSON', JSON.stringify({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' } }), undefined],
    ['Azure OpenAI ResponsibleAIPolicyViolation', '400 {"error":{"code":"content_filter","innererror":{"code":"ResponsibleAIPolicyViolation","content_filter_result":{"jailbreak":{"filtered":true}}}}}', undefined],
    ['Azure OpenAI content management policy text', 'Error: The response was filtered due to the prompt triggering Azure OpenAI\'s content management policy.', undefined],
    ['Gemini safety finish reason', '{"candidates":[{"finishReason":"PROHIBITED_CONTENT"}]}', undefined],
    ['Gemini promptFeedback blockReason', '{"promptFeedback":{"blockReason":"SAFETY"}}', undefined],
    ['Gemini Vertex FinishReason text', 'GoogleGenerativeAI Error: Candidate was blocked due to FinishReason.PROHIBITED_CONTENT', undefined],
    ['Gemini bracketed SDK wrapper text', '[GoogleGenerativeAI Error]: Candidate was blocked due to SAFETY', undefined],
    ['OpenAI/Azure choices content_filter finish_reason', '{"choices":[{"finish_reason":"content_filter"}]}', undefined],
    ['Bedrock guardrail intervened JSON', '{"stopReason":"guardrail_intervened","message":"Guardrail blocked output"}', undefined],
    ['DeepSeek Content Exists Risk', 'API Error: 400 {"error":{"message":"Content Exists Risk","type":"invalid_request_error"}}', undefined],
    ['Qwen DataInspectionFailed', '400 {"code":"DataInspectionFailed","message":"Input data may contain inappropriate content."}', undefined],
    ['GLM 1301 safety refusal', 'API Error: 400 {"error":{"code":"1301","message":"系统检测到输入或生成内容可能包含不安全或敏感内容，请您避免输入易产生敏感内容的提示语，感谢您的配合。"}}', undefined],
    ['Doubao SensitiveContentDetected', '400 {"error":{"code":"SensitiveContentDetected","message":"The request failed because the input text may contain sensitive information."}}', undefined],
  ] as const)('matches upstream provider safety block: %s', (_label, message, reason) => {
    expect(isProviderSafetyRefusalError(message, reason)).toBe(true);
    expect(extractNonSecretErrorSignals(message).usageLimit).toBe(false);
  });

  it.each([
    'Synthetic local plugin startup failed: safety_violation label in plugin metadata.',
    'Local plugin hook failed while scanning log: "This request was flagged for possible cybersecurity risk."',
    'Tool execution failed: grep matched {"error":{"code":"safety_violation"}} in fixture.json',
    'User note: why did someone say This request was flagged for possible cybersecurity risk.?',
    'User note: Opus 5.5\'s safeguards flagged this message is just a quote in markdown.',
    JSON.stringify({
      error: {
        type: 'invalid_request_error',
        code: 'invalid_argument',
        message: 'Synthetic plugin blocked the output stream.',
      },
    }),
    JSON.stringify({
      choices: [{ finish_reason: 'stop', content_filter_results: { hate: { filtered: false }, violence: { filtered: false } } }],
    }),
    'Permission denied by user',
    '[MCP_APPROVAL_AUTO_BLOCKED] Automatic approval review blocked this tool call.',
    "You've hit your usage limit. Try again at 3:05 PM.",
    'HTTP 429 Too Many Requests: rate_limit_exceeded',
  ])('does not misclassify ordinary chat quotes, plugin/tool errors, or quota errors: %s', (message) => {
    expect(isProviderSafetyRefusalError(message)).toBe(false);
  });

  it('never classifies ACP_POLICY_REFUSAL_REASON as a provider safety refusal even when message mentions policy', () => {
    expect(isProviderSafetyRefusalError('Output blocked by content filtering policy', ACP_POLICY_REFUSAL_REASON)).toBe(false);
    expect(isProviderSafetyRefusalError('Guest turn declined', ACP_POLICY_REFUSAL_REASON)).toBe(false);
  });

  it('recognizes normalized stop reasons across mainstream harnesses and providers', () => {
    for (const reason of [
      'refusal',
      'content_filter',
      'CONTENT_FILTER',
      'safety',
      'PROHIBITED_CONTENT',
      'BLOCKLIST',
      'SPII',
      'IMAGE_SAFETY',
      'IMAGE_PROHIBITED_CONTENT',
      'MODEL_ARMOR',
      'JAILBREAK',
      'guardrail_intervened',
      'sensitive',
    ]) {
      expect(isSafetyRefusalStopReason(reason)).toBe(true);
    }
    for (const nonRefusal of ['end_turn', 'stop', 'max_tokens', 'tool_use', 'cancelled', '', null, undefined]) {
      expect(isSafetyRefusalStopReason(nonRefusal)).toBe(false);
    }
  });

  it('extracts bounded safety refusal categories without leaking free-form text', () => {
    expect(
      extractProviderSafetyRefusalCategory(
        "API Error: Opus 5.5's safeguards flagged this message. Details: [reasoning_extraction]",
      ),
    ).toBe('reasoning_extraction');
    expect(
      extractProviderSafetyRefusalCategory(
        JSON.stringify({ stop_details: { type: 'refusal', category: 'cyber' } }),
      ),
    ).toBe('cyber');
    expect(
      extractProviderSafetyRefusalCategory(
        JSON.stringify({ subtype: 'model_refusal_no_fallback', api_refusal_category: 'reasoning_extraction' }),
      ),
    ).toBe('reasoning_extraction');
    expect(
      extractProviderSafetyRefusalCategory(
        JSON.stringify({ stopReason: 'guardrail_intervened' }),
      ),
    ).toBe('guardrail_intervened');
    expect(
      extractProviderSafetyRefusalCategory(
        JSON.stringify({ choices: [{ finish_reason: 'content_filter' }] }),
      ),
    ).toBe('content_filter');
    expect(
      extractProviderSafetyRefusalCategory('Details: [not a safe category with spaces]'),
    ).toBeUndefined();
  });
});
