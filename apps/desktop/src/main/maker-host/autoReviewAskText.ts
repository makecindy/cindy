export type AutoReviewHostAsk = 'noRequest' | 'guestNoRequest' | 'guestMemory';

export function createAutoReviewAskText(t: (key: string) => string): (ask: AutoReviewHostAsk) => string {
  return (ask) => {
    switch (ask) {
      case 'noRequest':
        return t('logic.autoReviewAsk.noRequest');
      case 'guestNoRequest':
        return t('logic.autoReviewAsk.guestNoRequest');
      case 'guestMemory':
        return t('logic.autoReviewAsk.guestMemory');
    }
  };
}
