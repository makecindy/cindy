import { Component, type ReactNode } from 'react';
import { createLogger } from '@/lib/logger';
import { reportRendererUnknownError } from '@/lib/rendererErrorCapture';

const log = createLogger('screenshot-error-boundary');

export class ScreenshotErrorBoundary extends Component<
  { children: ReactNode; onFailure: () => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    reportRendererUnknownError({
      code: 'SCREENSHOT_RENDER_CRASH',
      severity: 'warn',
      component: 'screenshot-error-boundary',
      error,
    });
    log.warn('screenshot render failed', { error });
    this.props.onFailure();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}
