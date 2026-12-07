import { useTranslation } from 'react-i18next';
import { useFileContent } from './hooks/useFileContent';
import { basename, fileDisplayPath, hasCindyTemplateRule, isTemplateRulePath } from './lib/fileMeta';

interface FilePathHeaderProps {
  workdir: string;
  relPath: string;
  remoteHostId?: string | null;
  deviceId?: string | null;
}

function TemplateRuleBadge({ workdir, relPath, remoteHostId, deviceId }: FilePathHeaderProps) {
  const { t } = useTranslation();
  const { content: record } = useFileContent(workdir, '.cindy/template.json', remoteHostId, deviceId);
  const fromTemplate = record.kind === 'text' && !record.truncated
    && hasCindyTemplateRule(relPath, record.content);
  if (!fromTemplate) return null;
  return (
    <span className="text-12 text-[var(--text-secondary)]" title=".cindy/template.json" data-file-rule-source>
      {t('ccAgent.workdirBrowse.fileBody.templateRules')}
    </span>
  );
}

/** Shared by the full file view and embedded browser, including loading/error states. */
export function FilePathHeader(props: FilePathHeaderProps) {
  const { workdir, relPath } = props;
  const path = fileDisplayPath(workdir, relPath);
  return (
    <header className="shrink-0 border-b border-[var(--border-default)] px-4 py-2 select-text" data-file-path-header>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="min-w-0 break-all text-13 font-medium text-[var(--text-primary)]">{basename(relPath)}</span>
        {isTemplateRulePath(relPath) && <TemplateRuleBadge {...props} />}
      </div>
      <div className="break-all text-12 leading-normal text-[var(--text-secondary)]" title={path} data-file-display-path>{path}</div>
    </header>
  );
}
