import { Input, type InputProps } from '@/components/ui/input';
import { cn } from '@/lib/utils';

const LEGACY_INPUT_CHROME =
  'text-[var(--settings-input-text)] placeholder:text-[var(--settings-input-placeholder)] border-[var(--settings-input-border)] focus:border-[var(--settings-input-border-focus)]';

export function SettingsTextInput({ inputClassName, ...props }: InputProps) {
  return <Input {...props} inputClassName={cn(LEGACY_INPUT_CHROME, inputClassName)} />;
}

export type {
  InputSize as SettingsTextInputSize,
  InputSurface as SettingsTextInputSurface,
} from '@/components/ui/input';
