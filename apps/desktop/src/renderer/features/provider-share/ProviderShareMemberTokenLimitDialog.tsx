import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  isProviderManagementOutdated,
  providerShareManagementCommand,
} from '@/features/provider-group/providerManagement';

import {
  formatMemberTokenLimitInput,
  parseMemberTokenLimitInput,
  type MemberTokenLimitUnit,
  type ProviderShareMemberTokenLimit,
  type ProviderShareMemberTokenLimitView,
} from '../../../shared/providerShareBudget';
import {
  ProviderShareDialog,
  ProviderShareDialogFooter,
  ProviderShareDialogTitle,
} from './ProviderShareDialog';
import { formatShareTokens } from './providerShareFormat';

const key = 'providerShare.memberTokenLimit.';

export function ProviderShareMemberTokenLimitDialog({
  providerId,
  deviceId,
  memberId,
  memberName,
  returnFocusTo,
  onClose,
  onSaved,
}: {
  providerId: string;
  deviceId?: string;
  memberId: string;
  memberName: string;
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
  onSaved?: (next: ProviderShareMemberTokenLimitView) => void;
}) {
  const { t } = useTranslation();
  useOptionalAuthUser();
  const owner = getDataOwnerGeneration();
  const [view, setView] = useState<ProviderShareMemberTokenLimitView | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [amountText, setAmountText] = useState('');
  const [unit, setUnit] = useState<MemberTokenLimitUnit>('M');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const checkboxRef = useRef<HTMLInputElement>(null);
  const sequence = useRef(0);
  const inFlight = useRef(false);

  useEffect(() => {
    let active = true;
    const request = ++sequence.current;
    setView(null);
    setError(null);
    void providerShareManagementCommand(
      { action: 'get-member-token-limit', providerId, memberId },
      deviceId,
    ).then(
      (next) => {
        if (!active || request !== sequence.current || !isDataOwnerGenerationCurrent(owner)) return;
        if (next?.version !== 1) {
          setError(key + 'needsUpdate');
          return;
        }
        setView(next);
        if (next.tokenLimit?.enabled) {
          const formatted = formatMemberTokenLimitInput(next.tokenLimit.maxTokens);
          setEnabled(true);
          setAmountText(formatted.value);
          setUnit(formatted.unit);
        } else {
          setEnabled(false);
          setAmountText('');
          setUnit('M');
        }
        setError(null);
      },
      (reason) => {
        if (active && request === sequence.current && isDataOwnerGenerationCurrent(owner)) {
          setError(key + (isProviderManagementOutdated(reason) ? 'needsUpdate' : 'loadFailed'));
        }
      },
    );
    return () => {
      active = false;
    };
  }, [providerId, deviceId, memberId, owner]);

  const parsedTokens = enabled ? parseMemberTokenLimitInput(amountText, unit) : null;
  const usedTokens = view?.status.usedTokens ?? null;
  const wouldPauseOnSave = enabled
    && parsedTokens !== null
    && (usedTokens === null ? view?.status.state === 'unavailable' : usedTokens >= parsedTokens);

  const save = async () => {
    if (!view || inFlight.current) return;
    let tokenLimit: ProviderShareMemberTokenLimit | null = null;
    if (enabled) {
      if (parsedTokens === null) {
        setError(key + 'invalid');
        return;
      }
      tokenLimit = {
        basis: 'member-input-output-30d',
        enabled: true,
        maxTokens: parsedTokens,
      };
    }
    inFlight.current = true;
    setSaving(true);
    setError(null);
    const request = ++sequence.current;
    try {
      const next = await providerShareManagementCommand(
        { action: 'set-member-token-limit', providerId, memberId, tokenLimit },
        deviceId,
      );
      if (request === sequence.current && isDataOwnerGenerationCurrent(owner)) {
        if (next?.version !== 1) {
          setError(key + 'needsUpdate');
          return;
        }
        if (onSaved) onSaved(next);
        else onClose();
      }
    } catch (reason) {
      if (request === sequence.current && isDataOwnerGenerationCurrent(owner)) {
        setError(key + (isProviderManagementOutdated(reason) ? 'needsUpdate' : 'saveFailed'));
      }
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  const unitOptions: Array<{ value: MemberTokenLimitUnit; label: string }> = [
    { value: 'M', label: t(key + 'unitM') },
    { value: 'B', label: t(key + 'unitB') },
    { value: 'K', label: t(key + 'unitK') },
    { value: 'token', label: t(key + 'unitToken') },
  ];

  return (
    <ProviderShareDialog
      open
      busy={saving}
      returnFocusTo={returnFocusTo}
      initialFocusRef={enabled ? inputRef : checkboxRef}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      maxWidth={480}
    >
      <ProviderShareDialogTitle className="shrink-0">
        {view?.providerName ? `${view.providerName} · ` : ''}
        {t(key + 'title')}
      </ProviderShareDialogTitle>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <p className="mt-2 text-13 leading-[1.5] text-[var(--confirm-desc)]">
          {t(key + 'description', { name: memberName })}
        </p>

        <div className="mt-4 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3.5 py-3">
          {view ? (
            <>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-12 text-[var(--text-secondary)]">
                  {t(key + 'currentUsedLabel')}
                </span>
                <span
                  role="status"
                  className="text-14 font-medium tabular-nums text-[var(--text-primary)]"
                >
                  {view.status.state === 'recorded' && view.status.usedTokens !== null
                    ? formatShareTokens(view.status.usedTokens)
                    : t(key + (view.status.state === 'empty' ? 'empty' : 'unavailable'))}
                </span>
              </div>
              <p className="mt-1 text-11 leading-[1.5] text-[var(--text-tertiary)] tabular-nums">
                {t(key + 'window', {
                  start: view.status.windowStart,
                  end: view.status.windowEnd,
                })}
              </p>
            </>
          ) : (
            <p role="status" className="text-12 text-[var(--text-secondary)]">
              {t(key + 'loading')}
            </p>
          )}
        </div>

        <label className="mt-4 flex min-h-9 items-center gap-2 text-13 leading-[1.5] text-[var(--text-primary)]">
          <Checkbox
            ref={checkboxRef}
            checked={enabled}
            disabled={!view || saving}
            onChange={(event) => {
              setEnabled(event.target.checked);
              setError(null);
            }}
          />
          {t(key + 'enable')}
        </label>

        {enabled && (
          <div className="mt-3 space-y-2">
            <label
              htmlFor="provider-share-member-token-limit-value"
              className="block text-13 font-medium leading-[1.5] text-[var(--text-primary)]"
            >
              {t(key + 'maxTokens')}
            </label>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <Input
                  inputRef={inputRef}
                  id="provider-share-member-token-limit-value"
                  type="text"
                  inputMode="decimal"
                  size="md"
                  className="tabular-nums"
                  placeholder={t(key + 'placeholder')}
                  value={amountText}
                  disabled={!view || saving}
                  onChange={(value) => {
                    setAmountText(value);
                    setError(null);
                  }}
                />
              </div>
              <Select
                label={t(key + 'unitLabel')}
                size="compact"
                width="xs"
                value={unit}
                disabled={!view || saving}
                options={unitOptions}
                onValueChange={(next) => {
                  setUnit(next as MemberTokenLimitUnit);
                  setError(null);
                }}
              />
            </div>
            {wouldPauseOnSave && (
              <p role="status" className="text-12 leading-[1.5] text-[var(--text-secondary)]">
                {t(key + 'pausedOnSave')}
              </p>
            )}
          </div>
        )}

        <p className="mt-3 text-12 leading-[1.5] text-[var(--text-secondary)]">
          {t(key + 'enforcement')}
        </p>

        {error && <ErrorNotice role="alert" className="mt-3" message={t(error)} />}

        <ProviderShareDialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={saving}
            onClick={onClose}
          >
            {t('settings.providers.button.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!view || saving}
          >
            {t('settings.providers.custom.save')}
          </Button>
        </ProviderShareDialogFooter>
      </form>
    </ProviderShareDialog>
  );
}
