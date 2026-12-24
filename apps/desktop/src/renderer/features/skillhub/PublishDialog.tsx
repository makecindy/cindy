import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import { X, CloudUpload, Globe, Users, Lock, RefreshCw, CircleAlert } from 'lucide-react';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { normalizeFrontmatterVersion, pickDefaultVersion, readFrontmatterString } from './versionUtils';
import { triggerIncrementalSync } from './hooks/useSkillSync';
import { invalidateHash } from './hooks/useSkillFolderHash';
import { refresh as refreshSkillhub } from './hooks/useSkillhub';
import { getPublishErrorCopy, type PublishActionType } from './lib/publishErrorMap';
import { shouldHandlePublishProgressEvent } from './lib/publishProgressFilter';
import { buildPublishFailureEvent, shouldDispatchPublishResultFallback } from './lib/publishFailureFallback';
import { useSkillhubIdentityPolicy } from './hooks/useSkillhubIdentityPolicy';
import {
  buildSkillhubPublishParams,
  validatePlatformTagSelection,
  validateVisibilityScope,
  type PublishFormValues,
  type PublishVisibility,
} from './lib/publishForm';
import type { MarketCategory } from '../../../shared/skillhubCategory';
import { PlatformTagSelector } from './components/PlatformTagSelector';
import { SkillAudienceField } from './components/SkillAudienceField';
import { skillAudienceOfDraft } from './lib/skillAudienceDraft';
import { ALL_MEMBERS_DRAFT, type AudienceDraft } from '@cindy/plugin-protocol/audience-draft';

type PublishPhase =
  | 'empty'
  | 'packing'
  | 'init'
  | 'uploading'
  | 'commit'
  | 'scanning'
  | 'failure';

interface FailurePayload {
  errorCode: SkillhubPublishErrorCode;
  message: string;
}

export interface ScanResultPayload {
  status: string;
  rejectionReason?: string;
  gates?: Array<{ name: string; label?: Record<string, string>; status: string; issues?: unknown[] }>;
}

interface ScanGateProgress {
  name: string;
  status: string;
}

interface PublishState {
  phase: PublishPhase;
  failurePayload: FailurePayload | null;
  publishedMeta: { slug: string; version: string } | null;
  scanGates: ScanGateProgress[];
}

type PublishAction =
  | { type: 'SUBMIT' }
  | { type: 'PROGRESS'; event: SkillhubPublishProgressEvent }
  | { type: 'RETRY_FULL' }
  | { type: 'RETRY_UPLOAD' }
  | { type: 'REPUBLISH' }
  | { type: 'START_SCANNING'; slug: string; version: string }
  | { type: 'UPDATE_SCAN_GATES'; gates: ScanGateProgress[] }
  | { type: 'CLOSE' };

function publishReducer(state: PublishState, action: PublishAction): PublishState {
  switch (action.type) {
    case 'SUBMIT':
      return { ...state, phase: 'packing', failurePayload: null, publishedMeta: null, scanGates: [] };

    case 'PROGRESS': {
      const ev = action.event;
      if (ev.phase === 'packing') return { ...state, phase: 'packing' };
      if (ev.phase === 'init') return { ...state, phase: 'init' };
      if (ev.phase === 'uploading') return { ...state, phase: 'uploading' };
      if (ev.phase === 'commit') return { ...state, phase: 'commit' };
      if (ev.phase === 'scan-status') {
        return {
          ...state,
          phase: 'scanning',
          publishedMeta: { slug: ev.name, version: ev.version },
          scanGates: (ev.gates ?? []).map((g) => ({ name: g.name, status: g.status })),
        };
      }
      if (ev.phase === 'failed') {
        return {
          ...state,
          phase: 'failure',
          failurePayload: { errorCode: ev.errorCode as SkillhubPublishErrorCode, message: ev.message },
        };
      }
      return state;
    }

    case 'RETRY_FULL':
      return { ...state, phase: 'packing', failurePayload: null, publishedMeta: null, scanGates: [] };

    case 'RETRY_UPLOAD':
      return { ...state, phase: 'uploading', failurePayload: null, publishedMeta: null, scanGates: [] };

    case 'START_SCANNING':
      return { ...state, phase: 'scanning', publishedMeta: { slug: action.slug, version: action.version }, scanGates: [] };

    case 'UPDATE_SCAN_GATES':
      return { ...state, scanGates: action.gates };

    case 'REPUBLISH':
      return { phase: 'empty', failurePayload: null, publishedMeta: null, scanGates: [] };

    case 'CLOSE':
      return { phase: 'empty', failurePayload: null, publishedMeta: null, scanGates: [] };

    default:
      return state;
  }
}

const INITIAL_STATE: PublishState = {
  phase: 'empty',
  failurePayload: null,
  publishedMeta: null,
  scanGates: [],
};

const DESCRIPTION_LIMIT = 2_000;
const CHANGELOG_LIMIT = 280;

function isWorkingPhase(phase: PublishPhase): boolean {
  return (
    phase === 'packing' ||
    phase === 'init' ||
    phase === 'uploading' ||
    phase === 'commit' ||
    phase === 'scanning'
  );
}

interface CategoryState {
  loading: boolean;
  categories: MarketCategory[];
  error: string | null;
}

function isValidVersion(v: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(v);
}

function cleanName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-{2,}/g, '-');
}

function isValidName(name: string): boolean {
  return /^[a-z0-9-]+$/.test(name);
}

function WhitePillButton({
  children,
  onClick,
}: {
  children: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <Button variant="secondary" size="md" compact
      type="button"
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function BlackPillButton({
  children,
  onClick,
  disabled,
  loading,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  loading?: boolean;
}) {
  return (
    <Button
      variant="cta"
      size="md"
      compact
      type="button"
      onClick={onClick}
      loading={loading}
      disabled={disabled}
    >
      {children}
    </Button>
  );
}

function FieldLabel({ children }: { children: React.ReactNode }) {
  return (
    <label className="block px-0.5 text-13 font-medium text-[var(--settings-section-desc)]">
      {children}
    </label>
  );
}

function TextInput({
  value,
  onChange,
  placeholder,
  readOnly,
  invalid,
}: {
  value: string;
  onChange?: (v: string) => void;
  placeholder?: string;
  readOnly?: boolean;
  invalid?: boolean;
}) {
  return (
    <input
      type="text"
      value={value}
      readOnly={readOnly}
      onChange={(e) => onChange?.(e.target.value)}
      placeholder={placeholder}
      className={cn(
        'w-full rounded-full border px-3 py-2 text-sm',
        'bg-[var(--settings-input-bg)] text-[var(--settings-input-text)] placeholder:text-[var(--settings-input-placeholder)]',
        'border-[var(--settings-input-border)]',
        'focus:outline-none focus:ring-2 focus:ring-[var(--focus-ring-soft)] focus:border-transparent',
        'transition-colors',
        readOnly && 'cursor-default opacity-70',
        invalid && 'border-[var(--settings-input-placeholder)] bg-[var(--surface-chip)]',
        'select-text',
      )}
    />
  );
}

function TextareaInput({
  value,
  onChange,
  placeholder,
  rows = 3,
  readOnly,
  maxLength,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  rows?: number;
  readOnly?: boolean;
  maxLength?: number;
}) {
  return (
    <textarea
      value={value}
      readOnly={readOnly}
      maxLength={maxLength}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      rows={rows}
      className={cn(
        'w-full resize-none rounded-xl border px-3 py-2 text-sm',
        'bg-[var(--settings-input-bg)] text-[var(--settings-input-text)] placeholder:text-[var(--settings-input-placeholder)]',
        'border-[var(--settings-input-border)]',
        'focus:outline-none focus:ring-2 focus:ring-[var(--focus-ring-soft)] focus:border-transparent',
        'transition-colors select-text',
        readOnly && 'cursor-default opacity-70',
      )}
    />
  );
}

export function VisibilityCard({
  value,
  label,
  description,
  icon,
  selected,
  disabled,
  onSelect,
  children,
}: {
  value: PublishVisibility;
  label: string;
  description: string;
  icon: React.ReactNode;
  selected: boolean;
  disabled?: boolean;
  onSelect: (v: PublishVisibility) => void;
  children?: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        'flex flex-col gap-1.5 rounded-xl border bg-[var(--cmd-palette-bg)]',
        'p-3 transition-colors',
        selected
          ? 'border-[var(--settings-theme-preview-border-active)]'
          : 'border-[var(--cmd-palette-border)]',
        !disabled && !selected && 'hover:border-[var(--file-chip-bg)]',
        disabled && 'cursor-not-allowed opacity-50',
      )}
    >
      <button
        type="button"
        disabled={disabled}
        onClick={() => !disabled && onSelect(value)}
        className={cn(
          'flex flex-col items-start gap-1.5 text-left',
          disabled && 'cursor-not-allowed',
        )}
      >
        <div className="flex items-center gap-2">
          <span
            className={cn(
              'flex h-3.5 w-3.5 items-center justify-center',
              selected
                ? 'text-[var(--msg-assistant-text)]'
                : 'text-[var(--settings-section-desc)]',
            )}
          >
            {icon}
          </span>
          <span className="text-sm font-medium text-[var(--msg-assistant-text)]">
            {label}
          </span>
        </div>
        <span className="text-xs leading-[1.4] text-[var(--cmd-palette-item-meta)]">
          {description}
        </span>
      </button>
      {children}
    </div>
  );
}

export interface PublishDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  skill: SkillhubSkill;
  isFirstPublish: boolean;
  autoCleanName?: boolean;
  latestVersion?: string;
  latestVersionStatus?: string | null;
  pendingVersion?: { version?: string | null; status?: string | null } | null;
  onLocalRenamed?: (newAbsolutePath: string, newName: string) => void;
  onScanResult?: (result: ScanResultPayload) => void;
}

export function PublishDialog({
  open,
  onOpenChange,
  skill,
  isFirstPublish,
  autoCleanName = false,
  latestVersion,
  latestVersionStatus,
  pendingVersion,
  onLocalRenamed,
  onScanResult,
}: PublishDialogProps) {
  const [pubState, dispatch] = useReducer(publishReducer, INITIAL_STATE);
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const { user } = useAuth();
  const identityPolicy = useSkillhubIdentityPolicy(user);
  const dialogOwner = useMemo(() => getDataOwnerGeneration(), [open]);
  const isDialogOwnerCurrent = isDataOwnerGenerationCurrent(dialogOwner);

  const [renameAfterFailure, setRenameAfterFailure] = useState(false);
  const effectiveFirstPublish = isFirstPublish || renameAfterFailure;
  const canRename = autoCleanName || renameAfterFailure;
  useEffect(() => { if (!open) setRenameAfterFailure(false); }, [open]);
  const { t } = useTranslation();

  const renamedToRef = useRef<{ absolutePath: string; name: string } | null>(null);
  const activePublishNameRef = useRef<string | null>(null);
  const failedProgressNameRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const effectiveSkill = useCallback(
    (): { absolutePath: string; name: string } => ({
      absolutePath: renamedToRef.current?.absolutePath ?? skill.absolutePath,
      name: renamedToRef.current?.name ?? skill.name,
    }),
    [skill.absolutePath, skill.name],
  );

  const notifyRenameAndReset = useCallback(() => {
    if (renamedToRef.current) {
      onLocalRenamed?.(renamedToRef.current.absolutePath, renamedToRef.current.name);
      renamedToRef.current = null;
    }
  }, [onLocalRenamed]);

  const reconcileCommittedRename = useCallback(() => {
    if (mountedRef.current && isDataOwnerIdCurrent(dialogOwner)) notifyRenameAndReset();
    else renamedToRef.current = null;
  }, [dialogOwner, notifyRenameAndReset]);

  useEffect(() => {
    if (!open || isDialogOwnerCurrent) return;
    activePublishNameRef.current = null;
    failedProgressNameRef.current = null;
    reconcileCommittedRename();
    dispatch({ type: 'CLOSE' });
    onOpenChange(false);
  }, [open, isDialogOwnerCurrent, onOpenChange, reconcileCommittedRename]);

  const [categoryState, setCategoryState] = useState<CategoryState>({
    loading: false,
    categories: [],
    error: null,
  });
  const platformCategories = useMemo(() => categoryState.categories, [categoryState.categories]);

  const loadCategories = useCallback(async () => {
    setCategoryState({ loading: true, categories: [], error: null });
    try {
      const res = await window.electronAPI.skillhub.listCategories();
      if (!isDataOwnerGenerationCurrent(dialogOwner)) return;
      if (res.success) {
        setCategoryState({
          loading: false,
          categories: res.categories ?? [],
          error: null,
        });
        return;
      }
      setCategoryState({
        loading: false,
        categories: [],
        error: res.error ?? 'Failed to load categories',
      });
    } catch (err) {
      if (!isDataOwnerGenerationCurrent(dialogOwner)) return;
      setCategoryState({
        loading: false,
        categories: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, [dialogOwner]);

  useEffect(() => {
    if (!open || !effectiveFirstPublish) return;
    void loadCategories();
  }, [open, effectiveFirstPublish, loadCategories]);

  const frontmatterDisplayName =
    readFrontmatterString(skill.frontmatter?.['displayName']) ??
    readFrontmatterString(skill.frontmatter?.['name']) ??
    skill.name;
  const frontmatterSummary =
    readFrontmatterString(skill.frontmatter?.['summary']) ??
    readFrontmatterString(skill.frontmatter?.['description']) ??
    '';
  const frontmatterVersion = normalizeFrontmatterVersion(skill.frontmatter?.['version']);

  const defaultVersion = pickDefaultVersion(frontmatterVersion, latestVersion, pendingVersion, latestVersionStatus);
  const [form, setForm] = useState<PublishFormValues>(() => ({
    name: autoCleanName ? '' : skill.name,
    version: defaultVersion,
    displayName: frontmatterDisplayName,
    summary: frontmatterSummary,
    description: frontmatterSummary,
    visibility: 'PUBLIC',
    publisherMode: identityPolicy.ownerType === 'organization' ? 'team' : 'personal',
    ownerTeamSlug: '',
    visibleDeptIds: [],
    sharedTeamSlugs: [],
    changelog: '',
    categorySlugs: [],
  }));

  useEffect(() => {
    if (open && pubState.phase === 'empty') {
      setForm({
        name: autoCleanName ? '' : skill.name,
        version: pickDefaultVersion(frontmatterVersion, latestVersion, pendingVersion, latestVersionStatus),
        displayName: frontmatterDisplayName,
        summary: frontmatterSummary,
        description: frontmatterSummary,
        visibility: 'PUBLIC',
        publisherMode: identityPolicy.ownerType === 'organization' ? 'team' : 'personal',
        ownerTeamSlug: '',
        visibleDeptIds: [],
        sharedTeamSlugs: [],
        changelog: '',
        categorySlugs: [],
      });
      setAudienceDraft({ ...ALL_MEMBERS_DRAFT });
    }
  }, [open, latestVersion, latestVersionStatus, pendingVersion, identityPolicy.ownerType]);

  useEffect(() => {
    if (!open) return;
    const unsubscribe = window.electronAPI.skillhub.onPublishProgress((event) => {
      if (!isDataOwnerGenerationCurrent(dialogOwner)) return;
      const activeName = activePublishNameRef.current;
      if (!shouldHandlePublishProgressEvent(event, activeName)) return;
      if (event.phase === 'done') {
        const { name, version } = event;
        activePublishNameRef.current = name;
        dispatch({ type: 'START_SCANNING', slug: name, version });
        return;
      }
      if (event.phase === 'scan-status') {
        dispatch({ type: 'PROGRESS', event });
        return;
      }
      if (event.phase === 'scan-result') {
        const owner = getDataOwnerGeneration();
        const eff = effectiveSkill();
        if (event.name !== eff.name) return;
        void (async () => {
          invalidateHash(eff.absolutePath);
          await refreshSkillhub();
          if (!isDataOwnerGenerationCurrent(owner)) return;
          void triggerIncrementalSync([event.name]);
          dispatch({ type: 'CLOSE' });
          onOpenChange(false);
          if (renamedToRef.current) {
            onLocalRenamed?.(renamedToRef.current.absolutePath, renamedToRef.current.name);
            renamedToRef.current = null;
          }
          activePublishNameRef.current = null;
          failedProgressNameRef.current = null;
          if (isDataOwnerGenerationCurrent(owner)) {
            onScanResult?.({ status: event.status, gates: event.gates, rejectionReason: event.rejectionReason });
          }
        })();
        return;
      }
      if (event.phase === 'failed') {
        failedProgressNameRef.current = event.name ?? activeName;
      }
      dispatch({ type: 'PROGRESS', event });
    });
    return unsubscribe;
  }, [open, onOpenChange, onLocalRenamed, onScanResult, effectiveSkill, dialogOwner]);

  const nameMissing = effectiveFirstPublish && form.name.length === 0;
  const nameError = form.name.length > 0 && !isValidName(form.name);
  const displayNameError = form.displayName.length > 64;
  const descriptionLength = Array.from(form.summary).length;
  const descriptionError = descriptionLength > DESCRIPTION_LIMIT;
  const changelogRequired = !effectiveFirstPublish && form.changelog.trim().length === 0;
  const changelogError = !effectiveFirstPublish && form.changelog.length > CHANGELOG_LIMIT;
  const versionError = form.version.length > 0 && !isValidVersion(form.version);

  const visibilityScopeValidation = identityPolicy.ownerType
    ? { ok: true as const }
    : validateVisibilityScope(form);
  const visibilityAllowed = identityPolicy.allowedVisibilities.includes(form.visibility);
  const [audienceDraft, setAudienceDraft] = useState<AudienceDraft>(() => ({ ...ALL_MEMBERS_DRAFT }));

  const choosesAudience = effectiveFirstPublish
    && identityPolicy.ownerType === 'organization'
    && form.visibility === 'DEPARTMENT_SCOPED';
  const audience = useMemo(
    () => (choosesAudience ? skillAudienceOfDraft(audienceDraft) : null),
    [choosesAudience, audienceDraft],
  );
  const categoryValidation = effectiveFirstPublish
    ? validatePlatformTagSelection({
      loading: categoryState.loading,
      error: categoryState.error,
      categories: platformCategories,
      selectedSlugs: form.categorySlugs,
    })
    : { ok: true as const };

  const canSubmit =
    (effectiveFirstPublish ? isValidName(form.name) : true) &&
    isValidVersion(form.version) &&
    categoryValidation.ok &&
    (effectiveFirstPublish ? !displayNameError : true) &&
    (effectiveFirstPublish ? !descriptionError : true) &&
    !changelogRequired &&
    !changelogError &&
    visibilityAllowed &&
    (!choosesAudience || audience !== null) &&
    (effectiveFirstPublish ? visibilityScopeValidation.ok : true);

  const buildCurrentPublishParams = useCallback(
    (publishAbsolutePath: string, submitName: string): SkillhubPublishParams => buildSkillhubPublishParams({
      form,
      publishAbsolutePath,
      submitName,
      isFirstPublish: effectiveFirstPublish,
      ownerType: identityPolicy.ownerType,
      categories: platformCategories,
      ...(audience ? { audience } : {}),
    }),
    [form, effectiveFirstPublish, identityPolicy.ownerType, platformCategories, audience],
  );

  const runPublish = useCallback((params: SkillhubPublishParams) => {
    if (!isDataOwnerGenerationCurrent(dialogOwner)) return;
    activePublishNameRef.current = params.name;
    failedProgressNameRef.current = null;
    void window.electronAPI.skillhub.publish(params)
      .then((res) => {
        if (!isDataOwnerGenerationCurrent(dialogOwner)) return;
        if (res.success) {
          if (activePublishNameRef.current !== params.name) return;
          if (res.result) {
            dispatch({ type: 'START_SCANNING', slug: res.result.name, version: res.result.version });
          }
          return;
        }
        if (!shouldDispatchPublishResultFallback(params.name, activePublishNameRef.current, failedProgressNameRef.current)) return;
        dispatch({
          type: 'PROGRESS',
          event: buildPublishFailureEvent(params.name, res.errorCode, res.error),
        });
      })
      .catch((err) => {
        if (!isDataOwnerGenerationCurrent(dialogOwner)) return;
        if (!shouldDispatchPublishResultFallback(params.name, activePublishNameRef.current, failedProgressNameRef.current)) return;
        dispatch({
          type: 'PROGRESS',
          event: buildPublishFailureEvent(params.name, 'INTERNAL', err),
        });
      });
  }, [dialogOwner]);

  const handleSubmit = useCallback(async () => {
    if (!canSubmit || !isDataOwnerGenerationCurrent(dialogOwner)) return;

    const eff = effectiveSkill();
    const submitName = effectiveFirstPublish
      ? form.name.replace(/^-+|-+$/g, '')
      : eff.name;

    const ok = await confirm({
      title: effectiveFirstPublish
        ? t('skillhub.publishDialog.confirmFirstTitle')
        : t('skillhub.publishDialog.confirmVersionTitle', { version: form.version }),
      description: effectiveFirstPublish
        ? t('skillhub.publishDialog.confirmFirstDesc', { name: submitName })
        : t('skillhub.publishDialog.confirmVersionDesc'),
      confirmText: t('skillhub.publishDialog.confirmPublish'),
      cancelText: t('skillhub.publishDialog.confirmReconsider'),
    });
    if (!ok || !isDataOwnerGenerationCurrent(dialogOwner)) return;

    let publishAbsolutePath = eff.absolutePath;
    if (canRename && submitName !== eff.name) {
      const renameRes = await window.electronAPI.skillhub.renameLocal({
        absolutePath: renamedToRef.current ? eff.absolutePath : skill.discoveredPath ?? eff.absolutePath,
        newName: submitName,
      });
      if (!renameRes.success) {
        if (!isDataOwnerGenerationCurrent(dialogOwner)) return;
        toast.error(t('skillhub.publishDialog.renameFailed', { error: renameRes.error }));
        return;
      }
      renamedToRef.current = { absolutePath: renameRes.newAbsolutePath, name: submitName };
      publishAbsolutePath = renameRes.newAbsolutePath;
      invalidateHash(eff.absolutePath);
      if (!isDataOwnerGenerationCurrent(dialogOwner)) {
        reconcileCommittedRename();
        return;
      }
    }

    dispatch({ type: 'SUBMIT' });

    const params = buildCurrentPublishParams(publishAbsolutePath, submitName);
    runPublish(params);
  }, [
    canSubmit,
    form,
    effectiveSkill,
    effectiveFirstPublish,
    canRename,
    confirm,
    t,
    buildCurrentPublishParams,
    runPublish,
    skill.discoveredPath,
    dialogOwner,
    reconcileCommittedRename,
  ]);

  const handleCancelWorking = useCallback(async () => {
    if (!isDataOwnerGenerationCurrent(dialogOwner)) return;
    if (pubState.phase === 'scanning') {
      activePublishNameRef.current = null;
      failedProgressNameRef.current = null;
      dispatch({ type: 'CLOSE' });
      notifyRenameAndReset();
      onOpenChange(false);
      return;
    }
    const ok = await confirm({
      title: t('skillhub.publishDialog.cancelDialog.title'),
      description: t('skillhub.publishDialog.cancelDialog.description'),
      confirmText: t('skillhub.publishDialog.cancelDialog.confirm'),
      cancelText: t('skillhub.publishDialog.cancelDialog.cancel'),
    });
    if (!ok || !isDataOwnerGenerationCurrent(dialogOwner)) return;
    void window.electronAPI.skillhub.cancelPublish();
    activePublishNameRef.current = null;
    failedProgressNameRef.current = null;
    dispatch({ type: 'CLOSE' });
    notifyRenameAndReset();
    onOpenChange(false);
  }, [pubState.phase, onOpenChange, confirm, notifyRenameAndReset, t, dialogOwner]);

  const handleClose = useCallback(() => {
    if (isWorkingPhase(pubState.phase)) {
      void handleCancelWorking();
      return;
    }
    activePublishNameRef.current = null;
    failedProgressNameRef.current = null;
    dispatch({ type: 'CLOSE' });
    notifyRenameAndReset();
    onOpenChange(false);
  }, [pubState.phase, handleCancelWorking, onOpenChange, notifyRenameAndReset]);

  const handleFailureAction = useCallback(
    async (action: PublishActionType) => {
      switch (action) {
        case 'retry':
          dispatch({ type: 'RETRY_FULL' });
          void handleSubmit();
          break;
        case 'retry-upload': {
          const eff = effectiveSkill();
          dispatch({ type: 'RETRY_UPLOAD' });
          const submitName = effectiveFirstPublish ? form.name.replace(/^-+|-+$/g, '') : eff.name;
          const params = buildCurrentPublishParams(eff.absolutePath, submitName);
          runPublish(params);
          break;
        }
        case 'republish':
          activePublishNameRef.current = null;
          failedProgressNameRef.current = null;
          dispatch({ type: 'REPUBLISH' });
          break;
        case 'go-settings':
          activePublishNameRef.current = null;
          failedProgressNameRef.current = null;
          navigate('/settings?tab=providers');
          dispatch({ type: 'CLOSE' });
          notifyRenameAndReset();
          onOpenChange(false);
          break;
        case 'rename':
          activePublishNameRef.current = null;
          failedProgressNameRef.current = null;
          setRenameAfterFailure(true);
          dispatch({ type: 'REPUBLISH' });
          break;
        case 'close':
        default:
          activePublishNameRef.current = null;
          failedProgressNameRef.current = null;
          dispatch({ type: 'CLOSE' });
          notifyRenameAndReset();
          onOpenChange(false);
          break;
      }
    },
    [handleSubmit, effectiveSkill, form.name, effectiveFirstPublish, buildCurrentPublishParams, runPublish, onOpenChange, notifyRenameAndReset, navigate, confirm, t],
  );

  const isLocked = isWorkingPhase(pubState.phase) || pubState.phase === 'failure';
  const isWorking = isWorkingPhase(pubState.phase);
  const isFailure = pubState.phase === 'failure';

  const workingLabel = (() => {
    switch (pubState.phase) {
      case 'packing': return t('skillhub.publishDialog.phasePacking');
      case 'init': return t('skillhub.publishDialog.phaseInit');
      case 'uploading': return t('skillhub.publishDialog.phaseUploading');
      case 'commit': return t('skillhub.publishDialog.phaseCommit');
      case 'scanning': {
        if (pubState.scanGates.length > 0) return t('skillhub.publishDialog.phaseScanning');
        return t('skillhub.publishDialog.phaseScanningWait');
      }
      default: return t('skillhub.publishDialog.publishing');
    }
  })();

  const errorCopy =
    isFailure && pubState.failurePayload
      ? getPublishErrorCopy(pubState.failurePayload.errorCode, pubState.failurePayload.message)
      : null;

  const skillDisplayTitle = frontmatterDisplayName !== skill.name ? frontmatterDisplayName : skill.name;
  const baseSubtitle = effectiveFirstPublish
    ? t('skillhub.publishDialog.subtitleFirst', { name: skillDisplayTitle })
    : t('skillhub.publishDialog.subtitleVersion', { name: skillDisplayTitle, version: form.version });
  const subtitle = isWorkingPhase(pubState.phase)
    ? t('skillhub.publishDialog.subtitleWorking', { base: baseSubtitle })
    : baseSubtitle;

  return (
    <>
      <Dialog.Root
        open={open && isDialogOwnerCurrent}
        onOpenChange={(v) => {
          if (!v) handleClose();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay
            className="modal-scrim fixed inset-0 z-modal"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          />
          <Dialog.Content
            onPointerDownOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(e) => {
              if (isWorking && pubState.phase !== 'scanning') e.preventDefault();
            }}
            className={cn(
              'modal-panel fixed left-1/2 top-1/2 z-modal -translate-x-1/2 -translate-y-1/2',
              'w-full max-w-[480px]',
              'max-h-[90vh] overflow-y-auto',
            )}
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            aria-describedby={undefined}
          >
            <div className="flex items-start justify-between px-5 pt-5">
              <div className="flex flex-col gap-1.5 pl-0.5">
                <Dialog.Title className="text-lg font-medium text-[var(--msg-assistant-text)]">
                  {t('skillhub.publishDialog.title')}
                </Dialog.Title>
                <span className="text-xs text-[var(--cmd-palette-item-meta)]">
                  {subtitle}
                </span>
              </div>
              <button
                type="button"
                onClick={handleClose}
                className={cn(
                  'flex h-7 w-7 items-center justify-center rounded-full',
                  'text-[var(--settings-theme-icon)] hover:bg-[var(--confirm-btn-secondary-hover)]',
                  'transition-colors',
                )}
                aria-label={t('skillhub.publishDialog.closeAria')}
              >
                <X size={15} />
              </button>
            </div>

            <div
              className={cn('flex flex-col gap-4 px-5 pt-5 pb-1', isWorking && 'pointer-events-none opacity-50')}
            >
              {canRename && (
                <div className="flex flex-col gap-1.5">
                  <FieldLabel>{t('skillhub.publishDialog.skillNameLabel')}</FieldLabel>
                  <TextInput
                    value={form.name}
                    onChange={(v) => setForm((f) => ({ ...f, name: cleanName(v) }))}
                    placeholder={t('skillhub.publishDialog.skillNamePlaceholder')}
                    invalid={nameError || nameMissing}
                    readOnly={isLocked}
                  />
                  {nameMissing && (
                    <p className="text-xs text-[var(--cmd-palette-item-meta)]">{t('skillhub.publishDialog.skillNameRequired')}</p>
                  )}
                  {nameError && (
                    <p className="text-xs text-[var(--cmd-palette-item-meta)]">{t('skillhub.publishDialog.skillNameFormat')}</p>
                  )}
                </div>
              )}

              {effectiveFirstPublish && (
                <div className="flex flex-col gap-1.5">
                  <FieldLabel>{t('skillhub.publishDialog.displayNameLabel')}</FieldLabel>
                  <TextInput
                    value={form.displayName}
                    onChange={(v) => setForm((f) => ({ ...f, displayName: v }))}
                    placeholder={t('skillhub.publishDialog.displayNamePlaceholder')}
                    invalid={displayNameError}
                    readOnly={isLocked}
                  />
                  {displayNameError && (
                    <p className="text-xs text-[var(--cmd-palette-item-meta)]">{t('skillhub.publishDialog.displayNameLimit')}</p>
                  )}
                </div>
              )}

              <div className="flex flex-col gap-1.5">
                <FieldLabel>{t('skillhub.publishDialog.versionLabel')}</FieldLabel>
                <TextInput
                  value={form.version}
                  onChange={(v) => setForm((f) => ({ ...f, version: v }))}
                  placeholder="1.0.0"
                  readOnly={isLocked}
                />
                {versionError && (
                  <p className="text-xs text-[var(--error-fg)]">{t('skillhub.publishDialog.versionFormatHint')}</p>
                )}
              </div>

              {effectiveFirstPublish && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between">
                    <FieldLabel>{t('skillhub.publishDialog.descriptionLabel')}</FieldLabel>
                    <span
                      className={cn(
                        'px-0.5 text-xs tabular-nums',
                        descriptionError ? 'text-[var(--error-fg)]' : 'text-[var(--settings-source-meta)]',
                      )}
                    >
                      {descriptionLength}/{DESCRIPTION_LIMIT}
                    </span>
                  </div>
                  <TextareaInput
                    value={form.summary}
                    onChange={(v) => setForm((f) => ({ ...f, summary: v, description: v }))}
                    placeholder={t('skillhub.publishDialog.descriptionPlaceholder')}
                  />
                </div>
              )}

              {effectiveFirstPublish && (
                <div className="flex flex-col gap-1.5">
                  <FieldLabel>{t('skillhub.publishDialog.categoryLabel')}</FieldLabel>
                  <PlatformTagSelector
                    categories={platformCategories}
                    value={form.categorySlugs}
                    onChange={(categorySlugs) => setForm((f) => ({ ...f, categorySlugs }))}
                    disabled={isLocked || categoryState.loading || platformCategories.length === 0}
                    ariaLabel={t('skillhub.publishDialog.categoryLabel')}
                    placeholder={t('skillhub.publishDialog.categoryPlaceholder')}
                  />
                  {!categoryValidation.ok && (
                    <div className="flex items-center justify-between gap-3 px-0.5">
                      <p className="min-w-0 text-xs text-[var(--cmd-palette-item-meta)]">
                        {categoryValidation.reason === 'loading'
                          ? t('skillhub.publishDialog.categoryLoading')
                          : categoryValidation.reason === 'load-error'
                            ? t('skillhub.publishDialog.categoryLoadFailed')
                            : categoryValidation.reason === 'empty'
                              ? t('skillhub.publishDialog.categoryEmpty')
                              : t('skillhub.publishDialog.categoryInvalid')}
                      </p>
                      {categoryValidation.reason === 'load-error' && (
                        <button
                          type="button"
                          onClick={() => void loadCategories()}
                          className={cn(
                            'shrink-0 text-xs font-medium',
                            'text-[var(--settings-btn-secondary-text)] hover:text-[var(--msg-assistant-text)]',
                          )}
                        >
                          {t('skillhub.publishDialog.retryLoadCategories')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {effectiveFirstPublish && (
                <div className="flex flex-col gap-2">
                  <FieldLabel>{t('skillhub.publishDialog.visibilityLabel')}</FieldLabel>
                  <div className="grid grid-cols-2 gap-2">
                    <div data-visibility-card>
                      <VisibilityCard
                        disabled={isLocked}
                        value="PUBLIC"
                        label={t('skillhub.publishDialog.visibilityPublicTitle')}
                        description={t('skillhub.publishDialog.visibilityPublicDesc')}
                        icon={<Globe size={14} strokeWidth={1.75} />}
                        selected={form.visibility === 'PUBLIC'}
                        onSelect={(v) => setForm((f) => ({
                          ...f,
                          visibility: v,
                          visibleDeptIds: [],
                          sharedTeamSlugs: [],
                        }))}
                      />
                    </div>
                    {identityPolicy.ownerType === 'organization' ? (
                      <div data-visibility-card>
                        <VisibilityCard
                          disabled={isLocked}
                          value="DEPARTMENT_SCOPED"
                          label={t('skillhub.publishDialog.visibilityTeamTitle')}
                          description={t('skillhub.publishDialog.visibilityTeamDesc')}
                          icon={<Users size={14} strokeWidth={1.75} />}
                          selected={form.visibility === 'DEPARTMENT_SCOPED'}
                          onSelect={(v) => setForm((f) => ({ ...f, visibility: v }))}
                        />
                      </div>
                    ) : (
                      <div data-visibility-card>
                        <VisibilityCard
                          disabled={isLocked}
                          value="PRIVATE"
                          label={t('skillhub.publishDialog.visibilityPrivateTitle')}
                          description={t('skillhub.publishDialog.visibilityPrivateDesc')}
                          icon={<Lock size={14} strokeWidth={1.75} />}
                          selected={form.visibility === 'PRIVATE'}
                          onSelect={(v) => setForm((f) => ({ ...f, visibility: v }))}
                        />
                      </div>
                    )}
                  </div>
                  {choosesAudience ? (
                    <div className="pt-2">
                      <SkillAudienceField draft={audienceDraft} onChange={setAudienceDraft} disabled={isLocked} />
                    </div>
                  ) : null}
                </div>
              )}


              {!effectiveFirstPublish && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between">
                    <FieldLabel>{t('skillhub.publishDialog.changelogLabel')}</FieldLabel>
                    <span
                      className={cn(
                        'px-0.5 text-xs tabular-nums',
                        changelogError ? 'text-[var(--error-fg)]' : 'text-[var(--settings-source-meta)]',
                      )}
                    >
                      {form.changelog.length}/{CHANGELOG_LIMIT}
                    </span>
                  </div>
                  <TextareaInput
                    value={form.changelog}
                    onChange={(v) => setForm((f) => ({ ...f, changelog: v }))}
                    placeholder={t('skillhub.publishDialog.changelogPlaceholder')}
                    rows={3}
                    readOnly={isLocked}
                    maxLength={CHANGELOG_LIMIT}
                  />
                </div>
              )}
            </div>

            {isFailure && errorCopy && (
              <div className="px-5 pt-3 pb-0">
                <div
                  className={cn(
                    'flex items-start gap-2.5 rounded-xl p-4',
                    'bg-[var(--chat-input-chip-bg)]',
                  )}
                >
                  <CircleAlert
                    size={18}
                    className="mt-0.5 shrink-0 text-[var(--settings-section-desc)]"
                  />
                  <div className="flex flex-col gap-1 min-w-0">
                    <span className="text-sm font-medium text-[var(--msg-assistant-text)]">
                      {errorCopy.title}
                    </span>
                    {errorCopy.message && (
                      <span className="text-xs leading-[1.5] text-[var(--cmd-palette-item-meta)]">
                        {errorCopy.message}
                      </span>
                    )}
                    {errorCopy.detail && errorCopy.detail !== errorCopy.message && (
                      <span className="whitespace-pre-wrap break-words text-xs leading-[1.5] text-[var(--cmd-palette-item-meta)] select-text">
                        {errorCopy.detail}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 p-4">
              {isWorking ? (
                <>
                  {pubState.phase !== 'scanning' && (
                    <WhitePillButton onClick={() => void handleCancelWorking()}>
                      {t('skillhub.publishDialog.cancelReview')}
                    </WhitePillButton>
                  )}
                  <BlackPillButton loading={true} disabled>
                    {workingLabel}
                  </BlackPillButton>
                </>
              ) : isFailure && errorCopy ? (
                <>
                  {errorCopy.secondaryAction && (
                    <WhitePillButton
                      onClick={() => void handleFailureAction(errorCopy.secondaryAction!.type)}
                    >
                      {errorCopy.secondaryAction.label}
                    </WhitePillButton>
                  )}
                  <BlackPillButton
                    onClick={() => void handleFailureAction(errorCopy.primaryAction.type)}
                  >
                    <RefreshCw size={14} strokeWidth={1.75} />
                    {errorCopy.primaryAction.label}
                  </BlackPillButton>
                </>
              ) : (
                <>
                  <WhitePillButton onClick={() => onOpenChange(false)}>{t('skillhub.publishDialog.cancel')}</WhitePillButton>
                  <BlackPillButton onClick={() => void handleSubmit()} disabled={!canSubmit}>
                    <CloudUpload size={14} strokeWidth={1.75} />
                    {t('skillhub.publishDialog.startPublish')}
                  </BlackPillButton>
                </>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

    </>
  );
}
