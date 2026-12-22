import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ChevronDown, Search } from 'lucide-react';

import { SCRIPT_CAPABILITIES, type ScriptCapability } from '@cindy/maker-scheduler/types';
import { Checkbox } from '@/components/ui/checkbox';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

interface Props {
  value: ScriptCapability[];
  onChange: (next: ScriptCapability[]) => void;
  deviceId?: string | null;
}

type CapabilityRuntimeState = 'ok' | 'ghost-missing' | 'ghost-asleep';
interface CapabilityRuntimeStatus {
  state: CapabilityRuntimeState;
  ghostName?: string;
}

export function ScriptCapabilityMultiSelect({ value, onChange, deviceId = null }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [runtimeStatuses, setRuntimeStatuses] = useState<Record<string, CapabilityRuntimeStatus>>({});
  useEffect(() => {
    let cancelled = false;
    const read = deviceId
      ? (window.electronAPI?.deviceLink?.invoke?.(
          deviceId,
          'maker:schedule:script-capability-status',
          [],
        ) as Promise<{ statuses: Array<{ capability: string; state: CapabilityRuntimeState; ghostName?: string }> }> | undefined)
      : window.electronAPI.maker.schedule.scriptCapabilityStatus();
    if (!read) {
      setRuntimeStatuses({});
      return;
    }
    read
      .then((result) => {
        if (cancelled) return;
        const next: Record<string, CapabilityRuntimeStatus> = {};
        for (const s of result?.statuses ?? []) {
          next[s.capability] = { state: s.state, ghostName: s.ghostName };
        }
        setRuntimeStatuses(next);
      })
      .catch(() => {
        if (!cancelled) setRuntimeStatuses({});
      });
    return () => {
      cancelled = true;
    };
  }, [deviceId]);

  const options = useMemo(
    () =>
      SCRIPT_CAPABILITIES.map((id) => {
        const key = id.replace('.', '_');
        return {
          id,
          label: t(`scheduler.editor.script.capabilities.${key}`, { defaultValue: id }),
          desc: t(`scheduler.editor.script.capabilityDescs.${key}`, { defaultValue: '' }),
        };
      }),
    [t],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.id.toLowerCase().includes(q) ||
        o.label.toLowerCase().includes(q) ||
        o.desc.toLowerCase().includes(q),
    );
  }, [query, options]);

  const toggle = (id: ScriptCapability) => {
    onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id]);
  };

  const labelById = useMemo(() => new Map(options.map((o) => [o.id, o.label])), [options]);
  const summary = value.length
    ? value.map((id) => labelById.get(id) ?? id).join(', ')
    : t('scheduler.editor.script.capabilitiesPlaceholder');

  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) setQuery('');
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t('scheduler.editor.script.capabilitiesLabel')}
          className={cn(
            'flex h-10 w-full items-center justify-between gap-2 rounded-full border border-[var(--settings-input-border)] bg-transparent px-4 text-sm',
            value.length
              ? 'text-[var(--settings-input-text)]'
              : 'text-[var(--settings-input-placeholder)]',
          )}
        >
          <span className="truncate text-left">{summary}</span>
          <ChevronDown size={14} className="shrink-0 opacity-60" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        className={cn(
          'w-[var(--radix-popover-trigger-width)] rounded-xl border border-[var(--cmd-palette-border)] bg-popover p-0 text-popover-foreground',
          'shadow-[shadow:var(--shadow-menu)]',
        )}
      >
        <div className="flex items-center gap-2 border-b border-[var(--cmd-palette-border)] px-3 py-2">
          <Search size={13} className="shrink-0 text-[var(--cmd-palette-item-meta)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('scheduler.editor.script.capabilitiesSearch')}
            className="h-6 w-full bg-transparent text-xs text-[var(--settings-input-text)] placeholder-[var(--settings-input-placeholder)] outline-none"
          />
        </div>
        <div className="max-h-[220px] overflow-y-auto p-1">
          {filtered.length === 0 && (
            <div className="px-3 py-2 text-xs text-[var(--cmd-palette-item-meta)]">
              {t('scheduler.editor.script.capabilitiesEmpty')}
            </div>
          )}
          {filtered.map((option) => {
            const selected = value.includes(option.id);
            const status = runtimeStatuses[option.id];
            const warn = status && status.state !== 'ok' ? status : null;
            return (
              <label
                key={option.id}
                className={cn(
                  'flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                  'hover:bg-[var(--confirm-btn-secondary-hover)]',
                )}
              >
                <Checkbox
                  className="mt-0.5"
                  checked={selected}
                  onChange={() => toggle(option.id)}
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-xs font-medium text-[var(--msg-assistant-text)]">{option.label}</span>
                  {option.desc && (
                    <span className="text-11 leading-[1.4] text-[var(--cmd-palette-item-meta)]">{option.desc}</span>
                  )}
                  {warn && (
                    <span className="flex items-center gap-1 text-11 leading-[1.4] text-[var(--error-fg)]">
                      <AlertTriangle size={11} className="shrink-0" />
                      {t(`scheduler.editor.script.capabilityWarn.${warn.state === 'ghost-missing' ? 'ghostMissing' : 'ghostAsleep'}`, {
                        name: warn.ghostName ?? '',
                      })}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
