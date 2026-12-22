import { useTranslation } from 'react-i18next';

import { VoiceInputStatusNotice } from './VoiceInputStatusNotice';

export interface FieldVoiceInputNoticeProps {
  error: string | null;
  speakerFiltered?: boolean;
  onRetry?: () => void;
  retryDisabled?: boolean;
  className?: string;
  maxWidthClassName?: string;
}

export function FieldVoiceInputNotice({
  error,
  speakerFiltered = false,
  onRetry,
  retryDisabled = false,
  className,
  maxWidthClassName,
}: FieldVoiceInputNoticeProps) {
  const { t } = useTranslation();
  if (error) {
    return (
      <VoiceInputStatusNotice
        message={error}
        actionLabel={onRetry ? t('voiceInputOverlay.retryRecognition') : undefined}
        onAction={onRetry}
        actionDisabled={retryDisabled}
        className={className}
        maxWidthClassName={maxWidthClassName}
      />
    );
  }
  if (speakerFiltered) {
    return (
      <VoiceInputStatusNotice
        tone="info"
        message={t('voiceInputOverlay.speakerFiltered')}
        className={className}
        maxWidthClassName={maxWidthClassName}
      />
    );
  }
  return null;
}
