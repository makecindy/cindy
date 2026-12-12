import { Component, type ReactNode } from 'react';
import { createLogger } from '@/lib/logger';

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
    log.warn('screenshot render failed', { error });
    this.props.onFailure();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}
