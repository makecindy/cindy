import * as React from 'react';
import { RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Button, type ButtonProps } from './button';
import { Tip } from './tooltip';

type ResetButtonBaseProps = Omit<ButtonProps, 'variant' | 'tone' | 'size' | 'compact' | 'children'>;

export interface RestoreDefaultButtonProps extends ResetButtonBaseProps {
  label?: string;
}

export const RestoreDefaultButton = React.forwardRef<HTMLButtonElement, RestoreDefaultButtonProps>(
  function RestoreDefaultButton({ label, className, ...props }, ref) {
    const { t } = useTranslation();
    const text = label ?? t('settings.defaults.restore');
    return (
      <Tip text={text} side="top">
        <Button
          ref={ref}
          variant="secondary"
          tone="quiet"
          size="sm"
          className={cn('w-7 px-0', className)}
          aria-label={text}
          {...props}
        >
          <RotateCcw size={15} aria-hidden />
        </Button>
      </Tip>
    );
  },
);

export interface ResetGroupButtonProps extends ResetButtonBaseProps {
  label: string;
  tip?: string;
}

export const ResetGroupButton = React.forwardRef<HTMLButtonElement, ResetGroupButtonProps>(
  function ResetGroupButton({ label, tip, ...props }, ref) {
    return (
      <Tip text={tip}>
        <Button ref={ref} variant="secondary" size="sm" compact {...props}>
          <RotateCcw size={14} aria-hidden />
          {label}
        </Button>
      </Tip>
    );
  },
);
