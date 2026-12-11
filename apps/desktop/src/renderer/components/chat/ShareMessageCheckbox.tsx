import { useTranslation } from 'react-i18next';

import { Checkbox } from '@/components/ui/checkbox';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';
import { shareSelectionStore, useIsMessageSelected } from './shareSelectionStore';

export function ShareMessageCheckbox({ clientId }: { clientId: string }) {
  const { t } = useTranslation();
  const selected = useIsMessageSelected(clientId);

  return (
    <label
      {...{ [SHARE_EXCLUDE_ATTR]: '' }}
      onClick={(e) => e.stopPropagation()}
      className="absolute -left-8 top-[2px] z-raised flex size-5 shrink-0 cursor-pointer items-center justify-center"
    >
      <Checkbox
        shape="circle"
        size={20}
        checked={selected}
        aria-label={t('chat.shareImage.checkboxLabel')}
        onChange={() => shareSelectionStore.toggle(clientId)}
      />
    </label>
  );
}
