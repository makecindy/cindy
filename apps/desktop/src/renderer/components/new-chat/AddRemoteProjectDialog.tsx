import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import { X, Folder, FolderSymlink, ChevronLeft, RotateCw, RefreshCw } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { MakerVendor } from '@/lib/ccAgent.types';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { toast } from '@/lib/toast';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import {
  SshModelSelectionError,
  sshModelSelectionErrorKeys,
} from '@/features/cc-agent/sshSessionModelSelection';
import { useControllableDevices } from '@/hooks/useControllableDevices';
import { useCCSessions } from '@/hooks/useCCSessions';
import {
  sshBrowseAdapter,
  deviceLinkBrowseAdapter,
  type RemoteBrowseAdapter,
  type BrowseEntry,
  type BrowseListResult,
} from './remoteBrowseAdapters';
import {
  sshExistingProjects,
  loadDeviceLinkExistingProjects,
  type ExistingRemoteProject,
} from './remoteExistingProjects';
import {
  filterAutocompleteEntries,
  formatFilledAutocompletePath,
  parseRemotePathQuery,
  resolveRemotePathSyntax,
  stripSingleTrailingSlashForRestrictedPath,
  type RemotePathSyntax,
} from './remotePathAutocomplete';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';

export type RemoteProjectTarget =
  | { kind: 'ssh'; hostId: string; path: string }
  | { kind: 'device-link'; deviceId: string; deviceName: string; path: string };

type RemoteTarget =
  | { key: string; kind: 'ssh'; hostId: string; label: string }
  | { key: string; kind: 'device'; deviceId: string; deviceName: string; platform: string | null; label: string };

function withinProject(root: string | null, path: string) {
  if (!root || (path !== root && !path.startsWith(root + '/'))) return false;
  return path.slice(1).split('/').every(part => part && part !== '.' && part !== '..');
}

function traversesListedSymlink(links: readonly string[], path: string) {
  return links.some(link => path === link || path.startsWith(link + '/'));
}

function replaceListedSymlinks(links: readonly string[], { resolvedPath, entries }: BrowseListResult) {
  return [
    ...links.filter(link => link.slice(0, link.lastIndexOf('/')) !== resolvedPath),
    ...entries.filter(entry => entry.kind === 'symlink').map(entry => entry.childPath),
  ];
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialDeviceId?: string | null;
  fixedDeviceId?: string;
  existingOnly?: boolean;
  initialMode?: 'existing' | 'browse';
  existingDeviceProjects?: {
    deviceId: string;
    rows: readonly ExistingRemoteProject[];
    loading: boolean;
    failed: boolean;
    onRetry: () => void;
  };
  title?: string;
  confirmText?: string;
  errorText?: string;
  agentVendor?: MakerVendor;
  sshUnavailableReason?: string | null;
  onProjectAdded: (target: RemoteProjectTarget) => void | Promise<void>;
}

export function AddRemoteProjectDialog({
  open,
  onOpenChange,
  initialDeviceId,
  fixedDeviceId,
  existingOnly = false,
  initialMode = 'existing',
  existingDeviceProjects,
  title,
  confirmText,
  errorText,
  agentVendor,
  sshUnavailableReason,
  onProjectAdded,
}: Props) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const targetSelectRef = useRef<HTMLSelectElement>(null);

  const devices = useControllableDevices();
  const [sshHosts, setSshHosts] = useState<RemoteHostSnapshot[]>([]);
  const { sessions } = useCCSessions();

  const excludeSsh = false;
  const listedTargets = useMemo<RemoteTarget[]>(() => {
    const ssh: RemoteTarget[] = excludeSsh
      ? []
      : sshHosts.map((h) => {
          const displayName = h.config.displayName?.trim() || h.config.id;
          const identity = displayName === h.config.id
            ? h.config.id
            : `${displayName} (${h.config.id})`;
          return {
            key: `ssh:${h.config.id}`,
            kind: 'ssh' as const,
            hostId: h.config.id,
            label: `${identity} (${h.config.user}@${h.config.hostname})`,
          };
        });
    const dev: RemoteTarget[] = devices.map((d) => ({
      key: `device:${d.deviceId}`,
      kind: 'device',
      deviceId: d.deviceId,
      deviceName: d.name,
      platform: d.platform ?? null,
      label: d.name,
    }));
    return fixedDeviceId
      ? dev.filter(target => target.kind === 'device' && target.deviceId === fixedDeviceId)
      : [...ssh, ...dev];
  }, [excludeSsh, sshHosts, devices, fixedDeviceId]);

  const sshTargets = useMemo(() => listedTargets.filter((tg) => tg.kind === 'ssh'), [listedTargets]);
  const deviceTargets = useMemo(() => listedTargets.filter((tg) => tg.kind === 'device'), [listedTargets]);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const targets = useMemo(
    () => sshUnavailableReason ? listedTargets.filter((tg) => tg.kind !== 'ssh') : listedTargets,
    [listedTargets, sshUnavailableReason],
  );
  const selectedTarget = useMemo(
    () => targets.find((tg) => tg.key === selectedKey) ?? null,
    [targets, selectedKey],
  );

  const [mode, setMode] = useState<'existing' | 'browse'>(initialMode);
  const [deviceExisting, setDeviceExisting] = useState<ExistingRemoteProject[]>([]);
  const [existingLoading, setExistingLoading] = useState(false);
  const [existingFailedKey, setExistingFailedKey] = useState<string | null>(null);
  const [existingReloadNonce, setExistingReloadNonce] = useState(0);
  const [{ value: path, typed: pathWasTyped }, setPath] = useState({ value: '', typed: false });
  const selectPath = useCallback((value: string) => setPath({ value, typed: false }), []);
  const [authorizedRoot, setAuthorizedRoot] = useState<string | null>(null);
  const [parent, setParent] = useState<string | null>(null);
  const [entries, setEntries] = useState<BrowseEntry[]>([]);
  const [listedSymlinks, setListedSymlinks] = useState<string[]>([]);
  const [drives, setDrives] = useState<NonNullable<BrowseListResult['drives']>>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [busy, setBusy] = useState(false);
  const requestSeqRef = useRef(0);
  const pathInputRef = useRef<HTMLInputElement>(null);
  const pathInputId = useId();
  const suggestionsListboxId = useId();
  const suggestionOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [suggestions, setSuggestions] = useState<BrowseEntry[]>([]);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [activeSuggestionIndex, setActiveSuggestionIndex] = useState(-1);
  const isComposingRef = useRef(false);
  const blurredDuringCompositionRef = useRef(false);
  const autocompleteSeqRef = useRef(0);
  const autocompleteCacheEpochRef = useRef(0);
  const autocompleteCacheWriteSeqRef = useRef(0);
  const autocompleteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autocompleteCacheRef = useRef<Map<string, { resolvedPath: string; entries: BrowseEntry[]; seq: number }>>(new Map());
  const listedSymlinksRef = useRef<string[]>([]);
  listedSymlinksRef.current = listedSymlinks;
  const authorizedRootRef = useRef<string | null>(null);
  authorizedRootRef.current = authorizedRoot;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  const clearAutocomplete = useCallback((options?: { clearCache?: boolean }) => {
    if (autocompleteTimerRef.current !== null) {
      clearTimeout(autocompleteTimerRef.current);
      autocompleteTimerRef.current = null;
    }
    autocompleteSeqRef.current += 1;
    setSuggestions([]);
    setSuggestionsOpen(false);
    setActiveSuggestionIndex(-1);
    if (options?.clearCache) {
      autocompleteCacheEpochRef.current += 1;
      autocompleteCacheRef.current.clear();
    }
  }, []);

  const cacheAutocompleteListing = useCallback(
    (
      dirPath: string,
      listing: { resolvedPath: string; entries: BrowseEntry[] },
      writeSeq: number,
      cacheEpoch: number,
    ) => {
      if (cacheEpoch !== autocompleteCacheEpochRef.current) return;
      const cache = autocompleteCacheRef.current;
      const put = (key: string) => {
        const existing = cache.get(key);
        if (existing && existing.seq > writeSeq) return;
        if (cache.size >= 16 && !existing) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey !== undefined) cache.delete(oldestKey);
        }
        cache.set(key, { ...listing, seq: writeSeq });
      };
      put(dirPath);
      if (listing.resolvedPath && listing.resolvedPath !== dirPath) {
        put(listing.resolvedPath);
      }
    },
    [],
  );

  const adapter = useMemo<RemoteBrowseAdapter | null>(() => {
    if (!selectedTarget) return null;
    return selectedTarget.kind === 'ssh'
      ? sshBrowseAdapter(selectedTarget.hostId)
      : deviceLinkBrowseAdapter(selectedTarget.deviceId, existingOnly);
  }, [selectedTarget?.key, existingOnly]);
  const pathSyntax = useMemo<RemotePathSyntax>(
    () => resolveRemotePathSyntax(selectedTarget),
    [selectedTarget],
  );
  const pathSyntaxRef = useRef<RemotePathSyntax>(pathSyntax);
  pathSyntaxRef.current = pathSyntax;
  const choosingRoot = !!adapter?.selectProject && !authorizedRoot;
  const currentBrowseRef = useRef({ open, adapter });
  currentBrowseRef.current = { open, adapter };
  const selectedTargetKey = selectedTarget?.key ?? null;
  useEffect(() => {
    currentBrowseRef.current = { open, adapter };
    requestSeqRef.current += 1;
    clearAutocomplete({ clearCache: true });
    return () => {
      currentBrowseRef.current = { open: false, adapter: null };
      requestSeqRef.current += 1;
      clearAutocomplete({ clearCache: true });
    };
  }, [open, adapter, selectedTargetKey, clearAutocomplete]);

  useEffect(() => {
    if (!suggestionsOpen || activeSuggestionIndex < 0) return;
    suggestionOptionRefs.current[activeSuggestionIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [suggestionsOpen, activeSuggestionIndex]);

  const sshExisting = useMemo<ExistingRemoteProject[] | null>(() => {
    if (!selectedTarget || selectedTarget.kind !== 'ssh') return null;
    return sshExistingProjects(sessions, selectedTarget.hostId);
  }, [selectedTarget, sessions]);
  const provided = selectedTarget?.kind === 'device' && existingDeviceProjects?.deviceId === selectedTarget.deviceId
    ? existingDeviceProjects : undefined;
  const hasProvided = provided !== undefined;
  const existingProjects = useMemo(
    () => (sshExisting ?? provided?.rows ?? deviceExisting).filter((project) => !isTeammateProjectPath(project.path)),
    [sshExisting, provided?.rows, deviceExisting],
  );

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await window.electronAPI.remoteSsh.list();
        if (cancelled) return;
        setSshHosts(res.hosts.filter((h) => h.status === 'ready'));
      } catch {
        if (!cancelled) setSshHosts([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setSelectedKey(null);
      return;
    }
    if (selectedKey && targets.some((tg) => tg.key === selectedKey)) return;
    const preferredKey = initialDeviceId ? `device:${initialDeviceId}` : null;
    if (preferredKey) {
      setSelectedKey(targets.some((target) => target.key === preferredKey) ? preferredKey : null);
      return;
    }
    setSelectedKey(targets[0]?.key ?? null);
  }, [open, targets, selectedKey, initialDeviceId]);

  const requestedDeviceUnavailable =
    initialDeviceId != null && !targets.some((tg) => tg.key === `device:${initialDeviceId}`);

  const resetRoot = useCallback(() => {
    requestSeqRef.current += 1;
    clearAutocomplete({ clearCache: true });
    setAuthorizedRoot(null);
    selectPath('');
    setEntries([]);
    setListedSymlinks([]);
    setParent(null);
    setLoadingList(false);
  }, [selectPath, clearAutocomplete]);

  const scheduleAutocomplete = useCallback(
    (rawInput: string, immediate = false) => {
      if (autocompleteTimerRef.current !== null) {
        clearTimeout(autocompleteTimerRef.current);
        autocompleteTimerRef.current = null;
      }
      const mySeq = ++autocompleteSeqRef.current;
      const browseApi = currentBrowseRef.current.adapter;
      if (!currentBrowseRef.current.open || !browseApi || modeRef.current !== 'browse') {
        setSuggestions([]);
        setSuggestionsOpen(false);
        setActiveSuggestionIndex(-1);
        return;
      }
      const query = parseRemotePathQuery(rawInput, pathSyntaxRef.current);
      if (!query) {
        setSuggestions([]);
        setSuggestionsOpen(false);
        setActiveSuggestionIndex(-1);
        return;
      }
      const restrictedRoot = browseApi.selectProject ? authorizedRootRef.current : null;
      if (browseApi.selectProject) {
        const normalizedRaw = stripSingleTrailingSlashForRestrictedPath(rawInput.trimStart());
        if (
          !restrictedRoot
          || !withinProject(restrictedRoot, query.dirPath)
          || traversesListedSymlink(listedSymlinksRef.current, query.dirPath)
          || traversesListedSymlink(listedSymlinksRef.current, normalizedRaw)
        ) {
          setSuggestions([]);
          setSuggestionsOpen(false);
          setActiveSuggestionIndex(-1);
          return;
        }
      }

      const isCurrent = () =>
        mySeq === autocompleteSeqRef.current
        && !isComposingRef.current
        && currentBrowseRef.current.open
        && currentBrowseRef.current.adapter === browseApi
        && modeRef.current === 'browse'
        && (!browseApi.selectProject || authorizedRootRef.current === restrictedRoot);

      const cachedListing = autocompleteCacheRef.current.get(query.dirPath);
      if (cachedListing) {
        const filtered = filterAutocompleteEntries(cachedListing.entries, query.prefix, {
          restrictedRoot,
          listedSymlinks: listedSymlinksRef.current,
          withinProject,
          traversesListedSymlink,
        });
        setSuggestions(filtered);
        setSuggestionsOpen(filtered.length > 0);
        setActiveSuggestionIndex(-1);
        return;
      }

      setSuggestions([]);
      setSuggestionsOpen(false);
      setActiveSuggestionIndex(-1);

      const run = async () => {
        if (!isCurrent()) return;
        let listing: { resolvedPath: string; entries: BrowseEntry[] } | undefined = autocompleteCacheRef.current.get(query.dirPath);
        if (!listing) {
          const cacheEpoch = autocompleteCacheEpochRef.current;
          const writeSeq = ++autocompleteCacheWriteSeqRef.current;
          try {
            if (browseApi.selectProject && query.dirPath !== restrictedRoot) {
              const stat = await browseApi.statPath(query.dirPath);
              if (!isCurrent()) return;
              if (stat.kind !== 'dir' || stat.resolvedPath !== query.dirPath) {
                setSuggestions([]);
                setSuggestionsOpen(false);
                setActiveSuggestionIndex(-1);
                return;
              }
            }
            const res = await browseApi.listDir(query.dirPath);
            if (!isCurrent()) return;
            if (browseApi.selectProject) {
              if (res.resolvedPath !== query.dirPath || !withinProject(restrictedRoot, res.resolvedPath)) {
                setSuggestions([]);
                setSuggestionsOpen(false);
                setActiveSuggestionIndex(-1);
                return;
              }
              setListedSymlinks((links) => {
                const next = replaceListedSymlinks(links, res);
                listedSymlinksRef.current = next;
                return next;
              });
            }
            listing = { resolvedPath: res.resolvedPath, entries: res.entries };
            cacheAutocompleteListing(query.dirPath, listing, writeSeq, cacheEpoch);
          } catch {
            if (!isCurrent()) return;
            setSuggestions([]);
            setSuggestionsOpen(false);
            setActiveSuggestionIndex(-1);
            return;
          }
        }
        const filtered = filterAutocompleteEntries(listing.entries, query.prefix, {
          restrictedRoot,
          listedSymlinks: listedSymlinksRef.current,
          withinProject,
          traversesListedSymlink,
        });
        setSuggestions(filtered);
        setSuggestionsOpen(filtered.length > 0);
        setActiveSuggestionIndex(-1);
      };

      if (immediate) {
        void run();
      } else {
        autocompleteTimerRef.current = setTimeout(() => {
          autocompleteTimerRef.current = null;
          void run();
        }, 180);
      }
    },
    [cacheAutocompleteListing],
  );

  const applySuggestion = useCallback(
    (entry: BrowseEntry) => {
      const nextPath = formatFilledAutocompletePath(entry, pathSyntaxRef.current);
      selectPath(nextPath);
      setActiveSuggestionIndex(-1);
      pathInputRef.current?.focus();
      scheduleAutocomplete(nextPath, true);
    },
    [selectPath, scheduleAutocomplete],
  );

  const refreshList = useCallback(
    async (browseApi: RemoteBrowseAdapter, targetPath: string, {
      root = authorizedRoot, fromInput = false,
    }: { root?: string | null; fromInput?: boolean } = {}) => {
      if (browseApi.selectProject && !withinProject(root, targetPath)) return;
      const mySeq = ++requestSeqRef.current;
      const cacheEpoch = autocompleteCacheEpochRef.current;
      const writeSeq = ++autocompleteCacheWriteSeqRef.current;
      const isCurrent = () => mySeq === requestSeqRef.current && currentBrowseRef.current.open
        && currentBrowseRef.current.adapter === browseApi;
      setLoadingList(true);
      try {
        if (fromInput && browseApi.selectProject && targetPath !== root) {
          const stat = await browseApi.statPath(targetPath);
          if (!isCurrent()) return;
          if (stat.kind !== 'dir' || stat.resolvedPath !== targetPath) {
            toast.error(t('newChat.addRemoteProject.toast.listFailed'));
            return;
          }
        }
        let res = await browseApi.listDir(targetPath);
        if (!isCurrent()) return;
        setParent(browseApi.selectProject && res.resolvedPath === root ? null : res.parent);
        setEntries(res.entries);
        if (browseApi.selectProject) {
          const listing = res;
          setListedSymlinks(links => replaceListedSymlinks(links, listing));
        }
        cacheAutocompleteListing(targetPath, { resolvedPath: res.resolvedPath, entries: res.entries }, writeSeq, cacheEpoch);
        setDrives(res.drives ?? []);
        const resolvedPath = res.resolvedPath;
        if (resolvedPath) {
          setPath(current => current.value === targetPath ? { ...current, value: resolvedPath } : current);
        }
        setLoadingList(false);
        for (let attempt = 0; res.drivesPending && attempt < 3; attempt += 1) {
          try { res = await browseApi.listDir(res.resolvedPath); }
          catch { return; }
          if (!isCurrent()) return;
          setDrives(res.drives ?? []);
        }
      } catch (err) {
        if (!isCurrent()) return;
        toast.error(t(mapIpcErrorToI18nKey(err, { fallback: 'newChat.addRemoteProject.toast.listFailed' })));
        if (browseApi.selectProject) resetRoot();
        else setEntries([]);
      } finally {
        if (mySeq === requestSeqRef.current) setLoadingList(false);
      }
    },
    [t, authorizedRoot, resetRoot, cacheAutocompleteListing],
  );

  useEffect(() => {
    if (!open || !adapter?.selectProject) return;
    window.addEventListener('blur', resetRoot);
    return () => window.removeEventListener('blur', resetRoot);
  }, [open, adapter, resetRoot]);

  useEffect(() => {
    if (!open) return;
    setAuthorizedRoot(null);
    setMode(initialMode);
    selectPath('');
    setEntries([]);
    setListedSymlinks([]);
    setDrives([]);
    setParent(null);
  }, [open, selectedTarget?.key, initialMode, selectPath]);

  useEffect(() => {
    if (!open || !selectedTarget || selectedTarget.kind !== 'device' || hasProvided) {
      setDeviceExisting([]);
      setExistingLoading(false);
      setExistingFailedKey(null);
      return;
    }
    let cancelled = false;
    const targetKey = selectedTarget.key;
    setExistingLoading(true);
    setExistingFailedKey(null);
    setDeviceExisting([]);
    void (async () => {
      try {
        const projects = await loadDeviceLinkExistingProjects(selectedTarget.deviceId);
        if (!cancelled) setDeviceExisting(projects);
      } catch {
        if (!cancelled) {
          setDeviceExisting([]);
          setExistingFailedKey(targetKey);
        }
      } finally {
        if (!cancelled) setExistingLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, selectedTarget?.key, hasProvided, existingReloadNonce]);

  const failedDevice =
    open && selectedTarget?.kind === 'device' && (provided?.failed ?? existingFailedKey === selectedTarget.key)
      ? selectedTarget
      : null;

  const retryExistingProjects = useCallback(() => {
    if (provided) {
      provided.onRetry();
      return;
    }
    if (existingLoading || !open || !selectedTarget || selectedTarget.kind !== 'device') return;
    setExistingLoading(true);
    setExistingFailedKey(null);
    setExistingReloadNonce((n) => n + 1);
  }, [provided, existingLoading, open, selectedTarget]);

  useEffect(() => {
    if (!open || mode !== 'browse' || !adapter || adapter.selectProject) return;
    requestSeqRef.current += 1;
    setEntries([]);
    setParent(null);
    selectPath('~');
    void refreshList(adapter, '~');
  }, [open, mode, adapter, refreshList, selectPath]);

  function refreshFromInput() {
    clearAutocomplete({ clearCache: true });
    if (!adapter) return;
    const normalizedInput = adapter.selectProject
      ? stripSingleTrailingSlashForRestrictedPath(path)
      : path;
    if (
      adapter.selectProject
      && (traversesListedSymlink(listedSymlinks, path) || traversesListedSymlink(listedSymlinks, normalizedInput))
    ) {
      toast.error(t('newChat.addRemoteProject.toast.listFailed'));
      return;
    }
    const targetPath = selectedTarget?.kind === 'device' && pathWasTyped ? normalizedInput.trim() : normalizedInput;
    if (targetPath !== path) {
      setPath((current) => ({
        value: targetPath,
        typed: normalizedInput !== path && targetPath === normalizedInput ? false : current.typed,
      }));
    }
    void refreshList(adapter, targetPath, { fromInput: true });
  }

  const handleEntryClick = useCallback((entry: BrowseEntry) => {
    clearAutocomplete();
    selectPath(entry.childPath);
  }, [selectPath, clearAutocomplete]);

  const handleEntryDouble = useCallback(
    (entry: BrowseEntry) => {
      clearAutocomplete();
      selectPath(entry.childPath);
      if (adapter) void refreshList(adapter, entry.childPath);
    },
    [adapter, refreshList, selectPath, clearAutocomplete],
  );

  const isEntrySelected = useCallback((entry: BrowseEntry): boolean => path === entry.childPath, [path]);

  const handleParent = useCallback(() => {
    clearAutocomplete();
    if (parent == null || !adapter) return;
    selectPath(parent);
    void refreshList(adapter, parent);
  }, [parent, adapter, refreshList, selectPath, clearAutocomplete]);

  const handleAddProject = useCallback(async (explicitPath?: string) => {
    clearAutocomplete();
    if (!selectedTarget || !adapter) return;
    const candidatePath = explicitPath ?? path;
    const trimmedPath = candidatePath.trim();
    if (!trimmedPath) {
      toast.error(t('newChat.addRemoteProject.toast.pathEmpty'));
      return;
    }
    const preservePath = explicitPath !== undefined || !pathWasTyped;
    const rawDir = preservePath ? candidatePath : trimmedPath;
    const dir = adapter.selectProject && !choosingRoot && explicitPath === undefined
      ? stripSingleTrailingSlashForRestrictedPath(rawDir)
      : rawDir;
    if (choosingRoot && !existingProjects.some(project => project.path === dir)) return;
    if (adapter.selectProject && !choosingRoot &&
        (!withinProject(authorizedRoot, dir) || traversesListedSymlink(listedSymlinks, dir) ||
          (candidatePath !== dir && traversesListedSymlink(listedSymlinks, candidatePath)))) {
      toast.error(t('newChat.addRemoteProject.toast.addFailed'));
      return;
    }
    setBusy(true);
    const generation = requestSeqRef.current;
    const isCurrent = () => generation === requestSeqRef.current && currentBrowseRef.current.open
      && currentBrowseRef.current.adapter === adapter;
    try {
      const stat = choosingRoot && adapter.selectProject ? await adapter.selectProject(dir) : await adapter.statPath(dir);
      if (!isCurrent()) return;
      if (adapter.selectProject && (stat.resolvedPath !== dir || (choosingRoot && stat.kind !== 'dir'))) {
        toast.error(t('newChat.addRemoteProject.toast.addFailed'));
        return;
      }
      if (choosingRoot && mode === 'browse') {
        setAuthorizedRoot(dir);
        selectPath(dir);
        await refreshList(adapter, dir, { root: dir });
        return;
      }
      let finalPath = stat.resolvedPath;
      if (stat.kind === 'file') {
        toast.error(t('newChat.addRemoteProject.toast.pathIsFile', { path: finalPath }));
        return;
      }
      if (stat.kind === 'missing') {
        if (existingOnly) {
          toast.error(t('newChat.addRemoteProject.toast.addFailed'));
          return;
        }
        const ok = await confirm({
          title: t('newChat.addRemoteProject.confirmCreate.title'),
          description: t('newChat.addRemoteProject.confirmCreate.description', {
            path: finalPath,
            hostId: selectedTarget.label,
          }),
          confirmText: t('newChat.addRemoteProject.confirmCreate.ok'),
          cancelText: t('newChat.addRemoteProject.confirmCreate.cancel'),
        });
        if (!ok || !isCurrent()) return;
        const mk = await adapter.mkdirP(dir);
        if (!isCurrent()) return;
        if (adapter.selectProject) {
          const created = await adapter.statPath(dir);
          if (!isCurrent()) return;
          if (created.kind !== 'dir' || created.resolvedPath !== dir || mk.resolvedPath !== dir) {
            toast.error(t('newChat.addRemoteProject.toast.addFailed'));
            return;
          }
        }
        finalPath = mk.resolvedPath;
      }
      if (selectedTarget.kind === 'ssh') {
        await onProjectAdded({ kind: 'ssh', hostId: selectedTarget.hostId, path: finalPath });
      } else {
        await onProjectAdded({
          kind: 'device-link',
          deviceId: selectedTarget.deviceId,
          deviceName: selectedTarget.deviceName,
          path: finalPath,
        });
      }
      if (isCurrent()) onOpenChange(false);
    } catch (err) {
      if (!isCurrent()) return;
      if (adapter.selectProject) resetRoot();
      toast.error(errorText ?? t(
        err instanceof SshModelSelectionError
          ? sshModelSelectionErrorKeys[err.reason]
          : mapIpcErrorToI18nKey(err, { fallback: 'newChat.addRemoteProject.toast.addFailed' }),
      ));
    } finally {
      setBusy(false);
    }
  }, [selectedTarget, adapter, path, pathWasTyped, selectPath, confirm, onProjectAdded, onOpenChange, t, errorText, existingOnly,
    choosingRoot, existingProjects, authorizedRoot, listedSymlinks, mode, refreshList, resetRoot, clearAutocomplete]);

  const noTargets = listedTargets.length === 0;
  const emptyIsPiSshFiltered = false;

  return (
    <Dialog.Root open={open} onOpenChange={busy ? undefined : onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="modal-scrim fixed inset-0 z-modal"
        />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          className="modal-panel fixed left-1/2 top-1/2 z-modal flex w-[560px] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 flex-col"
          style={{
            height: noTargets ? undefined : 660,
            maxHeight: '88vh',
          }}
          onEscapeKeyDown={(e) => {
            if (busy) {
              e.preventDefault();
              return;
            }
            if (suggestionsOpen) {
              e.preventDefault();
              clearAutocomplete();
            }
          }}
          onInteractOutside={busy ? (e) => e.preventDefault() : undefined}
          onOpenAutoFocus={(e) => {
            if (targetSelectRef.current) {
              e.preventDefault();
              targetSelectRef.current.focus();
            }
          }}
        >
          <div
            className="flex shrink-0 flex-col gap-1 px-5 py-4"
            style={{ borderBottom: '1px solid var(--border-default, #d4d4d4)' }}
          >
            <div className="flex items-center justify-between">
              <Dialog.Title
                className="text-15 font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                {title ?? t('newChat.addRemoteProject.title')}
              </Dialog.Title>
              <Dialog.Close asChild disabled={busy}>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t('newChat.addRemoteProject.cancel')}
                  className="flex h-6 w-6 items-center justify-center rounded-lg transition-colors hover:bg-[var(--surface-chip)] disabled:opacity-40"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <X size={16} />
                </button>
              </Dialog.Close>
            </div>
            <p className="text-12" style={{ color: 'var(--text-tertiary)' }}>
              {t('newChat.addRemoteProject.hint')}
            </p>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
            {noTargets ? (
              <div className="text-13 py-8 text-center" style={{ color: 'var(--text-secondary)' }}>
                {t(emptyIsPiSshFiltered
                  ? 'newChat.addRemoteProject.emptyPiSshFiltered'
                  : 'newChat.addRemoteProject.empty')}
              </div>
            ) : (
              <>
                <label className="flex shrink-0 flex-col gap-1">
                  <span
                    className="text-12 font-medium"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {t('newChat.addRemoteProject.host')}
                  </span>
                  <select
                    ref={targetSelectRef}
                    value={selectedKey ?? ''}
                    onChange={(e) => setSelectedKey(e.target.value || null)}
                    disabled={busy}
                    className="h-9 rounded-lg border bg-transparent px-2 text-13 outline-none"
                    style={{
                      borderColor: 'var(--border-default)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    {selectedKey === null && (
                      <option value="" disabled>
                        {t('newChat.addRemoteProject.selectTargetPlaceholder')}
                      </option>
                    )}
                    {sshTargets.length > 0 && (
                      <optgroup label={t('newChat.addRemoteProject.sourceGroupSsh')}>
                        {sshTargets.map((tg) => (
                          <option key={tg.key} value={tg.key} disabled={!!sshUnavailableReason}>
                            {sshUnavailableReason ? `${tg.label} · ${sshUnavailableReason}` : tg.label}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {deviceTargets.length > 0 && (
                      <optgroup label={t('newChat.addRemoteProject.sourceGroupDevice')}>
                        {deviceTargets.map((tg) => (
                          <option key={tg.key} value={tg.key}>
                            {tg.label}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                  {sshUnavailableReason && sshTargets.length > 0 && (
                    <span className="text-12" style={{ color: 'var(--text-secondary)' }}>
                      {sshUnavailableReason}
                    </span>
                  )}
                  {selectedKey === null && requestedDeviceUnavailable && (
                    <span className="text-12" style={{ color: 'var(--text-secondary)' }}>
                      {t('newChat.addRemoteProject.requestedDeviceUnavailable')}
                    </span>
                  )}
                </label>

                <SegmentedControl
                  className="shrink-0"
                  aria-label={title ?? t('newChat.addRemoteProject.title')}
                  value={mode}
                  disabled={busy}
                  fullWidth
                  onValueChange={(next) => {
                    clearAutocomplete({ clearCache: true });
                    setMode(next);
                    if (next === 'existing') {
                      if (adapter?.selectProject) resetRoot();
                      else selectPath('');
                    }
                  }}
                  options={[
                    { value: 'existing', label: t('newChat.addRemoteProject.tabExisting') },
                    { value: 'browse', label: t('newChat.addRemoteProject.tabBrowse') },
                  ]}
                />

                {mode === 'existing' || choosingRoot ? (
                  <div
                    className="min-h-0 flex-1 overflow-y-auto rounded-lg border"
                    style={{ borderColor: 'var(--border-default)' }}
                  >
                    {(provided?.loading ?? existingLoading) ? (
                      <div className="text-12 py-8 text-center" style={{ color: 'var(--text-tertiary)' }}>
                        {t('newChat.addRemoteProject.existingLoading')}
                      </div>
                    ) : failedDevice ? (
                      <div className="p-3">
                        <ErrorNotice
                          role="alert"
                          message={t('newChat.folderPicker.remoteProjectsLoadFailed', {
                            device: failedDevice.deviceName,
                          })}
                          actions={
                            <>
                              <Button
                                size="sm"
                                compact
                                type="button"
                                disabled={busy || existingLoading}
                                onClick={retryExistingProjects}
                              >
                                <RefreshCw size={12} />
                                {t('newChat.folderPicker.retryRemoteProjects')}
                              </Button>
                              {!choosingRoot && (
                                <Button
                                  size="sm"
                                  compact
                                  tone="quiet"
                                  type="button"
                                  disabled={busy}
                                  onClick={() => {
                                    clearAutocomplete({ clearCache: true });
                                    setMode('browse');
                                  }}
                                >
                                  {t('newChat.addRemoteProject.tabBrowse')}
                                </Button>
                              )}
                            </>
                          }
                        />
                      </div>
                    ) : existingProjects.length === 0 ? (
                      <div className="flex flex-col items-center gap-2 py-8">
                        <span className="text-12 text-center px-4" style={{ color: 'var(--text-tertiary)' }}>
                          {choosingRoot ? t('newChat.folderPicker.noProjects') : t('newChat.addRemoteProject.existingEmpty')}
                        </span>
                        {!choosingRoot && <button
                          type="button"
                          onClick={() => {
                            clearAutocomplete({ clearCache: true });
                            setMode('browse');
                          }}
                          className="text-12 font-medium underline-offset-2 hover:underline"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {t('newChat.addRemoteProject.tabBrowse')}
                        </button>}
                      </div>
                    ) : (
                      existingProjects.map((project) => {
                        const selected = path === project.path;
                        const quoteName = selectedTarget?.kind === 'ssh' && project.name.trim() !== project.name;
                        return (
                          <button
                            key={project.path}
                            type="button"
                            onClick={() => selectPath(project.path)}
                            onDoubleClick={() => void handleAddProject(project.path)}
                            title={project.path}
                            disabled={busy}
                            className={cn(
                              'flex w-full items-center gap-2 px-3 py-2 text-left text-13 transition-colors',
                              !selected && 'hover:bg-[var(--surface-chip)]',
                              busy && 'cursor-not-allowed opacity-60',
                            )}
                            style={{
                              color: 'var(--text-primary)',
                              ...(selected ? { backgroundColor: 'var(--settings-menu-bg-selected)' } : {}),
                            }}
                          >
                            <Folder size={14} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                            <span className="flex min-w-0 flex-col">
                              <span className="truncate" style={quoteName ? { whiteSpace: 'pre' } : undefined}>
                                {quoteName ? JSON.stringify(project.name) : project.name}
                              </span>
                              <span
                                className="truncate text-11"
                                style={{
                                  color: 'var(--text-tertiary)',
                                  fontFamily: 'var(--app-font-code, var(--app-font-code-default))',
                                }}
                              >
                                {project.path}
                              </span>
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                ) : (
                  <>
                    <div className="flex shrink-0 flex-col gap-1">
                      <label
                        htmlFor={pathInputId}
                        className="text-12 font-medium"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {t('newChat.addRemoteProject.path')}
                      </label>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={handleParent}
                          disabled={busy || loadingList || parent == null}
                          title={t('newChat.addRemoteProject.parent')}
                          className={cn(
                            'flex h-9 w-9 items-center justify-center rounded-lg border',
                            (busy || loadingList || parent == null) && 'cursor-not-allowed opacity-60',
                          )}
                          style={{ borderColor: 'var(--border-default)', color: 'var(--text-secondary)' }}
                        >
                          <ChevronLeft size={14} />
                        </button>
                        <div className="relative flex-1">
                          <input
                            id={pathInputId}
                            ref={pathInputRef}
                            type="text"
                            value={path}
                            aria-autocomplete="list"
                            aria-expanded={suggestionsOpen}
                            aria-controls={suggestionsOpen ? suggestionsListboxId : undefined}
                            aria-activedescendant={
                              suggestionsOpen && activeSuggestionIndex >= 0 && suggestions[activeSuggestionIndex]
                                ? `${suggestionsListboxId}-option-${activeSuggestionIndex}`
                                : undefined
                            }
                            onChange={(e) => {
                              const nextValue = e.target.value;
                              setPath({ value: nextValue, typed: true });
                              setActiveSuggestionIndex(-1);
                              if (isComposingRef.current || (e.nativeEvent as InputEvent).isComposing) {
                                clearAutocomplete();
                                return;
                              }
                              scheduleAutocomplete(nextValue);
                            }}
                            onFocus={() => {
                              blurredDuringCompositionRef.current = false;
                            }}
                            onCompositionStart={() => {
                              isComposingRef.current = true;
                              blurredDuringCompositionRef.current = false;
                              clearAutocomplete();
                            }}
                            onCompositionEnd={(e) => {
                              const blurred = blurredDuringCompositionRef.current;
                              isComposingRef.current = false;
                              blurredDuringCompositionRef.current = false;
                              if (!blurred) scheduleAutocomplete(e.currentTarget.value);
                            }}
                            onBlur={() => {
                              if (isComposingRef.current) blurredDuringCompositionRef.current = true;
                              clearAutocomplete({ clearCache: true });
                            }}
                            onKeyDown={(e) => {
                              if (isComposingRef.current || e.nativeEvent.isComposing) return;
                              if (e.key === 'Escape' && suggestionsOpen) {
                                e.preventDefault();
                                e.stopPropagation();
                                clearAutocomplete();
                                return;
                              }
                              if (e.key === 'ArrowDown' && suggestionsOpen && suggestions.length > 0) {
                                e.preventDefault();
                                setActiveSuggestionIndex((prev) => (prev < 0 ? 0 : (prev + 1) % suggestions.length));
                                return;
                              }
                              if (e.key === 'ArrowUp' && suggestionsOpen && suggestions.length > 0) {
                                e.preventDefault();
                                setActiveSuggestionIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
                                return;
                              }
                              if (e.key === 'Tab' && !e.shiftKey && suggestionsOpen && suggestions.length > 0) {
                                e.preventDefault();
                                const chosen = activeSuggestionIndex >= 0
                                  ? suggestions[activeSuggestionIndex]
                                  : suggestions[0];
                                if (chosen) applySuggestion(chosen);
                                return;
                              }
                              if (e.key === 'Enter') {
                                if (suggestionsOpen && activeSuggestionIndex >= 0 && suggestions[activeSuggestionIndex]) {
                                  e.preventDefault();
                                  applySuggestion(suggestions[activeSuggestionIndex]);
                                  return;
                                }
                                refreshFromInput();
                              }
                            }}
                            disabled={busy}
                            placeholder={authorizedRoot ?? '~/projects/my-repo'}
                            className="h-9 w-full rounded-lg border bg-transparent px-2 text-13 outline-none"
                            style={{
                              borderColor: 'var(--border-default)',
                              color: 'var(--text-primary)',
                              fontFamily: 'var(--app-font-code, var(--app-font-code-default))',
                            }}
                          />
                          {suggestionsOpen && suggestions.length > 0 && (
                            <div
                              id={suggestionsListboxId}
                              role="listbox"
                              aria-label={t('newChat.addRemoteProject.pathSuggestions')}
                              className="absolute left-0 right-0 top-full z-dropdown mt-1 max-h-[200px] overflow-y-auto rounded-lg border py-1"
                              style={{
                                backgroundColor: 'var(--surface-elevated)',
                                borderColor: 'var(--border-default)',
                                boxShadow: 'var(--shadow-menu)',
                              }}
                            >
                              {suggestions.map((entry, idx) => {
                                const isActive = idx === activeSuggestionIndex;
                                return (
                                  <button
                                    key={entry.childPath}
                                    ref={(el) => {
                                      suggestionOptionRefs.current[idx] = el;
                                    }}
                                    id={`${suggestionsListboxId}-option-${idx}`}
                                    type="button"
                                    role="option"
                                    aria-selected={isActive}
                                    onMouseDown={(e) => e.preventDefault()}
                                    onMouseMove={() => {
                                      if (activeSuggestionIndex !== idx) setActiveSuggestionIndex(idx);
                                    }}
                                    onClick={() => applySuggestion(entry)}
                                    className={cn(
                                      'flex w-full items-center gap-2 px-3 py-1.5 text-left text-13 transition-colors',
                                      !isActive && 'hover:bg-[var(--surface-chip)]',
                                    )}
                                    style={{
                                      color: 'var(--text-primary)',
                                      fontFamily: 'var(--app-font-code, var(--app-font-code-default))',
                                      ...(isActive ? { backgroundColor: 'var(--settings-menu-bg-selected)' } : {}),
                                    }}
                                  >
                                    {entry.kind === 'symlink' ? (
                                      <FolderSymlink size={14} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                                    ) : (
                                      <Folder size={14} className="shrink-0" style={{ color: 'var(--text-tertiary)' }} />
                                    )}
                                    <span className="truncate">{entry.name}</span>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={refreshFromInput}
                          disabled={busy || loadingList}
                          title={t('newChat.addRemoteProject.refresh')}
                          className={cn(
                            'flex h-9 w-9 items-center justify-center rounded-lg border',
                            (busy || loadingList) && 'cursor-not-allowed opacity-60',
                          )}
                          style={{ borderColor: 'var(--border-default)', color: 'var(--text-secondary)' }}
                        >
                          {loadingList ? <Spinner size={14} /> : <RotateCw size={14} />}
                        </button>
                      </div>
                    </div>

                    {drives.length > 1 ? <div className="flex shrink-0 flex-wrap gap-2" role="group" aria-label={t('newChat.addRemoteProject.path')}>
                      {drives.map(drive => <Button key={drive.path} variant="secondary" size="sm"
                        type="button" disabled={busy || loadingList} aria-pressed={drive.current}
                        onClick={() => { clearAutocomplete(); selectPath(drive.path); if (adapter) void refreshList(adapter, drive.path); }}>
                        {drive.name}
                      </Button>)}
                    </div> : null}
                    <div
                      className="min-h-0 flex-1 overflow-y-auto rounded-lg border"
                      style={{ borderColor: 'var(--border-default)' }}
                    >
                      {entries.length === 0 ? (
                        <div
                          className="text-12 py-8 text-center"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          {loadingList
                            ? t('newChat.addRemoteProject.loading')
                            : t('newChat.addRemoteProject.noSubdirs')}
                        </div>
                      ) : (
                        entries.map((entry) => {
                          const selected = isEntrySelected(entry);
                          const blocked = !!adapter?.selectProject && entry.kind === 'symlink';
                          return (
                            <button
                              key={entry.childPath}
                              type="button"
                              onClick={() => handleEntryClick(entry)}
                              onDoubleClick={() => handleEntryDouble(entry)}
                              title={blocked ? undefined : t('newChat.addRemoteProject.doubleClickHint')}
                              disabled={busy || blocked}
                              className={cn(
                                'flex w-full items-center gap-2 px-3 py-2 text-left text-13 transition-colors',
                                !selected && !blocked && 'hover:bg-[var(--surface-chip)]',
                                (busy || blocked) && 'cursor-not-allowed opacity-60',
                              )}
                              style={{
                                color: 'var(--text-primary)',
                                ...(selected ? { backgroundColor: 'var(--settings-menu-bg-selected)' } : {}),
                              }}
                            >
                              {entry.kind === 'symlink' ? (
                                <FolderSymlink size={14} style={{ color: 'var(--text-tertiary)' }} />
                              ) : (
                                <Folder size={14} style={{ color: 'var(--text-tertiary)' }} />
                              )}
                              <span className="truncate">{entry.name}</span>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </>
                )}
              </>
            )}
          </div>

          <div
            className="flex shrink-0 justify-end gap-2.5 px-5 py-3"
            style={{ borderTop: '1px solid var(--border-default)' }}
          >
            <Dialog.Close asChild disabled={busy}>
              <Button
                variant="secondary"
                size="lg"
                type="button"
                disabled={busy}
                className="min-w-[96px]"
              >
                {t('newChat.addRemoteProject.cancel')}
              </Button>
            </Dialog.Close>
            <Button
              variant="cta"
              size="lg"
              loading={busy}
              type="button"
              onClick={() => void handleAddProject()}
              disabled={busy || noTargets || !selectedTarget || !path.trim()}
              className="min-w-[96px]"
            >
              {choosingRoot && mode === 'browse' ? t('newChat.addRemoteProject.tabBrowse') : confirmText ?? t('newChat.addRemoteProject.add')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
