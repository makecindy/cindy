import { useTranslation } from 'react-i18next';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import type { DeviceShareApi, DeviceSharePolicy, DeviceShareView } from '../../../shared/deviceShare';

export interface SharedDraft {
  shareId: string;
  deviceName: string;
  generation: number;
  projectRoot?: string;
  workingDir: string;
  useWorktree: boolean;
}

function relativeDirectory(root: string, cwd: string, windows: boolean) {
  if (cwd === root) return '';
  const base = root.replace(windows ? /[\\/]+$/ : /\/+$/, '');
  if (!cwd.startsWith(base + '/') && !(windows && cwd.startsWith(base + '\\'))) return;
  return cwd.slice(base.length + 1);
}

export function sharedRequest(draft: SharedDraft, share: DeviceShareView | undefined, mode: string, plan: boolean) {
  const policy = share?.policy;
  if (!share?.online || draft.shareId !== share.shareId || !policy?.directories.length || !draft.workingDir.trim()) return null;
  const permissionMode: DeviceSharePolicy['maxPermissionMode'] =
    plan || mode === 'plan' || policy.maxPermissionMode === 'plan' ? 'plan'
      : mode === 'bypassPermissions' && policy.maxPermissionMode === 'bypassPermissions' ? 'bypassPermissions' : 'ask';
  const workingDir = draft.workingDir.trim();
  const selected = draft.projectRoot ?? (policy.directories.includes(workingDir) ? workingDir : policy.directories.length === 1 ? policy.directories[0] : undefined);
  const projectRoot = share.projectContext && selected && policy.directories.includes(selected)
    && relativeDirectory(selected, workingDir, share.platform === 'win32') !== undefined ? selected : undefined;
  if (share.projectContext && !projectRoot) return null;
  if (projectRoot && workingDir.split(share.platform === 'win32' ? /[\\/]/ : '/').includes('..')) return null;
  if (!projectRoot && (share.platform === 'linux' || permissionMode === 'plan') && !policy.directories.includes(draft.workingDir.trim())) return null;
  if (policy.worktree === 'required' && permissionMode === 'plan') return null;
  const useWorktree = policy.worktree === 'required' ||
    (policy.worktree === 'optional' && draft.useWorktree && permissionMode !== 'plan');
  return { shareId: draft.shareId, workingDir, ...(projectRoot ? { projectRoot } : {}), useWorktree, permissionMode };
}

export async function prepareSharedDraft(
  api: Pick<DeviceShareApi, 'prepare'>,
  request: NonNullable<ReturnType<typeof sharedRequest>>,
  clientId: string,
  onPrepared?: (localDir: string, remoteDir: string) => Promise<void>,
) {
  const workspace = await api.prepare({ ...request, clientId });
  const path = workspace?.localDir?.replaceAll('\\', '/');
  if (!workspace?.workspaceId || !workspace.workingDir || !path || !/^(?:[a-z]:)?\//i.test(path) ||
    !path.endsWith('/device-share-workspaces/' + clientId) || path.split('/').includes('..')) throw new Error('SHARED_WORKSPACE_UNAVAILABLE');
  await onPrepared?.(workspace.localDir, workspace.workingDir);
  return workspace.localDir;
}

export function DeviceShareDraft({ draft, share, disabled, onChange, plan }: {
  draft: SharedDraft;
  share?: DeviceShareView;
  disabled: boolean;
  onChange: (draft: SharedDraft) => void;
  plan: boolean;
}) {
  const { t } = useTranslation();
  const policy = share?.policy;
  if (!policy || !share.online) return <span role="alert" className="text-12 text-[var(--text-danger)]">{t('deviceShare.unavailable')}</span>;
  const readOnly = policy.maxPermissionMode === 'plan' || plan;
  const windows = share.platform === 'win32';
  const root = draft.projectRoot ?? policy.directories.find(dir => dir === draft.workingDir);
  const relative = root && share.projectContext ? relativeDirectory(root, draft.workingDir, windows) : undefined;
  const update = (value: string) => {
    if (!root || relative === undefined) return onChange({ ...draft, workingDir: value });
    const suffix = value.replace(windows ? /^[\\/]+/ : /^\/+/, '');
    const separator = windows && root.includes('\\') ? '\\' : '/';
    const base = root.replace(windows ? /[\\/]+$/ : /\/+$/, '');
    onChange({ ...draft, projectRoot: root, workingDir: suffix ? base + separator + suffix : root });
  };
  return <>
    <Select size="compact" className="max-w-48" label={t('deviceShare.directory')} disabled={disabled}
      options={policy.directories.map(dir => ({ value: dir, label: dir }))}
      value={relative !== undefined && root ? root : policy.directories.find(dir => dir === draft.workingDir) ?? ''}
      onValueChange={workingDir => onChange({ ...draft, workingDir, projectRoot: workingDir })} />
    {(share.projectContext || !readOnly && share.platform !== 'linux') && <Input size="sm" className="min-w-0 w-40 max-w-full" mono ariaLabel={t('deviceShare.directory')} disabled={disabled}
      value={relative ?? draft.workingDir} title={draft.workingDir} data-native-title="truncated-text" placeholder={relative !== undefined ? '.' : undefined}
      maxLength={4096} onChange={update} />}
    {policy.worktree !== 'disabled' && <label className="flex items-center gap-1 text-12 text-[var(--text-secondary)]">
      <Checkbox disabled={disabled || readOnly || policy.worktree === 'required'}
        checked={policy.worktree === 'required' || (!readOnly && draft.useWorktree)}
        onChange={event => onChange({ ...draft, useWorktree: event.target.checked })} />
      {t('deviceShare.tree')}
    </label>}
    <span className="text-12 text-[var(--text-secondary)]">
      {t('deviceShare.permissions')} · {t(`deviceShare.${policy.maxPermissionMode}`)}
    </span>
  </>;
}
