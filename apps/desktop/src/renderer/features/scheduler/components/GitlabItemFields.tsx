import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import {
  GITLAB_ISSUE_CHANGES,
  GITLAB_PLUGIN_ISSUE_CHANGES,
  parseGitlabItemReference,
  type GitlabIssueChange,
  type GitlabPluginIssueChange,
  type GitlabItemReference,
} from '@cindy/maker-scheduler/github-item';
import { PR_CHANGES, type PrChange } from '@cindy/maker-scheduler/pr-trigger';

const hintClass = 'text-12 leading-relaxed text-[var(--text-secondary)]';

type Problem = 'invalid' | 'ambiguous' | 'needs-link' | 'needs-account';

export function gitlabItemProblem(
  text: string,
  reference: GitlabItemReference | null,
  addressAvailable: boolean,
  mrCanOmitHost = false,
): Problem | null {
  if (!text.trim()) return null;
  if (!reference) return /^\d+$/.test(text.trim()) ? 'ambiguous' : 'invalid';
  if (reference.kind === 'mr' && !mrCanOmitHost && !reference.host) return 'needs-link';
  if (reference.kind === 'issue' && !addressAvailable) return 'needs-account';
  return null;
}

export interface GitlabItemFieldsProps {
  text: string;
  known?: { host?: string; project: string };
  prChange: PrChange;
  issueChange?: GitlabIssueChange;
  addressAvailable: boolean;
  viaPlugin?: boolean;
  mrCanOmitHost?: boolean;
  pluginIssueChange?: GitlabPluginIssueChange;
  onPluginIssueChange?(change: GitlabPluginIssueChange): void;
  applied: boolean;
  onTextChange(text: string): void;
  onResolved(item: GitlabItemReference): void;
  onUnresolved(): void;
  onPrChange(change: PrChange): void;
  onIssueChange(change: GitlabIssueChange): void;
}

export function GitlabItemFields({
  text,
  known,
  prChange,
  issueChange,
  addressAvailable,
  viaPlugin = false,
  mrCanOmitHost = viaPlugin,
  pluginIssueChange,
  onPluginIssueChange,
  applied,
  onTextChange,
  onResolved,
  onUnresolved,
  onPrChange,
  onIssueChange,
}: GitlabItemFieldsProps) {
  const { t } = useTranslation();
  const reference = parseGitlabItemReference(text, known);
  const problem = gitlabItemProblem(text, reference, addressAvailable, mrCanOmitHost);
  const usable = reference && !problem ? reference : null;
  const key = usable
    ? `${usable.host ?? ''}/${usable.project}${usable.kind === 'mr' ? '!' : '#'}${usable.number}:${mrCanOmitHost ? 'p' : 'l'}`
    : `raw:${text}:${mrCanOmitHost ? 'p' : 'l'}`;
  const callbacks = useRef({ onResolved, onUnresolved });
  callbacks.current = { onResolved, onUnresolved };
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      if (applied) return;
    }
    if (usable) callbacks.current.onResolved(usable);
    else callbacks.current.onUnresolved();
  }, [key]);

  const summary = usable
    ? `${t(`scheduler.editor.webhook.item.${usable.kind === 'mr' ? 'mr' : 'issue'}`, { number: usable.number })} · ${usable.project}`
    : null;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <FormField
        label={t('scheduler.editor.webhook.gitlabItem.label')}
        hint={summary ?? t('scheduler.editor.webhook.gitlabItem.hint')}
        error={problem ? t(`scheduler.editor.webhook.gitlabItem.errors.${problem}`) : undefined}
      >
        {(control) => (
          <Input {...control} value={text} onChange={(value) => {
            first.current = false;
            onTextChange(value);
            const next = parseGitlabItemReference(value, known);
            if (next && !gitlabItemProblem(value, next, addressAvailable, mrCanOmitHost)) callbacks.current.onResolved(next);
            else callbacks.current.onUnresolved();
          }}
            placeholder={t('scheduler.editor.webhook.gitlabItem.placeholder')} spellCheck={false} />
        )}
      </FormField>
      {usable?.kind === 'mr' && (
        <>
          <FormField label={t('scheduler.prTrigger.condition')}>
            {(control) => <Select {...control} label={t('scheduler.prTrigger.condition')} value={prChange}
              options={PR_CHANGES.map((value) => ({ value, label: t(`scheduler.editor.webhook.gitlabItem.mrChange.${value}`) }))}
              onValueChange={(value) => onPrChange(value as PrChange)} />}
          </FormField>
          <p className={hintClass}>{t(viaPlugin ? 'scheduler.editor.webhook.gitlabItem.mrPluginHint' : 'scheduler.editor.webhook.gitlabItem.mrHint')}</p>
        </>
      )}
      {usable?.kind === 'issue' && viaPlugin && (
        <>
          <FormField label={t('scheduler.prTrigger.condition')}>
            {(control) => <Select {...control} label={t('scheduler.prTrigger.condition')} value={pluginIssueChange ?? 'any'}
              options={GITLAB_PLUGIN_ISSUE_CHANGES.map((value) => ({ value, label: t(`scheduler.editor.webhook.gitlabItem.issueChange.${value}`) }))}
              onValueChange={(value) => onPluginIssueChange?.(value as GitlabPluginIssueChange)} />}
          </FormField>
          <p className={hintClass}>{t('scheduler.editor.webhook.gitlabItem.issuePluginHint')}</p>
        </>
      )}
      {usable?.kind === 'issue' && !viaPlugin && (
        <>
          <FormField label={t('scheduler.prTrigger.condition')}>
            {(control) => <Select {...control} label={t('scheduler.prTrigger.condition')} value={issueChange ?? 'any'}
              options={GITLAB_ISSUE_CHANGES.map((value) => ({ value, label: t(`scheduler.editor.webhook.gitlabItem.issueChange.${value}`) }))}
              onValueChange={(value) => onIssueChange(value as GitlabIssueChange)} />}
          </FormField>
          <p className={hintClass}>{t('scheduler.editor.webhook.gitlabItem.issueHint')}</p>
        </>
      )}
    </div>
  );
}
