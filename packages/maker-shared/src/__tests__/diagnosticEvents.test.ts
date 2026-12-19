import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  BACKOFF_STEPS_MS,
  DEDUPE_WINDOW_MS,
  DIAGNOSTIC_EVENTS_SLS_TOPIC,
  DIAGNOSTIC_QUEUE_STORAGE_KEY,
  ERROR_FLUSH_DEBOUNCE_MS,
  MAX_BATCH_BYTES,
  MAX_BATCH_EVENTS,
  MAX_MEMORY_QUEUE,
  MAX_MESSAGE_CHARS,
  MAX_META_KEYS,
  MAX_META_STRING_CHARS,
  MAX_PERSISTED_BYTES,
  MAX_PERSISTED_QUEUE,
  MAX_ROUTE_CHARS,
  MAX_STACK_CHARS,
  MEDIA_UPLOAD_DIAGNOSTIC_CODES,
  PERIODIC_FLUSH_MS,
  StructuredDiagnosticsReporter,
  SYNC_DIAGNOSTIC_CODES,
  bucketMediaSizeBytes,
  classifyMediaUploadErrorCode,
  classifySyncErrorCode,
  classifyTurnErrorCode,
  encodeDiagnosticBatchForSls,
  generateDiagnosticUploadCode,
  parseRetryAfterMs,
  parseSlsUploadTarget,
  redactDiagnosticText,
  resolveAutoDiagnosticsDefault,
  resolveEffectiveAutoDiagnosticsEnabled,
  restorePersistedDiagnosticQueue,
  sanitizeDiagnosticRoute,
  sanitizeMeta,
  sanitizeStructuredDiagnosticEvent,
  selectBoundedBatch,
  serializePersistedDiagnosticQueue,
  utf8ByteLength,
  type DiagnosticUploadPermission,
  type StructuredDiagnosticBatch,
  type StructuredDiagnosticQueueEntry,
  type StructuredDiagnosticSendResult,
  type StructuredDiagnosticsReporterDeps,
} from '../diagnosticEvents';

interface PendingTimer {
  at: number;
  seq: number;
  callback: () => void;
  cancelled: boolean;
}

type Responder = (batch: StructuredDiagnosticBatch) => StructuredDiagnosticSendResult | Promise<StructuredDiagnosticSendResult>;

async function settle(): Promise<void> {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
}

function createHarness(overrides: Partial<StructuredDiagnosticsReporterDeps> = {}) {
  const state = {
    now: 1_700_000_000_000,
    scope: 'acct-a' as string | null,
    online: true,
    build: '2.4.0 (100)',
    permission: 'allowed' as DiagnosticUploadPermission,
    responders: [] as Responder[],
  };
  const timers: PendingTimer[] = [];
  const stored = new Map<string, string>();
  const sent: StructuredDiagnosticBatch[] = [];
  let sequence = 0;
  let idCounter = 0;
  const deps: StructuredDiagnosticsReporterDeps = {
    storage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => {
        stored.set(key, value);
      },
      removeItem: (key) => {
        stored.delete(key);
      },
    },
    sendBatch: async (batch) => {
      sent.push(batch);
      const responder = state.responders.shift();
      return responder ? responder(batch) : { ok: true };
    },
    getAuthScope: () => state.scope,
    getOnline: () => state.online,
    getBuildVersion: () => state.build,
    getRoute: () => '/session/123e4567-e89b-12d3-a456-426614174000?token=abc#frag',
    getLocale: () => 'zh-CN',
    getPlatformMeta: () => ({ os: 'ios', osMajor: 18, email: 'x@y.com' }),
    canUpload: () => state.permission,
    now: () => state.now,
    randomId: () => `id-${(idCounter += 1)}`,
    scheduleTimer: (callback, delayMs) => {
      const timer: PendingTimer = { at: state.now + delayMs, seq: (sequence += 1), callback, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    enabled: true,
    ...overrides,
  };
  const reporter = new StructuredDiagnosticsReporter(deps);
  async function advance(ms: number): Promise<void> {
    const target = state.now + ms;
    for (;;) {
      const due = timers
        .filter((timer) => !timer.cancelled && timer.at <= target)
        .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!due) break;
      due.cancelled = true;
      state.now = Math.max(state.now, due.at);
      due.callback();
      await settle();
    }
    state.now = target;
    await settle();
  }
  const activeTimerDelays = () => timers.filter((timer) => !timer.cancelled).map((timer) => timer.at - state.now);
  return { reporter, state, stored, sent, advance, activeTimerDelays, deps };
}

function entry(id: string, overrides: Partial<StructuredDiagnosticQueueEntry> = {}, message = 'boom'): StructuredDiagnosticQueueEntry {
  return {
    id,
    buildVersion: 'b1',
    clientSessionId: 's1',
    accountScope: 'acct',
    event: { ts: 1, level: 'error', category: 'runtime-error', message },
    ...overrides,
  };
}

describe('diagnostic redaction', () => {
  it.each(['key:', 'key (sha256):', 'key hash:'])('redacts next-line credentials before removing their labels (%s)', (label) => {
    const message = `failed /tmp/private-project/customer-file.ts; ${label}\nsynthetic-secret`;
    const event = sanitizeStructuredDiagnosticEvent({
      ts: 1, level: 'error', category: 'runtime-error', code: 'RENDERER_ERROR',
      message, stack: message, meta: { reason: message, line: 12 },
    })!;
    expect(JSON.stringify(event)).not.toMatch(/synthetic-secret|private-project|customer-file/);
    expect(event).toMatchObject({ category: 'runtime-error', code: 'RENDERER_ERROR', meta: { line: 12 } });
    expect(event.message).toContain('<redacted:path>');
    expect(sanitizeStructuredDiagnosticEvent(event)).toEqual(event);
  });

  it.each([
    '/Users/sample/private-project/customer-file.ts',
    '/home/sample/private-project/customer-file.ts',
    '/Volumes/work/private-project/customer-file.ts',
    'D:\\work\\private-project\\customer-file.ts',
    'D:/work/private-project/customer-file.ts',
    '\\\\server\\private-project\\customer-file.ts',
    'file:///Users/sample/private-project/customer-file.ts',
    '/Users/John Smith/private project/customer file.ts',
    "/Users/O'Connor/private-project/customer-file.ts",
    "D:\\Users\\O'Connor\\private-project\\customer-file.ts",
    "file:///Users/O'Connor/private-project/customer-file.ts",
    '/tmp/private"project/customer"file.ts',
    '/tmp/private`project/customer`file.ts',
    '/tmp/private<project>/customer|file.ts',
    './private-project/customer-file.ts',
    '../private-project/customer-file.ts',
    '.\\private-project\\customer-file.ts',
    '..\\private-project\\customer-file.ts',
    '~/private-project/customer-file.ts',
    '/var/mobile/Containers/Data/Application/12345678-1234-1234-1234-123456789abc/private-project/customer-file.ts',
    '/data/user/0/app/files/private-project/customer-file.ts',
  ])('removes private paths from diagnostic event text (%s)', (path) => {
    const event = sanitizeStructuredDiagnosticEvent({
      ts: 1, level: 'error', category: 'runtime-error', code: 'RENDERER_ERROR',
      message: `ENOENT: open '${path}'`,
      stack: `Error: ENOENT\n    at load (${path}:12:3)`,
      meta: { reason: path, line: 12, column: 3 },
    })!;
    expect(event).toMatchObject({
      category: 'runtime-error', code: 'RENDERER_ERROR',
      message: "ENOENT: open '<redacted:path>'",
      stack: 'Error: ENOENT\n    at load (<redacted:path>)',
      meta: { reason: '<redacted:path>', line: 12, column: 3 },
    });
    expect(redactDiagnosticText(JSON.stringify({ path }), MAX_MESSAGE_CHARS)).not.toMatch(/private[- ]project|customer[- ]file/);
    expect(sanitizeStructuredDiagnosticEvent(event)).toEqual(event);
  });

  it('keeps diagnostic codes and network endpoints without local paths', () => {
    const input = 'TypeError: load failed\n    at load (https://cdn.example.com/assets/app.js:12:3)\nECONNRESET';
    expect(redactDiagnosticText(input, MAX_STACK_CHARS)).toBe(input);
  });

  it('strips credentials, emails, home directories and URL query or hash', () => {
    const syntheticApiKey = `sk-ant-${'0'.repeat(32)}`;
    const input = [
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123',
      'retry with Bearer zyxwvutsrqponmlkjih0987',
      'header Basic dXNlcjpwYXNzd29yZA==',
      'relay AgentNetGuest eyJuZXR3b3JrSWQiOiJhYmMifQ',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      `key ${syntheticApiKey}`,
      'Cookie: sid=abc; other=1',
      '{"password":"hunter2","ok":true}',
      'client_secret=s3cr3tvalue',
      'mail dash.sample@example.com',
      'at /Users/dashsample/Code/app.ts:1:2',
      'at /home/someone/app.ts',
      'at C:\\Users\\WinUser\\app.ts',
      'fetch https://api.example.com/v1/items?id=42&token=abc#section',
      'proxy http://alice:hunter2pw@192.168.1.10:3128 refused',
      'dial https://bob:s3cretPW@localhost:8080/x',
      'at C:\\Users\\John Smith\\app.ts',
      'at /users/lowercaseuser/app.ts',
      'json {\\"path\\":\\"C:\\\\\\\\Users\\\\\\\\doubleesc\\\\\\\\x\\"}',
      '{"sessionCookie":"sid=abc123def"}',
      'password = "my secret pass',
      'auth basic dXNlcjpwYXNzd29yZDEyMzQ1Ng==',
      'url /p?q%5B%5D=bracketsecret&a[b]=bracketsecret2',
    ].join('\n');
    const output = redactDiagnosticText(input, 4000);
    for (const secret of [
      'abcdefghijklmnopqrstuvwxyz0123',
      'zyxwvutsrqponmlkjih0987',
      'dXNlcjpwYXNzd29yZA==',
      'eyJuZXR3b3JrSWQiOiJhYmMifQ',
      'eyJhbGciOiJIUzI1NiJ9',
      syntheticApiKey,
      'sid=abc',
      'hunter2',
      's3cr3tvalue',
      'dash.sample@example.com',
      'dashsample',
      'someone',
      'WinUser',
      'id=42',
      '#section',
      'alice',
      'hunter2pw',
      'bob',
      's3cretPW',
      'John',
      'Smith',
      'lowercaseuser',
      'doubleesc',
      'sid=abc123def',
      'secret pass',
      'dXNlcjpwYXNzd29yZDEyMzQ1Ng',
      'bracketsecret',
    ]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain('https://api.example.com/v1/items');
    expect(output).toContain('key <redacted:api-key>');
    expect(output).toContain('at <redacted:path>');
    expect(output).not.toContain('Code/app.ts');
  });

  it('truncates after redaction so a cut secret never survives', () => {
    const output = redactDiagnosticText(`${'x '.repeat(MAX_MESSAGE_CHARS)}Bearer ${'a'.repeat(40)}`, MAX_MESSAGE_CHARS);
    expect(output.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(output).not.toMatch(/a{8}/);
  });

  it.each(['Basic dTpw', 'basic dXNlcjpwYXNz', 'bAsIc Og=='])('redacts Basic credentials outside named headers (%s)', (header) => {
    const scheme = header.split(' ')[0];
    expect(redactDiagnosticText('retry with ' + header + '.', MAX_MESSAGE_CHARS)).toBe('retry with ' + scheme + ' <redacted:credential>.');
  });

  it.each([
    ['at /Users/John Smith/app.ts:1:2', 'at <redacted:path>'],
    ['at /home/John\\ Smith/app.ts', 'at <redacted:path>'],
    ['directory "/home/John Smith"', 'directory "<redacted:path>"'],
  ])('redacts the full POSIX path (%s)', (input, expected) => {
    expect(redactDiagnosticText(input, MAX_MESSAGE_CHARS)).toBe(expected);
  });

  it('keeps useful text from long inputs without whitespace', () => {
    const output = redactDiagnosticText(`error {"detail":"${'x'.repeat(5000)}"}`, MAX_MESSAGE_CHARS);
    expect(output.startsWith('error {"detail":"x')).toBe(true);
    expect(output.length).toBe(MAX_MESSAGE_CHARS);
  });

  it('redacts adversarial stacks in bounded time', () => {
    const pathWithLongNonMatchingDelimiterRun = `failed /Users/sample/project/${'"'.repeat(7680)}x`;
    const inputs = [
      ...['a-', 'token-', 'x', 'a@', 'password=', '?a', 'Bearer '].map((unit) => unit.repeat(Math.ceil(9000 / unit.length))),
      ...Array.from({ length: 20 }, () => pathWithLongNonMatchingDelimiterRun),
    ];
    const started = performance.now();
    for (const input of inputs) redactDiagnosticText(input, MAX_STACK_CHARS);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it('sanitizes routes by dropping query, hash and folding ids', () => {
    expect(sanitizeDiagnosticRoute('/session/123e4567-e89b-12d3-a456-426614174000/files?path=/Users/x#top')).toBe('/session/:id/files');
    expect(sanitizeDiagnosticRoute('cindy://chat/sess_A1b2C3d4E5f6G7h8/thread/998877')).toBe('/:id/thread/:id');
    expect(sanitizeDiagnosticRoute('/project/My Secret Project/settings')).toBe('/project/:id/settings');
    expect(sanitizeDiagnosticRoute(`/${'a/'.repeat(200)}`)!.length).toBeLessThanOrEqual(MAX_ROUTE_CHARS);
    expect(sanitizeDiagnosticRoute(42)).toBeUndefined();
  });

  it('sanitizes meta deny-by-default', () => {
    const meta = sanitizeMeta({
      service: 'device-link',
      'bad key': 1,
      token: 'x',
      accessToken: 'y',
      filePath: '/Users/a/b',
      userEmail: 'a@b.co',
      nested: { a: 1 },
      list: [1],
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      wasOpen: true,
      empty: null,
      note: `mail a.b@example.com ${'z'.repeat(400)}`,
    });
    expect(meta).toEqual({ service: 'device-link', wasOpen: true });
    const listed = sanitizeMeta({
      reason: `mail a.b@example.com ${'z'.repeat(400)}`,
      sessionTitle: 'private chat title',
      projectName: 'secret project',
      cwd: '/tmp',
      retryCount: 2,
      pendingCount: 4,
      syncErrors: 1,
      tokenCount: 9,
      userCount: 3,
      labelCount: 'five',
      status: null,
    });
    expect(listed).toEqual({ reason: expect.any(String), retryCount: 2, pendingCount: 4, syncErrors: 1, status: null });
    expect(listed!.reason).not.toContain('a.b@example.com');
    expect((listed!.reason as string).length).toBeLessThanOrEqual(MAX_META_STRING_CHARS);
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`k${index}Count`, index]));
    expect(Object.keys(sanitizeMeta(many)!)).toHaveLength(MAX_META_KEYS);
  });

  it('rejects unknown levels, categories and free-text codes', () => {
    expect(sanitizeStructuredDiagnosticEvent({ level: 'fatal', category: 'runtime-error', message: 'x', ts: 1 })).toBeNull();
    expect(sanitizeStructuredDiagnosticEvent({ level: 'error', category: 'console', message: 'x', ts: 1 })).toBeNull();
    const event = sanitizeStructuredDiagnosticEvent({
      level: 'error',
      category: 'sync-error',
      code: 'Dash MacBook Pro',
      message: 'x'.repeat(5000),
      stack: 'y\n'.repeat(5000),
      peerId: 'a@b.com',
      ts: 5,
    });
    expect(event?.code).toBeUndefined();
    expect(event?.peerId).toBeUndefined();
    expect(event?.message.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(event?.stack?.length ?? 0).toBeLessThanOrEqual(MAX_STACK_CHARS);
    expect(sanitizeStructuredDiagnosticEvent({ level: 'warn', category: 'sync-error', code: 'SYNC_TIMEOUT', message: '', ts: 5 })?.code).toBe('SYNC_TIMEOUT');
  });

  it('buckets media sizes without exact bytes', () => {
    const mb = 1024 * 1024;
    expect(bucketMediaSizeBytes(0)).toBe('<1MB');
    expect(bucketMediaSizeBytes(mb - 1)).toBe('<1MB');
    expect(bucketMediaSizeBytes(mb)).toBe('1-10MB');
    expect(bucketMediaSizeBytes(10 * mb)).toBe('10-50MB');
    expect(bucketMediaSizeBytes(50 * mb)).toBe('50-100MB');
    expect(bucketMediaSizeBytes(100 * mb)).toBe('50-100MB');
    expect(bucketMediaSizeBytes(100 * mb + 1)).toBe('>100MB');
    expect(bucketMediaSizeBytes(Number.NaN)).toBe('<1MB');
  });

  it('counts exact UTF-8 bytes', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary' }), (value) => {
      expect(utf8ByteLength(value)).toBe(Buffer.byteLength(value, 'utf8'));
    }));
    expect(utf8ByteLength('a中😀\ud800')).toBe(Buffer.byteLength('a中😀\ud800', 'utf8'));
  });
});

describe('error code classifiers', () => {
  it('unwraps the real cause inside wrapper codes', () => {
    expect(classifySyncErrorCode('Agent-Net session lost: UNAUTHORIZED', 'DEVICE_OFFLINE')).toBe('SYNC_UNAUTHORIZED');
    expect(classifySyncErrorCode('access_revoked by owner', 'PEER_RESET')).toBe('SYNC_UNAUTHORIZED');
    expect(classifySyncErrorCode('relay replied HTTP 403', 'NOT_CONNECTED')).toBe('SYNC_UNAUTHORIZED');
    expect(classifySyncErrorCode('Agent-Net session AGENT_NET_SESSION_BACKLOG', 'DEVICE_OFFLINE')).toBe('SYNC_BACKPRESSURE');
    expect(classifySyncErrorCode('frame expired before socket write', 'LINK_NOT_OPEN')).toBe('SYNC_BACKPRESSURE');
    expect(classifySyncErrorCode('frame_too_large', 'PEER_RESET')).toBe('SYNC_PROTOCOL_ERROR');
    expect(classifySyncErrorCode('version_mismatch', 'DEVICE_OFFLINE')).toBe('SYNC_PROTOCOL_ERROR');
    expect(classifySyncErrorCode('remote_disabled', 'DEVICE_OFFLINE')).toBe('SYNC_REMOTE_DISABLED');
    expect(classifySyncErrorCode('control link closed', 'PEER_RESET')).toBe('SYNC_LINK_CLOSED');
    expect(classifySyncErrorCode('reliable link stalled', 'NOT_CONNECTED')).toBe('SYNC_LINK_CLOSED');
  });

  it('falls back to wrapper and generic enums', () => {
    expect(classifySyncErrorCode('peer went away', 'DEVICE_OFFLINE')).toBe('SYNC_OFFLINE');
    expect(classifySyncErrorCode('', 'PEER_RESET')).toBe('SYNC_PEER_RESET');
    expect(classifySyncErrorCode(undefined, 'LINK_NOT_OPEN')).toBe('SYNC_NOT_CONNECTED');
    expect(classifySyncErrorCode('[INVOKE_TIMEOUT] waited 30s')).toBe('SYNC_TIMEOUT');
    expect(classifySyncErrorCode('x', 'CHANNEL_NOT_ALLOWED')).toBe('SYNC_CHANNEL_NOT_ALLOWED');
    expect(classifySyncErrorCode('Too Many Requests')).toBe('SYNC_RATE_LIMITED');
    expect(classifySyncErrorCode('TypeError: Network request failed')).toBe('SYNC_NETWORK_ERROR');
    expect(classifySyncErrorCode('decrypt failed: bad tag')).toBe('SYNC_CRYPTO_ERROR');
    expect(classifySyncErrorCode("Dash's iPhone exploded")).toBe('SYNC_FAILED');
    expect(classifySyncErrorCode()).toBe('SYNC_UNKNOWN');
  });

  it('only ever returns a finite enum', () => {
    const allowed = new Set<string>(SYNC_DIAGNOSTIC_CODES);
    const mediaAllowed = new Set<string>(MEDIA_UPLOAD_DIAGNOSTIC_CODES);
    fc.assert(fc.property(fc.string(), fc.string(), (text, code) => {
      expect(allowed.has(classifySyncErrorCode(text, code))).toBe(true);
      expect(mediaAllowed.has(classifyMediaUploadErrorCode({ message: text, code }))).toBe(true);
    }));
  });

  it('classifies media upload errors', () => {
    expect(classifyMediaUploadErrorCode({ code: 'QUOTA_EXCEEDED', status: 403 })).toBe('UPLOAD_MEDIA_QUOTA');
    expect(classifyMediaUploadErrorCode({ code: 'AGENT_NET_MEDIA_PEER_UNAVAILABLE' })).toBe('UPLOAD_PEER_UNAVAILABLE');
    expect(classifyMediaUploadErrorCode({ code: 'AGENT_NET_ENCRYPTED_MEDIA_TARGET_REQUIRED' })).toBe('UPLOAD_PEER_UNAVAILABLE');
    expect(classifyMediaUploadErrorCode({ status: 413 })).toBe('UPLOAD_TOO_LARGE');
    expect(classifyMediaUploadErrorCode({ status: 401 })).toBe('UPLOAD_UNAUTHORIZED');
    expect(classifyMediaUploadErrorCode({ status: 429 })).toBe('UPLOAD_RATE_LIMITED');
    expect(classifyMediaUploadErrorCode({ name: 'TimeoutError', message: 'x' })).toBe('UPLOAD_TIMEOUT');
    expect(classifyMediaUploadErrorCode({ code: 'NSURLError:-1001', message: '附件上传超时' })).toBe('UPLOAD_TIMEOUT');
    expect(classifyMediaUploadErrorCode({
      message: '附件上传超时，请重试',
      retryable: true,
      retryableReason: 'REQUEST_TIMEOUT',
      cause: { code: 'NSURLError:-1001', message: 'The request timed out.' },
    })).toBe('UPLOAD_TIMEOUT');
    expect(classifyMediaUploadErrorCode({
      message: '附件上传失败：网络不稳定，请重试',
      retryable: true,
      retryableReason: 'NETWORK_UNAVAILABLE',
      cause: { code: 'NSURLError:-1009', message: 'The Internet connection appears to be offline.' },
    })).toBe('UPLOAD_NETWORK_ERROR');
    expect(classifyMediaUploadErrorCode({ code: 'MEDIA_OFFSET_MISMATCH' })).toBe('UPLOAD_NETWORK_ERROR');
    expect(classifyMediaUploadErrorCode({ message: 'SignatureDoesNotMatch' })).toBe('UPLOAD_STORAGE_REJECTED');
    expect(classifyMediaUploadErrorCode({ status: 503 })).toBe('UPLOAD_STORAGE_REJECTED');
    expect(classifyMediaUploadErrorCode(new TypeError('Network request failed'))).toBe('UPLOAD_NETWORK_ERROR');
    expect(classifyMediaUploadErrorCode('mystery')).toBe('UPLOAD_FAILED');
    expect(classifyMediaUploadErrorCode(null)).toBe('UPLOAD_FAILED');
  });

  it('classifies TURN credential errors', () => {
    expect(classifyTurnErrorCode({ timeout: true, status: 500 })).toBe('TURN_TIMEOUT');
    expect(classifyTurnErrorCode({ networkError: true })).toBe('TURN_NETWORK_ERROR');
    expect(classifyTurnErrorCode({ status: 502 })).toBe('TURN_HTTP_ERROR');
    expect(classifyTurnErrorCode({ status: 200, invalidResponse: true })).toBe('TURN_INVALID_RESPONSE');
    expect(classifyTurnErrorCode({ status: 200, emptyServers: true })).toBe('TURN_EMPTY_SERVERS');
    expect(classifyTurnErrorCode({})).toBe('TURN_FAILED');
  });
});

describe('auto diagnostics default policy', () => {
  it('enables pre-release channels and keeps stable off', () => {
    expect(resolveAutoDiagnosticsDefault({ isBeta: true })).toBe(true);
    expect(resolveAutoDiagnosticsDefault({ isCanary: true })).toBe(true);
    expect(resolveAutoDiagnosticsDefault({ isTestFlight: true })).toBe(true);
    expect(resolveAutoDiagnosticsDefault({ appVersion: '2.4.0-beta.3' })).toBe(true);
    expect(resolveAutoDiagnosticsDefault({ appVersion: '2.4.0-rc1' })).toBe(true);
    expect(resolveAutoDiagnosticsDefault({ appVersion: '2.4.0-dev' })).toBe(true);
    expect(resolveAutoDiagnosticsDefault({ appVersion: '2.4.0' })).toBe(false);
    expect(resolveAutoDiagnosticsDefault({ appVersion: '2.4.0-betamax' })).toBe(false);
    expect(resolveAutoDiagnosticsDefault({})).toBe(false);
  });

  it('lets the user override either way', () => {
    expect(resolveEffectiveAutoDiagnosticsEnabled({ userOverride: null, defaultEnabled: true })).toBe(true);
    expect(resolveEffectiveAutoDiagnosticsEnabled({ userOverride: false, defaultEnabled: true })).toBe(false);
    expect(resolveEffectiveAutoDiagnosticsEnabled({ userOverride: true, defaultEnabled: false })).toBe(true);
  });
});

describe('selectBoundedBatch', () => {
  it('packs same-origin entries within exact UTF-8 bytes', () => {
    const entries = Array.from({ length: 80 }, (_, index) => entry(`e${index}`, {}, '中'.repeat(MAX_MESSAGE_CHARS - 1)));
    const selection = selectBoundedBatch(entries)!;
    expect(selection.byteLength).toBe(Buffer.byteLength(JSON.stringify(selection.events), 'utf8'));
    expect(selection.byteLength).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(selection.events.length).toBeLessThan(MAX_BATCH_EVENTS);
    const small = selectBoundedBatch(Array.from({ length: 80 }, (_, index) => entry(`s${index}`)))!;
    expect(small.events).toHaveLength(MAX_BATCH_EVENTS);
  });

  it('groups by the head build version and client session', () => {
    const selection = selectBoundedBatch([
      entry('a', { buildVersion: 'old' }),
      entry('b', { buildVersion: 'new' }),
      entry('c', { buildVersion: 'old', clientSessionId: 's2' }),
      entry('d', { buildVersion: 'old' }),
    ])!;
    expect(selection.entryIds).toEqual(['a', 'd']);
    expect(selection.buildVersion).toBe('old');
    const skipInFlight = selectBoundedBatch([entry('a', { buildVersion: 'old' }), entry('b', { buildVersion: 'new' })], {
      excludeIds: new Set(['a']),
    })!;
    expect(skipInFlight.entryIds).toEqual(['b']);
  });

  it('truncates a single oversized entry to keep moving forward', () => {
    const huge = entry('big', {
      event: {
        ts: 1,
        level: 'error',
        category: 'runtime-error',
        message: '\u0001'.repeat(MAX_MESSAGE_CHARS),
        stack: '\u0001'.repeat(MAX_STACK_CHARS),
        meta: Object.fromEntries(Array.from({ length: MAX_META_KEYS }, (_, index) => [`k${index}`, '\u0001'.repeat(MAX_META_STRING_CHARS)])),
      },
    });
    const selection = selectBoundedBatch([huge, entry('next')], { maxBytes: 4096 })!;
    expect(selection.entryIds).toEqual(['big']);
    expect(Buffer.byteLength(JSON.stringify(selection.events), 'utf8')).toBeLessThanOrEqual(4096);
  });
});

describe('persisted queue', () => {
  it('keeps the newest entries within count and exact byte caps', () => {
    const entries = Array.from({ length: 120 }, (_, index) => entry(`p${index}`, {}, '中'.repeat(300)));
    const serialized = serializePersistedDiagnosticQueue(entries)!;
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(MAX_PERSISTED_BYTES);
    const restored = restorePersistedDiagnosticQueue(serialized);
    expect(restored.length).toBeLessThanOrEqual(MAX_PERSISTED_QUEUE);
    expect(restored.at(-1)?.id).toBe('p119');
  });

  it('re-sanitizes restored entries deny-by-default', () => {
    const raw = JSON.stringify({
      v: 1,
      entries: [
        { id: 'ok', buildVersion: 'b', clientSessionId: 's', accountScope: 'a', event: { ts: 1, level: 'error', category: 'runtime-error', message: 'mail x.y@example.com at /Users/<user>/private-project/customer-file.ts' } },
        { id: 'bad', buildVersion: 'b', clientSessionId: 's', accountScope: 'a', event: { ts: 1, level: 'fatal', category: 'runtime-error', message: 'x' } },
        { id: 'console', buildVersion: 'b', clientSessionId: 's', accountScope: 'a', event: { ts: 1, level: 'info', category: 'console', message: 'x' } },
      ],
    });
    const restored = restorePersistedDiagnosticQueue(raw);
    expect(restored.map((item) => item.id)).toEqual(['ok']);
    expect(restored[0].event.message).not.toContain('x.y@example.com');
    expect(restored[0].event.message).not.toMatch(/private-project|customer-file/);
    expect(restorePersistedDiagnosticQueue('{not json')).toEqual([]);
  });
});

describe('parseRetryAfterMs', () => {
  it('accepts seconds or HTTP dates, capped at one hour', () => {
    const now = Date.parse('2026-12-09T00:00:00Z');
    expect(parseRetryAfterMs('120', now)).toBe(120_000);
    expect(parseRetryAfterMs(5, now)).toBe(5_000);
    expect(parseRetryAfterMs(new Date(now + 90_000).toUTCString(), now)).toBe(90_000);
    expect(parseRetryAfterMs('999999', now)).toBe(60 * 60 * 1000);
    expect(parseRetryAfterMs('9'.repeat(400), now)).toBe(60 * 60 * 1000);
    expect(parseRetryAfterMs(1e306, now)).toBe(60 * 60 * 1000);
    expect(parseRetryAfterMs('soon', now)).toBeNull();
    expect(parseRetryAfterMs('-3', now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
  });
});

describe('StructuredDiagnosticsReporter', () => {
  it.each(['key:', 'key (sha256):', 'key hash:'])('keeps next-line credentials out of persisted and encoded events (%s)', async (label) => {
    const { reporter, stored, sent } = createHarness();
    await reporter.start();
    const message = `failed /tmp/private-project/customer-file.ts; ${label}\nsynthetic-secret`;
    reporter.record({ level: 'error', category: 'runtime-error', code: 'RENDERER_ERROR', message, stack: message, meta: { reason: message } });
    await reporter.whenPersisted();
    const persisted = stored.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
    expect(persisted).not.toMatch(/synthetic-secret|private-project|customer-file/);
    expect(restorePersistedDiagnosticQueue(persisted)[0].event.code).toBe('RENDERER_ERROR');
    expect(await reporter.flush({ force: true })).toMatchObject({ kind: 'uploaded', count: 1 });
    const encoded = encodeDiagnosticBatchForSls(sent[0], {
      target: { region: 'cn', project: 'cindy-logs', logstore: 'client', endpointHost: 'cn-hangzhou.log.aliyuncs.com' },
      uploadCode: 'CN-ABCD-EFGH', region: 'cn', platform: 'desktop-win32', appVersion: '1', osVersion: '11',
    })!;
    expect(encoded.body).not.toMatch(/synthetic-secret|private-project|customer-file/);
    expect(sent[0].events[0]).toMatchObject({ category: 'runtime-error', code: 'RENDERER_ERROR' });
  });

  it('redacts private-key blocks before removing paths through persistence and upload encoding', async () => {
    const { reporter, stored, sent } = createHarness();
    await reporter.start();
    const message = 'failed reading /tmp/client.pem: -----BEGIN PRIVATE KEY-----\nsynthetic-private-key-body\n-----END PRIVATE KEY-----';
    reporter.record({ level: 'error', category: 'runtime-error', message, stack: message });
    await reporter.whenPersisted();
    expect(stored.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)).not.toContain('synthetic-private-key-body');
    expect(await reporter.flush({ force: true })).toMatchObject({ kind: 'uploaded', count: 1 });
    const encoded = encodeDiagnosticBatchForSls(sent[0], {
      target: { region: 'cn', project: 'cindy-logs', logstore: 'client', endpointHost: 'cn-hangzhou.log.aliyuncs.com' },
      uploadCode: 'CN-ABCD-EFGH', region: 'cn', platform: 'desktop-win32', appVersion: '1', osVersion: '11',
    })!;
    expect(encoded.body).not.toContain('synthetic-private-key-body');
    expect(encoded.body).not.toContain('client.pem');
    expect(sent[0].events[0].message).toContain('<redacted:path>');
  });

  it.each([
    ['runtime-error', "/Users/O'Connor/private-project/customer-file.ts"],
    ['react-error', "D:\\Users\\O'Connor\\private-project\\customer-file.ts"],
    ['runtime-error', '.\\private-project\\customer-file.ts'],
    ['react-error', '..\\private-project\\customer-file.ts'],
  ] as const)('removes local paths before persisting and encoding %s events (%s)', async (category, path) => {
    const { reporter, stored, sent } = createHarness();
    await reporter.start();
    reporter.record({
      level: 'error', category, code: 'RENDERER_ERROR',
      message: `ENOENT '${path}'`,
      stack: `Error: ENOENT\n    at load (${path}:12:3)`,
      meta: { reason: path },
    });
    await reporter.whenPersisted();
    const persisted = stored.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
    expect(persisted).not.toMatch(/private-project|customer-file/);
    expect(restorePersistedDiagnosticQueue(persisted)[0].event.code).toBe('RENDERER_ERROR');
    expect(await reporter.flush({ force: true })).toMatchObject({ kind: 'uploaded', count: 1 });
    const encoded = encodeDiagnosticBatchForSls(sent[0], {
      target: { region: 'cn', project: 'cindy-logs', logstore: 'client', endpointHost: 'cn-hangzhou.log.aliyuncs.com' },
      uploadCode: 'CN-ABCD-EFGH', region: 'cn', platform: 'desktop-win32', appVersion: '1', osVersion: '11',
    })!;
    expect(encoded.body).not.toMatch(/private-project|customer-file/);
    const uploaded = JSON.parse(JSON.parse(encoded.body).__logs__[0].msg);
    expect(uploaded).toMatchObject({ category, code: 'RENDERER_ERROR', message: "ENOENT '<redacted:path>'" });
  });

  it('records sanitized events with route and scope binding', async () => {
    const { reporter } = createHarness();
    await reporter.start();
    expect(reporter.record({ level: 'warn', category: 'transport-issue', message: 'Bearer abcdefghijklmnop1234 failed' })).toBe(true);
    const [queued] = reporter.peekQueue();
    expect(queued.event.route).toBe('/session/:id');
    expect(queued.event.message).not.toContain('abcdefghijklmnop1234');
    expect(queued.accountScope).toBe('acct-a');
    expect(queued.buildVersion).toBe('2.4.0 (100)');
    expect(queued.clientSessionId).toBe(reporter.getClientSessionId());
  });

  it('separates phases, channels and reasons while retaining sanitized detail', async () => {
    const { reporter } = createHarness();
    await reporter.start();
    for (const [phase, channel, reason] of [
      ['pending', 'subscribe', 'IPC_ERROR'], ['projection', 'subscribe', 'IPC_ERROR'],
      ['projection', 'invoke', 'IPC_ERROR'], ['projection', 'invoke', 'NOT_FOUND'],
    ]) reporter.record({ category: 'sync-error', level: 'warn', code: 'SYNC_FAILED', meta: { phase, channel, reason } });
    expect(reporter.peekQueue().map(({ event }) => event.meta?.reason)).toEqual([
      'IPC_ERROR', 'IPC_ERROR', 'IPC_ERROR', 'NOT_FOUND',
    ]);
  });

  it('merges same-signature events within 10s and keeps meta bounded', async () => {
    const { reporter, state } = createHarness();
    await reporter.start();
    const meta = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`k${index}Count`, index]));
    reporter.record({ level: 'warn', category: 'sync-error', code: 'SYNC_TIMEOUT', message: 'x', meta: { ...meta, service: 'sync' } });
    state.now += DEDUPE_WINDOW_MS;
    reporter.record({ level: 'warn', category: 'sync-error', code: 'SYNC_TIMEOUT', message: 'x', meta: { ...meta, service: 'sync' } });
    let queue = reporter.peekQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0].event.meta?.repeatCount).toBe(2);
    expect(queue[0].event.ts).toBe(state.now);
    expect(Object.keys(queue[0].event.meta!).length).toBeLessThanOrEqual(MAX_META_KEYS);
    state.now += DEDUPE_WINDOW_MS + 1;
    reporter.record({ level: 'warn', category: 'sync-error', code: 'SYNC_TIMEOUT', message: 'x', meta: { ...meta, service: 'sync' } });
    reporter.record({ level: 'warn', category: 'sync-error', code: 'SYNC_TIMEOUT', message: 'x', meta: { service: 'other' } });
    queue = reporter.peekQueue();
    expect(queue).toHaveLength(3);
  });

  it('never mutates an entry that is in flight', async () => {
    const { reporter, state, sent } = createHarness();
    await reporter.start();
    let release!: (value: StructuredDiagnosticSendResult) => void;
    state.responders.push(() => new Promise((resolve) => {
      release = resolve;
    }));
    reporter.record({ level: 'warn', category: 'sync-error', message: 'same' });
    const pending = reporter.flush({ force: true });
    await settle();
    expect(sent).toHaveLength(1);
    expect(reporter.getStatus().uploading).toBe(true);
    expect(await reporter.flush({ force: true })).toEqual({ kind: 'busy' });
    reporter.record({ level: 'warn', category: 'sync-error', message: 'same' });
    expect(sent[0].events[0].meta?.repeatCount).toBeUndefined();
    release({ ok: true });
    expect(await pending).toMatchObject({ kind: 'uploaded', count: 1 });
    const remaining = reporter.peekQueue();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].event.meta?.repeatCount).toBeUndefined();
  });

  it('flushes errors after the debounce and info on the periodic timer', async () => {
    const { reporter, sent, advance } = createHarness();
    await reporter.start();
    reporter.record({ level: 'info', category: 'transport-issue', message: 'slow' });
    await advance(ERROR_FLUSH_DEBOUNCE_MS);
    expect(sent).toHaveLength(0);
    reporter.record({ level: 'error', category: 'runtime-error', message: 'boom' });
    await advance(ERROR_FLUSH_DEBOUNCE_MS - 1);
    expect(sent).toHaveLength(0);
    await advance(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].reason).toBe('error');
    expect(sent[0].context).toEqual({ locale: 'zh-CN', platform: { os: 'ios', osMajor: 18 } });
    reporter.record({ level: 'info', category: 'transport-issue', message: 'later' });
    await advance(PERIODIC_FLUSH_MS);
    expect(sent.map((batch) => batch.reason)).toContain('periodic');
    expect(reporter.getStatus().pendingCount).toBe(0);
  });

  it('backs off 15s, 60s, 300s and stays at the last step', async () => {
    const { reporter, state, sent, advance } = createHarness();
    await reporter.start();
    state.responders.push(...Array.from({ length: 5 }, () => () => ({ ok: false as const, status: 500 })));
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'x' });
    expect(await reporter.flush({ force: true })).toMatchObject({ kind: 'failed', retryInMs: BACKOFF_STEPS_MS[0] });
    expect(await reporter.flush()).toEqual({ kind: 'backoff' });
    await advance(BACKOFF_STEPS_MS[0]);
    expect(sent).toHaveLength(2);
    await advance(BACKOFF_STEPS_MS[1]);
    expect(sent).toHaveLength(3);
    await advance(BACKOFF_STEPS_MS[2]);
    expect(sent).toHaveLength(4);
    await advance(BACKOFF_STEPS_MS[2]);
    expect(sent).toHaveLength(5);
    expect(reporter.getStatus().lastError).toBe('http-500');
    await advance(BACKOFF_STEPS_MS[2]);
    expect(sent).toHaveLength(6);
    expect(reporter.getStatus()).toMatchObject({ pendingCount: 0, lastError: null, lastBatchId: sent[5].batchId });
  });

  it('honors Retry-After even for forced manual flushes', async () => {
    const { reporter, state, sent, advance } = createHarness();
    await reporter.start();
    state.responders.push(() => ({ ok: false, status: 429, retryAfter: '600' }));
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'x' });
    expect(await reporter.flush({ force: true })).toMatchObject({ kind: 'failed', retryInMs: 600_000 });
    expect(await reporter.flush({ force: true })).toEqual({ kind: 'retry-after' });
    reporter.notifyOnline();
    await advance(599_999);
    expect(sent).toHaveLength(1);
    await advance(1);
    expect(sent).toHaveLength(2);
    expect(reporter.getStatus().pendingCount).toBe(0);
  });

  it('retries promptly when the network comes back', async () => {
    const { reporter, state, sent, advance } = createHarness();
    await reporter.start();
    state.responders.push(() => ({ ok: false, error: 'offline' }));
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'x' });
    await reporter.flush({ force: true });
    state.online = false;
    expect(await reporter.flush({ force: true })).toEqual({ kind: 'offline' });
    state.online = true;
    reporter.notifyOnline();
    await advance(0);
    expect(sent).toHaveLength(2);
    expect(sent[1].reason).toBe('online');
    expect(reporter.getStatus().pendingCount).toBe(0);
  });

  it('drops a single-event poison batch on 413 and halves multi-event batches', async () => {
    const { reporter, state, sent, advance } = createHarness();
    await reporter.start();
    for (let index = 0; index < 4; index += 1) {
      reporter.record({ level: 'info', category: 'transport-issue', message: `m${index}` });
    }
    state.responders.push(
      () => ({ ok: false, status: 413 }),
      () => ({ ok: false, status: 413 }),
      () => ({ ok: false, status: 413 }),
    );
    expect(await reporter.flush({ force: true })).toMatchObject({ kind: 'failed', status: 413 });
    await advance(0);
    await advance(0);
    expect(sent.map((batch) => batch.events.length)).toEqual([4, 2, 1, 1, 2]);
    expect(sent[2].events[0].message).toBe('m0');
    expect(reporter.peekQueue()).toHaveLength(0);
  });

  it('honors Retry-After when shrinking a 413 batch and draining after a poison event', async () => {
    const { reporter, state, sent, advance } = createHarness();
    await reporter.start();
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'oversized' });
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'remaining' });
    state.responders.push(
      () => ({ ok: false, status: 413, retryAfter: '2' }),
      () => ({ ok: false, status: 413, retryAfter: '3' }),
    );

    expect(await reporter.flush({ force: true })).toMatchObject({ kind: 'failed', status: 413, retryInMs: 2000 });
    expect(await reporter.flush({ force: true })).toEqual({ kind: 'retry-after' });
    await advance(1999);
    expect(sent).toHaveLength(1);
    await advance(1);
    expect(sent[1].events.map((event) => event.message)).toEqual(['oversized']);
    expect(reporter.getStatus().pendingCount).toBe(1);
    expect(await reporter.flush({ force: true })).toEqual({ kind: 'retry-after' });
    await advance(2999);
    expect(sent).toHaveLength(2);
    await advance(1);
    expect(sent[2].events.map((event) => event.message)).toEqual(['remaining']);
    expect(reporter.getStatus().pendingCount).toBe(0);
  });

  it('clears instantly when disabled or signed out, and ignores the in-flight receipt', async () => {
    const { reporter, state, stored } = createHarness();
    await reporter.start();
    let release!: (value: StructuredDiagnosticSendResult) => void;
    state.responders.push(() => new Promise((resolve) => {
      release = resolve;
    }));
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'a' });
    await reporter.whenPersisted();
    expect(stored.has(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toBe(true);
    const pending = reporter.flush({ force: true });
    await settle();
    reporter.clearOnSignOut();
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'b' });
    release({ ok: true });
    expect(await pending).toEqual({ kind: 'cancelled' });
    expect(reporter.peekQueue().map((item) => item.event.message)).toEqual(['b']);
    reporter.setEnabled(false);
    await reporter.whenPersisted();
    expect(reporter.getStatus()).toMatchObject({ enabled: false, pendingCount: 0 });
    expect(stored.has(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toBe(false);
    expect(reporter.record({ level: 'error', category: 'runtime-error', message: 'c' })).toBe(false);
    expect(await reporter.flush({ force: true })).toEqual({ kind: 'disabled' });
  });

  it('keeps the queue when consent is unknown and clears it when denied', async () => {
    const { reporter, state, sent, stored } = createHarness();
    await reporter.start();
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'a' });
    state.permission = 'unknown';
    expect(await reporter.flush({ force: true })).toEqual({ kind: 'unknown' });
    expect(reporter.getStatus().pendingCount).toBe(1);
    expect(sent).toHaveLength(0);
    const throwing = createHarness({ canUpload: () => Promise.reject(new Error('disk')) });
    await throwing.reporter.start();
    throwing.reporter.record({ level: 'warn', category: 'runtime-error', message: 'a' });
    expect(await throwing.reporter.flush({ force: true })).toEqual({ kind: 'unknown' });
    expect(throwing.reporter.getStatus().pendingCount).toBe(1);
    state.permission = 'denied';
    expect(await reporter.flush({ force: true })).toEqual({ kind: 'denied' });
    await reporter.whenPersisted();
    expect(reporter.getStatus().pendingCount).toBe(0);
    expect(stored.has(DIAGNOSTIC_QUEUE_STORAGE_KEY)).toBe(false);
  });

  it('drops entries from a previous account when the scope changes', async () => {
    const { reporter, state, sent } = createHarness();
    await reporter.start();
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'from a' });
    state.scope = 'acct-b';
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'from b' });
    expect(reporter.peekQueue().map((item) => item.event.message)).toEqual(['from b']);
    state.scope = null;
    reporter.notifyAuthScopeChanged();
    expect(reporter.getStatus().pendingCount).toBe(0);
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'anon' });
    await reporter.flush({ force: true });
    expect(sent[0].accountScope).toBe('anonymous');
  });

  it('uploads persisted entries from an older build in their own batch', async () => {
    const first = createHarness();
    first.state.build = '2.3.0 (90)';
    await first.reporter.start();
    first.reporter.record({ level: 'warn', category: 'runtime-error', message: 'old build' });
    await first.reporter.whenPersisted();
    const second = createHarness({
      storage: {
        getItem: (key) => first.stored.get(key) ?? null,
        setItem: (key, value) => {
          first.stored.set(key, value);
        },
        removeItem: (key) => {
          first.stored.delete(key);
        },
      },
      randomId: (() => {
        let counter = 1000;
        return () => `next-${(counter += 1)}`;
      })(),
    });
    second.reporter.record({ level: 'warn', category: 'runtime-error', message: 'new build' });
    await second.reporter.start();
    expect(second.reporter.peekQueue().map((item) => item.event.message)).toEqual(['old build', 'new build']);
    await second.reporter.flush({ force: true });
    await second.advance(0);
    expect(second.sent.map((batch) => [batch.buildVersion, batch.events.map((event) => event.message)])).toEqual([
      ['2.3.0 (90)', ['old build']],
      ['2.4.0 (100)', ['new build']],
    ]);
    expect(second.sent[0].clientSessionId).not.toBe(second.sent[1].clientSessionId);
  });

  it('caps the memory queue and persisted storage', async () => {
    const { reporter, stored } = createHarness();
    await reporter.start();
    for (let index = 0; index < MAX_MEMORY_QUEUE + 30; index += 1) {
      reporter.record({ level: 'info', category: 'transport-issue', message: `m${index}-${'中'.repeat(200)}` });
    }
    expect(reporter.getStatus().pendingCount).toBe(MAX_MEMORY_QUEUE);
    expect(reporter.peekQueue()[0].event.message.startsWith('m30-')).toBe(true);
    await reporter.whenPersisted();
    const raw = stored.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)!;
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(MAX_PERSISTED_BYTES);
    expect(restorePersistedDiagnosticQueue(raw).length).toBeLessThanOrEqual(MAX_PERSISTED_QUEUE);
  });

  it('publishes status and manual snapshots', async () => {
    const { reporter, sent } = createHarness();
    await reporter.start();
    const statuses: number[] = [];
    const unsubscribe = reporter.subscribeStatus((status) => statuses.push(status.pendingCount));
    expect(reporter.recordManualSnapshot({ syncErrors: 3, mediaErrors: 1, email: 'a@b.co' })).toBe(true);
    expect(await reporter.flush({ force: true })).toMatchObject({ kind: 'uploaded', count: 1 });
    unsubscribe();
    expect(sent[0].events[0]).toMatchObject({ category: 'manual-snapshot', meta: { syncErrors: 3, mediaErrors: 1 } });
    expect(sent[0].events[0].meta).not.toHaveProperty('email');
    expect(statuses).toContain(1);
    expect(reporter.getStatus()).toMatchObject({ pendingCount: 0, uploading: false, lastBatchId: sent[0].batchId });
  });
});

describe('StructuredDiagnosticsReporter storage and lifecycle', () => {
  function seededStorage(raw: string | null, options: { failReads?: number } = {}) {
    const stored = new Map<string, string>();
    if (raw !== null) stored.set(DIAGNOSTIC_QUEUE_STORAGE_KEY, raw);
    let failures = options.failReads ?? 0;
    const reads: Array<(value: string | null) => void> = [];
    return {
      stored,
      reads,
      sync: {
        getItem: (key: string) => {
          if (failures > 0) {
            failures -= 1;
            throw new Error('disk busy');
          }
          return stored.get(key) ?? null;
        },
        setItem: (key: string, value: string) => {
          stored.set(key, value);
        },
        removeItem: (key: string) => {
          stored.delete(key);
        },
      },
      deferred: {
        getItem: (key: string) => new Promise<string | null>((resolve) => {
          reads.push(() => resolve(stored.get(key) ?? null));
        }),
        setItem: async (key: string, value: string) => {
          stored.set(key, value);
        },
        removeItem: async (key: string) => {
          stored.delete(key);
        },
      },
    };
  }

  function persistedFor(scope: string, message: string, clientSessionId = 'old-session'): string {
    return serializePersistedDiagnosticQueue([
      entry('saved', { accountScope: scope, clientSessionId, buildVersion: '2.4.0 (100)' }, message),
    ])!;
  }

  function storedMessages(stored: Map<string, string>): string[] {
    return restorePersistedDiagnosticQueue(stored.get(DIAGNOSTIC_QUEUE_STORAGE_KEY)).map((item) => item.event.message);
  }

  it('never overwrites the saved queue when the first read fails', async () => {
    const storage = seededStorage(persistedFor('acct-a', 'crash-before-restart'), { failReads: 1 });
    const { reporter } = createHarness({ storage: storage.sync });
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'new' });
    await reporter.whenPersisted();
    expect(storedMessages(storage.stored)).toEqual(['crash-before-restart']);
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'newer' });
    await settle();
    await reporter.whenPersisted();
    expect(storedMessages(storage.stored)).toEqual(['crash-before-restart', 'new', 'newer']);
  });

  it('keeps restored entries while sign-in is still loading', async () => {
    const storage = seededStorage(persistedFor('acct-a', 'from last run'));
    const { reporter, state, sent, advance } = createHarness({ storage: storage.sync, getAuthScope: () => authScope });
    let authScope: string | null | undefined = undefined;
    await reporter.start();
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'early' });
    expect(reporter.peekQueue().map((item) => [item.event.message, item.accountScope])).toEqual([
      ['from last run', 'acct-a'],
      ['early', 'pending'],
    ]);
    expect(await reporter.flush({ force: true })).toEqual({ kind: 'auth-pending' });
    expect(sent).toHaveLength(0);
    await reporter.whenPersisted();
    expect(storedMessages(storage.stored)).toEqual(['from last run', 'early']);
    authScope = 'acct-a';
    state.now += 1;
    expect(await reporter.flush({ force: true })).toMatchObject({ kind: 'uploaded', count: 1 });
    await advance(0);
    expect(sent.map((batch) => [batch.accountScope, batch.events.map((event) => event.message)])).toEqual([
      ['acct-a', ['from last run']],
      ['acct-a', ['early']],
    ]);
  });

  it('drops pending entries left by an earlier session once the account resolves', async () => {
    const storage = seededStorage(persistedFor('pending', 'unowned'));
    const { reporter } = createHarness({ storage: storage.sync });
    await reporter.start();
    expect(reporter.getStatus().pendingCount).toBe(0);
  });

  it('restores a startup event after offline auth resolution and restart', async () => {
    const auth = { scope: undefined as string | undefined };
    const { reporter, stored, deps } = createHarness({ getAuthScope: () => auth.scope, getOnline: () => false });
    await reporter.start();
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'startup event' });
    await reporter.whenPersisted();
    expect(restorePersistedDiagnosticQueue(stored.get(DIAGNOSTIC_QUEUE_STORAGE_KEY))[0].accountScope).toBe('pending');

    auth.scope = 'acct-a';
    reporter.notifyAuthScopeChanged();
    await reporter.whenPersisted();
    reporter.dispose();

    const restarted = createHarness({ storage: deps.storage, randomId: () => 'new-session' });
    await restarted.reporter.start();
    expect(restarted.reporter.peekQueue()).toMatchObject([{ accountScope: 'acct-a', event: { message: 'startup event' } }]);
  });

  it('rewrites an entry recorded right after a sign-out', async () => {
    const { reporter, stored } = createHarness();
    await reporter.start();
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'a' });
    reporter.clearOnSignOut();
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'b' });
    await reporter.whenPersisted();
    expect(storedMessages(stored)).toEqual(['b']);
  });

  it('persists entries recorded after a clear that interrupted the first read', async () => {
    const storage = seededStorage(persistedFor('acct-a', 'old account data'));
    const { reporter } = createHarness({ storage: storage.deferred });
    const starting = reporter.start();
    await settle();
    reporter.clearOnSignOut();
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'y' });
    storage.reads.shift()!(null);
    await starting;
    await settle();
    await reporter.whenPersisted();
    expect(reporter.peekQueue().map((item) => item.event.message)).toEqual(['y']);
    expect(storedMessages(storage.stored)).toEqual(['y']);
  });

  it('does not upload from timers after disable, sign-out or dispose', async () => {
    const { reporter, state, sent, advance } = createHarness();
    await reporter.start();
    state.responders.push(() => ({ ok: false, status: 500 }));
    reporter.record({ level: 'error', category: 'runtime-error', message: 'a' });
    await advance(ERROR_FLUSH_DEBOUNCE_MS);
    expect(sent).toHaveLength(1);
    reporter.clearOnSignOut();
    await advance(BACKOFF_STEPS_MS[0]);
    expect(sent).toHaveLength(1);
    reporter.record({ level: 'error', category: 'runtime-error', message: 'b' });
    reporter.setEnabled(false);
    await advance(PERIODIC_FLUSH_MS);
    expect(sent).toHaveLength(1);
    reporter.setEnabled(true);
    reporter.record({ level: 'error', category: 'runtime-error', message: 'c' });
    reporter.dispose();
    expect(reporter.record({ level: 'error', category: 'runtime-error', message: 'd' })).toBe(false);
    await advance(PERIODIC_FLUSH_MS * 2);
    expect(sent).toHaveLength(1);
    expect(await reporter.flush({ force: true })).toEqual({ kind: 'disabled' });
  });

  it('releases the upload lock when a send or permission check hangs', async () => {
    const { reporter, state, sent, advance } = createHarness();
    await reporter.start();
    state.responders.push(() => new Promise<StructuredDiagnosticSendResult>(() => undefined));
    reporter.record({ level: 'warn', category: 'runtime-error', message: 'a' });
    const pending = reporter.flush({ force: true });
    await settle();
    expect(reporter.getStatus().uploading).toBe(true);
    await advance(30_000);
    expect(await pending).toMatchObject({ kind: 'failed', retryInMs: BACKOFF_STEPS_MS[0] });
    expect(reporter.getStatus()).toMatchObject({ uploading: false, pendingCount: 1, lastError: 'network' });
    const hanging = createHarness({ canUpload: () => new Promise<DiagnosticUploadPermission>(() => undefined) });
    await hanging.reporter.start();
    hanging.reporter.record({ level: 'warn', category: 'runtime-error', message: 'a' });
    const waiting = hanging.reporter.flush({ force: true });
    await settle();
    await hanging.advance(5_000);
    expect(await waiting).toEqual({ kind: 'unknown' });
    expect(hanging.reporter.getStatus()).toMatchObject({ uploading: false, pendingCount: 1 });
    expect(sent).toHaveLength(1);
  });
});

describe('SLS encoding', () => {
  const rawTarget = JSON.stringify({ region: 'cn', project: 'cindy-logs', logstore: 'client', endpointHost: 'cn-hangzhou.log.aliyuncs.com' });

  it('cross-checks the baked target region', () => {
    expect(parseSlsUploadTarget(rawTarget, 'cn')).toEqual({ region: 'cn', project: 'cindy-logs', logstore: 'client', endpointHost: 'cn-hangzhou.log.aliyuncs.com' });
    expect(parseSlsUploadTarget(rawTarget, 'global')).toBeNull();
    expect(parseSlsUploadTarget(rawTarget, 'mars')).toBeNull();
    expect(parseSlsUploadTarget(JSON.stringify({ region: 'cn', project: 'p', logstore: 'l', endpointHost: 'evil.example.com' }), 'cn')).toBeNull();
    expect(parseSlsUploadTarget(JSON.stringify({ region: 'cn', project: 'P_bad', logstore: 'l', endpointHost: 'a.log.aliyuncs.com' }), 'cn')).toBeNull();
    expect(parseSlsUploadTarget('not json', 'cn')).toBeNull();
  });

  it('encodes a batch under the dedicated topic with exact bytes', () => {
    const target = parseSlsUploadTarget(rawTarget, 'cn')!;
    const uploadCode = generateDiagnosticUploadCode((size) => Uint8Array.from({ length: size }, (_, index) => index * 7), 'cn')!;
    expect(uploadCode).toMatch(/^CN-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const batch: StructuredDiagnosticBatch = {
      batchId: 'batch-1',
      reason: 'error',
      buildVersion: '2.4.0 (100)',
      clientSessionId: 'session-1',
      accountScope: 'acct',
      entryIds: ['a'],
      events: [{ ts: 1_700_000_000_000, level: 'error', category: 'sync-error', code: 'SYNC_TIMEOUT', message: '同步超时', meta: { repeatCount: 3 } }],
      byteLength: 0,
      context: { locale: 'zh-CN', platform: { os: 'ios' } },
    };
    const encoded = encodeDiagnosticBatchForSls(batch, {
      target,
      uploadCode,
      region: 'cn',
      platform: 'ios',
      appVersion: '2.4.0',
      osVersion: '18.1',
      userId: 'u_123',
      deviceId: 'not valid id!',
    })!;
    expect(encoded.url).toBe('https://cindy-logs.cn-hangzhou.log.aliyuncs.com/logstores/client/track');
    expect(encoded.byteLength).toBe(Buffer.byteLength(encoded.body, 'utf8'));
    expect(encoded.headers['x-log-bodyrawsize']).toBe(String(encoded.byteLength));
    const body = JSON.parse(encoded.body);
    expect(body.__topic__).toBe(DIAGNOSTIC_EVENTS_SLS_TOPIC);
    expect(body.__source__).toBe('ios');
    expect(body.__tags__).toMatchObject({
      uploadCode,
      region: 'cn',
      platform: 'ios',
      appVersion: '2.4.0',
      osVersion: '18.1',
      buildVersion: '2.4.0 (100)',
      clientSessionId: 'session-1',
      reason: 'error',
      userId: 'u_123',
    });
    expect(body.__tags__).not.toHaveProperty('deviceId');
    expect(body.__logs__[0]).toMatchObject({ level: 'error', category: 'sync-error', code: 'SYNC_TIMEOUT', repeatCount: '3' });
    expect(JSON.parse(body.__logs__[0].msg).message).toBe('同步超时');
    for (const value of Object.values(body.__logs__[0])) expect(typeof value).toBe('string');
  });

  it('refuses mismatched regions, malformed upload codes and empty batches', () => {
    const target = parseSlsUploadTarget(rawTarget, 'cn')!;
    const batch: StructuredDiagnosticBatch = {
      batchId: 'b',
      reason: 'manual',
      buildVersion: 'x',
      clientSessionId: 's',
      accountScope: 'a',
      entryIds: ['a'],
      events: [{ ts: 1, level: 'info', category: 'manual-snapshot', message: '' }],
      byteLength: 0,
      context: { locale: null, platform: null },
    };
    const meta = { target, uploadCode: 'CN-ABCD-EFGH', region: 'cn', platform: 'android', appVersion: '1', osVersion: '14' };
    expect(encodeDiagnosticBatchForSls(batch, meta)).not.toBeNull();
    expect(encodeDiagnosticBatchForSls(batch, { ...meta, region: 'global', uploadCode: 'GLOBAL-ABCD-EFGH' })).toBeNull();
    expect(encodeDiagnosticBatchForSls(batch, { ...meta, uploadCode: 'GLOBAL-ABCD-EFGH' })).toBeNull();
    expect(encodeDiagnosticBatchForSls(batch, { ...meta, platform: 'iOS Dash' })).toBeNull();
    expect(encodeDiagnosticBatchForSls({ ...batch, events: [] }, meta)).toBeNull();
  });
});
