import { useTranslation } from 'react-i18next';
import type { VoicePreviewSelection } from './mobileVoiceSettingsModel';
import { useMobileVoiceCallState } from './mobileVoiceCallStore';
import type { VoiceChoiceSheetContent } from './VoiceChoiceSheet';

export function useVoicePreviewContent({ deviceId, online, supported }: {
  deviceId: string | undefined;
  online: boolean;
  supported: boolean | undefined;
}) {
  const { t } = useTranslation();
  const { snapshot } = useMobileVoiceCallState();
  const calling = !['idle', 'paused', 'error'].includes(snapshot.phase);

  return (
    selectionFor: (id: string) => VoicePreviewSelection | null,
  ): Pick<VoiceChoiceSheetContent, 'note' | 'preview'> => {
    if (!deviceId || !online || !supported) return {};
    return calling
      ? { note: t('settings.voice.previewAfterCall') }
      : { note: t('settings.voice.previewCost'), preview: { deviceId, selectionFor } };
  };
}
