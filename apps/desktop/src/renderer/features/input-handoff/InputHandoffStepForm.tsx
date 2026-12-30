import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type {
  InputHandoffAction,
  InputHandoffControl,
  InputHandoffSnapshot,
  InputHandoffValues,
} from '@cindy/device-link';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import {
  autoCompleteFor,
  inputHandoffPlaceKind,
  inputModeFor,
  inputTypeFor,
  textFields,
  type InputHandoffTextControl,
} from './inputHandoffModel';

export interface InputHandoffStepFormProps {
  open: boolean;
  formId: string;
  snapshot: InputHandoffSnapshot;
  busy: boolean;
  inputBlocked: boolean;
  plainDraft: InputHandoffValues;
  onPlainChange: (id: string, value: string) => void;
  onSubmit: (draft: InputHandoffValues, action: InputHandoffAction) => Promise<boolean>;
  onStart?: () => void;
}

const FIELD_ATTR = 'data-input-handoff-field';
export const CONTINUE_ATTR = 'data-input-handoff-continue';

export function InputHandoffStepForm({
  open,
  formId,
  snapshot,
  busy,
  inputBlocked,
  plainDraft,
  onPlainChange,
  onSubmit,
  onStart,
}: InputHandoffStepFormProps) {
  const [transient, setTransient] = useState<InputHandoffValues>({});
  const started = useRef(false);
  useLayoutEffect(() => {
    if (open) return;
    started.current = false;
    setTransient({});
  }, [open]);
  const isTerminal = inputHandoffPlaceKind(snapshot) === 'terminal';
  const keepDraft = (control: InputHandoffTextControl) => !isTerminal && control.contentType === 'text';
  const set = (control: InputHandoffTextControl, value: string) => {
    if (!open) return;
    if (!started.current) {
      started.current = true;
      onStart?.();
    }
    if (keepDraft(control)) onPlainChange(control.id, value);
    else setTransient((d) => ({ ...d, [control.id]: value }));
  };
  const disabled = busy || inputBlocked;
  const fields = textFields(snapshot);
  const lastField = fields.at(-1)?.id;

  const onFormSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const inputs = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(`[${FIELD_ATTR}]`));
    const at = inputs.indexOf(document.activeElement as HTMLElement);
    const continued = (event.nativeEvent as SubmitEvent).submitter?.hasAttribute(CONTINUE_ATTR) === true;
    if (!continued && at >= 0 && at < inputs.length - 1) {
      inputs[at + 1].focus();
      return;
    }
    if (!open || disabled || fields.length === 0) return;
    const values = isTerminal ? transient : { ...transient, ...plainDraft };
    if (await onSubmit(values, { kind: 'submit' })) setTransient({});
  };

  return (
    <form id={formId} onSubmit={(event) => void onFormSubmit(event)} autoComplete="on" noValidate>
      <div className="flex flex-col gap-3">
        {snapshot.controls.map((control) =>
          control.kind === 'note' ? (
            <StepNote key={control.id} control={control} />
          ) : (
            <InputHandoffTextField
              key={control.id}
              control={control}
              open={open}
              value={(keepDraft(control) ? plainDraft : transient)[control.id] ?? ''}
              disabled={disabled}
              last={control.id === lastField}
              autoFocus={control.id === fields[0]?.id}
              onChange={(v) => set(control, v)}
            />
          ),
        )}
      </div>
      <button type="submit" className="sr-only" tabIndex={-1} aria-hidden disabled={disabled} />
    </form>
  );
}

function StepNote({ control }: { control: Extract<InputHandoffControl, { kind: 'note' }> }) {
  return (
    <p role="alert" className="text-13 text-[var(--error-fg)] [overflow-wrap:anywhere]">
      {control.text}
    </p>
  );
}

export function InputHandoffTextField({
  control,
  value,
  disabled,
  open = true,
  last = true,
  autoFocus,
  onChange,
}: {
  control: InputHandoffTextControl;
  value: string;
  disabled: boolean;
  open?: boolean;
  last?: boolean;
  autoFocus?: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(false);
  if (!open && revealed) setRevealed(false);
  const password = control.contentType === 'password';
  const label = control.label || t(
    control.contentType === 'password' ? 'inputHandoff.passwordField'
      : control.contentType === 'one-time-code' ? 'inputHandoff.codeField'
      : 'inputHandoff.unnamedField',
  );
  const suggestions = control.suggestions ?? [];
  const listId = suggestions.length > 0 ? `input-handoff-${control.id}-options` : undefined;
  return (
    <FormField label={label} hint={control.filled ? t('inputHandoff.filledHint') : undefined}>
      {(field) =>
        control.multiline ? (
          <Textarea
            id={field.id}
            aria-describedby={field['aria-describedby']}
            data-input-handoff-field=""
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            value={value}
            placeholder={control.placeholder}
            disabled={disabled}
            rows={3}
            onChange={onChange}
          />
        ) : (
          <>
            <Input
              id={field.id}
              aria-describedby={field['aria-describedby']}
              data-input-handoff-field=""
              size="md"
              type={password && revealed ? 'text' : inputTypeFor(control)}
              autoFocus={autoFocus}
              name={control.contentType === 'text' ? control.id : control.contentType}
              autoComplete={autoCompleteFor(control)}
              inputMode={inputModeFor(control)}
              enterKeyHint={last ? 'go' : 'next'}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              list={listId}
              value={value}
              placeholder={control.placeholder}
              disabled={disabled}
              onChange={onChange}
              trailing={
                password ? (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-pressed={revealed}
                    aria-label={t(revealed ? 'inputHandoff.action.hidePassword' : 'inputHandoff.action.showPassword')}
                    onClick={() => setRevealed((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 rounded-full text-[var(--text-tertiary)] transition-colors enabled:hover:text-[var(--text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-60"
                  >
                    {revealed ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
                  </button>
                ) : undefined
              }
            />
            {listId && (
              <datalist id={listId}>
                {suggestions.map((o) => (
                  <option key={o.id} value={o.label} />
                ))}
              </datalist>
            )}
          </>
        )
      }
    </FormField>
  );
}
