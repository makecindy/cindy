import { accessibility } from '@kit.AccessibilityKit';
import { curves } from '@kit.ArkUI';
import { deviceInfo } from '@kit.BasicServicesKit';

const OPEN_CURVE = curves.cubicBezierCurve(0.16, 1, 0.3, 1);
const CLOSE_CURVE = curves.cubicBezierCurve(0.4, 0, 1, 1);
const EDGE_WIDTH = 24;

@Component
export struct HomeDrawerFrame {
  @Link @Watch('settle') open: boolean;
  @Prop edgeEnabled: boolean = false;
  @BuilderParam page: () => void;
  @BuilderParam menu: () => void;
  @State private widthVp: number = 0;
  @State private progress: number = 0;
  @State private presented: boolean = false;
  private dragging: boolean = false;
  private revision: number = 0;

  private panelWidth(): number { return Math.min(320, this.widthVp * 0.82); }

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
        if (revision === this.revision && !this.open) this.presented = false;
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
        .width('100%').height('100%').accessibilityLevel(this.open ? 'no-hide-descendants' : 'auto')
      Button({ type: ButtonType.Normal, stateEffect: false }) {}
        .id('drawer-backdrop').width('100%').height('100%').padding(0)
        .backgroundColor($r('app.color.scrim')).opacity(this.progress)
        .visibility(this.presented ? Visibility.Visible : Visibility.Hidden)
        .accessibilityText($r('app.string.close')).onClick(() => { this.open = false; })
      Column() { this.menu() }
        .width(this.panelWidth()).height('100%').translate({ x: (this.progress - 1) * this.panelWidth() })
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
