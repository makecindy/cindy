import display from '@ohos.display';
import { AnswerImageActions, AnswerImageFile, CardItem, answerImageFrame } from '../services/richCards';
import { MediaInfo } from '../services/workspace';
import { MessageAttachment } from './MessageAttachments';

@Component
export struct AnswerImage {
  @Prop node: CardItem;
  @Prop linked: boolean = false;
  actions?: AnswerImageActions;
  @StorageProp('messageTypeScale') private textScale: number = 1;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @State private columnWidth: number = 0;
  @State private screenWidth: number = 390;

  private file(source: AnswerImageFile): MediaInfo {
    return { path: source.path, image: true, mimeType: 'image/*',
      name: this.node.label || this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.image').id) };
  }

  build() {
    Column({ space: 4 }) {
      if (this.node.imageFile?.previewPath && this.actions) {
        if (this.columnWidth > 0) {
          ForEach([this.node.imageFile], (source: AnswerImageFile) => {
            MessageAttachment({ file: this.file(source), linked: this.linked,
              answerFrame: answerImageFrame(this.screenWidth, this.columnWidth, this.node.imageStyle),
              qrOwner: this.actions!.qrOwner, loadOriginal: this.actions!.loadOriginal,
              load: this.actions!.load, open: this.actions!.open })
          }, (source: AnswerImageFile) => source.path)
        }
      } else if (this.node.imageFile && this.actions) {
        Text(this.node.label || $r('app.string.image')).id('answer-image-link-' + this.node.id)
          .fontSize(16 * this.textScale).fontColor($r('app.color.ink')).decoration({ type: TextDecorationType.Underline })
          .accessibilityRole(AccessibilityRoleType.HYPERLINK)
          .onClick(() => { if (this.node.imageFile) this.actions?.open(this.file(this.node.imageFile), ''); })
      } else {
        Text(this.node.label || $r('app.string.image')).fontSize(16 * this.textScale).fontColor($r('app.color.ink'))
      }
      if (this.node.caption) {
        Text(this.node.caption).fontSize(12 * this.uiScale).lineHeight(16 * this.uiScale).fontColor($r('app.color.muted'))
      }
    }.width('100%').alignItems(HorizontalAlign.Start).onAreaChange((_old: Area, area: Area) => {
      this.columnWidth = Number(area.width);
      if (this.node.imageFile?.previewPath) this.screenWidth = this.getUIContext().px2vp(display.getDefaultDisplaySync().width);
    })
  }
}
