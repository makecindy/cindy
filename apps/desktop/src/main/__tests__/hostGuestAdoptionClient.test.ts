import { describe, expect, it, vi } from 'vitest';
import type { GuestAdoptionOffer } from '../../shared/guestAdoption.js';
import {
  requestHostLocalDbEnsureReady,
  type HostGuestAdoptionProgress,
} from '../hostGuestAdoptionClientCore.js';
import { createOwnerEnsureCoordinator } from '../localDb/ipc/ownerEnsureCoordinator.js';

describe('requestHostLocalDbEnsureReady', () => {
  it('streams NDJSON progress frames and returns the final ensure-ready result', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      `${JSON.stringify({ type: 'progress', phase: 'files', fraction: 0, resumed: false })}\n`,
      `${JSON.stringify({ type: 'progress', phase: 'copying', fraction: 0.5, resumed: false })}\n${JSON.stringify({ type: 'result', result: { ready: true } })}\n`,
    ];
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index >= chunks.length) { controller.close(); return; }
        controller.enqueue(encoder.encode(chunks[index++]));
      },
    });
    const fetchMock = vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
    }));

    const progress: HostGuestAdoptionProgress[] = [];
    const result = await requestHostLocalDbEnsureReady(
      { baseUrl: 'http://127.0.0.1:1234', token: 'tok', instanceId: 'inst-1' },
      { userId: 'cloud-1' },
      (item) => progress.push(item),
      fetchMock as unknown as typeof fetch,
    );

    expect(result).toEqual({ ready: true });
    expect(progress).toEqual([
      { phase: 'files', fraction: 0, resumed: false },
      { phase: 'copying', fraction: 0.5, resumed: false },
    ]);
  });

  it('preserves the checkout reselection offer from Host', async () => {
    const offer: GuestAdoptionOffer = {
      counts: { tasks: 1, projects: 0, schedules: 1, memory: 0, partners: 1, customProviders: 0, nativeSubscriptions: 0 },
      reselection: {
        reason: 'unmigrated-checkout',
        selection: { tasks: true, projects: false, schedules: true, memory: false, partners: true, customProviders: false, nativeSubscriptions: false },
      },
    };
    const reply = { ready: false, guestAdoption: offer };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(reply), {
      headers: { 'content-type': 'application/json' },
    }));
    await expect(requestHostLocalDbEnsureReady(
      { baseUrl: 'http://127.0.0.1:1234', token: 'tok' }, { userId: 'cloud-1' }, undefined, fetchMock,
    )).resolves.toEqual(reply);
  });

  it('treats 404 from an older Host as ready for backward compatibility', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }));
    const result = await requestHostLocalDbEnsureReady(
      { baseUrl: 'http://127.0.0.1:1234', token: 'tok', instanceId: 'inst-1' },
      { userId: 'cloud-1' },
      undefined,
      fetchMock as unknown as typeof fetch,
    );
    expect(result).toEqual({ ready: true });
  });

  it('parses plain JSON offer responses and fails closed on non-404 HTTP errors', async () => {
    const offer = {
      counts: { tasks: 2, projects: 1, schedules: 0, memory: 1, partners: 0, customProviders: 0, nativeSubscriptions: 0 },
    };
    const jsonFetch = vi.fn(async () => new Response(JSON.stringify({ ready: false, guestAdoption: offer }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    expect(await requestHostLocalDbEnsureReady(
      { baseUrl: 'http://127.0.0.1:1234', token: 'tok', instanceId: 'inst-1' },
      { userId: 'cloud-1' },
      undefined,
      jsonFetch as unknown as typeof fetch,
    )).toEqual({ ready: false, guestAdoption: offer });

    const errorFetch = vi.fn(async () => new Response('denied', { status: 403 }));
    const denied = await requestHostLocalDbEnsureReady(
      { baseUrl: 'http://127.0.0.1:1234', token: 'tok', instanceId: 'inst-1' },
      { userId: 'cloud-1' },
      undefined,
      errorFetch as unknown as typeof fetch,
    );
    expect(denied.ready).toBe(false);
    expect('error' in denied && denied.error.code).toBe('DB_INIT_FAILED');
  });

  it('blocks createOwnerEnsureCoordinator on Host guest-adoption offers and proceeds once Host reports ready', async () => {
    const offer = {
      counts: { tasks: 1, projects: 0, schedules: 0, memory: 1, partners: 0, customProviders: 0, nativeSubscriptions: 0 },
    };
    const replies = [
      new Response(JSON.stringify({ ready: false, guestAdoption: offer }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      new Response(
        `${JSON.stringify({ type: 'progress', phase: 'copying', fraction: 0.4, resumed: false })}\n${JSON.stringify({ type: 'result', result: { ready: true } })}\n`,
        { status: 200, headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } },
      ),
    ];
    const fetchMock = vi.fn(async () => replies.shift()!);
    const ensureReady = vi.fn(async () => ({ ready: true as const }));
    const progressEvents: HostGuestAdoptionProgress[] = [];

    const runEnsure = createOwnerEnsureCoordinator({
      isOwnerCurrent: () => true,
      beforeEnsureReady: async (userId, _recovery, request) => {
        const reply = await requestHostLocalDbEnsureReady(
          { baseUrl: 'http://127.0.0.1:1234', token: 'tok', instanceId: 'inst-1' },
          { userId, ...(request?.guestAdoption ? { guestAdoption: request.guestAdoption } : {}) },
          (progress) => progressEvents.push(progress),
          fetchMock as unknown as typeof fetch,
        );
        if (!reply.ready) return reply;
      },
      ensureReady,
      discardReadyOwner: () => {},
    });

    const first = await runEnsure('cloud-1');
    expect(first).toEqual({ ready: false, guestAdoption: offer });
    expect(ensureReady).not.toHaveBeenCalled();

    const second = await runEnsure('cloud-1', undefined, { guestAdoption: { accept: false } });
    expect(second).toEqual({ ready: true });
    expect(ensureReady).toHaveBeenCalledTimes(1);
    expect(progressEvents).toEqual([{ phase: 'copying', fraction: 0.4, resumed: false }]);
  });
});
