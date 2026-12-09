import { Component, type ErrorInfo, type ReactNode } from 'react';

import { createLogger } from '@/lib/logger';
import { reportRendererUnknownError } from '@/lib/rendererErrorCapture';
import { AppCrashScreen } from './AppCrashScreen';

const log = createLogger('top-level-error-boundary');

interface NormalizedError {
  message: string;
  stack?: string;
}

function normalizeError(error: unknown): NormalizedError {
  if (error instanceof Error) {
    return { message: error.message, stack: error.stack };
  }
  return { message: String(error) };
}

interface TopLevelErrorBoundaryState {
  error: NormalizedError | null;
}

interface RenderEntryContext {
  entry: string;
  windowKind: string;
  appVersion?: string;
}

function getRenderEntryContext(): RenderEntryContext {
  try {
    const params = new URLSearchParams(window.location.search);
    const view = params.get('view');

    if (params.get('sidebarWindow') === '1') {
      return {
        entry: 'sidebar-window',
        windowKind: 'sidebar',
        appVersion: window.electronAPI?.appVersion,
      };
    }
    if (params.get('secondaryWindow') === '1') {
      return {
        entry: 'secondary-window',
        windowKind: 'secondary',
        appVersion: window.electronAPI?.appVersion,
      };
    }
    if (view) {
      return {
        entry: `view:${view}`,
        windowKind: 'utility',
        appVersion: window.electronAPI?.appVersion,
      };
    }
  } catch {
  }

  return {
    entry: 'main',
    windowKind: 'main',
    appVersion: window.electronAPI?.appVersion,
  };
}

export class TopLevelErrorBoundary extends Component<
  { children: ReactNode },
  TopLevelErrorBoundaryState
> {
  state: TopLevelErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): TopLevelErrorBoundaryState {
    return { error: normalizeError(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const { message, stack } = normalizeError(error);
    const renderEntry = getRenderEntryContext();
    reportRendererUnknownError({
      code: 'TOP_LEVEL_RENDER_CRASH',
      severity: 'fatal',
      component: renderEntry.entry,
      error,
      context: { windowKind: renderEntry.windowKind },
    });
    log.error('top-level render crashed (above RouterProvider)', {
      message,
      stack,
      componentStack: info.componentStack ?? undefined,
      ...renderEntry,
    });
  }

  render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <AppCrashScreen
          variant="fullscreen"
          message={this.state.error.message}
          stack={this.state.error.stack}
        />
      );
    }
    return this.props.children;
  }
}
