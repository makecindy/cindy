import { Button } from '@/components/ui/button';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import { Globe, Lock, Users, X } from 'lucide-react';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useAuth } from '@/contexts/AuthContext';
import { useSkillhubIdentityPolicy } from '../hooks/useSkillhubIdentityPolicy';

import { VisibilityCard } from '../PublishDialog';
import { isMarketActionResultUnknown, marketActionErrorMessage, marketActionFailure } from '../lib/marketErrors';

import { draftOfSkillAudience, skillAudienceOfDraft } from '../lib/skillAudienceDraft';
import { ALL_MEMBERS_DRAFT, type AudienceDraft } from '@cindy/plugin-protocol/audience-draft';
import { SkillAudienceField } from './SkillAudienceField';

export type VisibilityTier = 'public' | 'team' | 'private';

type VisibilityEditorDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  skillName: string;
  currentTier: VisibilityTier;
  currentOwnerType?: string;
  publicReview?: { status: 'pending' | 'rejected'; reason?: string };
  onSaved: () => void;
  onUnconfirmed: () => void;
  readOnly?: boolean;
};

export function VisibilityEditorDialog({
  open,
  onOpenChange,
  skillName,
  currentTier: listedTier,
  currentOwnerType,
  publicReview,
  onSaved,
  onUnconfirmed,
  readOnly = false,
}: VisibilityEditorDialogProps) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const identityPolicy = useSkillhubIdentityPolicy(user);
  const currentOwnerIsTeam = currentOwnerType === 'org';

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [conflict, setConflict] = useState(false);
  const [reload, setReload] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [currentTier, setCurrentTier] = useState<VisibilityTier>(listedTier);
  const [tier, setTier] = useState<VisibilityTier>(listedTier);
  const organization = identityPolicy.ownerType === 'organization';
  const [audienceBase, setAudienceBase] = useState<{ draft: AudienceDraft; updatedAt: string; replaceIdentityAudience: boolean } | null>(null);
  const [audienceDraft, setAudienceDraft] = useState<AudienceDraft>(() => ({ ...ALL_MEMBERS_DRAFT }));

  useEffect(() => {
    setConflict(false);
    setCurrentTier(listedTier);
    setTier(listedTier);
    setAudienceBase(null);
    setAudienceDraft({ ...ALL_MEMBERS_DRAFT });
  }, [open, listedTier, organization, skillName]);

  useEffect(() => {
    setLoading(!open || organization);
    setLoadError(null);
    if (!open || !organization) return;
    let cancelled = false;
    void (async () => {
      const res = await window.electronAPI.skillhub.getPublishedVisibility(skillName);
      if (cancelled) return;
      if (!res.success) {
        setLoadError(marketActionErrorMessage(res.error, res.errorCode));
      } else if (res.audience && res.updatedAt) {
        const current = res.audience;
        const latestTier = res.visibility === 'shared' ? 'team'
          : res.visibility ?? (current.type === 'matchAny' ? 'team' : listedTier);
        const ids = current.type === 'matchAny' ? current.membershipIds ?? [] : [];
        const known = ids.length
          ? await window.electronAPI.pluginAuthor.lookupColleagues(ids).catch(() => [])
          : [];
        if (cancelled) return;
        const draft = draftOfSkillAudience(current, known);
        setCurrentTier(latestTier);
        setTier(latestTier);
        setConflict(false);
        setAudienceBase({ draft, updatedAt: res.updatedAt,
          replaceIdentityAudience: current.type === 'matchAny' && !!(current.membershipIds?.length || current.emails?.length),
        });
        setAudienceDraft(draft);
      } else {
        setLoadError(t('skillhub.marketErrors.audienceUnsupported'));
      }
      setLoading(false);
    })().catch((error: unknown) => {
      if (cancelled) return;
      setLoadError(marketActionErrorMessage(error instanceof Error ? error.message : undefined, undefined));
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [open, listedTier, organization, skillName, reload]);

  const editorLocked = readOnly || saving || conflict;
  const showsAudience = tier === 'team' && audienceBase !== null;
  const audience = showsAudience ? skillAudienceOfDraft(audienceDraft) : null;
  const audienceChanged = tier === 'team' && audienceBase !== null && audienceDraft !== audienceBase.draft;

  const tierChanged = tier !== currentTier;
  const leavingMarket = currentTier === 'public' && tier !== 'public';
  const teamOwnedToPrivate = currentOwnerIsTeam && tier === 'private';
  const tierAllowed = identityPolicy.allowedVisibilities.includes(
    tier === 'team' ? 'DEPARTMENT_SCOPED' : tier.toUpperCase() as 'PUBLIC' | 'PRIVATE',
  );
  const impactText = useMemo(() => {
    if (tier === 'private') {
      if (teamOwnedToPrivate) {
        return leavingMarket
          ? t('skillhub.visibilityEditor.impactPrivateTeamLeavingMarket')
          : t('skillhub.visibilityEditor.impactPrivateTeam');
      }
      if (leavingMarket) return t('skillhub.visibilityEditor.impactPrivateLeavingMarket');
      return tierChanged ? t('skillhub.visibilityEditor.impactPrivate') : null;
    }
    if (tier === 'team') {
      if (leavingMarket) return t('skillhub.visibilityEditor.impactTeamLeavingMarket');
      return tierChanged || audienceChanged ? t('skillhub.visibilityEditor.impactTeam') : null;
    }
    return tierChanged ? t('skillhub.visibilityEditor.impactPublic') : null;
  }, [tier, tierChanged, audienceChanged, leavingMarket, teamOwnedToPrivate, t]);

  const chooseTier = (next: VisibilityTier) => {
    setTier(next);
  };

  const handleSave = async () => {
    const publishVisibility = tier === 'team' ? 'DEPARTMENT_SCOPED' : tier.toUpperCase();
    if (!identityPolicy.allowedVisibilities.includes(publishVisibility as 'PUBLIC' | 'DEPARTMENT_SCOPED' | 'PRIVATE')) return;
    if (loading || loadError || editorLocked || savingRef.current || (showsAudience && !audience)) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const visibility = tier === 'team' ? 'shared' as const : tier;
      const previousCatalogScope = listedTier === 'public'
        ? 'market' as const
        : listedTier === 'team'
          ? 'team' as const
          : undefined;
      const visRes = await window.electronAPI.skillhub.setPublishedVisibility({
        name: skillName,
        visibility,
        previousCatalogScope,
        ...(showsAudience && audience && audienceBase ? { audience, expectedUpdatedAt: audienceBase.updatedAt,
          ...(audienceBase.replaceIdentityAudience ? { replaceIdentityAudience: true } : {}) } : {}),
      }).catch((err: unknown) => ({ success: false as const, ...marketActionFailure(err) }));
      if (!visRes.success) {
        if (visRes.errorCode === 'SKILL_DISTRIBUTION_CONFLICT') {
          setConflict(true);
          return;
        }
        toast.error(marketActionErrorMessage(visRes.error, visRes.errorCode));
        if (isMarketActionResultUnknown(visRes.errorCode)) onUnconfirmed();
        return;
      }
      toast.success(visRes.result?.reviewStatus === 'pending'
        ? t('skillhub.visibilityEditor.publicReviewSubmitted')
        : t('skillhub.visibilityEditor.saved'));
      onOpenChange(false);
      onSaved();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Dialog.Root open={open && (!loading || conflict)} onOpenChange={(v) => { if (!saving) onOpenChange(v); }}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="modal-scrim fixed inset-0 z-modal"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal -translate-x-1/2 -translate-y-1/2',
            'w-full max-w-[480px]',
            'max-h-[85vh] overflow-y-auto',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          aria-describedby={undefined}
        >
          <div className="flex items-start justify-between px-5 pt-5">
            <div className="flex flex-col gap-1">
              <Dialog.Title className="text-lg font-medium text-[var(--msg-assistant-text)]">
                {t('skillhub.visibilityEditor.title')}
              </Dialog.Title>
              <span className="text-xs text-[var(--cmd-palette-item-meta)]">{skillName}</span>
            </div>
            <button
              type="button"
              disabled={saving}
              onClick={() => onOpenChange(false)}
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

          <div className="flex flex-col gap-4 px-5 pt-4 pb-1">
            {loadError && !conflict ? (
              <p className="py-4 text-sm text-[var(--cmd-palette-item-meta)]">{loadError}</p>
            ) : (
              <>
                {readOnly ? (
                  <div className="rounded-lg px-3 py-2 text-xs bg-[var(--chat-input-chip-bg)] text-[var(--settings-section-desc)]">
                    {t('skillhub.market.noManagePermission')}
                  </div>
                ) : null}
                {publicReview ? (
                  <div className="rounded-lg px-3 py-2 text-xs bg-[var(--chat-input-chip-bg)] text-[var(--settings-section-desc)]">
                    {publicReview.status === 'pending'
                      ? t('skillhub.visibilityEditor.publicReviewPending')
                      : t('skillhub.visibilityEditor.publicReviewRejected', { reason: publicReview.reason || '—' })}
                  </div>
                ) : null}
                <div className="flex flex-col gap-1.5">
                  <span className="block px-0.5 text-13 font-medium text-[var(--settings-section-desc)]">
                    {t('skillhub.visibilityEditor.tierLabel')}
                  </span>
                  <div className="grid grid-cols-2 gap-2">
                    <VisibilityCard
                      value="PUBLIC"
                      label={t('skillhub.visibilityEditor.tierPublic')}
                      description={t('skillhub.visibilityEditor.tierPublicDesc')}
                      icon={<Globe size={14} strokeWidth={1.75} />}
                      disabled={editorLocked}
                      selected={tier === 'public'}
                      onSelect={() => chooseTier('public')}
                    />
                    {identityPolicy.ownerType === 'organization' ? (
                      <VisibilityCard
                        value="DEPARTMENT_SCOPED"
                        label={t('skillhub.visibilityEditor.tierTeam')}
                        description={t('skillhub.visibilityEditor.tierTeamDesc')}
                        icon={<Users size={14} strokeWidth={1.75} />}
                        disabled={editorLocked}
                        selected={tier === 'team'}
                        onSelect={() => chooseTier('team')}
                      />
                    ) : (
                      <VisibilityCard
                        value="PRIVATE"
                        label={t('skillhub.visibilityEditor.tierPrivate')}
                        description={t('skillhub.visibilityEditor.tierPrivateDesc')}
                        icon={<Lock size={14} strokeWidth={1.75} />}
                        disabled={editorLocked}
                        selected={tier === 'private'}
                        onSelect={() => chooseTier('private')}
                      />
                    )}
                  </div>
                </div>

                {showsAudience ? (
                  <SkillAudienceField draft={audienceDraft} onChange={setAudienceDraft} disabled={editorLocked} />
                ) : null}

                {conflict ? (
                  <div className="flex flex-col items-start gap-2 rounded-xl bg-[var(--chat-input-chip-bg)] px-3.5 py-3">
                    <div role="alert" className="text-13 leading-[1.54] text-[var(--settings-source-meta)]">
                      {t('skillhub.visibilityEditor.conflict')}
                      {loadError ? <p className="mt-1 text-[var(--error-fg)]">{loadError}</p> : null}
                    </div>
                    <Button type="button" variant="secondary" size="sm" compact loading={loading}
                      disabled={loading} onClick={() => setReload(value => value + 1)}>
                      {t('skillhub.visibilityEditor.reload')}
                    </Button>
                  </div>
                ) : impactText ? (
                  <div
                    className={cn(
                      'rounded-xl px-3.5 py-3 text-xs leading-[1.6]',
                      teamOwnedToPrivate
                        ? 'bg-[var(--error-bg)] text-[var(--error-fg)]'
                        : 'bg-[var(--chat-input-chip-bg)] text-[var(--settings-source-meta)]',
                    )}
                  >
                    {impactText}
                  </div>
                ) : null}
              </>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 p-4">
            <Button
              variant="secondary"
              size="md"
              compact
              type="button"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              {t('skillhub.publishDialog.cancel')}
            </Button>
            <Button
              variant="cta"
              size="md"
              compact
              loading={saving}
              type="button"
              disabled={loading || editorLocked || Boolean(loadError) || !tierAllowed
                || (showsAudience && audience === null)
                || (tier === 'public' && currentTier !== 'public' && publicReview?.status === 'pending')}
              onClick={() => void handleSave()}
            >
              { tier === 'public' && currentTier !== 'public'
                  ? publicReview?.status === 'pending'
                    ? t('skillhub.visibilityEditor.waitingReview')
                    : t('skillhub.visibilityEditor.submitReview')
                  : t('skillhub.visibilityEditor.save')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
