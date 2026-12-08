import { useId, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, ImagePlus, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { decodeResizedImage } from '@/components/settings/avatarCropImage';
import { cn } from '@/lib/utils';

import { DeviceIcon } from './DeviceIcon';
import { resolveAutoDevicePreset } from '../../../shared/deviceIconResolver';
import {
  DEVICE_PRESET_ICON_IDS,
  getDeviceCustomIcon,
  isDeviceCustomImage,
  setDeviceCustomIcon,
  type DeviceCustomIcon,
} from './deviceIconStore';

export interface DeviceIconEditorTarget {
  deviceId: string;
  name: string;
  platform: string | null;
  isMobile?: boolean;
  isCloudHost?: boolean;
  modelLabel?: string | null;
  osVersion?: string | null;
  app?: string | null;
}

async function createDeviceIconThumbnail(file: File): Promise<DeviceCustomIcon> {
  if (
    !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) ||
    file.size > 10 * 1024 * 1024
  ) {
    throw new Error('unsupported image');
  }
  const source = await decodeResizedImage(file, 48);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 48;
    canvas.height = 48;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas unavailable');
    const scale = 48 / Math.max(source.width, source.height);
    const width = source.width * scale;
    const height = source.height * scale;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, (48 - width) / 2, (48 - height) / 2, width, height);
    const result = canvas.toDataURL('image/png');
    if (!isDeviceCustomImage(result)) throw new Error('invalid thumbnail');
    return result;
  } finally {
    source.close();
  }
}

export function DeviceIconEditorDialog({
  target,
  onClose,
}: {
  target: DeviceIconEditorTarget;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const iconGroup = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [initial] = useState<DeviceCustomIcon | null>(() => getDeviceCustomIcon(target.deviceId));
  const [icon, setIcon] = useState<DeviceCustomIcon | null>(initial);
  const [uploadedImage, setUploadedImage] = useState<DeviceCustomIcon | null>(
    isDeviceCustomImage(initial) ? initial : null,
  );
  const [busy, setBusy] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const changed = icon !== initial;

  const choices: { value: DeviceCustomIcon | null; label: string }[] = [
    { value: null, label: t('remoteDevice.iconEditor.default') },
    ...(uploadedImage
      ? [{ value: uploadedImage, label: t('remoteDevice.iconEditor.ownImage') }]
      : []),
    ...DEVICE_PRESET_ICON_IDS.map((preset) => ({
      value: preset,
      label: t(`remoteDevice.iconEditor.presets.${preset}`),
    })),
  ];

  const autoPreset = resolveAutoDevicePreset({
    platform: target.platform,
    isMobile: target.isMobile,
    isCloudHost: target.isCloudHost,
    modelLabel: target.modelLabel,
    osVersion: target.osVersion,
    name: target.name,
    app: target.app,
  });

  const currentSelectionLabel =
    icon === null
      ? target.isCloudHost
        ? t('remoteDevice.iconEditor.defaultCloudHint')
        : autoPreset
          ? t('remoteDevice.iconEditor.defaultDetectedHint', {
              label: t(`remoteDevice.iconEditor.presets.${autoPreset}`),
            })
          : t('remoteDevice.iconEditor.defaultPlatformHint')
      : isDeviceCustomImage(icon)
        ? t('remoteDevice.iconEditor.ownImage')
        : t(`remoteDevice.iconEditor.presets.${icon}`);

  async function chooseFile(file?: File) {
    if (!file) return;
    setBusy(true);
    setImageFailed(false);
    try {
      const next = await createDeviceIconThumbnail(file);
      setUploadedImage(next);
      setIcon(next);
    } catch {
      setImageFailed(true);
    } finally {
      setBusy(false);
    }
  }

  function save() {
    if (busy || !changed) return;
    setDeviceCustomIcon(target.deviceId, icon);
    onClose();
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal-raised" />
        <Dialog.Content
          aria-describedby={undefined}
          onPointerDownOutside={(event) => event.preventDefault()}
          className="modal-panel fixed left-1/2 top-1/2 z-modal-raised max-h-[85vh] w-[min(460px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto p-6 text-[var(--text-primary)]"
        >
          <Dialog.Title className="mb-5 text-18 font-medium">
            {t('remoteDevice.iconEditor.title')}
          </Dialog.Title>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <fieldset disabled={busy} className="space-y-5">
              <div className="flex items-center gap-3.5">
                <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-primary)]">
                  <DeviceIcon
                    deviceId={target.deviceId}
                    platform={target.platform}
                    isMobile={target.isMobile}
                    isCloudHost={target.isCloudHost}
                    modelLabel={target.modelLabel}
                    osVersion={target.osVersion}
                    name={target.name}
                    app={target.app}
                    iconOverride={icon}
                    size={32}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-15 font-medium text-[var(--text-primary)]">
                    {target.name}
                  </div>
                  <div className="mt-0.5 truncate text-12 text-[var(--text-tertiary)]">
                    {currentSelectionLabel}
                  </div>
                </div>
              </div>

              <fieldset>
                <legend className="mb-2 text-13 font-medium">
                  {t('remoteDevice.iconEditor.sectionLabel')}
                </legend>
                <div className="grid max-h-[clamp(7rem,calc(85vh_-_20rem),20rem)] grid-cols-[repeat(auto-fill,minmax(44px,1fr))] gap-1 overflow-y-auto rounded-xl border border-[var(--border-default)] p-2">
                  {choices.map(({ value, label }) => (
                    <Tip key={value ?? 'default'} text={label}>
                      <label
                        className={cn(
                          'relative flex h-11 items-center justify-center rounded-lg border border-transparent text-[var(--text-primary)] hover:bg-[var(--surface-hover)]',
                          'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--focus-ring)]',
                          icon === value && 'border-[var(--text-primary)] bg-[var(--surface-hover)]',
                        )}
                      >
                        <input
                          type="radio"
                          name={iconGroup}
                          aria-label={label}
                          checked={icon === value}
                          onChange={() => setIcon(value)}
                          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                        />
                        {value === null ? (
                          <RotateCcw aria-hidden size={18} />
                        ) : (
                          <DeviceIcon
                            deviceId={target.deviceId}
                            platform={target.platform}
                            isMobile={target.isMobile}
                            isCloudHost={target.isCloudHost}
                            modelLabel={target.modelLabel}
                            osVersion={target.osVersion}
                            name={target.name}
                            app={target.app}
                            iconOverride={value}
                            size={20}
                          />
                        )}
                        {icon === value && (
                          <Check
                            aria-hidden
                            size={10}
                            className="pointer-events-none absolute right-1 top-1"
                          />
                        )}
                      </label>
                    </Tip>
                  ))}
                </div>
              </fieldset>

              <div className="flex min-h-12 flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  onClick={() => fileRef.current?.click()}
                >
                  <ImagePlus size={16} aria-hidden />
                  {t('remoteDevice.iconEditor.ownImage')}
                </Button>
                <div className="grid min-w-0 flex-1 items-center">
                  <span className={cn('col-start-1 row-start-1 text-12 text-[var(--text-tertiary)]', imageFailed && 'invisible')}>
                    PNG · JPG · WebP
                  </span>
                  <span
                    role={imageFailed ? 'alert' : undefined}
                    className={cn('col-start-1 row-start-1 text-13 text-[var(--error-fg)]', !imageFailed && 'invisible')}
                  >
                    {t('remoteDevice.iconEditor.imageError')}
                  </span>
                </div>
                <input
                  hidden
                  ref={fileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    void chooseFile(file);
                  }}
                />
              </div>
            </fieldset>

            <div className="mt-2 flex justify-end gap-2">
              <Button type="button" variant="secondary" size="md" disabled={busy} onClick={onClose}>
                {t('remoteDevice.iconEditor.cancel')}
              </Button>
              <Button type="submit" variant="primary" size="md" disabled={busy || !changed}>
                {t('remoteDevice.iconEditor.save')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
