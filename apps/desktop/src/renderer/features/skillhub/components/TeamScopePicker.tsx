import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as Popover from '@radix-ui/react-popover';
import { Check, ChevronDown } from 'lucide-react';

import { cn } from '@/lib/utils';

import type { TeamOption } from '../lib/marketDetailViewModel';
import type { PublisherMode } from '../lib/publishForm';

function FieldLabel({ children }: { children: React.ReactNode }) {
  return (
    <label className="block px-0.5 text-13 font-medium text-[var(--settings-section-desc)]">
      {children}
    </label>
  );
}

function GroupLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-2.5 pb-1 pt-2 text-10 text-[var(--text-tertiary)]">
      {children}
    </div>
  );
}

function OptionRow({
  name,
  selected,
  locked,
  lockedTag,
  disabled,
  onToggle,
}: {
  name: string;
  selected: boolean;
  locked?: boolean;
  lockedTag?: string;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled || locked}
      onClick={onToggle}
      className={cn(
        'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm',
        'text-[var(--msg-assistant-text)] transition-colors',
        !disabled && !locked && 'hover:bg-[var(--surface-hover)]',
        disabled && 'cursor-not-allowed opacity-60',
        locked && 'cursor-default opacity-80',
      )}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
        {selected && <Check size={14} strokeWidth={2.25} />}
      </span>
      <span className="min-w-0 truncate">{name}</span>
      {locked && lockedTag && (
        <span className="ml-auto shrink-0 text-10 text-[var(--text-tertiary)]">{lockedTag}</span>
      )}
    </button>
  );
}

function ScopeDropdown({
  summary,
  placeholder,
  disabled,
  children,
}: {
  summary: string | null;
  placeholder: string;
  disabled?: boolean;
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          disabled={disabled}
          className={cn(
            'flex h-10 w-full items-center justify-between gap-2 rounded-full border px-3 text-sm',
            'bg-[var(--settings-input-bg)] text-[var(--settings-input-text)]',
            'border-[var(--settings-input-border)]',
            'focus:outline-none focus:ring-2 focus:ring-[var(--focus-ring-soft)] focus:border-transparent',
            'transition-colors',
            disabled && 'cursor-not-allowed opacity-60',
          )}
        >
          <span className={cn('min-w-0 truncate text-left', !summary && 'text-[var(--settings-input-placeholder)]')}>
            {summary ?? placeholder}
          </span>
          <ChevronDown
            size={14}
            className={cn('shrink-0 text-[var(--settings-section-desc)] transition-transform', open && 'rotate-180')}
          />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="bottom"
          align="start"
          sideOffset={4}
          onOpenAutoFocus={(e) => e.preventDefault()}
          className={cn(
            'z-dropdown max-h-52 w-[var(--radix-popover-trigger-width)] overflow-y-auto rounded-xl border p-1',
            'border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)]',
            '[box-shadow:var(--cmd-palette-shadow)]',
          )}
        >
          {children(() => setOpen(false))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

type PublisherPickerProps = {
  mode: PublisherMode;
  ownerTeamSlug: string;
  deptIds: string[];
  deptNames: string[];
  teams: TeamOption[];
  disabled?: boolean;
  teamChoiceDisabled?: boolean;
  onChange: (next: { mode: PublisherMode; ownerTeamSlug: string }) => void;
};

export function PublisherPicker({
  mode,
  ownerTeamSlug,
  deptIds,
  deptNames,
  teams,
  disabled = false,
  teamChoiceDisabled = false,
  onChange,
}: PublisherPickerProps) {
  const { t } = useTranslation();
  const hasTeamOptions = deptIds.length > 0 || teams.length > 0;

  const choices: Array<{ value: PublisherMode; title: string; desc: string; disabled: boolean }> = [
    {
      value: 'personal',
      title: t('skillhub.publishDialog.publisherPersonal'),
      desc: t('skillhub.publishDialog.publisherPersonalDesc'),
      disabled,
    },
    {
      value: 'team',
      title: t('skillhub.publishDialog.publisherTeam'),
      desc: t('skillhub.publishDialog.publisherTeamDesc'),
      disabled: disabled || !hasTeamOptions || teamChoiceDisabled,
    },
  ];

  const selectedDeptIndex = ownerTeamSlug ? deptIds.indexOf(ownerTeamSlug) : -1;
  const selectedName = ownerTeamSlug
    ? (selectedDeptIndex >= 0
      ? (deptNames[selectedDeptIndex] ?? ownerTeamSlug)
      : (teams.find((team) => team.slug === ownerTeamSlug)?.name ?? ownerTeamSlug))
    : null;

  return (
    <div className="flex flex-col gap-2">
      <FieldLabel>{t('skillhub.publishDialog.publisherLabel')}</FieldLabel>
      <div className="grid grid-cols-2 gap-2">
        {choices.map((choice) => (
          <button
            key={choice.value}
            type="button"
            disabled={choice.disabled}
            onClick={() => onChange({ mode: choice.value, ownerTeamSlug })}
            className={cn(
              'flex flex-col items-start gap-1 rounded-xl border bg-[var(--cmd-palette-bg)] p-3 text-left transition-colors',
              mode === choice.value
                ? 'border-[var(--settings-theme-preview-border-active)]'
                : 'border-[var(--cmd-palette-border)]',
              !choice.disabled && mode !== choice.value && 'hover:border-[var(--file-chip-bg)]',
              choice.disabled && 'cursor-not-allowed opacity-50',
            )}
          >
            <span className="text-sm font-medium text-[var(--msg-assistant-text)]">{choice.title}</span>
            <span className="text-xs leading-[1.4] text-[var(--cmd-palette-item-meta)]">{choice.desc}</span>
          </button>
        ))}
      </div>

      {mode === 'team' ? (
        <div className="flex flex-col gap-1.5 pt-1">
          <FieldLabel>{t('skillhub.publishDialog.publisherTeamSelectLabel')}</FieldLabel>
          <ScopeDropdown
            summary={selectedName}
            placeholder={t('skillhub.publishDialog.publisherTeamPlaceholder')}
            disabled={disabled}
          >
            {(close) => (
              <>
                {deptIds.length > 0 && (
                  <>
                    <GroupLabel>{t('skillhub.publishDialog.extraDeptGroup')}</GroupLabel>
                    {deptIds.map((id, index) => (
                      <OptionRow
                        key={`dept-${id}`}
                        name={deptNames[index] ?? id}
                        selected={ownerTeamSlug === id}
                        onToggle={() => {
                          onChange({ mode: 'team', ownerTeamSlug: id });
                          close();
                        }}
                      />
                    ))}
                  </>
                )}
                {teams.length > 0 && (
                  <>
                    <GroupLabel>{t('skillhub.publishDialog.extraTeamGroup')}</GroupLabel>
                    {teams.map((team) => (
                      <OptionRow
                        key={`team-${team.slug}`}
                        name={team.name}
                        selected={ownerTeamSlug === team.slug}
                        onToggle={() => {
                          onChange({ mode: 'team', ownerTeamSlug: team.slug });
                          close();
                        }}
                      />
                    ))}
                  </>
                )}
              </>
            )}
          </ScopeDropdown>
          <p className="px-0.5 text-xs text-[var(--cmd-palette-item-meta)]">
            {t('skillhub.publishDialog.publisherTeamNote')}
          </p>
        </div>
      ) : null}
    </div>
  );
}

export type AudienceValue = {
  visibleDeptIds: string[];
  sharedTeamSlugs: string[];
};

type AudiencePickerProps = {
  value: AudienceValue;
  deptIds: string[];
  deptNames: string[];
  teams: TeamOption[];
  lockedOwnerSlug?: string;
  disabled?: boolean;
  showLabel?: boolean;
  onChange: (value: AudienceValue) => void;
};

export function AudiencePicker({
  value,
  deptIds,
  deptNames,
  teams,
  lockedOwnerSlug,
  disabled = false,
  showLabel = true,
  onChange,
}: AudiencePickerProps) {
  const { t } = useTranslation();
  const visibleDepts = deptIds.filter((id) => id !== lockedOwnerSlug);
  const visibleTeams = teams.filter((team) => team.slug !== lockedOwnerSlug);
  const lockedDeptIndex = lockedOwnerSlug ? deptIds.indexOf(lockedOwnerSlug) : -1;
  const lockedName = lockedOwnerSlug
    ? (lockedDeptIndex >= 0
      ? (deptNames[lockedDeptIndex] ?? lockedOwnerSlug)
      : (teams.find((team) => team.slug === lockedOwnerSlug)?.name ?? lockedOwnerSlug))
    : null;

  const toggleDept = (id: string) => {
    onChange({
      ...value,
      visibleDeptIds: value.visibleDeptIds.includes(id)
        ? value.visibleDeptIds.filter((deptId) => deptId !== id)
        : [...value.visibleDeptIds, id],
    });
  };

  const toggleTeam = (slug: string) => {
    onChange({
      ...value,
      sharedTeamSlugs: value.sharedTeamSlugs.includes(slug)
        ? value.sharedTeamSlugs.filter((teamSlug) => teamSlug !== slug)
        : [...value.sharedTeamSlugs, slug],
    });
  };

  const summaryNames = [
    ...(lockedName ? [`${lockedName}（${t('skillhub.publishDialog.audienceOwnerTag')}）`] : []),
    ...visibleDepts
      .filter((id) => value.visibleDeptIds.includes(id))
      .map((id) => deptNames[deptIds.indexOf(id)] ?? id),
    ...visibleTeams
      .filter((team) => value.sharedTeamSlugs.includes(team.slug))
      .map((team) => team.name),
  ];

  return (
    <div className="flex flex-col gap-1.5">
      {showLabel ? (
        <FieldLabel>{t('skillhub.publishDialog.audienceLabel')}</FieldLabel>
      ) : null}
      <ScopeDropdown
        summary={summaryNames.length > 0 ? summaryNames.join(t('commonUi.listSeparator')) : null}
        placeholder={t('skillhub.publishDialog.audiencePlaceholder')}
        disabled={disabled}
      >
        {() => (
          <>
            {(lockedName || visibleDepts.length > 0) && (
              <>
                <GroupLabel>{t('skillhub.publishDialog.extraDeptGroup')}</GroupLabel>
                {lockedName && lockedDeptIndex >= 0 && (
                  <OptionRow
                    name={lockedName}
                    selected
                    locked
                    lockedTag={t('skillhub.publishDialog.audienceOwnerTag')}
                    onToggle={() => {}}
                  />
                )}
                {visibleDepts.map((id) => (
                  <OptionRow
                    key={`dept-${id}`}
                    name={deptNames[deptIds.indexOf(id)] ?? id}
                    selected={value.visibleDeptIds.includes(id)}
                    disabled={disabled}
                    onToggle={() => toggleDept(id)}
                  />
                ))}
              </>
            )}
            {((lockedName && lockedDeptIndex < 0) || visibleTeams.length > 0) && (
              <>
                <GroupLabel>{t('skillhub.publishDialog.extraTeamGroup')}</GroupLabel>
                {lockedName && lockedDeptIndex < 0 && (
                  <OptionRow
                    name={lockedName}
                    selected
                    locked
                    lockedTag={t('skillhub.publishDialog.audienceOwnerTag')}
                    onToggle={() => {}}
                  />
                )}
                {visibleTeams.map((team) => (
                  <OptionRow
                    key={`team-${team.slug}`}
                    name={team.name}
                    selected={value.sharedTeamSlugs.includes(team.slug)}
                    disabled={disabled}
                    onToggle={() => toggleTeam(team.slug)}
                  />
                ))}
              </>
            )}
          </>
        )}
      </ScopeDropdown>
      <p className="px-0.5 text-xs text-[var(--settings-source-meta)]">
        {t('skillhub.publishDialog.audienceHint')}
      </p>
    </div>
  );
}
