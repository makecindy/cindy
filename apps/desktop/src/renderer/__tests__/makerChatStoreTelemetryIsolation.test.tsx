// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makerChatStore } from '@/lib/makerChatStore';
import { useCCAgentChat, useLiveSessionTelemetry } from '@/hooks/useCCAgentChat';

const SESSION_ID = 'telemetry-isolation-session';

describe('makerChatStore live telemetry isolation', () => {
  beforeEach(() => {
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      localDb: {
        sessions: { get: vi.fn().mockResolvedValue(null) },
        messages: {
          list: vi.fn().mockResolvedValue([]),
          listPage: vi.fn().mockResolvedValue({ messages: [], hasMore: false }),
        },
      },
      maker: {
        getInputProjection: vi.fn().mockResolvedValue(null),
        getPendingInteractions: vi.fn().mockResolvedValue([]),
      },
    };
  });

  afterEach(() => {
    cleanup();
    makerChatStore.purgeSession(SESSION_ID);
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.restoreAllMocks();
  });

  it('isolates subscribeAll and streamTextToShell=false shell renders from 250ms live telemetry ticks', () => {
    let globalNotifies = 0;
    const unsubGlobal = makerChatStore.subscribeAll(() => {
      globalNotifies += 1;
    });

    let shellRenders = 0;
    const shell = renderHook(() => {
      shellRenders += 1;
      return useCCAgentChat(SESSION_ID, undefined, {
        chatRealtime: true,
        streamTextToShell: false,
      });
    });

    let telemetryRenders = 0;
    const telemetry = renderHook(() => {
      telemetryRenders += 1;
      return useLiveSessionTelemetry(SESSION_ID);
    });

    act(() => {
      makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
        sessionId: SESSION_ID,
        status: 'Generating...',
        isRunning: true,
        tokenUsage: 100,
        contextTokens: 100,
        contextWindow: 200000,
        outputTokens: 10,
        generationDurationMs: 250,
        generationActive: true,
        generationReliable: true,
        tokenSpeed: {
          tokens: 10,
          elapsedMs: 250,
          streaming: true,
          measurement: { latest: { kind: 'visible', rate: 40 }, average: 40 },
        } as never,
      });
    });

    expect(globalNotifies).toBeGreaterThanOrEqual(1);
    expect(shell.result.current.agentStatus.isRunning).toBe(true);
    expect(telemetry.result.current.outputTokens).toBe(10);

    globalNotifies = 0;
    const shellRendersAfterStart = shellRenders;
    const telemetryRendersAfterStart = telemetryRenders;

    for (let tick = 1; tick <= 60; tick += 1) {
      act(() => {
        makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
          sessionId: SESSION_ID,
          status: 'Generating...',
          isRunning: true,
          tokenUsage: 100 + tick * 20,
          contextTokens: 100,
          contextWindow: 200000,
          outputTokens: 10 + tick * 20,
          generationDurationMs: 250 * (tick + 1),
          generationActive: true,
          generationReliable: true,
          tokenSpeed: {
            tokens: 10 + tick * 20,
            elapsedMs: 250 * (tick + 1),
            streaming: true,
            measurement: { latest: { kind: 'visible', rate: 40 + (tick % 10) }, average: 45 },
          } as never,
        });
      });
    }

    expect(globalNotifies).toBe(0);
    expect(shellRenders).toBe(shellRendersAfterStart);
    expect(telemetryRenders).toBe(telemetryRendersAfterStart + 60);
    expect(telemetry.result.current.outputTokens).toBe(10 + 60 * 20);
    expect(telemetry.result.current.generationDurationMs).toBe(250 * 61);

    act(() => {
      makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
        sessionId: SESSION_ID,
        status: 'Running Bash...',
        isRunning: true,
        tokenUsage: 1300,
        contextTokens: 4200,
        contextWindow: 200000,
        outputTokens: 1210,
      });
    });

    expect(globalNotifies).toBe(0);
    expect(shellRenders).toBe(shellRendersAfterStart + 1);
    expect(shell.result.current.agentStatus.status).toBe('Running Bash...');
    expect(shell.result.current.agentStatus.contextTokens).toBe(4200);

    act(() => {
      makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
        sessionId: SESSION_ID,
        status: 'Done',
        isRunning: false,
        tokenUsage: 1350,
        contextTokens: 4200,
        contextWindow: 200000,
        outputTokens: 1250,
      });
    });

    expect(globalNotifies).toBe(1);
    expect(shell.result.current.agentStatus.isRunning).toBe(false);
    expect(telemetry.result.current.outputTokens).toBe(1250);

    unsubGlobal();
    shell.unmount();
    telemetry.unmount();
  });

  it('keeps streamTextToShell=true callers subscribed to full light snapshots and caches repeated reads', () => {
    const firstLight = makerChatStore.getLightSnapshot(SESSION_ID);
    const secondLight = makerChatStore.getLightSnapshot(SESSION_ID);
    expect(secondLight).toBe(firstLight);

    const firstShell = makerChatStore.getShellLightSnapshot(SESSION_ID);
    const secondShell = makerChatStore.getShellLightSnapshot(SESSION_ID);
    expect(secondShell).toBe(firstShell);

    const firstTelemetry = makerChatStore.getLiveTelemetrySnapshot(SESSION_ID);
    const secondTelemetry = makerChatStore.getLiveTelemetrySnapshot(SESSION_ID);
    expect(secondTelemetry).toBe(firstTelemetry);

    let fullLightNotifies = 0;
    const unsubLight = makerChatStore.subscribeLight(SESSION_ID, () => {
      fullLightNotifies += 1;
    });

    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'Generating...',
      isRunning: true,
      tokenUsage: 5,
      contextTokens: 100,
      contextWindow: 200000,
      outputTokens: 5,
    });
    fullLightNotifies = 0;

    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'Generating...',
      isRunning: true,
      tokenUsage: 25,
      contextTokens: 100,
      contextWindow: 200000,
      outputTokens: 25,
    });

    expect(fullLightNotifies).toBe(1);
    expect(makerChatStore.getLightSnapshot(SESSION_ID).agentStatus.outputTokens).toBe(25);
    unsubLight();
  });
});
