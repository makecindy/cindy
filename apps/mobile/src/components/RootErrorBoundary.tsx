import { Component, Fragment, type ReactNode } from 'react';
import { launchSettled, recordJsError, recordLaunchJsError } from '@/debug/jsErrorGuard';

type Props = {
  children: ReactNode;
  fallback: (retry: () => void) => ReactNode;
};
type State = { failed: boolean; error: unknown; attempt: number };
const UNSET_ERROR = Symbol('unset');
const recordedLaunchErrors = new WeakSet<object>();

export class RootErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, error: undefined, attempt: 0 };
  private lastLaunchError: unknown = UNSET_ERROR;

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { failed: true, error };
  }

  componentDidCatch(error: unknown): void {
    recordJsError('render', error);
  }

  private retry = (): void => {
    this.lastLaunchError = UNSET_ERROR;
    this.setState((state) => ({ failed: false, error: undefined, attempt: state.attempt + 1 }));
  };

  private shouldRecordLaunchError(error: unknown): boolean {
    if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
      if (recordedLaunchErrors.has(error)) return false;
      recordedLaunchErrors.add(error);
      return true;
    }
    if (Object.is(this.lastLaunchError, error)) return false;
    this.lastLaunchError = error;
    return true;
  }

  render(): ReactNode {
    if (this.state.failed) {
      if (!launchSettled()) {
        if (this.shouldRecordLaunchError(this.state.error)) {
          recordLaunchJsError('render', this.state.error);
        }
        throw this.state.error;
      }
      return this.props.fallback(this.retry);
    }
    return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
  }
}
