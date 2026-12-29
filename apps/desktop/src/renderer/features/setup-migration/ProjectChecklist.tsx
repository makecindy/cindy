import { useTranslation } from 'react-i18next';
import type { ProjectCopyReport } from '@cindy/device-link';
import type { SetupMigrationChecklistItem } from '../../../shared/setupMigration';
import { Checkbox } from '@/components/ui/checkbox';
import { checklistItemTitle } from './SetupMigrationChecklist';

export function ProjectChecklist({ reports, dependencies }: {
  reports: ProjectCopyReport[];
  dependencies: SetupMigrationChecklistItem[];
}) {
  const { t } = useTranslation();
  const found = new Set<string>();
  const install = new Set<string>();
  const signIn = new Set<string>();
  const review = new Set<string>();
  for (const report of reports) {
    const env = report.environment;
    for (const name of env?.found ?? []) found.add(name);
    for (const name of report.missingTools ?? []) install.add(name);
    if (env?.targetCli) found.add(t('setupMigration.projects.audit.feishu'));
    if (env?.sourceCli && !env.targetCli) install.add(t('setupMigration.projects.audit.feishu'));
    if (report.modelRequired) review.add(t('taskMigration.errors.MIGRATION_TARGET_MODEL_UNAVAILABLE'));
    if (report.verification !== 'verified' || !report.complete) review.add(report.source);
  }
  for (const name of install) found.delete(name);
  for (const item of dependencies) {
    if (item.done) continue;
    const group = item.kind === 'provider-sign-in' || item.kind === 'im-channel' ? signIn :
      ['local-model', 'local-mcp', 'plugin-setup'].includes(item.kind) ? install : review;
    group.add(checklistItemTitle(t, item));
  }
  for (const key of ['mcp', 'cli', 'login', 'keys'] as const) review.add(t('setupMigration.projects.' + key));
  if (!reports.length) return null;
  return (
    <fieldset className="space-y-2">
      <legend className="font-medium">{t('setupMigration.projects.checks')}</legend>
      {found.size > 0 && (
        <p>{t('setupMigration.projects.audit.commands', { names: [...found].join(', ') })}</p>
      )}
      {Object.entries({ install, signIn, review }).map(([key, items]) => items.size ? (
        <div key={key} className="space-y-1">
          <strong>{t('setupMigration.projects.audit.' + key)}</strong>
          {[...items].map(item => (
            <label key={item} className="flex items-start gap-2 break-words">
              <Checkbox />
              {item}
            </label>
          ))}
        </div>
      ) : null)}
    </fieldset>
  );
}
