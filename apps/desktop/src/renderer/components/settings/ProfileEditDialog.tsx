import { Button } from '@/components/ui/button';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';

import { AvatarCropEditor } from './AvatarCropEditor';
import { initialAvatarCrop, type AvatarCrop } from './avatarCropGeometry';
import {
  exportAvatarCrop,
  loadAvatarSource,
  type AvatarExport,
  type AvatarSource,
} from './avatarCropImage';

interface ProfileEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  avatarEditor?: {
    title: string;
    hint: string;
    saveLabel?: string;
    placeholder?: ReactNode;
    getState(): Promise<ProfileState>;
    save(avatar: Parameters<Window['electronAPI']['profileUpdate']>[0]['avatar']): Promise<void>;
  };
}

type AvatarDraft =
  | { type: 'keep' }
  | {
      type: 'set';
      exported: AvatarExport;
      previewUrl: string;
      source: AvatarSource;
      crop: AvatarCrop;
    }
  | { type: 'reset' };

interface CropSession {
  source: AvatarSource;
  crop: AvatarCrop;
}

interface ProfileState {
  name: string;
  avatarUrl: string | null;
  defaultAvatarUrl?: string | null;
}


export function ProfileEditDialog({ open, onOpenChange, avatarEditor }: ProfileEditDialogProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<ProfileState | null>(null);
  const [name, setName] = useState('');
  const [avatarDraft, setAvatarDraftState] = useState<AvatarDraft>({ type: 'keep' });
  const [cropSession, setCropSessionState] = useState<CropSession | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const exportingRef = useRef(false);
  const choosingRef = useRef(false);
  const dialogGenerationRef = useRef(0);
  const saveAttemptRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const draftRef = useRef<AvatarDraft>(avatarDraft);
  const sessionRef = useRef<CropSession | null>(cropSession);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const changeAvatarRef = useRef<HTMLButtonElement | null>(null);
  const focusAfterFormRef = useRef(false);
  const [stepSwitched, setStepSwitched] = useState(false);

  const setAvatarDraft = useCallback((next: AvatarDraft) => {
    const prev = draftRef.current;
    if (prev.type === 'set') {
      if (next.type !== 'set' || next.previewUrl !== prev.previewUrl) {
        URL.revokeObjectURL(prev.previewUrl);
      }
      const reused =
        (next.type === 'set' && next.source === prev.source) ||
        sessionRef.current?.source === prev.source;
      if (!reused) prev.source.bitmap.close();
    }
    draftRef.current = next;
    setAvatarDraftState(next);
  }, []);

  const endCropSession = useCallback(() => {
    const session = sessionRef.current;
    sessionRef.current = null;
    setCropSessionState(null);
    const draft = draftRef.current;
    if (session && !(draft.type === 'set' && draft.source === session.source)) {
      session.source.bitmap.close();
    }
  }, []);

  const startCropSession = useCallback(
    (session: CropSession) => {
      if (sessionRef.current && sessionRef.current.source !== session.source) endCropSession();
      sessionRef.current = session;
      setCropSessionState(session);
      setStepSwitched(true);
    },
    [endCropSession],
  );

  const updateCrop = useCallback((crop: AvatarCrop) => {
    const session = sessionRef.current;
    if (!session) return;
    const next = { ...session, crop };
    sessionRef.current = next;
    setCropSessionState(next);
  }, []);

  const releaseAll = useCallback(() => {
    endCropSession();
    setAvatarDraft({ type: 'keep' });
  }, [endCropSession, setAvatarDraft]);

  useEffect(() => {
    if (!open) {
      dialogGenerationRef.current += 1;
      choosingRef.current = false;
      releaseAll();
      return;
    }
    setStepSwitched(false);
    let stale = false;
    void (avatarEditor ? avatarEditor.getState() : window.electronAPI.profileGetState())
      .then((s) => {
        if (stale) return;
        setState(s);
        setName(s.name);
      })
      .catch(() => {
        if (!stale) onOpenChange(false);
      });
    return () => {
      stale = true;
    };
  }, [open, onOpenChange, releaseAll, avatarEditor]);

  useEffect(
    () => () => {
      dialogGenerationRef.current += 1;
      releaseAll();
    },
    [releaseAll],
  );

  const inCrop = cropSession !== null;
  useEffect(() => {
    if (inCrop) {
      stageRef.current?.focus({ preventScroll: true });
    } else if (focusAfterFormRef.current) {
      focusAfterFormRef.current = false;
      changeAvatarRef.current?.focus({ preventScroll: true });
    }
  }, [inCrop]);

  const handleChooseAvatar = useCallback(async () => {
    if (choosingRef.current) return;
    choosingRef.current = true;
    const generation = dialogGenerationRef.current;
    const owner = getDataOwnerGeneration();
    const isCurrent = () => generation === dialogGenerationRef.current && openRef.current
      && isDataOwnerGenerationCurrent(owner);
    try {
      const result = await window.electronAPI.profileChooseAvatar({
        dataOwnerId: owner.dataOwnerId,
        ownerGeneration: owner.generation,
      });
      if (!isCurrent() || result.canceled || !result.previewDataUrl) return;
      const source = await loadAvatarSource(result.previewDataUrl);
      if (!isCurrent()) {
        source.bitmap.close();
        return;
      }
      startCropSession({ source, crop: initialAvatarCrop(source.size) });
    } catch {
      if (isCurrent()) toast.error(t('settings.userProfile.edit.avatarInvalid'));
    } finally {
      if (generation === dialogGenerationRef.current) choosingRef.current = false;
    }
  }, [startCropSession, t]);

  const handleAdjustAvatar = useCallback(() => {
    const draft = draftRef.current;
    if (draft.type !== 'set') return;
    startCropSession({ source: draft.source, crop: draft.crop });
  }, [startCropSession]);

  const leaveCrop = useCallback(() => {
    focusAfterFormRef.current = true;
    setStepSwitched(true);
    endCropSession();
  }, [endCropSession]);

  const handleCropDone = useCallback(async () => {
    const session = sessionRef.current;
    if (!session || exportingRef.current) return;
    exportingRef.current = true;
    try {
      const exported = await exportAvatarCrop(session.source, session.crop);
      if (sessionRef.current?.source !== session.source) return;
      setAvatarDraft({
        type: 'set',
        exported,
        previewUrl: URL.createObjectURL(exported.blob),
        source: session.source,
        crop: session.crop,
      });
      leaveCrop();
    } catch {
      toast.error(t('settings.userProfile.edit.crop.exportFailed'));
    } finally {
      exportingRef.current = false;
    }
  }, [leaveCrop, setAvatarDraft, t]);

  const handleSave = useCallback(async () => {
    if (!state || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    const owner = getDataOwnerGeneration();
    const generation = dialogGenerationRef.current;
    const attempt = ++saveAttemptRef.current;
    const isCurrent = () => openRef.current && generation === dialogGenerationRef.current
      && attempt === saveAttemptRef.current && isDataOwnerGenerationCurrent(owner);
    const trimmed = name.trim();
    const draft = draftRef.current;
    const avatar = draft.type === 'set'
      ? { type: 'set' as const, data: draft.exported.bytes, mimeType: draft.exported.mimeType }
      : { type: draft.type };
    try {
      if (avatarEditor) await avatarEditor.save(avatar);
      else await window.electronAPI.profileUpdate({ name: trimmed === '' ? null : trimmed, avatar });
      if (isCurrent()) onOpenChange(false);
    } catch (error) {
      if (!isCurrent()) return;
      if (!avatarEditor && extractIpcError(error)?.code === 'RESULT_UNKNOWN') {
        toast.error(t('settings.ghosts.remote.settingsWriteUnconfirmed'));
        void window.electronAPI.profileGetState().then(current => {
          if (isCurrent()) setState(current);
        }).catch(() => undefined);
        return;
      }
      toast.error(t('settings.userProfile.edit.saveFailed'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [state, name, onOpenChange, t, avatarEditor]);

  if (!state) return null;

  const handleOpenChange = (next: boolean) => {
    if (next) {
      onOpenChange(true);
      return;
    }
    if (savingRef.current) return;
    if (sessionRef.current) {
      if (!exportingRef.current) leaveCrop();
      return;
    }
    dialogGenerationRef.current += 1;
    onOpenChange(false);
  };

  if (cropSession) {
    return (
      <ConfirmDialog
        open={open}
        onOpenChange={handleOpenChange}
        title={t('settings.userProfile.edit.crop.title')}
        description={t('settings.userProfile.edit.crop.description')}
        confirmText={t('settings.userProfile.edit.crop.done')}
        cancelText={t('settings.userProfile.edit.cancel')}
        onConfirm={() => void handleCropDone()}
        content={
          <div className={cn(stepSwitched && 'animate-fade-in')}>
            <AvatarCropEditor
              ref={stageRef}
              source={cropSession.source}
              crop={cropSession.crop}
              onCropChange={updateCrop}
            />
          </div>
        }
      />
    );
  }

  const previewUrl =
    avatarDraft.type === 'set'
      ? avatarDraft.previewUrl
      : avatarDraft.type === 'reset'
        ? state.defaultAvatarUrl ?? null
        : state.avatarUrl ?? state.defaultAvatarUrl ?? null;
  const effectiveName =
    name.trim() !== '' ? name.trim() : state.name || t('settings.userProfile.fallbackName');
  const initial = effectiveName.charAt(0).toUpperCase();
  const canResetAvatar =
    avatarDraft.type === 'set' || (avatarDraft.type === 'keep' && state.avatarUrl !== null);
  const linkClass = cn(
    'px-1 text-12 text-[var(--text-tertiary)] transition-colors',
    'hover:text-[var(--text-primary)]',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
  );

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={handleOpenChange}
      title={avatarEditor?.title ?? t('settings.userProfile.edit.title')}
      confirmText={avatarEditor?.saveLabel ?? t('settings.userProfile.edit.save')}
      cancelText={t('settings.userProfile.edit.cancel')}
      autoFocusConfirm
      loading={saving}
      onConfirm={() => void handleSave()}
      content={
        <div className={cn('flex flex-col gap-4', stepSwitched && 'animate-fade-in')}>
          <div className="flex items-center gap-4">
            {previewUrl ? (
              <img
                src={previewUrl}
                alt={effectiveName}
                className={cn(
                  'h-[52px] w-[52px] shrink-0 rounded-full object-cover',
                  'border border-[var(--settings-profile-card-border)]',
                )}
              />
            ) : avatarEditor?.placeholder ? (
              <span aria-hidden className="flex h-[52px] w-[52px] shrink-0 items-center justify-center">
                {avatarEditor.placeholder}
              </span>
            ) : (
              <div
                className={cn(
                  'flex h-[52px] w-[52px] shrink-0 items-center justify-center rounded-full',
                  'bg-[var(--settings-profile-avatar-bg)]',
                  'border border-[var(--settings-profile-card-border)]',
                  'text-18 font-medium text-[var(--settings-profile-avatar-text)]',
                )}
              >
                {initial}
              </div>
            )}
            <div className="flex flex-col items-start gap-1.5">
              <div className="flex items-center gap-2">
                <Button
                  ref={changeAvatarRef}
                  variant="secondary"
                  size="sm"
                  compact
                  type="button"
                  disabled={saving}
                  onClick={() => void handleChooseAvatar()}
                >
                  {t('settings.userProfile.edit.changeAvatar')}
                </Button>
                {avatarDraft.type === 'set' && (
                  <Button
                    variant="secondary"
                    size="sm"
                    compact
                    type="button"
                    disabled={saving}
                    onClick={handleAdjustAvatar}
                  >
                    {t('settings.userProfile.edit.adjustAvatar')}
                  </Button>
                )}
              </div>
              {canResetAvatar && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setAvatarDraft({ type: 'reset' })}
                  className={linkClass}
                >
                  {t('settings.userProfile.edit.resetAvatar')}
                </button>
              )}
            </div>
          </div>

          {!avatarEditor && <label className="flex flex-col gap-1.5">
            <span className="text-12 text-[var(--text-secondary)]">
              {t('settings.userProfile.edit.nameLabel')}
            </span>
            <input
              type="text"
              value={name}
              maxLength={40}
              placeholder={state.name}
              onChange={(e) => setName(e.target.value)}
              className={cn(
                'h-8 rounded-lg border border-[var(--settings-input-border)]',
                'bg-[var(--settings-input-bg)] px-3 text-13 text-[var(--settings-input-text)]',
                'outline-none focus:ring-2 focus:ring-[var(--focus-ring-soft)]',
              )}
            />
            <span className="text-11 text-[var(--text-tertiary)]">
              {t('settings.userProfile.edit.nameHint')}
            </span>
          </label>}

          <p className="text-11 leading-relaxed text-[var(--text-tertiary)]">
            {avatarEditor?.hint ?? t('settings.userProfile.edit.syncHint')}
          </p>
        </div>
      }
    />
  );
}
