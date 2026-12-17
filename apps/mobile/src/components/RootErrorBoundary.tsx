import { Component, Fragment, type ReactNode } from 'react';
import { launchSettled, recordJsError } from '@/debug/jsErrorGuard';

type Props = {
  children: ReactNode;
  fallback: (retry: () => void) => ReactNode;
};
type State = { failed: boolean; error: unknown; attempt: number };

export class RootErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, error: undefined, attempt: 0 };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { failed: true, error };
  }

  componentDidCatch(error: unknown): void {
    recordJsError('render', error);
  }

  private retry = (): void => {
    this.setState((state) => ({ failed: false, error: undefined, attempt: state.attempt + 1 }));
  };

  render(): ReactNode {
    if (this.state.failed) {
      if (!launchSettled()) throw this.state.error;
      return this.props.fallback(this.retry);
    }
    return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
  }
}
