export function localizeSearchLoadEarlierAction(
  action: { visible: boolean; disabled: boolean },
  hasHits: boolean,
  t: (key: string) => string,
) {
  return {
    visible: action.visible,
    disabled: action.disabled,
    accessibilityLabel: t('session.screen.searchLoadEarlierA11y'),
    label: action.disabled
      ? t('session.screen.searchLoadingEarlier')
      : hasHits
        ? t('session.screen.searchContinueEarlier')
        : t('session.screen.searchLoadEarlier'),
  };
}
