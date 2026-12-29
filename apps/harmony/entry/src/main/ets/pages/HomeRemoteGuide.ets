import { HomeGuide, HomeGuideDevice } from '../services/workspace';
import { managementText } from '../services/homeManagement';

@Component
export struct HomeRemoteGuide {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop guide: HomeGuide;
  @Prop locale: string = 'zh-CN';
  @Prop checking: boolean = false;
  onCheck: () => void = () => {};

  private label(key: string): string {
    return managementText(this.locale, 'remoteGuide.' + key, { appName: 'Cindy' });
  }

  @Builder
  caption(value: string) {
    Text(value).fontSize(13 * this.uiScale).lineHeight(18 * this.uiScale)
      .fontWeight(FontWeight.Medium).fontColor($r('app.color.faint'))
  }

  @Builder
  instruction(step: number) {
    Text(this.label('connectStep' + step)).fontSize(16 * this.uiScale).lineHeight(22 * this.uiScale)
      .fontColor($r('app.color.ink')).layoutWeight(1)
  }

  @Builder
  deviceRow(device: HomeGuideDevice) {
    Row({ space: 12 }) {
      if (this.guide.reason === 'accessRevoked') {
        SymbolGlyph($r('sys.symbol.lock')).fontSize(18).fontColor([$r('app.color.muted')])
      } else {
        Row().width(8).height(8).borderRadius(4).backgroundColor($r('app.color.faint'))
      }
      Text(device.name).fontSize(16 * this.uiScale).lineHeight(22 * this.uiScale).fontWeight(FontWeight.Medium)
        .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).fontColor($r('app.color.ink')).flexShrink(1)
        .constraintSize({ maxWidth: '48%' })
      Text(device.statusDetail).fontSize(13 * this.uiScale).lineHeight(18 * this.uiScale)
        .fontColor($r('app.color.muted')).textAlign(TextAlign.End).layoutWeight(1)
    }.width('100%')
  }

  @Builder
  checkButton(revoked: boolean) {
    Button({ type: ButtonType.Capsule }) {
      if (this.checking) {
        LoadingProgress().width(20).height(20).color(revoked ? $r('app.color.on_action') : $r('app.color.ink'))
      } else {
        Text(this.label(revoked ? 'retryAccess' : 'recheck')).fontSize(16 * this.uiScale).lineHeight(22 * this.uiScale)
          .fontWeight(FontWeight.Medium).fontColor(revoked ? $r('app.color.on_action') : $r('app.color.ink'))
      }
    }.id(revoked ? 'remote-guide-retry-access' : 'remote-guide-recheck')
      .width('100%').constraintSize({ minHeight: 44 }).padding({ left: 16, right: 16, top: 10, bottom: 10 })
      .border({ width: '1px', color: revoked ? $r('app.color.action') : $r('app.color.line') })
      .backgroundColor(revoked ? $r('app.color.action') : Color.Transparent).margin({ top: 4 })
      .accessibilityText(this.label(revoked ? 'retryAccess' : 'recheck')).enabled(!this.checking)
      .onClick(() => this.onCheck())
  }

  build() {
    Column({ space: 24 }) {
      Column({ space: 12 }) {
        this.caption(this.label('brandEyebrow').toUpperCase())
        Text(this.guide.title).fontSize(30 * this.uiScale).lineHeight(36 * this.uiScale)
          .fontWeight(FontWeight.Bold).fontColor($r('app.color.ink'))
        Text(this.guide.copy).fontSize(16 * this.uiScale).lineHeight(24 * this.uiScale).fontColor($r('app.color.muted'))
      }.width('100%').alignItems(HorizontalAlign.Start)
      Column({ space: 8 }) {
        this.caption(this.guide.section.toUpperCase())
        Column({ space: 16 }) {
          if (this.guide.reason === 'firstRun') {
            ForEach([1, 2, 3], (step: number) => {
              Row({ space: 12 }) {
                Text(step.toString()).fontSize(12 * this.uiScale).fontWeight(FontWeight.Medium).textAlign(TextAlign.Center)
                  .width(22 * this.uiScale).height(22 * this.uiScale).borderRadius(11 * this.uiScale)
                  .backgroundColor($r('app.color.chip')).fontColor($r('app.color.muted'))
                this.instruction(step)
              }.alignItems(VerticalAlign.Top).width('100%')
            }, (step: number) => step.toString())
          } else if (this.guide.reason === 'remoteDisabled') {
            Row() { this.instruction(3) }.width('100%')
          } else {
            ForEach(this.guide.devices, (device: HomeGuideDevice) => {
              this.deviceRow(device)
            }, (device: HomeGuideDevice) => JSON.stringify([device.deviceId, device.name, device.statusDetail, this.guide.reason]))
          }
        }.width('100%').padding(16).backgroundColor($r('app.color.panel'))
          .border({ width: '1px', color: $r('app.color.line'), radius: 12 })
        if (this.guide.reason !== 'firstRun') {
          this.checkButton(this.guide.reason === 'accessRevoked')
        }
      }.width('100%').alignItems(HorizontalAlign.Start)
      Row({ space: 12 }) {
        SymbolGlyph($r('sys.symbol.cloud')).fontSize(22).fontColor([$r('app.color.muted')])
        Column({ space: 4 }) {
          Text(this.label('cloudTeaserTitle')).fontSize(13 * this.uiScale).lineHeight(18 * this.uiScale)
            .fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
          Text(this.label('cloudTeaserCopy')).fontSize(13 * this.uiScale).lineHeight(18 * this.uiScale).fontColor($r('app.color.muted'))
        }.alignItems(HorizontalAlign.Start).layoutWeight(1)
      }.width('100%').alignItems(VerticalAlign.Top).padding(16).borderRadius(12).backgroundColor($r('app.color.chip'))
    }.id('home-remote-guide').width('100%').padding({ left: 16, right: 16, top: 48, bottom: 16 })
  }
}
