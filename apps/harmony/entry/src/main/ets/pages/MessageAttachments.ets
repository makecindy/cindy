import { MediaInfo, Row as Item } from '../services/workspace';
import { ImageQrMenu } from '../services/imageQrMenu';
import { AttachmentSizes, ImageFrame, fileVisual, messageAttachments } from '../services/messageAttachments';

function fileGlyph(file: MediaInfo): Resource {
  switch (fileVisual(file)) {
    case 'code': return $r('sys.symbol.code_slash');
    case 'text': case 'pdf': case 'document': return $r('sys.symbol.doc_plaintext');
    case 'sheet': return $r('sys.symbol.square_grid_2x2');
    case 'slide': return $r('sys.symbol.rectangle_on_rectangle');
    case 'database': return $r('sys.symbol.externaldrive');
    case 'archive': return $r('sys.symbol.archivebox');
    case 'image': return $r('sys.symbol.picture');
    case 'audio': return $r('sys.symbol.waveform');
    case 'video': return $r('sys.symbol.video');
    default: return $r('sys.symbol.doc');
  }
}

@Component
export struct MessageAttachment {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('interfaceLocale') private locale: string = 'zh-CN';
  private qrMenu: ImageQrMenu = new ImageQrMenu(() => this.qrOwner());
  @Prop file: MediaInfo = { name: '' };
  @Prop alignEnd: boolean = false;
  @Prop answerFrame?: ImageFrame;
  @Prop @Watch('linkChanged') linked: boolean = false;
  sizes?: AttachmentSizes;
  @Prop identify: boolean = false;
  private identified: boolean = false;
  @State source: string = '';
  @State naturalWidth: number = 0;
  @State naturalHeight: number = 0;
  @State failed: boolean = false;
  private visible: boolean = false;
  private loading: boolean = false;
  private retried: boolean = false;
  private revision: number = 0;
  qrOwner: () => string = () => '';
  loadOriginal?: (file: MediaInfo) => Promise<MediaInfo | undefined>;
  load: (file: MediaInfo, visible: () => boolean, refresh: boolean) => Promise<string> = async () => '';
  open: (file: MediaInfo, thumbnail: string) => void = () => {};

  aboutToAppear(): void {
    const frame = this.sizes?.get(this.file);
    this.naturalWidth = frame?.width || 0; this.naturalHeight = frame?.height || 0;
  }
  aboutToDisappear(): void { this.qrMenu.cancel(); this.visible = false; this.loading = false; this.identified = false; this.revision++; }

  private handleLongPressQr(): void {
    const source = this.source;
    this.qrMenu.show(this.getUIContext(), this.file, source, this.locale, () => this.visible && this.source === source,
      undefined, this.loadOriginal);
  }

  private linkChanged(): void {
    this.qrMenu.cancel();
    this.revision++; this.loading = false; this.retried = false; this.identified = false;
    if (this.linked && this.visible) this.loadVisible();
  }

  private loadVisible(): void {
    if (this.file.image) {
      if (!this.failed || this.linked) this.read();
    } else if (this.identify && !this.file.state && !this.file.desktopOnly && !this.identified && !this.file.mimeType && !/\.[a-z0-9]{1,12}$/i.test(this.file.name)) {
      this.identified = true;
      const revision = this.revision;
      this.load(this.file, () => this.visible && revision === this.revision, false).catch(() => {});
    }
  }

  private async read(refresh: boolean = false): Promise<void> {
    if (this.loading || this.source || !this.file.image) return;
    this.loading = true;
    const revision = this.revision;
    const current = (): boolean => this.visible && revision === this.revision;
    try {
      const source = await this.load(this.file, current, refresh);
      if (current()) { this.source = source; this.failed = !source; }
    } catch {
      if (current()) this.failed = true;
    } finally { if (revision === this.revision) this.loading = false; }
  }

  private statusLabel(): Resource {
    return this.file.state === 'loading' ? $r('app.string.attachment_waiting_host') :
      this.file.state ? $r('app.string.attachment_not_available') : $r('app.string.attachment_on_computer');
  }

  private openFile(): void {
    if (this.file.state || this.file.desktopOnly) {
      this.getUIContext().showAlertDialog({ title: this.file.name, message: this.statusLabel() });
    } else this.open(this.file, '');
  }

  @Builder
  pixels(source: string) {
    Image(source).width('100%').height('100%').objectFit(this.answerFrame ? ImageFit.Cover : ImageFit.Contain)
      .onComplete(event => {
        if (this.source === source && event && event.width > 0 && event.height > 0) {
          this.naturalWidth = event.width; this.naturalHeight = event.height;
          this.sizes?.remember(this.file, event.width, event.height);
        }
      })
      .onError(() => {
        if (this.source !== source) return;
        this.source = ''; this.failed = true;
        if (this.visible && this.linked && !this.retried) {
          this.retried = true; this.read(true);
        }
      })
  }

  build() {
    if (this.file.image) {
      Button({ type: ButtonType.Normal }) {
        if (this.source) {
          this.pixels(this.source)
        } else if (this.failed && this.answerFrame) {
          Column({ space: 2 }) {
            Text($r('app.string.image')).fontSize(12 * this.uiScale).fontColor($r('app.color.faint'))
            Text($r('app.string.attachment_image_unavailable')).fontSize(12 * this.uiScale).fontColor($r('app.color.muted')).maxLines(2)
          }.width('100%').alignItems(HorizontalAlign.Start).padding(8)
        } else if (this.failed) {
          Column({ space: 4 }) {
            SymbolGlyph($r('sys.symbol.picture')).fontSize(20).fontColor([$r('app.color.muted')])
            Text($r('app.string.attachment_image_unavailable')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).maxLines(2)
          }.padding(8)
        }
      }.id('task-image-' + this.file.name)
        .width(this.answerFrame?.width ?? (this.naturalWidth && this.naturalHeight ? Math.max(1, Math.min(280, this.naturalWidth, 180 * this.naturalWidth / this.naturalHeight)) : 280))
        .constraintSize({ maxWidth: '100%' }).aspectRatio(this.answerFrame ? this.answerFrame.width / this.answerFrame.height :
          this.naturalWidth && this.naturalHeight ? this.naturalWidth / this.naturalHeight : 280 / 180)
        .padding(0).borderRadius(12).clip(true).backgroundColor(this.source ? Color.Transparent : $r('app.color.chip'))
        .accessibilityText($r('app.string.preview_image_named', this.file.name))
        .onClick(() => { this.qrMenu.cancel(); this.open(this.file, this.source); })
        .priorityGesture(LongPressGesture({ repeat: false }).onAction(() => this.handleLongPressQr()))
        .onVisibleAreaChange([0, 0.01], (visible: boolean, ratio: number) => {
          this.visible = visible && ratio > 0;
          if (this.visible) this.loadVisible(); else this.qrMenu.cancel();
        })
    } else {
      Column({ space: 4 }) {
        Button({ type: ButtonType.Capsule }) {
          Row({ space: 4 }) {
            SymbolGlyph(fileGlyph(this.file)).fontSize(16).width(24).fontColor([$r('app.color.muted')])
            Text(this.file.name).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).flexShrink(1)
              .fontSize(13 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
          }.constraintSize({ maxWidth: '100%', minHeight: 32 }).padding({ left: 8, right: 8 })
        }.id('message-file-' + this.file.name).padding(0).constraintSize({ maxWidth: 228, minHeight: 32 })
          .backgroundColor($r('app.color.chip')).accessibilityText(this.file.name).onClick(() => this.openFile())
          .responseRegion({ x: 0, y: -4, width: '100%', height: '125%' })
          .onVisibleAreaChange([0, 0.01], (visible: boolean, ratio: number) => {
            this.visible = visible && ratio > 0;
            if (this.visible) this.loadVisible(); else this.identified = false;
          })
        if (this.file.state) {
          Text(this.statusLabel()).fontSize(12 * this.uiScale).fontColor($r('app.color.muted'))
        }
      }.alignItems(this.alignEnd ? HorizontalAlign.End : HorizontalAlign.Start)
    }
  }
}

@Component
export struct MessageAttachments {
  @Prop row: Item = { id: '', title: '' };
  @Prop room: boolean = false;
  @Prop linked: boolean = false;
  @Prop identify: boolean = false;
  sizes?: AttachmentSizes;
  qrOwner: () => string = () => '';
  loadOriginal?: (file: MediaInfo) => Promise<MediaInfo | undefined>;
  load: (file: MediaInfo, visible: () => boolean, refresh: boolean) => Promise<string> = async () => '';
  open: (file: MediaInfo, thumbnail: string) => void = () => {};
  @State compact: boolean = false;
  build() {
    Column({ space: this.compact ? 6 : 8 }) {
      ForEach(messageAttachments(this.row, this.room), (file: MediaInfo) => {
        MessageAttachment({ file: file, alignEnd: this.row.role === 'user', linked: this.linked, identify: this.identify, sizes: this.sizes,
          qrOwner: this.qrOwner, loadOriginal: this.loadOriginal, load: this.load, open: this.open })
      }, (f: MediaInfo) => JSON.stringify([f.slot, f.id || f.path, f.name, f.image, f.state, f.desktopOnly]))
    }.width('100%').alignItems(this.row.role === 'user' ? HorizontalAlign.End : HorizontalAlign.Start)
      .onAreaChange((_old: Area, area: Area) => { this.compact = Number(area.width) <= 312; })
  }
}
