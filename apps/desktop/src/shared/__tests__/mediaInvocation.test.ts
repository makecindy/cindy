import { describe, expect, it } from 'vitest';
import { parseMediaInvocationGuide, parsePreparedMediaInvocationGuide } from '../mediaInvocation.js';

const operation = {
  capability: 'video.generate',
  request: {
    method: 'POST', path: '/videos/generations', bodyModelPath: ['model'],
    timeoutMs: 1_000, maxRequestBytes: 1_024, maxResponseBytes: 1_024,
  },
  response: {
    mode: 'sync', media: [{ path: ['url'], encoding: 'url', kind: 'video', allowedUrlHosts: ['example.com'] }],
  },
  instructions: '按协议提交请求', exampleBody: { prompt: 'hello' },
  inputSchema: { type: 'object' }, officialDocs: 'https://example.com/videos',
};
const protocol = { schemaVersion: 1, guideId: 'opaque-server-id', revision: 'server-revision' };

describe('usageTokensPath', () => {
  const guide = (response: Record<string, unknown>) => ({ ...protocol, operations: [{ ...operation, response }] });
  const sync = { ...operation.response, usageTokensPath: ['tokenhub_usage', 'total_tokens'] };
  const asyncResponse = {
    mode: 'async', taskIdPath: ['id'],
    poll: { method: 'GET', path: '/tasks/{taskId}', statusPath: ['status'], successValues: ['succeeded'], failureValues: ['failed'],
      recommendedIntervalMs: 1_000, timeoutMs: 1_000, maxResponseBytes: 1_024,
      media: [{ path: ['url'], encoding: 'url', kind: 'video', allowedUrlHosts: ['example.com'] }],
      usageTokensPath: ['task', 'usage', 'total_tokens'] },
  };

  it('keeps an exact path on sync responses and on poll results, in both modes', () => {
    for (const strict of [true, false]) {
      expect(parseMediaInvocationGuide(guide(sync), { strict })).toMatchObject({ ok: true,
        value: { operations: [{ response: { usageTokensPath: ['tokenhub_usage', 'total_tokens'] } }] } });
      expect(parseMediaInvocationGuide(guide(asyncResponse), { strict })).toMatchObject({ ok: true,
        value: { operations: [{ response: { poll: { usageTokensPath: ['task', 'usage', 'total_tokens'] } } }] } });
    }
  });

  it('rejects a wildcard or malformed path strictly and drops it leniently, keeping the Guide usable', () => {
    for (const usageTokensPath of [['data', '*', 'tokens'], 'usage.total_tokens', []]) {
      expect(parseMediaInvocationGuide(guide({ ...sync, usageTokensPath }), { strict: true })).toMatchObject({ ok: false,
        error: expect.stringContaining('usageTokensPath') });
      const lenient = parseMediaInvocationGuide(guide({ ...sync, usageTokensPath }));
      expect(lenient).toMatchObject({ ok: true });
      expect(lenient.ok && lenient.value.operations[0]!.response).not.toHaveProperty('usageTokensPath');
    }
    expect(parseMediaInvocationGuide(guide({ ...asyncResponse, usageTokensPath: ['x'] }), { strict: true }))
      .toMatchObject({ ok: false, error: expect.stringContaining('usageTokensPath is not allowed') });
  });
});

describe('媒体协议说明与本地执行绑定', () => {
  it('roundtrips a shared image generation binding through the persisted decoder', () => {
    const providerId = 'share:6ddff7c1-bda2-4bb7-a350-c090c5f63747';
    const snapshot = {
      ...protocol, ...operation, modelId: 'openai/gpt-image-2',
      capability: 'image.generate', officialDocs: 'https://example.com/images',
      request: { ...operation.request, path: '/images/generations' },
      response: { mode: 'sync', media: [{ path: ['data', '0', 'b64_json'], encoding: 'base64', kind: 'image' }] },
      binding: { providerId, executor: 'provider-image' },
    };
    expect(parsePreparedMediaInvocationGuide(JSON.parse(JSON.stringify(snapshot)))).toEqual({ ok: true, value: snapshot });

    for (const invalidProviderId of ['share:', 'share:bad/id', 'share:bad:id', `share:${'a'.repeat(123)}`]) {
      expect(parsePreparedMediaInvocationGuide({ ...snapshot, binding: { ...snapshot.binding, providerId: invalidProviderId } }))
        .toMatchObject({ ok: false });
    }
    expect(parsePreparedMediaInvocationGuide({ ...snapshot, binding: { providerId, executor: 'gateway' } }))
      .toMatchObject({ ok: false });
    expect(parsePreparedMediaInvocationGuide({ ...snapshot, capability: 'image.edit' }))
      .toMatchObject({ ok: false });
  });

  it('roundtrips a custom HTTP binding independently of the Guide revision', () => {
    const snapshot = { ...protocol, ...operation, modelId: 'private/model',
      binding: { providerId: 'relay', executor: 'provider-http', connectionRevision: 'connection-1', sourceAgent: 'pi', guideSource: 'custom' } };
    expect(parsePreparedMediaInvocationGuide(JSON.parse(JSON.stringify(snapshot)))).toEqual({ ok: true, value: snapshot });
    for (const binding of [
      { ...snapshot.binding, sourceAgent: undefined }, { ...snapshot.binding, guideSource: undefined },
      { ...snapshot.binding, connectionRevision: undefined }, { ...snapshot.binding, host: 'https://other.example' },
    ]) expect(parsePreparedMediaInvocationGuide({ ...snapshot, binding })).toMatchObject({ ok: false });
  });
  it('roundtrips an optional selected runtime in the official video binding', () => {
    const snapshot = { ...protocol, ...operation, modelId: 'private-video',
      binding: { providerId: 'relay', executor: 'provider-video', connectionRevision: 'video-1', videoProtocol: 'openai-videos' } };
    for (const sourceAgent of [undefined, 'pi', 'codex']) {
      const value = JSON.parse(JSON.stringify({ ...snapshot, binding: { ...snapshot.binding, sourceAgent } }));
      expect(parsePreparedMediaInvocationGuide(value)).toEqual({ ok: true, value });
    }
    expect(parsePreparedMediaInvocationGuide({ ...snapshot, binding: { ...snapshot.binding, sourceAgent: 'unknown' } }))
      .toMatchObject({ ok: false });
  });

  it.each(['/render', '/v1beta/models/{model}:generateContent'])(
    'accepts a user Guide without body model injection or official docs: %s', (requestPath) => {
      const { officialDocs: _docs, ...definition } = operation;
      const { bodyModelPath: _modelPath, ...request } = operation.request;
      const customOperation = { ...definition, request: { ...request, path: requestPath } };
      const guide = { ...protocol, operations: [customOperation] };
      expect(parseMediaInvocationGuide(guide)).toEqual({ ok: true, value: guide });
      const snapshot = { ...protocol, ...customOperation, modelId: 'private-model',
        binding: { providerId: 'xd', executor: 'gateway' } };
      expect(parsePreparedMediaInvocationGuide(JSON.parse(JSON.stringify(snapshot))))
        .toEqual({ ok: true, value: snapshot });
      expect(parseMediaInvocationGuide({ ...guide, operations: [{ ...customOperation,
        request: { ...customOperation.request, bodyModelPath: [] },
      }] })).toMatchObject({ ok: false });
      expect(parseMediaInvocationGuide({ ...guide, operations: [{ ...customOperation,
        request: { ...customOperation.request, path: '/models/{secret}' },
      }] })).toMatchObject({ ok: false });
      for (const header of ['Authorization', 'api-key', 'X-Api-Key', 'x-goog-api-key'])
        expect(parseMediaInvocationGuide({ ...guide, operations: [{ ...customOperation,
          request: { ...customOperation.request, headers: { [header]: 'must-stay-in-host-storage' } },
        }] })).toMatchObject({ ok: false });
    },
  );

  it('roundtrips an optional task content path and rejects absolute or unbound paths', () => {
    const asyncOperation = { ...operation, response: { mode: 'async', taskIdPath: ['id'], poll: {
      method: 'GET', path: '/videos/{taskId}', contentPath: '/videos/{taskId}/content', statusPath: ['status'],
      successValues: ['completed'], failureValues: ['failed'], recommendedIntervalMs: 5_000,
      timeoutMs: 30_000, maxResponseBytes: 1_024, media: operation.response.media,
    } } };
    const snapshot = { ...protocol, ...asyncOperation, modelId: 'private-video',
      binding: { providerId: 'relay', executor: 'provider-video', connectionRevision: '1:connection' } };
    expect(parseMediaInvocationGuide({ ...protocol, operations: [asyncOperation] })).toMatchObject({ ok: true });
    expect(parsePreparedMediaInvocationGuide(JSON.parse(JSON.stringify(snapshot)))).toEqual({ ok: true, value: snapshot });
    for (const contentPath of ['https://other.example/{taskId}', '/videos/content']) {
      expect(parseMediaInvocationGuide({ ...protocol, operations: [{ ...asyncOperation,
        response: { ...asyncOperation.response, poll: { ...asyncOperation.response.poll, contentPath } },
      }] })).toMatchObject({ ok: false });
    }
  });

  it('接受无连接的 Server Guide，并丢弃旧响应附带的连接信息', () => {
    expect(parseMediaInvocationGuide({ ...protocol, operations: [operation] })).toMatchObject({ ok: true });
    const parsed = parseMediaInvocationGuide({
      ...protocol, connection: { providerId: 'xd' }, operations: [operation],
    });
    expect(parsed.ok && parsed.value).not.toHaveProperty('connection');
  });

  it('单独保存协议版本和本地视频连接摘要', () => {
    const snapshot = {
      ...protocol, modelId: 'private-video', ...operation,
      binding: { providerId: 'relay', executor: 'provider-video', connectionRevision: '1:connection' },
    };
    expect(parsePreparedMediaInvocationGuide(JSON.parse(JSON.stringify(snapshot))))
      .toEqual({ ok: true, value: snapshot });
    expect(parsePreparedMediaInvocationGuide({ ...snapshot, binding: { providerId: 'relay', executor: 'provider-video' } }))
      .toMatchObject({ ok: false });
    expect(parsePreparedMediaInvocationGuide({ ...snapshot, binding: { ...snapshot.binding, videoProtocol: 'openai-videos' } }))
      .toMatchObject({ ok: true });
    expect(parsePreparedMediaInvocationGuide({ ...snapshot, binding: { ...snapshot.binding, videoProtocol: 'unknown' } }))
      .toMatchObject({ ok: false });
  });

  it('允许协议没有固定成片域名，仍拒绝把 IP 当成自动信任的来源', () => {
    const guide = (allowedUrlHosts: string[]) => ({ ...protocol, operations: [{ ...operation,
      response: { ...operation.response, media: [{ ...operation.response.media[0], allowedUrlHosts }] },
    }] });
    expect(parseMediaInvocationGuide(guide([]))).toMatchObject({ ok: true });
    expect(parseMediaInvocationGuide(guide(['127.0.0.1']))).toMatchObject({ ok: false });
  });

  it('仅解码旧视频任务时把旧 revision 还原为连接摘要', () => {
    const parsed = parsePreparedMediaInvocationGuide({
      ...protocol, guideId: 'cindy-provider-xai-video-v1', revision: '1:old-connection',
      modelId: 'private-video', connection: { providerId: 'relay' }, ...operation,
    });
    expect(parsed).toMatchObject({ ok: true, value: {
      binding: { providerId: 'relay', executor: 'provider-video', connectionRevision: '1:old-connection' },
    } });
    expect(parsed.ok && parsed.value).not.toHaveProperty('connection');
  });
});
