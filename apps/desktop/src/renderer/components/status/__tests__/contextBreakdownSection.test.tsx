// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextBreakdownSection } from '../ContextBreakdownSection';
import type { ContextBreakdownResult } from '../../../../shared/contextBreakdown';

const mockRequestChatTaskFocus = vi.fn();
vi.mock(
  '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent',
  () => ({
    requestChatTaskFocus: (...args: unknown[]) => mockRequestChatTaskFocus(...args),
  }),
);

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}#${JSON.stringify(opts)}` : key,
  }),
}));

describe('ContextBreakdownSection', () => {
  const mockGetContextBreakdown = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    window.electronAPI = {
      maker: {
        getContextBreakdown: mockGetContextBreakdown,
      },
    } as unknown as typeof window.electronAPI;
  });

  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  const sampleBreakdown: ContextBreakdownResult = {
    sessionId: 'session-123',
    reportedContextTokens: 20_000,
    reportedContextWindow: 200_000,
    estimatedVisibleTokens: 15_000,
    totalBasisTokens: 20_000,
    messageCount: 8,
    categories: [
      { key: 'user', estimatedTokens: 3_000, share: 0.15, itemCount: 2 },
      { key: 'assistant', estimatedTokens: 5_000, share: 0.25, itemCount: 3 },
      { key: 'tools', estimatedTokens: 7_000, share: 0.35, itemCount: 3 },
      { key: 'media', estimatedTokens: 0, share: 0, itemCount: 0 },
      { key: 'unattributed', estimatedTokens: 5_000, share: 0.25, itemCount: 1 },
    ],
    topItems: [
      {
        clientId: 'client-tool-1',
        category: 'tools',
        role: 'tool_use',
        label: 'Bash',
        preview: 'pnpm test:run',
        estimatedTokens: 4_200,
        share: 0.21,
        createdAt: 1000,
      },
      {
        clientId: 'client-user-1',
        category: 'user',
        role: 'user',
        label: '',
        preview: 'Analyze this screenshot and logs',
        estimatedTokens: 2_100,
        share: 0.105,
        createdAt: 900,
        mediaCount: 3,
      },
    ],
    hasTruncatedToolResults: false,
    hasContextRebuild: false,
    computedAt: Date.now(),
  };

  it('does not fetch and renders nothing when inspectTrigger === 0, deviceId is set, or remoteHostId is set (remote graceful degradation)', () => {
    const { container, rerender } = render(
      <ContextBreakdownSection
        sessionId="session-123"
        inspectTrigger={0}
        contextTokens={10_000}
        contextWindow={200_000}
      />,
    );

    expect(mockGetContextBreakdown).not.toHaveBeenCalled();
    expect(container.firstChild).toBeNull();

    rerender(
      <ContextBreakdownSection
        sessionId="session-123"
        deviceId="remote-device-456"
        inspectTrigger={1}
        contextTokens={10_000}
        contextWindow={200_000}
      />,
    );

    expect(mockGetContextBreakdown).not.toHaveBeenCalled();
    expect(container.firstChild).toBeNull();

    rerender(
      <ContextBreakdownSection
        sessionId="session-123"
        remoteHostId="ssh-host-789"
        inspectTrigger={1}
        contextTokens={10_000}
        contextWindow={200_000}
      />,
    );

    expect(mockGetContextBreakdown).not.toHaveBeenCalled();
    expect(container.firstChild).toBeNull();
  });

  it('fetches on inspectTrigger > 0, renders categories and Top items, clicking a Top item calls requestChatTaskFocus(sessionId, clientId)', async () => {
    mockGetContextBreakdown.mockResolvedValueOnce(sampleBreakdown);
    const mockOnJumpToMessage = vi.fn();

    const { getByTestId, queryByText } = render(
      <ContextBreakdownSection
        sessionId="session-123"
        inspectTrigger={1}
        contextTokens={20_000}
        contextWindow={200_000}
        onJumpToMessage={mockOnJumpToMessage}
      />,
    );

    await waitFor(() => {
      expect(mockGetContextBreakdown).toHaveBeenCalledTimes(1);
      expect(mockGetContextBreakdown).toHaveBeenCalledWith('session-123', {
        reportedContextTokens: 20_000,
        reportedContextWindow: 200_000,
      });
    });

    const section = await waitFor(() => getByTestId('context-breakdown-section'));
    expect(section).toBeDefined();

    expect(screen.getByText('ccAgent.contextRingPanel.breakdownTitle')).toBeDefined();
    expect(screen.getByText('ccAgent.contextRingPanel.breakdownEstimated')).toBeDefined();

    expect(screen.getAllByText('ccAgent.contextRingPanel.breakdownCategoryUser').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('ccAgent.contextRingPanel.breakdownCategoryAssistant')).toBeDefined();
    expect(screen.getByText('ccAgent.contextRingPanel.breakdownCategoryTools')).toBeDefined();
    expect(screen.getByText('ccAgent.contextRingPanel.breakdownCategoryUnattributed')).toBeDefined();
    expect(queryByText('ccAgent.contextRingPanel.breakdownCategoryMedia')).toBeNull();

    expect(screen.getByText('Bash')).toBeDefined();
    expect(screen.getByText('pnpm test:run')).toBeDefined();
    expect(screen.getByText('Analyze this screenshot and logs')).toBeDefined();
    expect(screen.getByText('(3)')).toBeDefined();

    const toolButton = screen.getByText('Bash').closest('button');
    expect(toolButton).not.toBeNull();
    fireEvent.click(toolButton!);

    expect(mockRequestChatTaskFocus).toHaveBeenCalledWith('session-123', 'client-tool-1');
    expect(mockOnJumpToMessage).toHaveBeenCalledTimes(1);
  });

  it('renders truncated badge on truncated top items and truncated note when hasTruncatedToolResults is true', async () => {
    const truncatedBreakdown: ContextBreakdownResult = {
      ...sampleBreakdown,
      hasTruncatedToolResults: true,
      topItems: [
        {
          clientId: 'client-tool-trunc',
          category: 'tools',
          role: 'tool_result',
          label: 'Bash',
          preview: 'first 8kb of output...',
          estimatedTokens: 2_000,
          share: 0.1,
          createdAt: 1000,
          truncated: true,
        },
      ],
    };
    mockGetContextBreakdown.mockResolvedValueOnce(truncatedBreakdown);

    render(
      <ContextBreakdownSection
        sessionId="session-123"
        inspectTrigger={1}
        contextTokens={20_000}
        contextWindow={200_000}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('ccAgent.contextRingPanel.breakdownTruncatedBadge')).toBeDefined();
      expect(screen.getByText('ccAgent.contextRingPanel.breakdownTruncatedNote')).toBeDefined();
    });
  });

  it('renders nothing when breakdown returns null or empty (totalBasisTokens === 0 && topItems.length === 0)', async () => {
    mockGetContextBreakdown.mockResolvedValueOnce(null);

    const { container, rerender } = render(
      <ContextBreakdownSection
        sessionId="session-123"
        inspectTrigger={1}
        contextTokens={10_000}
        contextWindow={200_000}
      />,
    );

    await waitFor(() => {
      expect(mockGetContextBreakdown).toHaveBeenCalledTimes(1);
    });
    expect(container.firstChild).toBeNull();

    mockGetContextBreakdown.mockResolvedValueOnce({
      ...sampleBreakdown,
      totalBasisTokens: 0,
      categories: [],
      topItems: [],
    });

    rerender(
      <ContextBreakdownSection
        sessionId="session-123"
        inspectTrigger={2}
        contextTokens={10_000}
        contextWindow={200_000}
      />,
    );

    await waitFor(() => {
      expect(mockGetContextBreakdown).toHaveBeenCalledTimes(2);
    });
    expect(container.firstChild).toBeNull();
  });

  it('ignores stale response when sessionId changes mid-flight', async () => {
    let resolveFirstSession: ((value: ContextBreakdownResult) => void) | null = null;
    mockGetContextBreakdown.mockImplementationOnce(() => {
      return new Promise<ContextBreakdownResult>((resolve) => {
        resolveFirstSession = resolve;
      });
    });

    const secondSessionBreakdown: ContextBreakdownResult = {
      ...sampleBreakdown,
      sessionId: 'session-456',
      topItems: [
        {
          clientId: 'client-second-1',
          category: 'assistant',
          role: 'assistant',
          label: '',
          preview: 'Second session response',
          estimatedTokens: 1_500,
          share: 0.1,
          createdAt: 2000,
        },
      ],
    };
    mockGetContextBreakdown.mockResolvedValueOnce(secondSessionBreakdown);

    const { container, rerender } = render(
      <ContextBreakdownSection
        sessionId="session-123"
        inspectTrigger={1}
        contextTokens={10_000}
        contextWindow={200_000}
      />,
    );

    expect(mockGetContextBreakdown).toHaveBeenCalledWith('session-123', expect.anything());
    expect(container.firstChild).toBeNull();

    rerender(
      <ContextBreakdownSection
        sessionId="session-456"
        inspectTrigger={2}
        contextTokens={10_000}
        contextWindow={200_000}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Second session response')).toBeDefined();
    });

    await act(async () => {
      resolveFirstSession?.(sampleBreakdown);
    });

    expect(screen.getByText('Second session response')).toBeDefined();
    expect(screen.queryByText('pnpm test:run')).toBeNull();
  });

  it('does not refetch when contextTokens or contextWindow changes while inspectTrigger is unchanged', async () => {
    mockGetContextBreakdown.mockResolvedValue(sampleBreakdown);

    const { rerender } = render(
      <ContextBreakdownSection
        sessionId="session-123"
        inspectTrigger={1}
        contextTokens={20_000}
        contextWindow={200_000}
      />,
    );

    await waitFor(() => {
      expect(mockGetContextBreakdown).toHaveBeenCalledTimes(1);
    });

    rerender(
      <ContextBreakdownSection
        sessionId="session-123"
        inspectTrigger={1}
        contextTokens={25_000}
        contextWindow={200_000}
      />,
    );

    rerender(
      <ContextBreakdownSection
        sessionId="session-123"
        inspectTrigger={1}
        contextTokens={25_000}
        contextWindow={300_000}
      />,
    );

    expect(mockGetContextBreakdown).toHaveBeenCalledTimes(1);

    rerender(
      <ContextBreakdownSection
        sessionId="session-123"
        inspectTrigger={2}
        contextTokens={30_000}
        contextWindow={300_000}
      />,
    );

    await waitFor(() => {
      expect(mockGetContextBreakdown).toHaveBeenCalledTimes(2);
      expect(mockGetContextBreakdown).toHaveBeenLastCalledWith('session-123', {
        reportedContextTokens: 30_000,
        reportedContextWindow: 300_000,
      });
    });
  });

  it('clears the previous preview if the attached Host no longer supports this read', async () => {
    mockGetContextBreakdown.mockResolvedValueOnce(sampleBreakdown).mockRejectedValueOnce(new Error('unsupported'));
    const props = { sessionId: sampleBreakdown.sessionId, contextTokens: 250, contextWindow: 200000 };
    const view = render(<ContextBreakdownSection {...props} inspectTrigger={1} />);
    await screen.findByTestId('context-breakdown-section');
    view.rerender(<ContextBreakdownSection {...props} inspectTrigger={2} />);
    await waitFor(() => expect(screen.queryByTestId('context-breakdown-section')).toBeNull());
  });

  it('keeps the new preview when an earlier inspection fails late', async () => {
    let rejectOlder!: (error: Error) => void;
    mockGetContextBreakdown.mockImplementationOnce(() => new Promise((_, reject) => { rejectOlder = reject; }))
      .mockResolvedValueOnce(sampleBreakdown);
    const props = { sessionId: sampleBreakdown.sessionId, contextTokens: 250, contextWindow: 200000 };
    const view = render(<ContextBreakdownSection {...props} inspectTrigger={1} />);
    view.rerender(<ContextBreakdownSection {...props} inspectTrigger={2} />);
    await screen.findByText('pnpm test:run');
    await act(async () => rejectOlder(new Error('unsupported')));
    expect(screen.getByText('pnpm test:run')).toBeDefined();
  });
});
