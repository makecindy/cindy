import { Row as Item } from '../services/workspace';
import { ThinkingToken, tokenizeThinkingText } from '../services/taskModel';
import { MessageActionGlyph } from './CompanionMessageActions';

@Component
export struct TaskWorkActivity {
  @StorageProp('uiTypeScale') @Watch('measureThought') private uiScale: number = 1;
  @Prop item: Item = { id: '', title: '' };
  toggle: () => void = () => {};
  @State private wraps: boolean = false;
  private tokens: ThinkingToken[] = [];
  private headerWidth: number = 0;

  aboutToAppear(): void {
    if (this.item.role === 'thinking') this.tokens = tokenizeThinkingText(this.item.title);
  }

  private measureThought(): void {
    if (!this.headerWidth || !this.tokens.length) return;
    if (this.item.title.includes('\n')) { this.wraps = true; return; }
    const ui = this.getUIContext();
    const width = this.tokens.reduce((total: number, token: ThinkingToken) => total + ui.getMeasureUtils().measureText({
      textContent: token.value, fontSize: 15 * this.uiScale, fontStyle: FontStyle.Italic,
      fontWeight: token.kind === 'strong' ? FontWeight.Bold : FontWeight.Normal,
      fontFamily: token.kind === 'code' ? 'monospace' : undefined
    }), 0);
    // Measure before reserving a chevron so adding it cannot change the decision.
    this.wraps = width > ui.vp2px(this.headerWidth - 2 * 8 - 16 - 6);
  }

  private canOpen(): boolean {
    return this.item.role === 'thinking' ? this.wraps || this.item.title.includes('\n') :
      !!(this.item.detail || this.item.workOutput);
  }

  @Builder
  mark() {
    Stack() {
      if (this.item.role === 'thinking') {
        MessageActionGlyph({ icon: $r('app.media.task_prompt_sparkle'), glyphSize: 14, subdued: true })
      } else if (this.item.status === 'running') {
        LoadingProgress().width(14).height(14).color($r('app.color.faint'))
      } else if (this.item.status === 'error') {
        MessageActionGlyph({ icon: $r('app.media.task_work_error'), glyphSize: 14, tint: $r('app.color.ink') })
      } else {
        SymbolGlyph($r('sys.symbol.checkmark')).fontSize(14).fontColor([$r('app.color.faint')])
      }
    }.id('task-work-mark-' + (this.item.role === 'thinking' ? 'thinking' : this.item.status) + '-' + this.item.id)
      .width(16).height(20 * this.uiScale).accessibilityLevel('no')
  }

  @Builder
  header() {
    Row({ space: 6 }) {
      this.mark()
      if (this.item.role === 'thinking') {
        Text() {
          ForEach(this.tokens, (token: ThinkingToken) => {
            Span(token.value).fontStyle(FontStyle.Italic)
              .fontWeight(token.kind === 'strong' ? FontWeight.Bold : FontWeight.Normal)
              .fontFamily(token.kind === 'code' ? 'monospace' : undefined)
          }, (_: ThinkingToken, index: number) => index.toString())
        }.layoutWeight(1).fontSize(15 * this.uiScale).lineHeight(20 * this.uiScale).fontColor($r('app.color.muted'))
          .maxLines(this.item.expanded ? undefined : 1).textOverflow({ overflow: TextOverflow.Ellipsis })
      } else {
        Text(this.item.title).layoutWeight(1).fontSize(15 * this.uiScale).lineHeight(20 * this.uiScale)
          .fontColor($r('app.color.muted')).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      if (this.item.repeatCount && this.item.repeatCount > 1) {
        Text('×' + this.item.repeatCount).fontSize(12 * this.uiScale).fontColor($r('app.color.faint'))
      }
      if (this.canOpen()) {
        SymbolGlyph(this.item.expanded ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right'))
          .id('task-work-chevron-' + this.item.id).fontSize(14).fontColor([$r('app.color.faint')]).accessibilityLevel('no')
      }
    }.width('100%').constraintSize({ minHeight: 28 })
      .padding({ left: 8, right: 8, top: 2, bottom: 2 })
      .alignItems(this.item.role === 'thinking' && this.item.expanded ? VerticalAlign.Top : VerticalAlign.Center)
      .onAreaChange((_old: Area, area: Area) => {
        const width = Number(area.width);
        if (width !== this.headerWidth) { this.headerWidth = width; this.measureThought(); }
      })
  }

  build() {
    Column() {
      if (this.canOpen()) {
        Button({ type: ButtonType.Normal }) { this.header() }
          .id('task-work-step-' + this.item.id).width('100%').padding(0).borderRadius(0)
          .height(this.item.role === 'thinking' && this.item.expanded ? 'auto' : Math.max(28, 20 * this.uiScale + 4))
          .backgroundColor(Color.Transparent).accessibilityDescription(this.item.status === 'error' ?
            $r('app.string.room_task_failed') : this.item.expanded ? $r('app.string.task_work_close') : $r('app.string.task_work_open'))
          .onClick(this.toggle)
      } else {
        Row() { this.header() }.id('task-work-step-' + this.item.id).width('100%').accessibilityGroup(true)
      }
      if (this.item.role !== 'thinking' && this.item.expanded && this.canOpen()) {
        Column({ space: 4 }) {
          if (this.item.detail) {
            Text(this.item.detail).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).copyOption(CopyOptions.InApp)
          }
          if (this.item.workOutput) {
            Text(this.item.workOutput).width('100%').fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
              .padding(8).borderRadius(8).backgroundColor($r('app.color.chat_code_surface')).copyOption(CopyOptions.InApp)
          }
        }.id('task-work-detail-' + this.item.id).width('100%').alignItems(HorizontalAlign.Start)
          .padding({ left: 8, right: 8, bottom: 4 })
      }
    }.width('100%').alignItems(HorizontalAlign.Start)
  }
}
