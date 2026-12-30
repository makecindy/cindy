import { common } from '@kit.AbilityKit';
import { pdfService, pdfViewManager, PdfView } from '@kit.PDFKit';
import { MediaInfo, PreviewAsset } from '../services/workspace';
import { fileVisual } from '../services/messageAttachments';
import { originalAsset, shortText, useOriginal } from '../services/attachmentFiles';
import { cachedImageQr, imageQrCopyLabel, imageQrOpenLabel, ImageQrResult } from '../services/imageQr';
import { copyImageQr, ImageQrMenu, openImageQr } from '../services/imageQrMenu';
import { AnnotationInk, PreparedAsset, preparePicture } from '../services/imageAnnotation';
import { PillAction } from './Controls';

export class PreviewBack {
  handle?: () => boolean;
}

@Component
export struct AttachmentPreviewPage {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('interfaceLocale') private locale: string = 'zh-CN';
  qrOwner: () => string = () => '';
  private qrMenu: ImageQrMenu = new ImageQrMenu(() => this.qrOwner());
  @State private qr: ImageQrResult | undefined = undefined;
  @Prop file: MediaInfo = { name: '' };
  @Prop @Watch('sourceChanged') source: string = '';
  @Prop thumbnail: string = '';
  @Prop @Watch('selectionChanged') generation: number = 0;
  @Prop loading: boolean = false;
  backHandler?: PreviewBack;
  @Prop fromDraft: boolean = false;
  resolveOriginal: (path:string) => Promise<string> = async () => '';
  @State private inkSource: string = '';
  private confirming: boolean = false;
  private handleBack = ():boolean => this.exitEditor();
  close: () => void = () => {};
  move: (offset: number) => void = () => {};
  retry: () => void = () => {};
  @Prop canCompose: boolean = false;
  addPicture: (file: PreparedAsset) => Promise<void> = async (file: PreparedAsset) => { await file.dispose(); };
  @State private annotating: boolean = false;
  @State private strokes: number = 0;
  private ink: AnnotationInk = new AnnotationInk();
  private canvas: CanvasRenderingContext2D = new CanvasRenderingContext2D(new RenderingContextSettings(true));
  @State private chrome: boolean = true;
  @State private zoom: number = 1;
  @State private x: number = 0;
  @State private y: number = 0;
  @State private widthVp: number = 0;
  @State private heightVp: number = 0;
  @State private iw: number = 0;
  @State private ih: number = 0;
  @State private decoded: string = '';
  @State private broken: string = '';
  @State private exporting: boolean = false;
  @State private reading: boolean = false;
  @State private docError: boolean = false;
  @State private text: string | undefined = undefined;
  @State private pdf: pdfViewManager.PdfController | undefined = undefined;
  private alive: boolean = true;
  private readRevision: number = 0;
  private contentAsset?: PreviewAsset;
  private stopRead?: () => void;
  private stopExport?: () => void;
  private initialZoom: number = 1;
  private initialX: number = 0;
  private initialY: number = 0;

  private context(): common.UIAbilityContext { return this.getUIContext().getHostContext() as common.UIAbilityContext; }
  private imageFile(): boolean { return !!this.file.mimeType?.startsWith('image/') || this.file.image === true; }
  private kind(): string { return fileVisual(this.file); }
  private resetScale(): void { this.zoom = 1; this.x = 0; this.y = 0; }
  private selectionChanged(): void {
    this.stopExport?.(); this.stopExport = undefined; this.exporting = false;
    this.cancelInk(); this.resetScale(); this.chrome = true; this.decoded = ''; this.broken = ''; this.iw = 0; this.ih = 0;
    this.sourceChanged();
  }
  private release(): void {
    this.qrMenu.cancel(); this.qr = undefined;
    this.readRevision++; this.stopRead?.(); this.stopRead = undefined;
    this.pdf?.releaseDocument(); this.pdf = undefined;
    this.contentAsset?.dispose?.(); this.contentAsset = undefined; this.text = undefined; this.docError = false; this.reading = false;
  }
  aboutToAppear(): void { this.alive = true; if (this.backHandler) this.backHandler.handle = this.handleBack; this.sourceChanged(); }
  aboutToDisappear(): void { if (this.backHandler?.handle === this.handleBack) this.backHandler.handle = undefined; this.alive = false; this.stopExport?.(); this.release(); }

  private sourceChanged(): void {
    this.release();
    if (this.imageFile() && this.source) this.qr = cachedImageQr(this.source, this.qrOwner()) ?? undefined;
    const revision = this.readRevision;
    Promise.resolve().then(() => { if (this.alive && this.readRevision === revision) this.readDocument(revision); });
  }

  private async readDocument(revision: number): Promise<void> {
    const kind = this.kind();
    const isPdf = kind === 'pdf';
    if (!this.source || this.imageFile() || !(isPdf || kind === 'code' || kind === 'text')) return;
    if (!this.file.size || this.file.size > (isPdf ? 30 * 1024 * 1024 : 64 * 1024)) return;
    this.reading = true;
    let asset: PreviewAsset | undefined;
    let pdf: pdfViewManager.PdfController | undefined;
    try {
      asset = await originalAsset(this.context(), this.file, this.source, (stop: () => void) => {
        if (revision === this.readRevision) this.stopRead = stop; else stop();
      });
      if (revision !== this.readRevision) return;
      if (isPdf) {
        pdf = new pdfViewManager.PdfController();
        if (await pdf.loadDocument(asset.path!) !== pdfService.ParseResult.PARSE_SUCCESS) throw new Error('PDF_FAILED');
        if (revision === this.readRevision) { this.pdf = pdf; pdf = undefined; }
      } else {
        const value = await shortText(asset);
        if (revision === this.readRevision) this.text = value;
      }
      if (revision === this.readRevision) { this.contentAsset = asset; asset = undefined; }
    } catch { if (revision === this.readRevision) this.docError = true; }
    finally {
      pdf?.releaseDocument(); await asset?.dispose?.();
      if (revision === this.readRevision) { this.reading = false; this.stopRead = undefined; }
    }
  }

  private async useFile(action: string): Promise<void> {
    if (this.exporting || !this.source) return;
    const revision = this.generation;
    const file = this.file;
    this.exporting = true;
    let asset: PreviewAsset | undefined;
    try {
      asset = await originalAsset(this.context(), file, this.source, (stop: () => void) => {
        if (this.alive && this.generation === revision) this.stopExport = stop; else stop();
      });
      if (!this.alive || revision !== this.generation) return;
      await useOriginal(this.context(), file, asset, action);
      if (action === 'share' || action === 'open') asset = undefined;
    } catch { if (this.alive && revision === this.generation) this.getUIContext().getPromptAction().showToast({ message: $r('app.string.operation_failed') }); }
    finally {
      await asset?.dispose?.();
      if (this.alive && revision === this.generation) { this.stopExport = undefined; this.exporting = false; }
    }
  }

  private cancelInk(): void { this.ink.clear(); this.inkSource = ''; this.strokes = 0; this.annotating = false; this.confirming = false; }
  private exitEditor(): boolean {
    if (this.exporting || this.confirming) return true;
    if (!this.annotating) return false;
    if (this.ink.unchanged()) { this.cancelInk(); return true; }
    this.confirming = true;
    const selection = this.generation;
    this.getUIContext().showAlertDialog({ message:$r('app.string.ink_discard'), autoCancel:false,
      primaryButton:{value:$r('app.string.ink_continue'),action:() => { this.confirming = false; }},
      secondaryButton:{value:$r('app.string.ink_discard_action'),action:() => { if (this.generation === selection) this.cancelInk(); }},
      cancel:() => { this.confirming = false; }
    });
    return true;
  }
  private async editInk():Promise<void> {
    const generation = this.generation, saved = this.file.annotation;
    if (this.exporting || !this.source) return;
    this.exporting = true;
    try {
      const source = saved ? await this.resolveOriginal(saved.path) : this.source;
      if (!this.alive || generation !== this.generation) return;
      this.ink.restore(saved?.strokes || []); this.strokes = this.ink.length; this.inkSource = source;
      this.resetScale(); this.annotating = true;
    } catch { if (this.alive && generation === this.generation) this.getUIContext().getPromptAction().showToast({message:$r('app.string.operation_failed')}); }
    finally { if (this.alive && this.generation === generation) this.exporting = false; }
  }
  private drawInk(): void { this.ink.draw(this.canvas, this.iw * this.fit(), this.ih * this.fit()); }
  private async composePicture(): Promise<void> {
    if (!this.canCompose || this.exporting || !this.decoded || this.decoded !== this.source) return;
    const revision = this.generation;
    this.exporting = true;
    let asset: PreviewAsset | undefined;
    let prepared: PreparedAsset | undefined;
    try {
      const saved = this.file.annotation;
      const original:MediaInfo = saved ? {name:saved.name,path:saved.path,mimeType:saved.mimeType,annotated:saved.flattened} : this.file;
      asset = await originalAsset(this.context(), original, this.inkSource || this.source, (stop: () => void) => {
        if (this.alive && this.generation === revision) this.stopExport = stop; else stop();
      });
      if (!this.alive || this.generation !== revision) return;
      prepared = await preparePicture(this.context(), asset, original, this.ink);
      if (!this.alive || this.generation !== revision) return;
      const upload = prepared;
      prepared = undefined;
      await this.addPicture(upload);
    } catch { if (this.alive && this.generation === revision) this.getUIContext().getPromptAction().showToast({message:$r('app.string.operation_failed')}); }
    finally {
      await prepared?.dispose(); await asset?.dispose?.();
      if (this.alive && this.generation === revision) { this.stopExport = undefined; this.exporting = false; }
    }
  }

  @Builder
  inkPage() {
    Stack() {
      this.picture(this.inkSource || this.source)
      Canvas(this.canvas).width(this.iw * this.fit()).height(this.ih * this.fit()).id('image-annotation-canvas')
        .onReady(() => this.drawInk()).onAreaChange(() => { if (this.annotating) this.drawInk(); })
        .onTouch((event: TouchEvent) => {
          if (this.exporting) return;
          const point = event.changedTouches[0];
          if (event.type === TouchType.Down || event.type === TouchType.Move) {
            if (point) this.ink.point(point.x,point.y,this.iw * this.fit(),this.ih * this.fit(),event.type === TouchType.Down);
          } else this.ink.end();
          this.strokes = this.ink.length; this.drawInk();
        })
    }.width('100%').height('100%')
  }

  private fit(): number {
    return this.iw && this.ih ? Math.min(this.widthVp / this.iw, this.heightVp / this.ih) : 1;
  }
  private setScale(scale: number, x: number, y: number, minimum: number = 1): void {
    this.zoom = Math.min(8, Math.max(minimum, scale));
    const fit = this.fit();
    const maxX = Math.max(0, (this.iw * fit * this.zoom - this.widthVp) / 2);
    const maxY = Math.max(0, (this.ih * fit * this.zoom - this.heightVp) / 2);
    this.x = Math.max(-maxX, Math.min(maxX, x)); this.y = Math.max(-maxY, Math.min(maxY, y));
  }
  private actualSize(): void {
    const pixelVp = this.getUIContext().px2vp(1);
    const scale = pixelVp / (this.fit() || 1);
    this.setScale(scale, 0, 0, Math.min(1, scale));
  }
  private details(): void {
    const meta = [this.file.mimeType, this.file.size ? this.file.size.toLocaleString() + ' B' : ''].filter((v: string | undefined) => !!v);
    this.getUIContext().showAlertDialog({ title: $r('app.string.attachment_details'), message: [this.file.name, ...meta].join('\n') });
  }

  @Builder
  picture(uri: string) {
    Image(uri).id(this.source && uri === this.source ? 'task-image-original' : 'preview-thumbnail')
      .width('100%').height('100%').objectFit(ImageFit.Contain).scale({ x: this.zoom, y: this.zoom }).translate({ x: this.x, y: this.y })
      .onComplete(event => {
        if ((uri === this.source || (this.annotating && uri === this.inkSource) || (!this.source && uri === this.thumbnail)) && event && event.width > 0 && event.height > 0) {
          this.iw = event.width; this.ih = event.height;
          if (uri === this.source) this.decoded = uri;
        }
      }).onError(() => { if (this.source === uri) { this.broken = uri; this.chrome = true; } })
  }

  private inspectMenuQr(): void {
    if (!this.imageFile() || this.annotating || this.qr?.owner === this.qrOwner()) return;
    const source = this.source;
    this.qrMenu.inspect(this.getUIContext(), this.file, source,
      () => this.alive && !this.annotating && this.source === source && this.broken !== source,
      (qr: ImageQrResult) => { this.qr = qr; });
  }

  private handleLongPressQr(): void {
    const source = this.source;
    this.qrMenu.show(this.getUIContext(), this.file, source, this.locale,
      () => this.alive && !this.annotating && this.source === source && this.broken !== source,
      (qr: ImageQrResult) => { this.qr = qr; });
  }

  @Builder
  imagePage() {
    Stack() {
      if (this.thumbnail && (this.decoded !== this.source || !this.source || this.broken === this.source)) { this.picture(this.thumbnail) }
      if (this.source && this.broken !== this.source) { this.picture(this.source) }
    }.width('100%').height('100%')
      .gesture(GestureGroup(GestureMode.Exclusive,
        GestureGroup(GestureMode.Parallel,
          PinchGesture().onActionStart(() => { this.initialZoom = this.zoom; })
            .onActionUpdate((e: GestureEvent) => { this.setScale(this.initialZoom * e.scale, this.x, this.y); }),
          PanGesture().onActionStart(() => { this.initialX = this.x; this.initialY = this.y; })
            .onActionUpdate((e: GestureEvent) => {
              if (this.zoom > 1) this.setScale(this.zoom, this.initialX + e.offsetX, this.initialY + e.offsetY);
            }).onActionEnd((e: GestureEvent) => {
              if (this.zoom > 1) return;
              if (Math.abs(e.offsetX) > 48 && Math.abs(e.offsetX) > 1.2 * Math.abs(e.offsetY)) this.move(e.offsetX < 0 ? 1 : -1);
              else if (e.offsetY > 90 && e.offsetY > 1.2 * Math.abs(e.offsetX)) this.close();
            })),
        LongPressGesture({ repeat: false }).onAction(() => this.handleLongPressQr()),
        TapGesture({ count: 2 }).onAction((e: GestureEvent) => {
          const finger = e.fingerList[0];
          if (this.zoom !== 1 || !finger) this.resetScale();
          else this.setScale(2.5, (this.widthVp / 2 - finger.localX) * 1.5, (this.heightVp / 2 - finger.localY) * 1.5);
        }),
        TapGesture().onAction(() => { if (this.source && !this.broken) this.chrome = !this.chrome; })))
  }

  @Builder
  filePage() {
    if (this.pdf) {
      PdfView({ controller: this.pdf, pageLayout: pdfService.PageLayout.LAYOUT_SINGLE, isContinuous: true,
        showScroll: true, pageFit: pdfService.PageFit.FIT_PAGE }).id('preview-pdf').width('100%').height('100%').padding({ top: 58 })
    } else if (this.text !== undefined) {
      Scroll() {
        Text(this.text).fontSize(15 * this.uiScale).fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
          .width('100%').padding(16).fontFamily(this.kind() === 'code' ? 'monospace' : 'sans-serif')
      }.id('preview-text').width('100%').height('100%').align(Alignment.TopStart).padding({ top: 58 })
    } else if (this.source && (this.kind() === 'video' || this.kind() === 'audio')) {
      Video({ src: this.source }).id('preview-player').width('100%').height('100%').controls(true).autoPlay(false).objectFit(ImageFit.Contain)
    } else if (this.source && !this.reading && !this.docError) {
      Column({ space: 10 }) {
        Text(this.file.name).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).maxLines(3)
        if (this.file.mimeType) { Text(this.file.mimeType).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')) }
        PillAction({ label: $r('app.string.open_file'), available: !this.exporting, onTap: () => this.useFile('open') })
      }.padding(16)
    }
  }

  @Builder
  menu() {
    Menu() {
      if (this.imageFile() && this.iw) {
        MenuItem({ content: $r('app.string.attachment_actual_size') }).id('preview-actual').onClick(() => this.actualSize())
      }
      MenuItem({ content: $r('app.string.attachment_details') }).id('preview-details').onClick(() => this.details())
      MenuItem({ content: $r('app.string.attachment_save_original') }).enabled(!!this.source && !this.exporting)
        .onClick(() => this.useFile('save'))
      MenuItem({ content: $r('app.string.message_share') }).enabled(!!this.source && !this.exporting)
        .onClick(() => this.useFile('share'))
      if (this.qr && this.qr.owner === this.qrOwner() && !this.annotating && this.broken !== this.source) {
        if (this.qr.openLink) {
          MenuItem({ content: imageQrOpenLabel(this.locale, this.qr) })
            .onClick(() => { if (this.qr) openImageQr(this.getUIContext(), this.locale, this.qr, this.qrOwner); })
        }
        MenuItem({ content: imageQrCopyLabel(this.locale, this.qr) })
          .onClick(() => { if (this.qr) copyImageQr(this.getUIContext(), this.locale, this.qr, this.qrOwner); })
      }
      if (!this.imageFile()) {
        MenuItem({ content: $r('app.string.open_file') }).enabled(!!this.source && !this.exporting).onClick(() => this.useFile('open'))
      }
    }.onAppear(() => this.inspectMenuQr())
  }

  @Builder
  header() {
    Row({ space: 4 }) {
      Button({ type: ButtonType.Circle }) { SymbolGlyph($r('sys.symbol.xmark')).fontSize(18).fontColor([$r('app.color.ink')]) }
        .id('preview-close').width(44).height(44).backgroundColor($r('app.color.chip')).accessibilityText($r('app.string.close')).onClick(() => { if (!this.exitEditor()) this.close(); })
      Row() {
        Text(this.file.name).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
          .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).padding({ left: 10, right: 10, top: 8, bottom: 8 })
          .borderRadius(24).backgroundColor($r('app.color.chip')).id('preview-title')
      }.layoutWeight(1).justifyContent(FlexAlign.Center)
      Button({ type: ButtonType.Circle }) { Image($r('app.media.message_more')).width(20).height(20).fillColor($r('app.color.ink')) }
        .id('preview-more').width(44).height(44).backgroundColor($r('app.color.chip')).accessibilityText($r('app.string.more_actions')).bindMenu(this.menu)
    }.width('100%').padding({ left: 8, right: 8, top: 6 })
  }

  build() {
    Stack() {
      if (this.annotating) { this.inkPage() } else if (this.imageFile()) { this.imagePage() } else { this.filePage() }
      if (this.chrome) {
        Column() {
          this.header()
          Blank().layoutWeight(1).hitTestBehavior(HitTestMode.None)
          if (this.loading || this.reading || (this.imageFile() && this.source && this.decoded !== this.source && !this.broken)) {
            LoadingProgress().width(28).height(28).color($r('app.color.muted')).margin({ bottom: 18 })
              .accessibilityText($r('app.string.attachment_loading_original'))
          } else if (!this.source || this.broken || this.docError) {
            Row({ space: 8 }) {
              Text($r('app.string.unavailable_preview')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
              PillAction({ label: $r('app.string.attachment_retry'), onTap: this.retry })
            }.id('preview-error').padding({ left: 14, right: 6 }).borderRadius(24).backgroundColor($r('app.color.panel'))
              .margin({ bottom: 12 })
          } else if (this.annotating) {
            Row({space:4}) {
              Button($r('app.string.cancel')).enabled(!this.exporting).onClick(() => this.exitEditor())
              Button($r('app.string.ink_undo')).id('image-undo').enabled(!!this.strokes && !this.exporting)
                .onClick(() => { this.ink.undo(); this.strokes = this.ink.length; this.drawInk(); })
              Button(this.fromDraft ? $r('app.string.save') : $r('app.string.ink_to_chat')).id('image-submit-ink').enabled(!this.exporting).onClick(() => this.composePicture())
            }.padding(4).borderRadius(24).backgroundColor($r('app.color.chip')).margin({bottom:10})
          } else if (this.imageFile()) {
            Row({ space: 4 }) {
              if (this.canCompose) {
                Button({type:ButtonType.Circle}) { Image($r('app.media.message_edit')).width(18).height(18).fillColor($r('app.color.ink')) }
                  .id('image-annotate').accessibilityText($r('app.string.ink_edit')).width(44).height(44).backgroundColor(Color.Transparent)
                  .enabled(!this.exporting).onClick(() => this.editInk())
                if (!this.fromDraft) { Button($r('app.string.ink_to_chat')).id('image-add-to-draft').height(44).fontSize(13 * this.uiScale)
                  .fontColor($r('app.color.ink')).backgroundColor(Color.Transparent).enabled(!this.exporting).onClick(() => this.composePicture()) }
              }
              Button({ type: ButtonType.Capsule }) {
                Row({ space: 6 }) {
                  SymbolGlyph($r('sys.symbol.arrow_down_to_line')).fontSize(18).fontColor([$r('app.color.ink')])
                  Text($r('app.string.attachment_save_image')).fontSize(13 * this.uiScale).fontColor($r('app.color.ink'))
                }
              }.id('preview-save').height(44).padding({ left: 10, right: 10 }).backgroundColor(Color.Transparent)
                .accessibilityText($r('app.string.attachment_save_image'))
                .enabled(!this.exporting).onClick(() => this.useFile('save'))
              Button({ type: ButtonType.Circle }) { Image($r('app.media.message_share')).width(18).height(18).fillColor($r('app.color.ink')) }
                .id('preview-share').width(44).height(44).backgroundColor(Color.Transparent).accessibilityText($r('app.string.message_share'))
                .enabled(!this.exporting).onClick(() => this.useFile('share'))
            }.padding({ left: 4, right: 4 }).borderRadius(24).backgroundColor($r('app.color.chip')).margin({ bottom: 10 })
          }
        }.width('100%').height('100%').hitTestBehavior(HitTestMode.Transparent)
      }
    }.width('100%').height('100%').backgroundColor($r('app.color.canvas'))
      .onAreaChange((_old: Area, area: Area) => { this.widthVp = Number(area.width); this.heightVp = Number(area.height); })
  }
}
