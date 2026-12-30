import { useEffect, useRef, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { mountPage } from '../../ui-page/harness';
import { TabStrip } from '../../../src/renderer/features/right-sidebar/TabBar';
import {
  applyBrowserAutomationFeedback,
  resetBrowserAutomationFeedback,
  useBrowserTabAutomationFeedback,
} from '../../../src/renderer/features/right-sidebar/lib/browserAutomationFeedback';
import { BrowserAutomationOverlay } from '../../../src/renderer/features/right-sidebar/plugins/web-browser/BrowserAutomationOverlay';
import { BrowserChrome } from '../../../src/renderer/features/right-sidebar/plugins/web-browser/BrowserChrome';
import type { TabState } from '../../../src/renderer/features/right-sidebar/types';
import '../../../src/renderer/features/right-sidebar/plugins/web-browser';

const DEMO_TABS: TabState[] = [
  {
    id: 'tab-demo-active',
    kind: 'web-browser',
    state: {
      url: 'https://demo.example/board',
      title: 'Demo Board',
      favicon: null,
      isAudible: false,
    },
  },
  {
    id: 'tab-demo-docs',
    kind: 'web-browser',
    state: {
      url: 'https://demo.example/docs',
      title: 'Release Notes',
      favicon: null,
      isAudible: false,
    },
  },
];

function BrowserAutomationFeedbackFixture() {
  const slotRef = useRef<HTMLDivElement>(null);
  const targetButtonRef = useRef<HTMLButtonElement>(null);
  const [clickCount, setClickCount] = useState(0);
  const feedback = useBrowserTabAutomationFeedback('tab-demo-active');

  useEffect(() => {
    resetBrowserAutomationFeedback();
    applyBrowserAutomationFeedback({
      kind: 'control-state',
      tabId: 'tab-demo-active',
      active: true,
    });
    const slotRect = slotRef.current?.getBoundingClientRect();
    const buttonRect = targetButtonRef.current?.getBoundingClientRect();
    const cursorX =
      slotRect && buttonRect
        ? buttonRect.left - slotRect.left + buttonRect.width * 0.65
        : 108;
    const cursorY =
      slotRect && buttonRect
        ? buttonRect.top - slotRect.top + buttonRect.height * 0.55
        : 204;
    applyBrowserAutomationFeedback({
      kind: 'cursor',
      tabId: 'tab-demo-active',
      cursor: { x: cursorX, y: cursorY, action: 'click', pressed: true, seq: 1 },
    });
    (
      window as unknown as {
        __browserFeedbackFixture?: {
          clear: () => void;
          moveHover: () => void;
        };
      }
    ).__browserFeedbackFixture = {
      clear: () => {
        applyBrowserAutomationFeedback({
          kind: 'control-state',
          tabId: 'tab-demo-active',
          active: false,
        });
      },
      moveHover: () => {
        applyBrowserAutomationFeedback({
          kind: 'cursor',
          tabId: 'tab-demo-active',
          cursor: { x: 380, y: 120, action: 'hover', pressed: false, seq: 2 },
        });
      },
    };
    return () => {
      resetBrowserAutomationFeedback();
    };
  }, []);

  return (
    <MemoryRouter>
      <div className="flex h-screen w-screen flex-col bg-[var(--surface)] text-[var(--text-primary)]">
        <div className="flex h-10 shrink-0 items-end border-b border-[var(--border-default)] bg-[var(--panel-bg)] px-2">
          <TabStrip
            tabs={DEMO_TABS}
            activeTabId="tab-demo-active"
            sessionId="demo-session"
            onActivate={() => undefined}
            onClose={() => undefined}
            onReorder={() => undefined}
            creationMenu={{ items: [], select: () => undefined }}
          />
        </div>
        <div className="flex min-h-0 flex-1 flex-col bg-content-area">
          <BrowserChrome
            visible={true}
            url="https://demo.example/board"
            title="Demo Board"
            favicon={null}
            isLoading={false}
            canGoBack={true}
            canGoForward={false}
            onNavigate={() => undefined}
            onReload={() => undefined}
            onStop={() => undefined}
            onGoBack={() => undefined}
            onGoForward={() => undefined}
            onCaptureScreenshot={() => undefined}
            commentActive={false}
            onToggleComment={() => undefined}
            commentSupported={true}
            canOpenInSystemBrowser={true}
            onOpenInSystemBrowser={() => undefined}
            onCopyLink={() => undefined}
          />
          <div
            ref={slotRef}
            className="relative min-h-0 flex-1 overflow-hidden bg-[var(--surface)]"
            data-browser-tab-slot="tab-demo-active"
            data-agent-controlling={feedback.controlled ? 'true' : undefined}
          >
            <div className="flex h-full w-full flex-col gap-4 p-6">
              <div className="flex items-center justify-between border-b border-[var(--border-default)] pb-3">
                <div>
                  <div className="text-16 font-semibold text-[var(--text-primary)]">
                    Demo Workspace
                  </div>
                  <div className="text-12 text-[var(--text-secondary)]">
                    Synthetic verification page · demo.example
                  </div>
                </div>
                <span className="rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)] px-2.5 py-1 text-11 text-[var(--text-secondary)]">
                  Sprint 14
                </span>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="flex flex-col gap-3 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
                  <div className="text-13 font-medium text-[var(--text-primary)]">
                    Release Checklist
                  </div>
                  <div className="text-12 text-[var(--text-secondary)]">
                    Verify build artifacts, run automated smoke checks, and confirm staging readiness.
                  </div>
                  <div className="pt-1">
                    <button
                      ref={targetButtonRef}
                      type="button"
                      data-testid="demo-target-button"
                      onClick={() => setClickCount((value) => value + 1)}
                      className="rounded-md bg-[var(--accent-cta-bg)] px-3 py-1.5 text-12 font-medium text-[var(--accent-pure-cta-fg)]"
                    >
                      Run Checks ({clickCount})
                    </button>
                  </div>
                </div>
                <div className="flex flex-col gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
                  <div className="text-13 font-medium text-[var(--text-primary)]">
                    Recent Activity
                  </div>
                  <div className="text-12 text-[var(--text-secondary)]">
                    10:12 · Build #482 completed
                  </div>
                  <div className="text-12 text-[var(--text-secondary)]">
                    10:15 · Staging preview ready
                  </div>
                </div>
              </div>
            </div>
            <BrowserAutomationOverlay
              visible={true}
              controlled={feedback.controlled}
              cursor={feedback.cursor}
              slotRef={slotRef}
            />
          </div>
        </div>
      </div>
    </MemoryRouter>
  );
}

mountPage({
  render: () => <BrowserAutomationFeedbackFixture />,
});
