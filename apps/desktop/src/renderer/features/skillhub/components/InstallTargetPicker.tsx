/**
 * InstallTargetPicker — F-UI-2
 *
 * 选择安装位置的弹窗。市场 Clone 与本地导入共用。
 *
 * 布局：固定全屏蒙版 + 居中弹窗（width=480, cornerRadius=12）。
 * 行高：全局行 + 项目行均为 h-12 (48px)，超出 4 行时容器内可滚动。
 *
 * 安装路径策略：
 *   - 全局：不传 installPath，main 内部默认 ~/.agents/skills/<name>/（双引擎共享）
 *   - 项目：传完整 installPath = joinSkillInstallPath(projectRoot, name)
 *   - 其他目录：dialog.showOpenDirectory 拿到 basePath，拼完整路径传入
 */

import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Button } from '@/components/ui/button';
import { DownloadMeter } from '@/components/ui/download-meter';
import { useTranslation } from 'react-i18next';
import { Check, ChevronRight, FolderOpen, Globe } from 'lucide-react';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useProjectsForPicker } from '../hooks/useProjectsForPicker';
import {
  isInstallPathForSkill,
  isInstallPathUnderProject,
  joinSkillInstallPath,
  normalizeInstallPathKey,
} from '../lib/installTargetPaths';
import type { SkillhubCatalogScope } from '../../../../shared/skillhubCatalog';
import type { DownloadProgress } from '../../../../shared/downloadProgress';
import { useSkillhubTarget } from '../SkillhubTargetContext';

/** Minimal skill identity for the picker (market Clone or local import). */
export interface InstallTargetSkill {
  name: string;
  /** Shown in import / custom subtitle. */
  versionLabel?: string;
  /** Market Clone passes latestVersion; used when versionLabel is absent. */
  latestVersion?: string | number;
  description?: string;
  catalogScope?: SkillhubCatalogScope;
}

export type InstallTargetActionResult =
  | { success: true; absolutePath?: string }
  | { success: false; errorCode?: string; message?: string };

interface InstallTargetPickerProps {
  open: boolean;
  skill: InstallTargetSkill | null;
  onClose: () => void;
  onInstallComplete: (result?: { absolutePath?: string; name: string }) => void;
  /**
   * Install / import executor. Defaults to market `skillhub.install`.
   * Import mode passes a closure that calls `skillhub.importLocal`.
   */
  runAction?: (params: {
    name: string;
    installPath?: string;
    destinationGrantToken?: string;
    force?: boolean;
    catalogScope?: SkillhubCatalogScope;
  }) => Promise<InstallTargetActionResult>;
  /** i18n key override for dialog title (default installPicker.title). */
  titleKey?: string;
  /** When set, subtitle uses this key with { name, version, description }. */
  subtitleKey?: string;
  successToastKey?: string;
  failedToastKey?: string;
}

// 最多可见的项目行数（超出滚动）
const MAX_VISIBLE_PROJECTS = 4;
const PROJECT_ROW_H = 48;
const INSTALL_PICKER_TITLE_ID = 'skillhub-install-picker-title';

async function runMarketInstall(params: {
  name: string;
  installPath?: string;
  destinationGrantToken?: string;
  force?: boolean;
  catalogScope?: SkillhubCatalogScope;
}): Promise<InstallTargetActionResult> {
  return window.electronAPI.skillhub.install({
    name: params.name,
    installPath: params.installPath,
    destinationGrantToken: params.destinationGrantToken,
    force: params.force,
    catalogScope: params.catalogScope,
  });
}

export function InstallTargetPicker({
  open,
  skill,
  onClose,
  onInstallComplete,
  runAction,
  titleKey = 'skillhub.installPicker.title',
  subtitleKey = 'skillhub.installPicker.subtitle',
  successToastKey = 'skillhub.installPicker.installSuccess',
  failedToastKey = 'skillhub.installPicker.installFailed',
}: InstallTargetPickerProps) {
  const { t } = useTranslation();
  const target = useSkillhubTarget();
  const windowsPaths = !!target || window.electronAPI?.platform === 'win32';
  const { projects, loading: projectsLoading } = useProjectsForPicker();
  const { confirm } = useConfirmDialog();
  const [installing, setInstalling] = useState(false);
  const installingRef = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [installedPaths, setInstalledPaths] = useState<Map<string, string>>(new Map());
  const [installProgress, setInstallProgress] = useState<DownloadProgress | null>(null);

  // Local installs report download progress; remote targets send none and show no meter.
  useEffect(() => {
    setInstallProgress(null);
    if (!installing || !skill) return;
    return window.electronAPI.skillhub?.onInstallProgress?.((event) => {
      if (event.name !== skill.name) return;
      if (event.download) setInstallProgress(event.download);
      else if (
        event.phase === 'verifying' ||
        event.phase === 'extracting' ||
        event.phase === 'registering'
      )
        setInstallProgress(
          (prev) =>
            prev && {
              ...prev,
              phase: event.phase === 'verifying' ? 'verifying' : 'installing',
              speedBps: 0,
              etaSeconds: null,
            },
        );
    });
  }, [installing, skill?.name]);

  useEffect(() => {
    if (open && target) void target.refresh();
  }, [open, target?.refresh]);

  useEffect(() => {
    if (!open || !skill) return;
    setInstalledPaths(new Map());
    if (target) {
      const paths = new Map<string, string>();
      for (const local of target.state.skills) {
        if (local.registrySkillName !== skill.name || !local.registryEntry
          || (local.registryEntry.catalogScope ?? 'market') !== (skill.catalogScope ?? 'market')) continue;
        paths.set(normalizeInstallPathKey(joinSkillInstallPath(local.projectRoot ?? 'remote-global', skill.name), { windows: windowsPaths }), local.registryEntry.version);
      }
      setInstalledPaths(paths);
      return;
    }
    let cancelled = false;
    void window.electronAPI.skillhub.registry
      .getByName({ name: skill.name })
      .then((res) => {
        if (cancelled || !res.success || !res.manifest) return;
        const paths = new Map<string, string>();
        for (const [p, entry] of Object.entries(res.manifest.installs)) {
          paths.set(normalizeInstallPathKey(p, { windows: windowsPaths }), entry.version);
        }
        setInstalledPaths(paths);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open, skill?.name, skill?.catalogScope, target?.state.skills, windowsPaths]);

  useEffect(() => {
    if (!open) {
      setBannerError(null);
      setInstalling(false);
    }
  }, [open]);

  if (!open || !skill) return null;

  const getInstalledVersion = (targetPath: string): string | null => {
    return installedPaths.get(normalizeInstallPathKey(targetPath, { windows: windowsPaths })) ?? null;
  };

  // Global 行：找 registry 中不属于任何 projectRoot 的条目
  const globalInstalledVersion = (() => {
    for (const [p, v] of installedPaths) {
      if (!isInstallPathForSkill(p, skill.name, { windows: windowsPaths })) continue;
      const isProjectPath = projects.some((proj) => isInstallPathUnderProject(p, proj.projectRoot, { windows: windowsPaths }));
      if (!isProjectPath) return v;
    }
    return null;
  })();

  // 忙碌锁全流程覆盖:“其他目录”从原生目录选择开始就要持锁,否则快速连点
  // 可启动两个选择请求;选择晚返回时还会在锁释放后再次执行安装。
  const beginInstallBusy = () => {
    if (installingRef.current) return false;
    installingRef.current = true;
    setInstalling(true);
    return true;
  };
  const endInstallBusy = () => {
    installingRef.current = false;
    setInstalling(false);
  };

  const performInstall = async (installPath?: string, destinationGrantToken?: string) => {
    setBannerError(null);
    try {
      const execute = runAction ?? (target ? async (): Promise<InstallTargetActionResult> => {
        const project = installPath ? target.projects.find((entry) => joinSkillInstallPath(entry.projectRoot, skill.name) === installPath)?.target : undefined;
        if ((installPath && !project) || !target.writable) return { success: false, errorCode: 'UNAVAILABLE' };
        const result = await target.mutate('install', undefined, { name: skill.name,
          catalogScope: skill.catalogScope, latestVersion: String(skill.latestVersion ?? '') }, project);
        if (!target.current()) return { success: false, errorCode: 'CANCELLED' };
        return result.phase === 'succeeded' ? { success: true } : { success: false, errorCode: result.phase === 'cancelled' ? 'CANCELLED' : 'UNAVAILABLE' };
      } : runMarketInstall);
      const request = { name: skill.name, installPath, catalogScope: skill.catalogScope,
        ...(destinationGrantToken === undefined ? {} : { destinationGrantToken }) };
      const res = await execute(request);
      if (res.success) {
        toast.success(
          t(successToastKey, {
            name: skill.name,
            suffix: res.absolutePath ? ` → ${res.absolutePath}` : '',
          }),
        );
        onInstallComplete({ name: skill.name, absolutePath: res.absolutePath });
        return;
      }
      if (res.errorCode === 'CONFLICT_USER_OWNED') {
        const targetLabel = installPath ?? '~/.agents/skills';
        const ok = await confirm({
          title: t('skillhub.installPicker.conflictDialog.title'),
          description: t('skillhub.installPicker.conflictDialog.description', {
            path: targetLabel,
            name: skill.name,
          }),
          confirmText: t('skillhub.installPicker.conflictDialog.confirm'),
          cancelText: t('skillhub.installPicker.conflictDialog.cancel'),
        });
        if (!ok) return;
        const forced = await execute({ ...request, force: true });
        if (forced.success) {
          toast.success(
            t(successToastKey, {
              name: skill.name,
              suffix: forced.absolutePath ? ` → ${forced.absolutePath}` : '',
            }),
          );
          onInstallComplete({ name: skill.name, absolutePath: forced.absolutePath });
        } else if (forced.errorCode !== 'CANCELLED') {
          setBannerError(forced.message ?? t(failedToastKey));
        }
        return;
      }
      if (res.errorCode !== 'CANCELLED') {
        setBannerError(res.message ?? t(failedToastKey));
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInstall = async (installPath?: string) => {
    if (!beginInstallBusy()) return;
    try {
      await performInstall(installPath);
    } finally {
      endInstallBusy();
    }
  };

  const handleOtherDirectory = async () => {
    if (target || !beginInstallBusy()) return;
    try {
      const selection = await window.electronAPI.skillhub.pickDestination(skill.name);
      if (selection.canceled) return;
      await performInstall(selection.installPath, selection.destinationGrantToken);
    } catch (error) {
      setBannerError(error instanceof Error ? error.message : String(error));
    } finally {
      endInstallBusy();
    }
  };

  const versionForSubtitle = String(skill.versionLabel ?? skill.latestVersion ?? '');

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next && !installingRef.current) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          aria-labelledby={INSTALL_PICKER_TITLE_ID}
          className={cn(
            'modal-panel fixed inset-0 z-modal m-auto flex h-fit max-h-[88vh] w-[min(480px,calc(100vw-32px))] flex-col overflow-y-auto outline-none',
            '[&_button:focus-visible]:outline-none [&_button:focus-visible]:ring-2 [&_button:focus-visible]:ring-inset [&_button:focus-visible]:ring-[var(--focus-ring-soft)]',
          )}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            // Capture before moving focus: this dialog may be mounted already open.
            returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            cancelRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (returnFocusRef.current?.isConnected) returnFocusRef.current.focus();
          }}
          onEscapeKeyDown={(event) => {
            // Escape 只归本弹窗消费:它可能叠在自带 window 级 Escape 监听的表面
            // (如 SkillhubMarketPreviewPanel)之上。不拦截传播会让同一次 Escape
            // 把底层面板一起关掉——opener 被卸载后无法归还焦点,安装中的关闭锁
            // 也会被绕过。Radix 在 document 捕获阶段回调这里,先消费再决定是否
            // 阻止关闭。
            event.stopPropagation();
            if (installingRef.current || event.isComposing || event.keyCode === 229) event.preventDefault();
          }}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
        <div
          className="flex items-start justify-between gap-3"
          style={{ padding: 'var(--space-5) var(--space-4) var(--space-3) var(--space-4)' }}
        >
          <div className="flex min-w-0 flex-col" style={{ gap: 'var(--space-1_5)' }}>
            <Dialog.Title
              id={INSTALL_PICKER_TITLE_ID}
              className="text-[var(--msg-assistant-text)]"
              style={{ fontSize: 'var(--text-16)', fontWeight: 500 }}
            >
              {t(titleKey)}
            </Dialog.Title>
            <Dialog.Description className="text-[var(--cmd-palette-item-meta)] [overflow-wrap:anywhere]" style={{ fontSize: 'var(--text-12)' }}>
              {t(subtitleKey, {
                name: skill.name,
                version: versionForSubtitle,
                description: skill.description ?? '',
              })}
            </Dialog.Description>
          </div>
          <Button
            variant="secondary"
            size="md"
            compact
            type="button"
            onClick={() => {
              void handleOtherDirectory();
            }}
            disabled={installing || !!target}
          >
            <FolderOpen size={14} className="shrink-0 text-[var(--settings-section-desc)]" />
            {t('skillhub.installPicker.otherDirectory')}
          </Button>
        </div>

        {bannerError && (
          <div className="mx-2 mb-1 rounded-lg border border-[var(--cmd-palette-border)] bg-transparent px-4 py-2 text-sm text-[var(--settings-section-desc)]">
            {bannerError}
          </div>
        )}

        <div className="flex flex-col" style={{ padding: 'var(--space-1) var(--space-3) var(--space-3) var(--space-3)' }}>
          <button
            type="button"
            disabled={installing || !!globalInstalledVersion || (!!target && !target.writable)}
            onClick={() => {
              void handleInstall(undefined);
            }}
            className={cn(
              'flex w-full items-center gap-3 rounded-xl text-left transition-colors',
              'border border-[var(--cmd-palette-border)] bg-[hsl(var(--content-area))]',
              globalInstalledVersion
                ? 'opacity-50 cursor-default'
                : 'enabled:hover:bg-[var(--settings-menu-bg-hover)] disabled:opacity-60 disabled:cursor-default',
            )}
            style={{ height: `${PROJECT_ROW_H}px`, padding: '0 var(--space-3)' }}
          >
            <div
              className="flex shrink-0 items-center justify-center rounded-full bg-[var(--chat-input-chip-bg)]"
              style={{ width: '28px', height: '28px' }}
            >
              <Globe size={14} className="shrink-0 text-[var(--settings-section-desc)]" />
            </div>
            <div className="flex min-w-0 flex-1 flex-col" style={{ gap: 'var(--space-0_5)' }}>
              <span className="text-[var(--msg-assistant-text)]" style={{ fontSize: 'var(--text-13)', fontWeight: 500 }}>
                {t('skillhub.installPicker.global')}{target ? ` · ${target.name}` : ''}
              </span>
              <span className="truncate text-[var(--cmd-palette-item-meta)]" style={{ fontSize: 'var(--text-11)' }}>
                ~/.agents/skills/{skill.name}
              </span>
            </div>
            {globalInstalledVersion ? (
              <span
                className="flex shrink-0 items-center gap-1 text-[var(--cmd-palette-item-meta)]"
                style={{ fontSize: 'var(--text-11)' }}
              >
                <Check size={12} /> v{globalInstalledVersion}
              </span>
            ) : (
              <ChevronRight size={14} className="shrink-0 text-[var(--chat-input-placeholder)]" />
            )}
          </button>

          <div className="flex items-center gap-2.5" style={{ padding: 'var(--space-2_5) var(--space-2) var(--space-1_5) var(--space-2)' }}>
            <span
              className="shrink-0 text-[var(--settings-theme-icon)]"
              style={{ fontSize: 'var(--text-10)', fontWeight: 500, letterSpacing: '0.5px' }}
            >
              {t('skillhub.installPicker.projects')}
            </span>
            <div className="h-px flex-1 bg-[var(--cmd-palette-border)]" />
          </div>

          {projectsLoading ? (
            <div
              className="flex items-center justify-center text-sm text-[var(--cmd-palette-item-meta)]"
              style={{ height: `${PROJECT_ROW_H}px` }}
            >
              {t('skillhub.installPicker.loadingProjects')}
            </div>
          ) : projects.length === 0 ? (
            <div
              className="flex items-center justify-center text-sm text-[var(--chat-input-placeholder)]"
              style={{ height: `${PROJECT_ROW_H}px` }}
            >
              {t('skillhub.installPicker.noProjects')}
            </div>
          ) : (
            <div
              className="flex flex-col overflow-y-auto"
              style={{
                maxHeight: `${MAX_VISIBLE_PROJECTS * PROJECT_ROW_H + (MAX_VISIBLE_PROJECTS - 1) * 2}px`,
                gap: 'var(--space-0_5)',
              }}
            >
              {projects.map((p) => {
                const installPath = joinSkillInstallPath(p.projectRoot, skill.name);
                const rowVersion = getInstalledVersion(installPath);
                const isRowInstalled = !!rowVersion;
                return (
                  <button
                    key={p.projectRoot}
                    type="button"
                    disabled={installing || isRowInstalled || (!!target && !target.writable)}
                    onClick={() => {
                      void handleInstall(installPath);
                    }}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-xl text-left transition-colors',
                      'border border-[var(--cmd-palette-border)] bg-[hsl(var(--content-area))]',
                      isRowInstalled
                        ? 'opacity-50 cursor-default'
                        : 'enabled:hover:bg-[var(--settings-menu-bg-hover)] disabled:opacity-60 disabled:cursor-default',
                    )}
                    style={{ height: `${PROJECT_ROW_H}px`, padding: '0 var(--space-3)' }}
                  >
                    <div
                      className="flex shrink-0 items-center justify-center rounded-full bg-[var(--chat-input-chip-bg)]"
                      style={{ width: '28px', height: '28px' }}
                    >
                      <FolderOpen size={14} className="shrink-0 text-[var(--settings-section-desc)]" />
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col" style={{ gap: 'var(--space-0_5)' }}>
                      <span
                        className="truncate text-[var(--msg-assistant-text)]"
                        style={{ fontSize: 'var(--text-13)', fontWeight: 500 }}
                      >
                        {p.displayName}
                      </span>
                      <span className="truncate text-[var(--cmd-palette-item-meta)]" style={{ fontSize: 'var(--text-11)' }}>
                        {target ? target.name : installPath}
                      </span>
                    </div>
                    {isRowInstalled ? (
                      <span
                        className="flex shrink-0 items-center gap-1 text-[var(--cmd-palette-item-meta)]"
                        style={{ fontSize: 'var(--text-11)' }}
                      >
                        <Check size={12} /> v{rowVersion}
                      </span>
                    ) : (
                      <ChevronRight size={14} className="shrink-0 text-[var(--chat-input-placeholder)]" />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
          {installing && installProgress && (
            <div className="px-4 pb-3">
              <DownloadMeter label={skill.name} progress={installProgress} />
            </div>
          )}
          <div className="flex justify-end px-4 pb-4">
            <Button ref={cancelRef} variant="secondary" disabled={installing} onClick={onClose}>
              {t('skillhub.detail.cancel')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
