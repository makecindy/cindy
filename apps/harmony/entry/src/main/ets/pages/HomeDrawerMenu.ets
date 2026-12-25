import { accessibility } from '@kit.AccessibilityKit';
import { deviceInfo } from '@kit.BasicServicesKit';
import { AccountAvatar } from './AccountSwitcher';
import { CONNECTION_NOTICE_DELAY_MS, homeAvatarNotice } from '../services/homeConnection';
import { DrawerDay, DrawerPlan, DrawerReads, DrawerUsage, managementText } from '../services/homeManagement';

@Component
export struct HomeConnectionAvatar {
  @Prop name: string = '';
  @Prop image: string = '';
  @Prop diameter: number = 32;
  @Prop @Watch('syncNotice') connection: string = 'connecting';
  @Prop @Watch('syncNotice') networkUnavailable: boolean = false;
  @Prop @Watch('syncNotice') connectionIssue: string = '';
  @Prop @Watch('syncNotice') backgrounded: boolean = false;
  @Prop @Watch('syncAnimation') active: boolean = false;
  @State private noticeVisible: boolean = false;
  @State private cometAngle: number = 0;
  @State private avatarScale: number = 1;
  private delayTimer: number = -1;
  private settleTimer: number = -1;
  private spinning: boolean = false;
  private wasWaiting: boolean = false;
  private mounted: boolean = false;

  aboutToAppear(): void {
    this.mounted = true;
    this.syncNotice();
  }

  aboutToDisappear(): void {
    this.mounted = false;
    this.clearTimers();
    this.spinning = false;
  }

  private clearTimers(): void {
    if (this.delayTimer >= 0) {
      clearTimeout(this.delayTimer);
      this.delayTimer = -1;
    }
    if (this.settleTimer >= 0) {
      clearTimeout(this.settleTimer);
      this.settleTimer = -1;
    }
  }

  private reducedMotion(): boolean {
    return deviceInfo.sdkApiVersion >= 23 && accessibility.isAnimationReduceEnabledSync();
  }

  private displayedConnection(): string {
    const notice = homeAvatarNotice(this.connection, this.networkUnavailable, this.connectionIssue, this.backgrounded);
    return notice.active && (notice.immediate || this.noticeVisible) ? this.connection : 'connected';
  }

  private syncNotice(): void {
    const notice = homeAvatarNotice(this.connection, this.networkUnavailable, this.connectionIssue, this.backgrounded);
    if (notice.active && notice.immediate) {
      if (this.delayTimer >= 0) {
        clearTimeout(this.delayTimer);
        this.delayTimer = -1;
      }
      this.noticeVisible = true;
    } else if (notice.active) {
      if (!this.noticeVisible && this.delayTimer < 0) {
        this.delayTimer = setTimeout(() => {
          this.delayTimer = -1;
          this.noticeVisible = true;
          this.syncAnimation();
        }, CONNECTION_NOTICE_DELAY_MS);
      }
    } else {
      if (this.delayTimer >= 0) {
        clearTimeout(this.delayTimer);
        this.delayTimer = -1;
      }
      this.noticeVisible = false;
    }
    this.syncAnimation();
  }

  private syncAnimation(): void {
    const displayed = this.displayedConnection();
    const waiting = displayed === 'waiting' || displayed === 'connecting';
    const canAnimate = this.mounted && this.active && !this.reducedMotion();
    const justConnected = !waiting && displayed === 'connected' && this.wasWaiting;
    this.wasWaiting = waiting;
    if (waiting && canAnimate) {
      if (!this.spinning) {
        this.spinning = true;
        this.cometAngle = 0;
        this.getUIContext().animateTo({ duration: 3400, curve: Curve.Linear, iterations: -1 }, () => {
          this.cometAngle = 360;
        });
      }
    } else if (this.spinning) {
      this.spinning = false;
      if (this.mounted) {
        this.getUIContext().animateTo({ duration: 0 }, () => {
          this.cometAngle = 0;
        });
      } else {
        this.cometAngle = 0;
      }
    }
    if (justConnected && canAnimate) {
      if (this.settleTimer >= 0) {
        clearTimeout(this.settleTimer);
        this.settleTimer = -1;
      }
      this.getUIContext().animateTo({ duration: 80, curve: Curve.EaseInOut }, () => {
        this.avatarScale = 0.95;
      });
      this.settleTimer = setTimeout(() => {
        if (!this.mounted) return;
        this.getUIContext().animateTo({ duration: 150, curve: Curve.EaseOut }, () => {
          this.avatarScale = 1.025;
        });
        this.settleTimer = setTimeout(() => {
          this.settleTimer = -1;
          if (!this.mounted) return;
          this.getUIContext().animateTo({ duration: 200, curve: Curve.EaseInOut }, () => {
            this.avatarScale = 1;
          });
        }, 150);
      }, 80);
    } else if (!justConnected && this.avatarScale !== 1) {
      if (this.settleTimer >= 0) {
        clearTimeout(this.settleTimer);
        this.settleTimer = -1;
      }
      this.avatarScale = 1;
    }
  }

  build() {
    Stack() {
      if (this.displayedConnection() === 'waiting' || this.displayedConnection() === 'connecting') {
        Row()
          .width(this.diameter)
          .height(this.diameter)
          .borderRadius(this.diameter / 2)
          .sweepGradient({
            center: [this.diameter / 2, this.diameter / 2],
            start: 0,
            end: 252,
            colors: [
              [Color.Transparent, 0.0],
              [$r('app.color.tag_green'), 0.14],
              [$r('app.color.tag_teal'), 0.28],
              [$r('app.color.tag_blue'), 0.42],
              [$r('app.color.tag_indigo'), 0.56],
              [$r('app.color.tag_purple'), 0.70],
              [$r('app.color.tag_pink'), 0.82],
              [$r('app.color.tag_red'), 0.92],
              [$r('app.color.tag_orange'), 1.0],
            ],
          })
          .rotate({ angle: this.cometAngle })
      }
      AccountAvatar({
        name: this.name,
        image: this.image,
        diameter: this.displayedConnection() === 'waiting' || this.displayedConnection() === 'connecting' ? this.diameter - 4 : this.diameter,
        monochrome: this.displayedConnection() !== 'connected',
      })
    }
      .width(this.diameter)
      .height(this.diameter)
      .borderRadius(this.diameter / 2)
      .scale({ x: this.avatarScale, y: this.avatarScale })
      .accessibilityLevel('no-hide-descendants')
  }
}

@Component
struct DrawerUsageCard {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop data: DrawerUsage = { kind: 'waiting' };
  @Prop locale: string = 'zh-CN';
  open: () => void = () => {};

  private label(key: string): string { return managementText(this.locale, key); }
  private color(index: number): Resource {
    switch (this.data.colors?.[index]) {
      case 'teal': return $r('app.color.tag_teal');
      case 'pink': return $r('app.color.tag_pink');
      case 'purple': return $r('app.color.tag_purple');
      case 'indigo': return $r('app.color.tag_indigo');
      case 'orange': return $r('app.color.tag_orange');
      case 'blue': return $r('app.color.tag_blue');
      case 'coral': return $r('app.color.tag_coral');
      case 'yellow': return $r('app.color.tag_yellow');
      default: return $r('app.color.tag_gray');
    }
  }
  @Builder plan(source: DrawerPlan) {
    Column({space:3}) {
      Text(source.value).fontSize(12*this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).maxLines(1)
      Stack({alignContent:Alignment.Bottom}) {
        Column().width('100%').height(source.fill * 42).backgroundColor(source.level === 'error' ? $r('app.color.danger') :
          source.level === 'warn' ? $r('app.color.tag_orange') : $r('app.color.tag_teal'))
      }.width(22).height(46).backgroundColor($r('app.color.chip')).border({width:1,color:$r('app.color.line'),radius:6}).clip(true)
      Text(source.name).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).fontSize(11*this.uiScale).fontColor($r('app.color.ink'))
      if (source.when) { Text(source.when).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).fontSize(10*this.uiScale).fontColor($r('app.color.muted')) }
    }.layoutWeight(1).opacity(source.stale || this.data.stale ? 0.7 : 1).accessibilityGroup(true)
  }
  @Builder history() {
    Row({space:1}) {
      ForEach(this.data.bars || [], (day: DrawerDay) => {
        Column() {
          ForEach(day.segments, (value: number, index: number) => {
            if (value > 0) { Column().width('100%').layoutWeight(value).backgroundColor(this.color(index)) }
          }, (_value: number, index: number) => String(index))
        }.layoutWeight(1).height(day.fraction * 28).rotate({angle:180})
      }, (_day: DrawerDay, index: number) => String(index))
    }.alignItems(VerticalAlign.Bottom).height(28).layoutWeight(1).accessibilityLevel('no-hide-descendants')
  }
  build() {
    Button({type:ButtonType.Normal}) {
      Column({space:9}) {
        Row() {
          Text($r('app.string.manage_usage')).fontColor($r('app.color.ink')).fontSize(15*this.uiScale).fontWeight(600).layoutWeight(1)
          SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(16).fontColor([$r('app.color.muted')])
        }.width('100%')
        if (this.data.kind !== 'snapshot') {
          Text(this.label(this.data.kind === 'update' ? 'usageUpdateDesktop' : 'usageWaiting'))
            .fontSize(13*this.uiScale).fontColor($r('app.color.muted'))
        } else {
          if ((this.data.plans?.length || 0) > 0) {
            Row({space:4}) {
              Text(this.label('plans')).fontSize(12*this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
              if (this.data.stale) { Text(this.data.stale).fontSize(11*this.uiScale).fontColor($r('app.color.muted')).maxLines(1) }
              if (this.data.extra) { Text('+'+this.data.extra).fontSize(12*this.uiScale).fontColor($r('app.color.muted')) }
            }.width('100%')
            Row({space:4}) { ForEach(this.data.plans || [], (s: DrawerPlan) => { this.plan(s) }, (s: DrawerPlan) => s.id) }
              .width('100%').id('drawer-usage-plans')
          }
          if (this.data.tokens) {
            Row({space:6}) {
              Text((this.data.day || this.label('today'))+' · '+this.label('tokenUnit')).fontSize(12*this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
              Text(this.data.local ? managementText(this.locale,'localScope',{name:this.data.name || ''}) : this.label('allScope'))
                .constraintSize({maxWidth:'48%'}).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis}).fontSize(11*this.uiScale).fontColor($r('app.color.muted'))
            }.width('100%')
            Row({space:10}) {
              Text(this.data.tokens).fontSize(22*this.uiScale).fontWeight(600).fontColor($r('app.color.ink'))
              this.history()
            }.id('drawer-usage-tokens').width('100%')
          }
        }
      }.width('100%').alignItems(HorizontalAlign.Start).padding(12)
    }.width('100%').padding(0).backgroundColor($r('app.color.canvas')).border({width:'1px', color:$r('app.color.line'),radius:12})
      .id('drawer-usage').onClick(this.open)
  }
}

@Component
export struct HomeDrawerMenu {
  @StorageProp('colorBlindFriendly') private colorBlind: boolean = false;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop @Watch('refresh') active: boolean = false;
  @Prop @Watch('refresh') binding: string = '';
  @Prop @Watch('refreshBadges') badgeRevision: number = 0;
  @Prop locale: string = 'zh-CN';
  @Prop name: string = '';
  @Prop email: string = '';
  @Prop image: string = '';
  @Prop organization: string = '';
  @Prop orgLogo: string = '';
  @Prop connection: string = 'connecting';
  @Prop networkUnavailable: boolean = false;
  @Prop connectionIssue: string = '';
  @Prop backgrounded: boolean = false;
  @Prop logoutBusy: boolean = false;
  reads?: DrawerReads;
  choose: (key: string, host?: string) => void = () => {};
  @State private viewport: number = 0;
  @State private usage: DrawerUsage = { kind:'waiting' };
  @State private unread: boolean = false;
  @State private failedLogo: string = '';
  private generation: number = 0;
  private badgeGeneration: number = 0;
  private lastBinding: string = '';

  aboutToAppear(): void { this.refresh(); }
  aboutToDisappear(): void { ++this.generation; ++this.badgeGeneration; }
  private refresh(): void {
    const generation = ++this.generation;
    if (this.lastBinding !== this.binding) {
      this.lastBinding = this.binding;
      this.usage = {kind:'waiting'}; this.unread = false;
    }
    this.refreshBadges();
    if (!this.active || !this.reads) return;
    const current = (): boolean => this.active && generation === this.generation;
    this.reads.usage(current).then((value: DrawerUsage) => { if (current()) this.usage = value; }).catch(() => {});
  }
  private refreshBadges(): void {
    const generation = ++this.badgeGeneration;
    if (!this.active || !this.reads) return;
    const current = (): boolean => this.active && generation === this.badgeGeneration;
    this.reads.unread(current).then((value: boolean) => { if (current()) this.unread = value; }).catch(() => {});
  }
  @Builder header() {
    Row({space:12}) {
      HomeConnectionAvatar({name:this.name,image:this.image,connection:this.connection,networkUnavailable:this.networkUnavailable,connectionIssue:this.connectionIssue,backgrounded:this.backgrounded,active:this.active,diameter:44})
      Column({space:3}) {
        Text(this.name).fontSize(20*this.uiScale).fontWeight(600).fontColor($r('app.color.ink'))
          .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
        if (this.email && this.email !== this.name) {
          Text(this.email).fontSize(13*this.uiScale).fontColor($r('app.color.muted')).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
        }
        if (this.organization) {
          Row({space:4}) {
            if (this.orgLogo && this.orgLogo !== this.failedLogo) {
              Image(this.orgLogo).width(14).height(14).objectFit(ImageFit.Contain).onError(()=>{this.failedLogo=this.orgLogo;})
            } else { SymbolGlyph($r('sys.symbol.building')).fontSize(14).fontColor([$r('app.color.muted')]) }
            Text(this.organization).fontSize(12*this.uiScale).fontColor($r('app.color.muted')).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
          }.id('drawer-org')
        }
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
    }.width('100%').constraintSize({minHeight:64}).padding({left:16,right:16,top:8,bottom:8}).accessibilityGroup(true)
      .id('drawer-connection-'+this.connection).accessibilityDescription(managementText(this.locale,'connection.'+this.connection))
  }
  @Builder line() { Divider().width('90%').strokeWidth('1px').color($r('app.color.line')).margin({top:4,bottom:4}) }
  @Builder entry(icon: Resource, title: Resource, id: string) {
    Button({type:ButtonType.Normal}) {
      Row({space:12}) {
        if (id === 'drawer-logout' && this.logoutBusy) {
          LoadingProgress().width(16).height(16).color($r('app.color.danger'))
        } else {
          SymbolGlyph(icon).fontSize(16).fontColor([id==='drawer-logout'?$r('app.color.danger'):$r('app.color.muted')]).accessibilityLevel('no')
          Text(title).fontSize(16*this.uiScale).fontWeight(FontWeight.Medium).fontColor(id==='drawer-logout'?$r('app.color.danger'):$r('app.color.ink'))
            .layoutWeight(1).maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
          if (id === 'drawer-plugins' && this.unread) {
            Circle().width(6).height(6).fill((this.colorBlind ? $r('app.color.accessible_done') : $r('app.color.status_done'))).id('drawer-plugin-unread')
              .accessibilityText(managementText(this.locale,'unread'))
          }
        }
      }.width('100%').padding({left:20,right:20,top:8,bottom:8})
    }.id(id).width('100%').constraintSize({minHeight:48}).padding(0).backgroundColor(Color.Transparent)
      .enabled(id!=='drawer-logout' || !this.logoutBusy).accessibilityText(title)
      .accessibilityDescription(id==='drawer-plugins' && this.unread ? managementText(this.locale,'unread') : '')
      .onClick(()=>this.choose(id))
  }
  build() {
    Scroll() {
      Column() {
        Column() {
          this.header()
          this.line()
          this.entry($r('sys.symbol.magnifyingglass'),$r('app.string.search'),'drawer-search')
          this.entry($r('sys.symbol.timer'),$r('app.string.manage_schedules'),'drawer-schedules')
          this.entry($r('sys.symbol.puzzle'),$r('app.string.manage_plugins'),'drawer-plugins')
          this.entry($r('sys.symbol.desktop'),$r('app.string.manage_devices'),'drawer-devices')
          this.entry($r('sys.symbol.gearshape'),$r('app.string.settings'),'settings')
          this.entry($r('sys.symbol.person_2'),$r('app.string.manage_accounts'),'drawer-accounts')
          this.line()
          this.entry($r('sys.symbol.arrow_right'),$r('app.string.sign_out'),'drawer-logout')
        }.width('100%')
        Column() { DrawerUsageCard({data:this.usage,locale:this.locale,open:()=>this.choose('drawer-usage',this.usage.host)}) }
          .width('100%').padding(16)
      }.width('100%').constraintSize({minHeight:this.viewport}).justifyContent(FlexAlign.SpaceBetween)
    }.id('drawer-scroll').width('100%').height('100%').scrollBar(BarState.Off).align(Alignment.Top)
      .onAreaChange((_old: Area, area: Area) => { this.viewport = Number(area.height); })
  }
}
