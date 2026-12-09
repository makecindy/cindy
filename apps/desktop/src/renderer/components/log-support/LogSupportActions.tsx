import { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Eye, FolderOpen, Upload } from 'lucide-react';

import {
  officialCommunityGroupAddress,
  officialCommunityGroupShareUrl,
} from '@cindy/maker-shared/official-community-group';
import { Button } from '@/components/ui/button';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import { requestPublicGroup } from '@/features/bots/chatInviteQueue';
import { useLogUploadSettings } from '@/hooks/useLogUploadSettings';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { CURRENT_CINDY_REGION } from '../../../shared/brandRegion';
import { LEGAL_LINKS } from '../../../shared/legalLinks';
import { LEGAL_TERMS_VERSION } from '../../../shared/legalTermsVersion';
import { LogUploadPreviewDialog } from './LogUploadPreviewDialog';
import { useManualLogUpload } from './useManualLogUpload';

interface LogSupportRowProps {
  presentation?: 'settings' | 'dialog';
}

const inlineConsentAction =
  'rounded-sm underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

export function OpenLogsRow({ presentation = 'settings' }: LogSupportRowProps) {
  const { t } = useTranslation();
  const inDialog = presentation === 'dialog';
  const handleOpen = async () => {
    try {
      const res = await window.electronAPI.openLogsDir();
      if (!res.success) toast.error(t('settings.about.openLogsDirError'));
    } catch {
      toast.error(t('settings.about.openLogsDirError'));
    }
  };

  return (
    <div
      className={cn(
        'flex justify-between gap-3',
        inDialog ? 'items-start' : 'items-center px-4 py-4',
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <span
          className={cn(
            'text-13',
            inDialog
              ? 'text-[var(--confirm-title)]'
              : 'font-medium text-[var(--settings-section-sublabel)]',
          )}
        >
          {t('settings.about.logsDirLabel')}
        </span>
        {inDialog && (
          <p className="text-12 leading-normal text-[var(--confirm-desc)]">
            {t('logSupport.localFiles')}
          </p>
        )}
      </div>
      <Button
        variant="secondary"
        size="sm"
        type="button"
        onClick={handleOpen}
        palette={inDialog ? 'confirmation' : 'default'}
        className={inDialog ? 'px-3' : '-mr-1 px-2.5'}
        title={t('settings.about.openLogsDirTooltip')}
      >
        {!inDialog && <FolderOpen size={13} />}
        {t('settings.about.openLogsDir')}
      </Button>
    </div>
  );
}

export function UploadLogsRow() {
  const upload = useManualLogUpload();
  return <UploadLogsActionRow upload={upload} />;
}

export function UploadLogsActionRow({
  presentation = 'settings',
  upload,
}: LogSupportRowProps & { upload: ReturnType<typeof useManualLogUpload> }) {
  const { t } = useTranslation();
  const authUser = useOptionalAuthUser();
  const inDialog = presentation === 'dialog';
  const { state, acceptManualConsent } = useLogUploadSettings();
  const { uploading, uploadCode, handleUpload } = upload;
  const [accepting, setAccepting] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const focusUploadOnConsent = useRef(false);
  const uploadButtonRef = useRef<HTMLButtonElement>(null);

  const uploadAvailable = inDialog
    ? state.targetConfigured && state.privacyConsentAccepted
    : state.manualUploadAvailable;
  const showConsentAction = !inDialog && state.manualUploadConsentRequired;
  const unavailableReason = !state.targetConfigured
    ? t('settings.about.logUpload.unavailableNotConfigured')
    : !uploadAvailable && !showConsentAction
      ? t('settings.about.logUpload.unavailableNoConsent')
      : null;

  useEffect(() => {
    if (focusUploadOnConsent.current && state.manualUploadAvailable) {
      focusUploadOnConsent.current = false;
      uploadButtonRef.current?.focus();
    }
  }, [state.manualUploadAvailable]);

  const handleAccept = async () => {
    focusUploadOnConsent.current = true;
    setAccepting(true);
    try {
      await acceptManualConsent(LEGAL_TERMS_VERSION);
    } catch {
      focusUploadOnConsent.current = false;
      toast.error(t('settings.about.logUpload.saveFailed'));
    } finally {
      setAccepting(false);
    }
  };

  const openPrivacyPolicy = async () => {
    try {
      const result = await window.electronAPI.openExternal(LEGAL_LINKS.privacyPolicy);
      if (result.success) return;
    } catch {
    }
    toast.error(t('settings.about.legal.openFailed'));
  };
  const openOfficialGroup = async () => {
    if (!isSecondaryWindow()) {
      requestPublicGroup(officialCommunityGroupAddress(CURRENT_CINDY_REGION));
      return;
    }
    try {
      const result = await window.electronAPI.openExternal(
        officialCommunityGroupShareUrl(CURRENT_CINDY_REGION),
      );
      if (result.success) return;
    } catch {
    }
    toast.error(t('settings.about.social.openFailed'));
  };
  const descriptionClassName = inDialog
    ? 'text-12 leading-normal text-[var(--confirm-desc)]'
    : 'text-12 leading-[1.4] text-[var(--text-secondary)]';

  return (
    <div className={cn('flex flex-col gap-1.5', !inDialog && 'px-4 py-4')}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <span
            className={cn(
              'text-13',
              inDialog
                ? 'text-[var(--confirm-title)]'
                : 'font-medium text-[var(--settings-section-sublabel)]',
            )}
          >
            {t('settings.about.logUpload.uploadLabel')}
          </span>
          <p className={descriptionClassName}>
            {t(
              inDialog
                ? 'logSupport.uploadDescription'
                : 'settings.about.logUpload.uploadDescription',
            )}
          </p>
          {inDialog ? (
            <details className={descriptionClassName}>
              <summary className="w-fit cursor-pointer underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
                {t('logSupport.uploadDetails')}
              </summary>
              <p className="mt-2">{t('settings.about.logUpload.scopeDescription')}</p>
            </details>
          ) : (
            <p className={descriptionClassName}>{t('settings.about.logUpload.scopeDescription')}</p>
          )}
          {uploadCode && (
            <div className="flex flex-wrap items-center gap-2">
              <p
                role="status"
                className="select-text break-words text-13 leading-normal text-[var(--text-primary)]"
              >
                {t('logSupport.uploaded', { code: uploadCode })}
              </p>
              {!inDialog && authUser ? (
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => void openOfficialGroup()}
                  className="px-2.5"
                >
                  {t('logSupport.openOfficialGroup')}
                </Button>
              ) : null}
            </div>
          )}
          {unavailableReason !== null && (
            <p className={descriptionClassName}>
              {unavailableReason}
            </p>
          )}
          {showConsentAction && (
            <p className={descriptionClassName}>
              <Trans
                i18nKey="settings.about.logUpload.consentPrompt"
                components={{
                  policy: (
                    <a
                      href={LEGAL_LINKS.privacyPolicy}
                      className={inlineConsentAction}
                      onClick={(event) => {
                        event.preventDefault();
                        void openPrivacyPolicy();
                      }}
                    />
                  ),
                  accept: (
                    <button
                      type="button"
                      className={cn(inlineConsentAction, 'cursor-pointer disabled:opacity-60')}
                      disabled={accepting}
                      onClick={() => void handleAccept()}
                    />
                  ),
                }}
              />
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            type="button"
            onClick={() => setPreviewOpen(true)}
            disabled={uploading}
            palette={inDialog ? 'confirmation' : 'default'}
            className={inDialog ? 'px-3' : 'px-2.5'}
            title={t('settings.about.logUpload.previewTooltip')}
          >
            {!inDialog && <Eye size={13} />}
            {t('settings.about.logUpload.previewButton')}
          </Button>
          <Button
            ref={uploadButtonRef}
            variant="secondary"
            size="sm"
            type="button"
            onClick={() => void handleUpload()}
            disabled={!uploadAvailable || uploading || state.loading}
            loading={uploading}
            palette={inDialog ? 'confirmation' : 'default'}
            className={inDialog ? 'px-3' : '-mr-1 px-2.5'}
            title={t('settings.about.logUpload.uploadTooltip')}
          >
            {!inDialog && <Upload size={13} />}
            {t('settings.about.logUpload.uploadButton')}
          </Button>
        </div>
      </div>
      <LogUploadPreviewDialog
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        uploadAvailable={uploadAvailable}
        unavailableReason={unavailableReason}
        uploading={uploading}
        nested={inDialog}
        onConfirmUpload={(previewToken) => handleUpload({ previewToken })}
      />
    </div>
  );
}
