import { ErrorNotice } from '@/components/ui/error-notice';
import { Button } from '@/components/ui/button';
import { DiagnosticUploadButton } from '@/components/log-support/DiagnosticUploadButton';

import { useTranslation } from 'react-i18next';
import { RotateCcw, House } from 'lucide-react';

import { cn } from '@/lib/utils';
import { clearLastView } from '@/features/cc-agent/lib/lastViewStore';

export function AppCrashScreen({
  message,
  stack,
  variant = 'fullscreen',
  onDiagnose,
}: {
  message: string;
  stack?: string;
  variant?: 'fullscreen' | 'section';
  onDiagnose?: () => void;
}) {
  const { t } = useTranslation();

  const handleReload = () => {
    window.location.reload();
  };

  const handleBackHome = () => {
    clearLastView();
    window.location.hash = '#/cc-agent';
    window.location.reload();
  };

  return (
    <div
      className={cn(
        'flex items-center justify-center',
        variant === 'fullscreen'
          ? 'h-screen w-screen bg-[hsl(var(--background))]'
          : 'h-full w-full',
      )}
    >
      <ErrorNotice
        className="mx-6 w-full max-w-md"
        message={t('appError.title')}
        description={t('appError.description')}
        details={stack ?? message}
        onDiagnose={onDiagnose}
        actions={
          <>
            <Button size="sm" compact onClick={handleReload}>
              <RotateCcw size={13} />
              {t('appError.reload')}
            </Button>
            <Button variant="secondary" size="sm" compact onClick={handleBackHome}>
              <House size={13} />
              {t('appError.backHome')}
            </Button>
            <DiagnosticUploadButton compact />
          </>
        }
      />
    </div>
  );
}
