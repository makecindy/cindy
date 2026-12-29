import { accessibility } from '@kit.AccessibilityKit';
import { curves } from '@kit.ArkUI';
import { deviceInfo } from '@kit.BasicServicesKit';
import { DrawerInsets } from './homeDrawerInsets';

const OPEN_CURVE = curves.cubicBezierCurve(0.16, 1, 0.3, 1);
const CLOSE_CURVE = curves.cubicBezierCurve(0.4, 0, 1, 1);
const EDGE_WIDTH = 24;
const PANEL_CORNERS: BorderRadiuses = { topLeft: 0, bottomLeft: 0, topRight: 12, bottomRight: 12 };

@Component
export struct HomeDrawerFrame {
  @Link @Watch('settle') open: boolean;
  @Prop edgeEnabled: boolean = false;
  closed: () => void = () => {};
  @Prop pageTop: number = 0;
  @Prop pageBottom: number = 0;
  @Prop menuInsets: DrawerInsets = { left: 0, top: 0, right: 0, bottom: 0 };
  @Prop keyboardShown: boolean = false;
  @BuilderParam page: () => void;
  @BuilderParam menu: () => void;
  @State private widthVp: number = 0;
  @State private progress: number = 0;
  @State private presented: boolean = false;
  private dragging: boolean = false;
  private revision: number = 0;

  private panelWidth(): number {
    const contentWidth = Math.min(320, Math.round(this.widthVp * 0.82));
    return Math.min(this.widthVp, contentWidth + this.menuInsets.left);
  }

  aboutToAppear(): void {
    this.presented = this.open;
    this.progress = this.open ? 1 : 0;
  }

  private settle(): void {
    const open = this.open;
    const revision = ++this.revision;
    this.dragging = false;
    if (open) this.presented = true;
    const reduced = deviceInfo.sdkApiVersion >= 23 && accessibility.isAnimationReduceEnabledSync();
    this.getUIContext().animateTo({
      duration: reduced ? 0 : open ? 250 : 150,
      curve: open ? OPEN_CURVE : CLOSE_CURVE,
      onFinish: () => {
        if (revision === this.revision && !this.open) {
          this.presented = false;
          this.closed();
        }
      }
    }, () => { this.progress = open ? 1 : 0; });
  }

  private judgeDrag(info: GestureInfo, event: BaseGestureEvent): GestureJudgeResult {
    if (info.tag !== 'home-drawer-pan' || this.open) return GestureJudgeResult.CONTINUE;
    const pan = event as PanGestureEvent;
    const finger = pan.fingerList[0];
    if (!this.edgeEnabled || !finger || pan.offsetX <= 0) return GestureJudgeResult.REJECT;
    const startX = finger.localX - pan.offsetX;
    return startX >= 0 && startX <= EDGE_WIDTH ? GestureJudgeResult.CONTINUE : GestureJudgeResult.REJECT;
  }

  private startDrag(event: GestureEvent): void {
    if (this.panelWidth() <= 0) return;
    ++this.revision;
    this.dragging = true;
    this.presented = true;
    this.updateDrag(event);
  }

  private updateDrag(event: GestureEvent): void {
    if (!this.dragging) return;
    this.progress = Math.max(0, Math.min(1, (this.open ? 1 : 0) + event.offsetX / this.panelWidth()));
  }

  private finishDrag(event: GestureEvent): void {
    if (!this.dragging) return;
    const direction = this.open ? -1 : 1;
    if (direction * event.offsetX > this.panelWidth() / 3 || direction * event.velocityX > 800) {
      this.open = !this.open;
    } else {
      this.settle();
    }
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      Stack() { this.page() }
        .width('100%').height('100%').padding({top: this.pageTop, bottom: this.pageBottom}).accessibilityLevel(this.open ? 'no-hide-descendants' : 'auto')
      Button({ type: ButtonType.Normal, stateEffect: false }) {}
        .id('drawer-backdrop').width('100%').height('100%').padding(0)
        .backgroundColor($r('app.color.drawer_scrim')).opacity(this.progress)
        .visibility(this.presented ? Visibility.Visible : Visibility.Hidden)
        .hitTestBehavior(this.open ? HitTestMode.Default : HitTestMode.None)
        .accessibilityLevel(this.open ? 'yes' : 'no')
        .accessibilityText($r('app.string.close')).onClick(() => { this.open = false; })
      Column() {
        Column() { this.menu() }
          .width('100%').height('100%')
          .padding({
            left: this.menuInsets.left, top: this.menuInsets.top + 24,
            right: Math.max(0, this.menuInsets.right - (this.widthVp - this.panelWidth())),
            bottom: this.keyboardShown ? 0 : this.menuInsets.bottom
          })
          .borderRadius(PANEL_CORNERS).clip(true)
      }
        .id('home-drawer-panel').width(this.panelWidth()).height('100%')
        .backgroundColor($r('app.color.panel')).borderRadius(PANEL_CORNERS)
        .shadow({ radius: this.getUIContext().vp2px(24), offsetX: this.getUIContext().vp2px(4),
          offsetY: 0, color: $r('app.color.drawer_shadow') })
        .translate({ x: (this.progress - 1) * this.panelWidth() })
        .visibility(this.presented ? Visibility.Visible : Visibility.Hidden)
        .hitTestBehavior(this.open ? HitTestMode.Default : HitTestMode.None)
        .accessibilityLevel(this.open ? 'auto' : 'no-hide-descendants')
    }.width('100%').height('100%').clip(true)
      .onAreaChange((_old: Area, area: Area) => { this.widthVp = Number(area.width); })
      .priorityGesture(PanGesture({ direction: PanDirection.Horizontal, distance: 5 }).tag('home-drawer-pan')
        .onActionStart((event: GestureEvent) => { this.startDrag(event); })
        .onActionUpdate((event: GestureEvent) => { this.updateDrag(event); })
        .onActionEnd((event: GestureEvent) => { this.finishDrag(event); })
        .onActionCancel(() => { if (this.dragging) this.settle(); }))
      .onGestureJudgeBegin((info: GestureInfo, event: BaseGestureEvent) => this.judgeDrag(info, event))
  }
}
