import { common } from '@kit.AbilityKit';
import { UIContext, promptAction } from '@kit.ArkUI';
import { pasteboard } from '@kit.BasicServicesKit';
import { detectBarcode, scanCore } from '@kit.ScanKit';
import { MediaInfo, PreviewAsset } from './workspace';
import { originalAsset } from './attachmentFiles';
import { managementText } from './homeManagement';
import { cachedImageQr, imageQrCopyLabel, imageQrOpenLabel, ImageQrResult, resolveImageQr } from './imageQr';

export async function openImageQr(ui: UIContext, locale: string, qr: ImageQrResult, owner: () => string): Promise<void> {
  if (qr.owner !== owner()) return;
  const link = qr.openLink;
  if (!link) return;
  const context = ui.getHostContext() as common.UIAbilityContext;
  const action = 'ohos.want.action.viewData';
  try {
    try {
      await context.startAbility({ action: action, entities: ['entity.system.browsable'], uri: link.url });
    } catch (error) {
      if (qr.owner !== owner()) return;
      if (link.web) throw error as Error;
      await context.startAbility({ action: action, uri: link.url });
    }
  } catch {
    ui.getPromptAction().showToast({ message: managementText(locale, 'qr.openFailed') });
  }
}

export async function copyImageQr(ui: UIContext, locale: string, qr: ImageQrResult, owner: () => string): Promise<void> {
  if (qr.owner !== owner()) return;
  try {
    await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, qr.text));
  } catch {
    ui.getPromptAction().showToast({ message: managementText(locale, 'qr.copyFailed') });
    return;
  }
  ui.getPromptAction().showToast({ message: managementText(locale, 'qr.copied') });
}

export class ImageQrMenu {
  private owner: () => string;

  constructor(owner: () => string) {
    this.owner = owner;
  }

  private revision: number = 0;
  private busy: boolean = false;
  private abort?: () => void;

  cancel(): void {
    this.revision++;
    this.busy = false;
    this.abort?.();
    this.abort = undefined;
  }

  private async scan(context: common.UIAbilityContext, file: MediaInfo, source: string,
    current: () => boolean): Promise<ImageQrResult | null> {
    const cached = cachedImageQr(source, this.owner());
    if (cached !== undefined) return cached;
    let asset: PreviewAsset | undefined;
    try {
      asset = await originalAsset(context, file, source, (stop: () => void) => {
        if (current()) this.abort = stop; else stop();
      });
      if (!current()) return null;
      const results = await detectBarcode.decode({ uri: asset.url }, {
        scanTypes: [scanCore.ScanType.QR_CODE], enableMultiMode: false, enableAlbum: true
      });
      return current() ? resolveImageQr(source, this.owner(), results.map(result => result.originalValue ?? '')) : null;
    } finally {
      await asset?.dispose?.();
    }
  }

  private async detect(ui: UIContext, file: MediaInfo, source: string, visible: () => boolean,
    found: (qr: ImageQrResult, current: () => boolean) => Promise<void>,
    loadOriginal?: (file: MediaInfo) => Promise<MediaInfo | undefined>): Promise<void> {
    if (this.busy || !source || !visible()) return;
    this.busy = true;
    const revision = this.revision;
    const owner = this.owner();
    const current = (): boolean => this.revision === revision && this.owner() === owner && visible();
    try {
      const context = ui.getHostContext() as common.UIAbilityContext;
      const input: MediaInfo = loadOriginal ? { name: file.name, mimeType: file.mimeType } : file;
      let qr = await this.scan(context, input, source, current).catch(() => null);
      if (!qr && current() && loadOriginal) {
        const original = await loadOriginal(file);
        if (current() && original?.url && original.url !== source) {
          qr = await this.scan(context, original, original.url, current);
        }
      }
      if (qr && current()) await found(qr, current);
    } catch {
      return;
    } finally {
      if (this.revision === revision) { this.busy = false; this.abort = undefined; }
    }
  }

  async inspect(ui: UIContext, file: MediaInfo, source: string, visible: () => boolean,
    found: (qr: ImageQrResult) => void): Promise<void> {
    await this.detect(ui, file, source, visible, async (qr: ImageQrResult) => { found(qr); });
  }

  async show(ui: UIContext, file: MediaInfo, source: string, locale: string,
    visible: () => boolean, found?: (qr: ImageQrResult) => void,
    loadOriginal?: (file: MediaInfo) => Promise<MediaInfo | undefined>): Promise<void> {
    await this.detect(ui, file, source, visible, async (qr: ImageQrResult, current: () => boolean) => {
      found?.(qr);
      const buttons: promptAction.Button[] = [];
      if (qr.openLink) buttons.push({ text: imageQrOpenLabel(locale, qr), color: $r('app.color.ink') });
      buttons.push({ text: imageQrCopyLabel(locale, qr), color: $r('app.color.ink') });
      const choice = await ui.getPromptAction().showActionMenu({ buttons: buttons });
      if (!current()) return;
      if (choice.index === 0 && qr.openLink) await openImageQr(ui, locale, qr, this.owner);
      else if (choice.index === buttons.length - 1) await copyImageQr(ui, locale, qr, this.owner);
    }, loadOriginal);
  }
}
