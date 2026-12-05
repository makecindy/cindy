import { LengthMetrics } from '@kit.ArkUI';
import { MessageSpan } from '../services/taskModel';

@Component
export struct RoomStyledText {
  @StorageProp('messageTypeScale') @Watch('updateText') private messageScale: number = 1;
  @Prop @Watch('updateText') runs: MessageSpan[] = [];
  @Prop kind: string = 'text';
  @Prop header: boolean = false;
  onMember: (id: string, windowX: number, windowY: number) => void = () => {};
  openLink: (url: string) => void = () => {};
  private controller: TextController = new TextController();
  private mounted: boolean = false;
  private centerX: number = 0;
  private centerY: number = 0;
  private touchX: number | undefined = undefined;
  private touchY: number | undefined = undefined;

  private updateText(): void {
    if (!this.mounted) return;
    const heading = this.kind === 'heading';
    const table = this.kind === 'table';
    const size = (table ? 14 : 17) * this.messageScale;
    const styles: StyleOptions[] = [];
    let value = '';
    for (const run of this.runs) {
      const start = value.length;
      const length = run.text.length;
      value += run.text;
      if (!length) continue;
      const color = run.mention ? $r('app.color.group_mention_text') :
        this.kind === 'quote' ? $r('app.color.muted') : $r('app.color.ink');
      styles.push({ start, length, styledKey: StyledStringKey.FONT,
        styledValue: new TextStyle({ fontColor: color, fontSize: LengthMetrics.fp(size),
          fontWeight: run.bold || heading || this.header ? FontWeight.Bold : FontWeight.Normal,
          fontFamily: run.code ? 'monospace' : 'sans-serif' }) });
      const id = run.memberId;
      const url = run.url;
      if (id) {
        styles.push({ start, length, styledKey: StyledStringKey.GESTURE, styledValue: new GestureStyle({
          onClick: (event: ClickEvent) => this.onMember(id, event.windowX ?? this.centerX, event.windowY ?? this.centerY),
          // A StyledString long press may omit fingerList. The native text's touch has the window point.
          onLongPress: () => this.onMember(id, this.touchX ?? this.centerX, this.touchY ?? this.centerY)
        }) });
      } else if (url) {
        styles.push({ start, length, styledKey: StyledStringKey.DECORATION,
          styledValue: new DecorationStyle({ type: TextDecorationType.Underline }) });
        styles.push({ start, length, styledKey: StyledStringKey.GESTURE,
          styledValue: new GestureStyle({ onClick: () => this.openLink(url) }) });
      }
    }
    if (value) styles.push({ start: 0, length: value.length, styledKey: StyledStringKey.LINE_HEIGHT,
      styledValue: new LineHeightStyle(LengthMetrics.fp((table ? 20 : 26) * this.messageScale)) });
    this.controller.setStyledString(new StyledString(value, styles));
  }

  onWillApplyTheme(_theme: Theme): void { this.updateText(); }

  build() {
    Text(undefined, { controller: this.controller })
      .onAreaChange((_old: Area, area: Area) => {
        this.centerX = Number(area.globalPosition.x) + Number(area.width) / 2;
        this.centerY = Number(area.globalPosition.y) + Number(area.height) / 2;
      })
      .onTouch((event: TouchEvent) => {
        if (event.type === TouchType.Down) {
          this.touchX = event.touches[0]?.windowX; this.touchY = event.touches[0]?.windowY;
        } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
          this.touchX = undefined; this.touchY = undefined;
        }
      })
      .onAppear(() => { this.mounted = true; this.updateText(); })
      .onDisAppear(() => { this.mounted = false; })
  }
}
