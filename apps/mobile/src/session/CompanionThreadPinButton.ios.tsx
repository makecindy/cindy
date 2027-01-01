import type { ComponentProps } from 'react';
import { NativeChromeButton } from '@/platform/chrome/NativeChromeButton.ios';
import type { CompanionThreadPinButton as FallbackButton } from './CompanionThreadPinButton';

export function CompanionThreadPinButton({ pinned, label, disabled, onPress }: ComponentProps<typeof FallbackButton>) {
  return (
    <NativeChromeButton testID="companion.thread.pin" systemImage={pinned ? 'pin.fill' : 'pin'}
      label={label} disabled={disabled} onPress={onPress} />
  );
}
