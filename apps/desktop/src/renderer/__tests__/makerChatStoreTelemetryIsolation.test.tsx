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
        sessions: {
          get: vi.fn().mockResolvedValue({
            id: SESSION_ID,
            agentKind: 'claude_code',
            remoteHostId: null,
            providerId: null,
            contextTokens: 0,
            contextWindow: 0,
          }),
        },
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

  it('treats unchanged background status events as no-op without changing state reference or notifying listeners', () => {
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'Running...',
      isRunning: true,
      tokenUsage: 10,
      contextTokens: 100,
      contextWindow: 200000,
      outputTokens: 10,
    });

    makerChatStore.__applyBackgroundStatusForTest(SESSION_ID, {
      status: 'Background indexing',
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.status).toBe('Background indexing');

    const snapshotBefore = makerChatStore.getSnapshot(SESSION_ID);
    let sessionNotifies = 0;
    let lightNotifies = 0;
    let shellLightNotifies = 0;
    let globalNotifies = 0;
    const unsubSession = makerChatStore.subscribe(SESSION_ID, () => {
      sessionNotifies += 1;
    });
    const unsubLight = makerChatStore.subscribeLight(SESSION_ID, () => {
      lightNotifies += 1;
    });
    const unsubShellLight = makerChatStore.subscribeShellLight(SESSION_ID, () => {
      shellLightNotifies += 1;
    });
    const unsubGlobal = makerChatStore.subscribeAll(() => {
      globalNotifies += 1;
    });

    makerChatStore.__applyBackgroundStatusForTest(SESSION_ID, {
      status: 'Background indexing',
    });
    makerChatStore.__applyBackgroundStatusForTest(SESSION_ID, {
      status: '   ',
    });
    makerChatStore.__applyBackgroundStatusForTest(SESSION_ID, {
      status: 'Done',
    });

    expect(makerChatStore.getSnapshot(SESSION_ID)).toBe(snapshotBefore);
    expect(sessionNotifies).toBe(0);
    expect(lightNotifies).toBe(0);
    expect(shellLightNotifies).toBe(0);
    expect(globalNotifies).toBe(0);

    unsubSession();
    unsubLight();
    unsubShellLight();
    unsubGlobal();
  });

  it('pauses live telemetry subscriptions when disabled for hidden views and reads fresh telemetry on resume', () => {
    let renders = 0;
    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => {
        renders += 1;
        return useLiveSessionTelemetry(SESSION_ID, enabled);
      },
      { initialProps: { enabled: true } },
    );

    act(() => {
      makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
        sessionId: SESSION_ID,
        status: 'Generating...',
        isRunning: true,
        tokenUsage: 50,
        contextTokens: 100,
        contextWindow: 200000,
        outputTokens: 50,
        generationDurationMs: 500,
      });
    });
    expect(result.current.outputTokens).toBe(50);

    rerender({ enabled: false });
    const rendersWhileHidden = renders;
    const frozenSnapshot = result.current;

    for (let tick = 1; tick <= 20; tick += 1) {
      act(() => {
        makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
          sessionId: SESSION_ID,
          status: 'Generating...',
          isRunning: true,
          tokenUsage: 50 + tick * 10,
          contextTokens: 100,
          contextWindow: 200000,
          outputTokens: 50 + tick * 10,
          generationDurationMs: 500 + tick * 250,
        });
      });
    }

    expect(renders).toBe(rendersWhileHidden);
    expect(result.current).toBe(frozenSnapshot);
    expect(result.current.outputTokens).toBe(50);

    rerender({ enabled: true });
    expect(result.current.outputTokens).toBe(250);
    expect(result.current.generationDurationMs).toBe(5500);

    act(() => {
      makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
        sessionId: SESSION_ID,
        status: 'Generating...',
        isRunning: true,
        tokenUsage: 270,
        contextTokens: 100,
        contextWindow: 200000,
        outputTokens: 270,
        generationDurationMs: 5750,
      });
    });
    expect(result.current.outputTokens).toBe(270);

    unmount();
  });
});
