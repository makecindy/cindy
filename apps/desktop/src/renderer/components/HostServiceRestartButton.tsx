import { useTranslation } from 'react-i18next';

import { Button, type ButtonProps } from '@/components/ui/button';
import { useHostServiceRestart } from '@/hooks/useHostServiceRestart';

type HostServiceRestartButtonProps = Omit<ButtonProps, 'onClick' | 'loading' | 'children' | 'type'> & {
  labelKey?: string;
};

export function HostServiceRestartButton({
  labelKey = 'settings.hostServiceRestart.action',
  disabled,
  variant = 'secondary',
  size = 'xs',
  ...props
}: HostServiceRestartButtonProps) {
  const { t } = useTranslation();
  const control = useHostServiceRestart();
  if (!control) return null;
  return (
    <Button
      {...props}
      type="button"
      variant={variant}
      size={size}
      loading={control.pending}
      disabled={disabled || control.pending}
      onClick={() => void control.restart()}
    >
      {control.pending ? t('settings.hostServiceRestart.pending') : t(labelKey)}
    </Button>
  );
}
