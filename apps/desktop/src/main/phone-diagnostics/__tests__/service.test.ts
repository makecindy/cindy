import { describe, expect, it } from 'vitest';
import { PhoneDiagnosticRequests } from '../service';

// Unit: the new in-memory pending card is the real service used by the Host.
// The interaction lifecycle rules require one card/task and target-bound receipts.
// Existing input-handoff tests do not cover this nonblocking phone-only state.
describe('phone diagnostic requests', () => {
  it('updates an outstanding request without replacing its upload identity', () => {
    const service = new PhoneDiagnosticRequests();
    const first = service.request('task', 'phone', 'First', 'Computer');
    const next = service.request('task', 'phone', 'Second', 'Computer');
    expect(next).toMatchObject({ requestId: first.requestId, revision: 2, purpose: 'Second' });
    expect(service.snapshot('task', 'phone')).toEqual(next);
  });
  it('does not expose or remove a card via another phone', () => {
    const service = new PhoneDiagnosticRequests();
    const request = service.request('task', 'phone', 'Issue', 'Computer');
    expect(service.snapshot('task', 'other')).toBeUndefined();
    expect(service.finish(request.requestId, 'other')).toBe(false);
    expect(service.snapshot('task', 'phone')).toEqual(request);
  });
  it('settles once and accepts the same lost receipt without a cooldown', () => {
    const service = new PhoneDiagnosticRequests();
    const request = service.request('task', 'phone', 'Issue', 'Computer');
    expect(service.finish(request.requestId, 'phone')).toBe(true);
    expect(service.finish(request.requestId, 'phone')).toBe(true);
    expect(service.snapshot('task', 'phone')).toBeUndefined();
    expect(service.request('task', 'phone', 'Again', 'Computer').requestId).not.toBe(request.requestId);
  });
  it('clears pending cards and receipts across account changes', () => {
    const service = new PhoneDiagnosticRequests();
    const done = service.request('done', 'phone', 'Issue', 'Computer');
    service.finish(done.requestId, 'phone');
    service.request('task', 'phone', 'Issue', 'Computer');
    service.clear();
    expect(service.snapshot('task', 'phone')).toBeUndefined();
    expect(service.finish(done.requestId, 'phone')).toBe(false);
  });
});
