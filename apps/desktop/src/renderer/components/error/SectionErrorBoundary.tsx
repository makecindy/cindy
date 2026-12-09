import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { DiagnosticUploadButton } from '@/components/log-support/DiagnosticUploadButton';
import { ErrorNotice } from '@/components/ui/error-notice';
import { createLogger } from '@/lib/logger';
import { reportRendererUnknownError } from '@/lib/rendererErrorCapture';
import { cn } from '@/lib/utils';

const log = createLogger('section-error-boundary');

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

function SectionCrashCard({
  error,
  compact,
  onRetry,
}: {
  error: NormalizedError;
  compact: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className={cn('flex flex-1 items-center justify-center overflow-y-auto', compact ? 'p-2' : 'p-6')}>
      <ErrorNotice
        className="w-full max-w-md"
        message={t('appError.title')}
        description={t('appError.description')}
        details={error.stack ?? error.message}
        actions={
          <>
            <Button size="sm" compact onClick={onRetry}>
              <RotateCcw size={13} />
              {t('appError.reload')}
            </Button>
            <DiagnosticUploadButton compact />
          </>
        }
      />
    </div>
  );
}

interface SectionErrorBoundaryProps {
  children: ReactNode;
  source: string;
  resetKey?: string | number;
  compact?: boolean;
}

interface SectionErrorBoundaryState {
  error: NormalizedError | null;
}

export class SectionErrorBoundary extends Component<
  SectionErrorBoundaryProps,
  SectionErrorBoundaryState
> {
  state: SectionErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): SectionErrorBoundaryState {
    return { error: normalizeError(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const { message, stack } = normalizeError(error);
    reportRendererUnknownError({
      code: 'SECTION_RENDER_CRASH',
      severity: 'error',
      component: this.props.source,
      error,
    });
    log.error('section render crashed', {
      source: this.props.source,
      message,
      stack,
      componentStack: info.componentStack ?? undefined,
    });
  }

  componentDidUpdate(prevProps: SectionErrorBoundaryProps): void {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <SectionCrashCard
          error={this.state.error}
          compact={this.props.compact === true}
          onRetry={this.handleRetry}
        />
      );
    }
    return this.props.children;
  }
}
