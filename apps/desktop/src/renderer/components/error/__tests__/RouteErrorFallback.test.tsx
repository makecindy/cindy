// @vitest-environment jsdom
import { transferableAbortController } from 'node:util';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key} ${JSON.stringify(values)}` : key,
  }),
}));

import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import { clearDraft, getDraft } from '@/lib/composerDraftStore';
import { RouteErrorFallback } from '../RouteErrorFallback';

function Bomb(): never {
  throw new Error('boom: element type is invalid');
}

function renderWithError(variant?: 'fullscreen' | 'section') {
  const router = createMemoryRouter([
    {
      path: '/',
      errorElement: <RouteErrorFallback variant={variant} />,
      element: <Bomb />,
    },
  ]);
  return render(<RouterProvider router={router} />);
}

const NativeAbortController = transferableAbortController().constructor;
beforeEach(() => vi.stubGlobal('AbortController', NativeAbortController));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearDraft(NEW_MAKER_DRAFT_KEY);
  clearDraft(remoteNewMakerDraftKey('device-1'));
});

describe('RouteErrorFallback', () => {
  it('子树渲染抛错时展示可恢复错误页(标题 + 两个动作 + 详情折叠)', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderWithError();
      expect(screen.getByText('appError.title')).toBeTruthy();
      expect(screen.getByText('appError.reload')).toBeTruthy();
      expect(screen.getByText('appError.backHome')).toBeTruthy();
      expect(screen.queryByText(/boom: element type is invalid/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
      expect(screen.getByText(/boom: element type is invalid/)).toBeTruthy();
    } finally {
      silence.mockRestore();
    }
  });

  it('section 变体同样渲染完整动作(挂在 MainLayout 内容区的场景)', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderWithError('section');
      expect(screen.getByText('appError.title')).toBeTruthy();
      expect(screen.getByText('appError.reload')).toBeTruthy();
    } finally {
      silence.mockRestore();
    }
  });

  it.each([
    { path: '/cc-agent/crashed-session', link: 'session/crashed-session', deviceId: null, draftKey: NEW_MAKER_DRAFT_KEY },
    { path: '/bots/remote/device-1/bot-1/session/bot-session', link: 'session/bot-session?device=device-1', deviceId: 'device-1', draftKey: remoteNewMakerDraftKey('device-1') },
  ])('诊断把崩溃详情和出错任务链接预填进新建任务并离开崩溃页: $path', ({ path, link, deviceId, draftKey }) => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    let capturedState: unknown = null;
    function CaptureNewTask() {
      capturedState = useLocation().state;
      return <div>new-task-page</div>;
    }
    try {
      const router = createMemoryRouter([
        {
          path: '/',
          errorElement: <RouteErrorFallback variant="section" />,
          children: [
            { path: 'cc-agent/new', element: <CaptureNewTask /> },
            { path: 'cc-agent/:sessionId', element: <Bomb /> },
            { path: 'bots/remote/:deviceId/:botId/session/:sessionId', element: <Bomb /> },
          ],
        },
      ], { initialEntries: [path] });
      render(<RouterProvider router={router} />);
      fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
      fireEvent.click(screen.getByRole('button', { name: /chat\.errorBanner\.diagnose/ }));

      expect(screen.getByText('new-task-page')).toBeTruthy();
      expect(screen.queryByText('appError.title')).toBeNull();
      const prompt = JSON.stringify(getDraft(draftKey)?.text);
      expect(prompt).toContain('chat.errorBanner.diagnosePrompt');
      expect(prompt).toContain(link);
      expect(prompt).toContain('boom: element type is invalid');
      expect(prompt).toContain(`page: ${path}`);
      expect(capturedState).toMatchObject({
        workspacePrompt: 'dialogue',
        workspaceTargetRequest: {
          deviceId,
          workingDir: null,
          explicitNoProject: true,
        },
      });
    } finally {
      silence.mockRestore();
    }
  });
});
