import { CONNECTION_NOTICE_DELAY_MS, HomeNoticeView } from '../services/homeConnection';
import { IconAction } from './Controls';

@Component
export struct HomeConnectionNotice {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop @Watch('syncVisibility') notice: HomeNoticeView = {
    visible: false,
    tone: 'off',
    title: '',
    hint: '',
    showRefresh: false,
    errorTone: false,
  };
  @Prop busy: boolean = false;
  onRefresh: () => void = () => {};
  @State private revealed: boolean = false;
  private timer: number = -1;

  aboutToAppear(): void {
    this.syncVisibility();
  }

  aboutToDisappear(): void {
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer >= 0) {
      clearTimeout(this.timer);
      this.timer = -1;
    }
  }

  private syncVisibility(): void {
    if (this.notice.visible) {
      if (!this.revealed && this.timer < 0) {
        this.timer = setTimeout(() => {
          this.timer = -1;
          this.revealed = true;
        }, CONNECTION_NOTICE_DELAY_MS);
      }
    } else {
      this.clearTimer();
      this.revealed = false;
    }
  }

  private dotColor(): Resource {
    if (this.notice.tone === 'busy') return $r('app.color.muted');
    if (this.notice.tone === 'muted') return $r('app.color.faint');
    return $r('app.color.line');
  }

  build() {
    if (this.notice.visible && this.revealed) {
      Row() {
        Row({ space: 8 }) {
          Circle().width(8).height(8).fill(this.dotColor())
          Text(this.notice.hint ? this.notice.title + ' · ' + this.notice.hint : this.notice.title)
            .fontSize(13 * this.uiScale)
            .lineHeight(18 * this.uiScale)
            .fontColor($r('app.color.muted'))
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .flexShrink(1)
          if (this.notice.showRefresh) {
            IconAction({
              icon: $r('sys.symbol.arrow_clockwise'),
              label: $r('app.string.refresh'),
              controlId: 'retry-home-sync',
              available: !this.busy,
              onTap: () => this.onRefresh(),
            })
          }
        }
          .id('connection-banner')
          .constraintSize({ minHeight: 42, maxWidth: '100%' })
          .padding({ left: 16, right: this.notice.showRefresh ? 6 : 16, top: 6, bottom: 6 })
          .backgroundColor(this.notice.errorTone ? $r('app.color.canvas') : $r('app.color.panel'))
          .border({ width: '1px', color: $r('app.color.line'), radius: 12 })
          .shadow({ radius: 8, color: $r('app.color.drawer_shadow'), offsetY: 2 })
          .hitTestBehavior(HitTestMode.Default)
      }
        .width('100%')
        .padding({ top: 6, left: 16, right: 16 })
        .hitTestBehavior(HitTestMode.Transparent)
    }
  }
}
