import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getSharedMcpJsonSchemaValidator } from 'cindy-tools/json-schema-validator';
import {
  MEDIA_GUIDE_FEATURES,
  parseMediaInvocationGuide,
  parsePreparedMediaInvocationGuide,
  parseResolvedMediaInvocationGuide,
} from '../mediaInvocation.js';

const TOKENHUB_GUIDE_IDS = [
  'tokenhub-si-image-v1',
  'tokenhub-minimax-image-v1',
  'tokenhub-minimax-video-v2-v1',
  'tokenhub-vega-videos-v1',
  'tokenhub-minimax-tts-v1',
  'tokenhub-vega-videos-rtc-v1',
  'tokenhub-vega-videos-1-0-lite-v1',
  'tokenhub-vega-videos-1-5-lite-v1',
  'tokenhub-vega-videos-1-0-pro-v1',
  'tokenhub-vega-videos-1-5-pro-v1',
  'tokenhub-gn-image-v1',
  'tokenhub-og-image-v1',
] as const;

type Json = Record<string, any>;

function tokenhubGuide(id: (typeof TOKENHUB_GUIDE_IDS)[number]): Json {
  return JSON.parse(fs.readFileSync(new URL(`../../test/fixtures/tokenhub/guides/${id}.json`, import.meta.url), 'utf8'));
}

function serverGuides(): Json[] {
  const fixture = JSON.parse(fs.readFileSync(new URL('../../test/fixtures/media-guides/server-guides.json', import.meta.url), 'utf8'));
  return (fixture.guides as Json[]).map(({ protocol: _protocol, ...guide }) => guide);
}

const ttsGuide = () => tokenhubGuide('tokenhub-minimax-tts-v1');
const videoGuide = () => tokenhubGuide('tokenhub-minimax-video-v2-v1');

function withOperation(guide: Json, patch: (operation: Json) => Json): Json {
  return { ...guide, operations: guide.operations.map((operation: Json) => patch(structuredClone(operation))) };
}

describe('媒体 Guide 契约：两仓对齐', () => {
  it.each(TOKENHUB_GUIDE_IDS)('客户端解析器完整理解契约 Guide %s，规范化后无字段丢失', (id) => {
    const guide = tokenhubGuide(id);
    const tolerant = parseMediaInvocationGuide(guide);
    expect(tolerant).toEqual({ ok: true, value: guide });
    expect(parseMediaInvocationGuide(guide, { strict: true })).toEqual({ ok: true, value: guide });
    for (const operation of guide.operations) {
      expect(operation.strictInput).toBe(true);
      const validate = getSharedMcpJsonSchemaValidator().getValidator(operation.inputSchema);
      expect(validate(operation.exampleBody)).toMatchObject({ valid: true });
      expect(validate({ ...operation.exampleBody, model: 'agent-supplied' })).toMatchObject({ valid: false });
      expect(Object.keys(operation.inputSchema.properties)).not.toContain('model');
    }
  });

  it('客户端解析器接受服务端现有全部 Guide（含 filters 与 audio.generate），且不丢字段', () => {
    const guides = serverGuides();
    expect(guides.length).toBeGreaterThanOrEqual(20);
    const capabilities = new Set<string>();
    for (const guide of guides) {
      const parsed = parseMediaInvocationGuide(guide);
      expect(parsed, guide.guideId).toEqual({ ok: true, value: guide });
      for (const operation of guide.operations) capabilities.add(operation.capability);
    }
    expect(capabilities).toContain('audio.generate');
    expect(guides.some((guide) => guide.operations.some((operation: Json) =>
      operation.response.media?.some((extractor: Json) => extractor.filters)))).toBe(true);
  });

  it('同一份 Guide 经 BYOK 与个人入口返回时解析结果相同', () => {
    const guide = tokenhubGuide('tokenhub-si-image-v1');
    const byok = parseResolvedMediaInvocationGuide({ modelId: 'byok-acme-tokenhub/seedream', guide });
    const personal = parseResolvedMediaInvocationGuide({ modelId: 'seedream-image-v5.5', guide });
    expect(byok.ok && personal.ok && byok.value.guide).toEqual(personal.ok && personal.value.guide);
  });
});

describe('媒体 Guide 容错：规范化、operation 级 requires 与未知枚举', () => {
  it('丢弃各层未知字段，只保留认识的字段', () => {
    const guide = videoGuide();
    const noisy = {
      ...guide, servedBy: 'mas-7',
      operations: guide.operations.map((operation: Json) => ({
        ...operation, uiHint: 'video', request: { ...operation.request, retryPolicy: 'none' },
        response: { ...operation.response, settlement: 'final', poll: {
          ...operation.response.poll, jitterMs: 500,
          errorPath: { ...operation.response.poll.errorPath, note: 'tokenhub' },
          media: operation.response.poll.media.map((extractor: Json) => ({ ...extractor, ttlSeconds: 43_200 })),
        } },
      })),
    };
    expect(parseMediaInvocationGuide(noisy)).toEqual({ ok: true, value: guide });
    expect(parseMediaInvocationGuide(noisy, { strict: true })).toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
  });

  it('requires 含未知特性时只跳过该 operation，并记录被跳过的能力', () => {
    const full = tokenhubGuide('tokenhub-si-image-v1');
    const base = { ...full, operations: [full.operations[0]] };
    const future = { ...base.operations[0], capability: 'image.edit', requires: ['strictInput', 'referenceUpload'] };
    const parsed = parseMediaInvocationGuide({ ...base, operations: [base.operations[0], future] });
    expect(parsed).toEqual({ ok: true, value: { ...base, unsupportedCapabilities: ['image.edit'] } });
    expect(parseMediaInvocationGuide({ ...base, operations: [base.operations[0], future] }, { strict: true }))
      .toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
  });

  it('同一能力的新版 operation 被跳过时，旧版 operation 作为后备生效', () => {
    const full = tokenhubGuide('tokenhub-si-image-v1');
    const base = { ...full, operations: [full.operations[0]] };
    const future = { ...base.operations[0], requires: ['strictInput', 'referenceUpload'] };
    expect(parseMediaInvocationGuide({ ...base, operations: [future, base.operations[0]] }))
      .toEqual({ ok: true, value: base });
    expect(parseMediaInvocationGuide({ ...base, operations: [base.operations[0], base.operations[0]] }))
      .toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
  });

  it.each([
    ['capability', (operation: Json) => ({ ...operation, capability: 'video.extend' })],
    ['request.method', (operation: Json) => ({ ...operation, request: { ...operation.request, method: 'PUT' } })],
    ['request.bodyEncoding', (operation: Json) => ({ ...operation, request: { ...operation.request, bodyEncoding: 'form' } })],
    ['response.mode', (operation: Json) => ({ ...operation, response: { ...operation.response, mode: 'stream' } })],
    ['poll.method', (operation: Json) => ({ ...operation, response: { ...operation.response, poll: { ...operation.response.poll, method: 'PATCH' } } })],
    ['extractor.encoding', (operation: Json) => ({ ...operation, response: { ...operation.response, poll: { ...operation.response.poll,
      media: [{ ...operation.response.poll.media[0], encoding: 'zstd' }] } } })],
    ['extractor.kind', (operation: Json) => ({ ...operation, response: { ...operation.response, poll: { ...operation.response.poll,
      media: [{ ...operation.response.poll.media[0], kind: 'model3d' }] } } })],
  ])('未知枚举 %s 视为不认识，全部被跳过时返回 CLIENT_UPGRADE_REQUIRED', (_field, patch) => {
    const parsed = parseMediaInvocationGuide(withOperation(videoGuide(), patch));
    expect(parsed).toMatchObject({ ok: false, code: 'CLIENT_UPGRADE_REQUIRED' });
    expect(parseMediaInvocationGuide(withOperation(videoGuide(), patch), { strict: true }))
      .toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
  });

  it('未来 schemaVersion 要求升级，已认识结构里的坏值仍是 GUIDE_INVALID', () => {
    expect(parseMediaInvocationGuide({ ...videoGuide(), schemaVersion: 2 }))
      .toMatchObject({ ok: false, code: 'CLIENT_UPGRADE_REQUIRED' });
    expect(parseMediaInvocationGuide(withOperation(videoGuide(), (operation) => ({ ...operation, requires: 'errorPath' }))))
      .toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
    expect(parseMediaInvocationGuide(withOperation(videoGuide(), (operation) => ({
      ...operation, request: { ...operation.request, timeoutMs: 0 },
    })))).toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
  });

  it('严格模式要求声明用到的特性，与服务端校验一致', () => {
    const undeclared = withOperation(ttsGuide(), (operation) => ({ ...operation, requires: ['strictInput'] }));
    expect(parseMediaInvocationGuide(undeclared, { strict: true }))
      .toMatchObject({ ok: false, error: expect.stringContaining('errorPath') });
    expect(parseMediaInvocationGuide(undeclared)).toMatchObject({ ok: true });
    expect([...MEDIA_GUIDE_FEATURES]).toEqual(['strictInput', 'errorPath', 'filters', 'encoding.hex', 'encoding.base64url', 'localMedia.base64']);
  });
});

describe('媒体 Guide 新契约字段的校验', () => {
  it.each([
    [{ status: [400, 400], path: ['error', 'type'], equals: 'bad_request_error' }],
    [{ status: [99], path: ['error', 'type'], equals: 'x' }],
    [{ path: ['error', '*'], equals: 'x' }],
    [{ path: ['base_resp', 'status_code'] }],
    [{ path: ['base_resp', 'status_code'], equals: 0, missing: true }],
    [{ path: ['base_resp', 'status_code'], missing: false }],
    [{ path: ['base_resp', 'status_code'], notEquals: { code: 0 } }],
  ])('拒绝不合法的 errorPath %#', (rule) => {
    const parsed = parseMediaInvocationGuide(withOperation(ttsGuide(), (operation) => ({
      ...operation, response: { ...operation.response, errorPath: rule },
    })));
    expect(parsed).toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
  });

  it('filters 只能作用在通配段，且每个谓词只能有 equals 或 startsWith 之一', () => {
    const withFilters = (filters: unknown[], path = ['data', '*', 'b64_json']) => withOperation(tokenhubGuide('tokenhub-si-image-v1'),
      (operation) => ({ ...operation, requires: ['strictInput', 'filters'],
        response: { ...operation.response, media: [{ ...operation.response.media[0], path, filters }] } }));
    expect(parseMediaInvocationGuide(withFilters([{ at: 1, field: 'type', equals: 'image' }]), { strict: true })).toMatchObject({ ok: true });
    for (const filters of [[{ at: 0, field: 'type', equals: 'image' }], [{ at: 1, field: 'type' }],
      [{ at: 1, field: 'type', equals: 'a', startsWith: 'b' }], [{ at: 1, field: '*', equals: 'a' }], []]) {
      expect(parseMediaInvocationGuide(withFilters(filters))).toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
    }
  });

  it('localMedia 只用于 JSON 请求，声明 MIME 字段名并要求登记特性', () => {
    const localMedia = [{ path: ['contents', '*', 'parts', '*', 'inlineData', 'data'], encoding: 'base64', mimeTypeField: 'mimeType' }];
    const guide = (request: Json, requires = ['strictInput', 'localMedia.base64']) => withOperation(tokenhubGuide('tokenhub-si-image-v1'),
      (operation) => ({ ...operation, requires, request: { ...operation.request, ...request } }));
    expect(parseMediaInvocationGuide(guide({ localMedia }), { strict: true })).toMatchObject({ ok: true });
    expect(parseMediaInvocationGuide(guide({ localMedia }, ['strictInput']), { strict: true })).toMatchObject({ ok: false });
    expect(parseMediaInvocationGuide(guide({ localMedia: [{ ...localMedia[0], mimeTypeField: 'mime type' }] })))
      .toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
    expect(parseMediaInvocationGuide(guide({ localMedia: [{ ...localMedia[0], encoding: 'hex' }] })))
      .toMatchObject({ ok: false, code: 'CLIENT_UPGRADE_REQUIRED' });
  });

  it('接受 hex 与 base64url 结果编码，二者都不允许 allowedUrlHosts', () => {
    for (const encoding of ['hex', 'base64url']) {
      const guide = withOperation(ttsGuide(), (operation) => ({
        ...operation, requires: ['strictInput', 'errorPath', `encoding.${encoding}`],
        response: { ...operation.response, media: [{ path: ['data', 'audio'], encoding, kind: 'audio' }] },
      }));
      expect(parseMediaInvocationGuide(guide, { strict: true })).toMatchObject({ ok: true });
      expect(parseMediaInvocationGuide(withOperation(guide, (operation) => ({ ...operation, response: { ...operation.response,
        media: [{ ...operation.response.media[0], allowedUrlHosts: ['example.com'] }] } }))))
        .toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
    }
  });
});

describe('已落库的调用快照', () => {
  const binding = { providerId: 'byok-acme-tokenhub', executor: 'provider-http', connectionRevision: 'byok-media:1:abc',
    sourceAgent: 'pi', guideSource: 'official', guideProtocol: 'tokenhub-minimax-video-v2' };

  function snapshot(operation: Json = videoGuide().operations[0]): Json {
    const guide = videoGuide();
    return { schemaVersion: guide.schemaVersion, guideId: guide.guideId, revision: guide.revision,
      modelId: 'byok-acme-tokenhub/mm-video', ...operation, binding };
  }

  it('新契约字段随快照原样读回', () => {
    const value = snapshot();
    expect(parsePreparedMediaInvocationGuide(JSON.parse(JSON.stringify(value)))).toEqual({ ok: true, value });
  });

  it('服务端以后给 operation 加了可忽略字段，已付费任务的快照仍能读出', () => {
    const value = snapshot();
    const persisted = { ...value, audit: { source: 'mas' }, request: { ...value.request, traceHeader: 'x-trace' },
      response: { ...value.response, poll: { ...value.response.poll, backoff: 'linear' } } };
    expect(parsePreparedMediaInvocationGuide(persisted)).toEqual({ ok: true, value });
  });

  it('快照里有本版本不认识的特性时提示升级，绑定字段仍按严格白名单校验', () => {
    expect(parsePreparedMediaInvocationGuide({ ...snapshot(), requires: ['strictInput', 'errorPath', 'resultArchive'] }))
      .toMatchObject({ ok: false, code: 'CLIENT_UPGRADE_REQUIRED' });
    expect(parsePreparedMediaInvocationGuide({ ...snapshot(), binding: { ...binding, guideProtocol: 'Tokenhub' } }))
      .toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
    expect(parsePreparedMediaInvocationGuide({ ...snapshot(), binding: { ...binding, endpoint: 'https://x.example' } }))
      .toMatchObject({ ok: false, code: 'GUIDE_INVALID' });
  });
});
