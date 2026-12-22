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
  const [loadError, setLoadError] = useState<string | null>(null);
  const [currentTier, setCurrentTier] = useState<VisibilityTier>(listedTier);
  const [tier, setTier] = useState<VisibilityTier>(listedTier);
  const organization = identityPolicy.ownerType === 'organization';
  const [audienceBase, setAudienceBase] = useState<{ draft: AudienceDraft; updatedAt: string; replaceIdentityAudience: boolean } | null>(null);
  const [audienceDraft, setAudienceDraft] = useState<AudienceDraft>(() => ({ ...ALL_MEMBERS_DRAFT }));

  useEffect(() => {
    if (!open) {
      setLoading(true);
      return;
    }
    setLoading(organization);
    setCurrentTier(listedTier);
    setTier(listedTier);
    setLoadError(null);
    setAudienceBase(null);
    setAudienceDraft({ ...ALL_MEMBERS_DRAFT });
    if (!organization) {
      setLoading(false);
      return;
    }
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
        setCurrentTier(latestTier);
        setTier(latestTier);
        const ids = current.type === 'matchAny' ? current.membershipIds ?? [] : [];
        const known = ids.length
          ? await window.electronAPI.pluginAuthor.lookupColleagues(ids).catch(() => [])
          : [];
        if (cancelled) return;
        const draft = draftOfSkillAudience(current, known);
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
  }, [open, listedTier, organization, skillName]);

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
    if (loading || loadError || readOnly || savingRef.current || (showsAudience && !audience)) return;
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
    <Dialog.Root open={open && !loading} onOpenChange={(v) => { if (!saving) onOpenChange(v); }}>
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
            {loadError ? (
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
                      disabled={readOnly || saving}
                      selected={tier === 'public'}
                      onSelect={() => chooseTier('public')}
                    />
                    {identityPolicy.ownerType === 'organization' ? (
                      <VisibilityCard
                        value="DEPARTMENT_SCOPED"
                        label={t('skillhub.visibilityEditor.tierTeam')}
                        description={t('skillhub.visibilityEditor.tierTeamDesc')}
                        icon={<Users size={14} strokeWidth={1.75} />}
                        disabled={readOnly || saving}
                        selected={tier === 'team'}
                        onSelect={() => chooseTier('team')}
                      />
                    ) : (
                      <VisibilityCard
                        value="PRIVATE"
                        label={t('skillhub.visibilityEditor.tierPrivate')}
                        description={t('skillhub.visibilityEditor.tierPrivateDesc')}
                        icon={<Lock size={14} strokeWidth={1.75} />}
                        disabled={readOnly || saving}
                        selected={tier === 'private'}
                        onSelect={() => chooseTier('private')}
                      />
                    )}
                  </div>
                </div>

                {showsAudience ? (
                  <SkillAudienceField draft={audienceDraft} onChange={setAudienceDraft} disabled={readOnly || saving} />
                ) : null}

                {impactText ? (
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
              disabled={loading || saving || Boolean(loadError) || !tierAllowed || readOnly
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
