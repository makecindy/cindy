import { describe, expect, it } from 'vitest';
import { PhoneDiagnosticRequests } from '../service';

const notReceived = () => false;

describe('phone diagnostic requests', () => {
  it('updates an outstanding request without replacing its upload identity', () => {
    const service = new PhoneDiagnosticRequests();
    const first = service.request('task', 'phone', 'First', 'Computer', notReceived);
    const next = service.request('task', 'phone', 'Second', 'Computer', notReceived);
    expect(next).toMatchObject({ requestId: first.requestId, revision: 2, purpose: 'Second' });
    expect(service.snapshot('task', 'phone')).toEqual(next);
  });
  it('issues a new upload identity when the upload arrived but its receipt was lost', () => {
    const service = new PhoneDiagnosticRequests();
    const received = new Set<string>();
    const uploadReceived = (clientId: string) => received.has(clientId);
    const first = service.request('task', 'phone', 'First', 'Computer', uploadReceived);
    received.add(`phone-diagnostics:${first.requestId}`);
    const next = service.request('task', 'phone', 'Again', 'Computer', uploadReceived);
    expect(next.requestId).not.toBe(first.requestId);
    expect(next).toMatchObject({ revision: 1, purpose: 'Again' });
    expect(service.finish(first.requestId, 'phone')).toBe(false);
    expect(service.snapshot('task', 'phone')).toEqual(next);
    expect(service.request('task', 'phone', 'Updated', 'Computer', uploadReceived))
      .toMatchObject({ requestId: next.requestId, revision: 2 });
    expect(service.finish(next.requestId, 'phone')).toBe(true);
    expect(service.snapshot('task', 'phone')).toBeUndefined();
  });
  it('does not expose or remove a card via another phone', () => {
    const service = new PhoneDiagnosticRequests();
    const request = service.request('task', 'phone', 'Issue', 'Computer', notReceived);
    expect(service.snapshot('task', 'other')).toBeUndefined();
    expect(service.finish(request.requestId, 'other')).toBe(false);
    expect(service.snapshot('task', 'phone')).toEqual(request);
  });
  it('settles once and accepts the same lost receipt without a cooldown', () => {
    const service = new PhoneDiagnosticRequests();
    const request = service.request('task', 'phone', 'Issue', 'Computer', notReceived);
    expect(service.finish(request.requestId, 'phone')).toBe(true);
    expect(service.finish(request.requestId, 'phone')).toBe(true);
    expect(service.snapshot('task', 'phone')).toBeUndefined();
    expect(service.request('task', 'phone', 'Again', 'Computer', notReceived).requestId).not.toBe(request.requestId);
  });
  it('clears pending cards and receipts across account changes', () => {
    const service = new PhoneDiagnosticRequests();
    const done = service.request('done', 'phone', 'Issue', 'Computer', notReceived);
    service.finish(done.requestId, 'phone');
    service.request('task', 'phone', 'Issue', 'Computer', notReceived);
    service.clear();
    expect(service.snapshot('task', 'phone')).toBeUndefined();
    expect(service.finish(done.requestId, 'phone')).toBe(false);
  });
});
