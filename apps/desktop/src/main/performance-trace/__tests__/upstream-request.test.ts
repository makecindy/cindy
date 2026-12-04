import { afterEach, expect, it, vi } from 'vitest';
import { beginLocalTrace, currentLocalTrace } from '../otel';
import { observeResponsesBridgeRequest, observeProviderBoundary } from '../upstream-request';
afterEach(() => currentLocalTrace()?.finish());
it('contains diagnostic allocation and callback exceptions', () => {
  const recording = beginLocalTrace('task-chain');
  const spy = vi.spyOn(recording, 'start').mockImplementationOnce(() => { throw new Error('diagnostic'); });
  expect(observeProviderBoundary('native_adapter')).toBeUndefined(); spy.mockRestore();
  const original = recording.start.bind(recording);
  vi.spyOn(recording, 'start').mockImplementation((...args) => {
    const span = original(...args)!;
    return { ...span, end: () => { throw new Error('diagnostic'); } };
  });
  const observer = observeProviderBoundary('chat_request')!;
  expect(() => observer({ phase: 'end', outcome: 'completed' })).not.toThrow();
});
it('records standalone public response metadata and does not invent task or retry links', () => {
  const recording = beginLocalTrace('task-chain');
  const parent = recording.start('task.turn', undefined, true)!;
  const observer = parent.run(() => observeResponsesBridgeRequest())!;
  observer({ phase: 'headers', status: 200 }); observer({ phase: 'model', model: 'gpt-5.5' });
  observer({ phase: 'model', model: 'gpt-5.6' });
  observer({ phase: 'first-content' }); observer({ phase: 'end', outcome: 'completed',
    requestBodyBytes: 123, responseBodyBytes: 456 });
  observer({ phase: 'end', outcome: 'failed' }); parent.end(true);
  const spans = recording.finish().resourceSpans[0].scopeSpans[0].spans;
  const request = spans.find(s => s.name === 'gen_ai.upstream.responses_request')!;
  expect(request.parentSpanId).toBeUndefined(); expect(request.status.code).toBe(1);
  expect(request.attributes).toContainEqual({ key: 'gen_ai.response.model', value: { stringValue: 'gpt-5.6' } });
  expect(request.attributes).toContainEqual({ key: 'gen_ai.upstream.task_link_known', value: { doubleValue: 0 } });
  expect(request.attributes).toContainEqual({ key: 'gen_ai.upstream.request_body_bytes', value: { doubleValue: 123 } });
  expect(request.attributes).toContainEqual({ key: 'gen_ai.upstream.response_body_bytes', value: { doubleValue: 456 } });
});
it('fences recording generations and omits private model aliases', () => {
  expect(observeResponsesBridgeRequest()).toBeUndefined();
  const old = beginLocalTrace('task-chain'); const observer = observeResponsesBridgeRequest()!;
  observer({ phase: 'model', model: 'private-company-route' });
  const previous = old.finish(); const next = beginLocalTrace('task-chain');
  expect(observeProviderBoundary('native_http_headers', observer)).toBeUndefined();
  observer({ phase: 'end', outcome: 'completed' });
  expect(next.finish().resourceSpans[0].scopeSpans[0].spans).toEqual([]);
  expect(JSON.stringify(previous)).not.toContain('private-company-route');
  expect(previous.incompleteSpans).toBe(1);
});
