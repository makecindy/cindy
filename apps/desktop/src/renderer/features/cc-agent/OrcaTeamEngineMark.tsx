import { useTranslation } from 'react-i18next';
import { VendorIcon } from '@/components/sidebar/VendorIcon';

export function orcaTeamEngineName(kind: string, genericName: string, name?: string): string {
  if (kind === 'claude-code' || kind === 'cc') return 'Claude Code';
  if (kind === 'codex') return 'Codex';
  if (kind === 'pi') return 'Pi';
  return name?.trim() || (kind === 'acp' ? genericName : kind);
}

export function OrcaTeamEngineMark({ kind, name }: { kind: string; name?: string }) {
  const { t } = useTranslation();
  const vendor = kind === 'claude-code' || kind === 'cc' ? 'cc'
    : kind === 'codex' || kind === 'pi' ? kind : 'acp';
  const label = orcaTeamEngineName(kind, t('newChat.pluginEngines.genericName'), name);
  return <VendorIcon vendor={vendor} size={13} accessibleName={label} colorClassName="text-[var(--text-secondary)]" />;
}
