import { accessibility } from '@kit.AccessibilityKit';
import { deviceInfo } from '@kit.BasicServicesKit';
import { AccountAvatar } from './AccountSwitcher';
import { DrawerDay, DrawerPlan, DrawerReads, DrawerUsage, managementText } from '../services/homeManagement';

@Component
export struct HomeConnectionAvatar {
  @Prop name: string = '';
  @Prop image: string = '';
  @Prop diameter: number = 32;
  @Prop connection: string = 'connecting';
  @Prop active: boolean = false;

  build() {
    Stack() {
      if (this.connection === 'waiting' || this.connection === 'connecting') {
        if (this.active && !(deviceInfo.sdkApiVersion >= 23 && accessibility.isAnimationReduceEnabledSync())) {
          LoadingProgress().width(this.diameter).height(this.diameter).color($r('app.color.warning'))
        }
      }
      AccountAvatar({ name: this.name, image: this.image, diameter: this.diameter - 7 })
    }.width(this.diameter).height(this.diameter).borderRadius(this.diameter / 2)
      .border({ width: this.connection === 'offline' ? 1 : 1.5,
        style: this.connection === 'offline' ? BorderStyle.Dashed : BorderStyle.Solid,
        color: this.connection === 'connected' ? $r('app.color.status_done') :
          this.connection === 'offline' ? $r('app.color.faint') : $r('app.color.tag_orange') })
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
      HomeConnectionAvatar({name:this.name,image:this.image,connection:this.connection,active:this.active,diameter:44})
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
            Circle().width(6).height(6).fill($r('app.color.status_done')).id('drawer-plugin-unread')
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
