import { ManageRow, managementText, offlinePreviewCount } from '../services/homeManagement';

@Component
export struct ManagementListRow {
  @StorageProp('colorBlindFriendly') private colorBlind: boolean = false;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop title: ResourceStr = '';
  @Prop titleLines: number = 2;
  @Prop destructive: boolean = false;
  @Prop subtitle: string = '';
  @Prop icon?: Resource = undefined;
  @Prop chevron: boolean = false;
  @Prop active: boolean = true;
  @Prop ready: boolean | undefined = undefined;
  @Prop control: string = '';
  @Prop menu: MenuElement[] = [];
  open?: () => void;

  @Builder body() {
    Row({ space: 12 }) {
      if (this.icon) {
        SymbolGlyph(this.icon).fontSize(20).fontColor([this.destructive ? $r('app.color.danger') : $r('app.color.muted')]).accessibilityLevel('no')
      }
      Column({ space: 4 }) {
        Text(this.title).fontSize(16 * this.uiScale).lineHeight(22 * this.uiScale).fontWeight(FontWeight.Medium)
          .fontColor(this.destructive ? $r('app.color.danger') : $r('app.color.ink')).maxLines(this.titleLines).textOverflow({ overflow: TextOverflow.Ellipsis })
        if (this.subtitle) {
          Row({ space: 8 }) {
            if (this.ready !== undefined) {
              Circle().width(8).height(8).fill(this.ready ? (this.colorBlind ? $r('app.color.accessible_done') : $r('app.color.status_awaiting')) : $r('app.color.border_strong')).accessibilityLevel('no')
            }
            Text(this.subtitle).fontSize(13 * this.uiScale).lineHeight(18 * this.uiScale).fontColor($r('app.color.faint'))
              .maxLines(this.titleLines).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
          }.width('100%')
        }
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
      if (this.chevron) {
        SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(14).fontColor([$r('app.color.faint')]).accessibilityLevel('no')
      }
    }.width('100%').padding({ left: 16, right: 16, top: 12, bottom: 12 })
  }

  build() {
    Row() {
      if (this.open) {
        Button({ type: ButtonType.Normal }) { this.body() }
          .id(this.control).layoutWeight(1).constraintSize({ minHeight: this.subtitle ? Math.max(60, 40*this.uiScale+28) : Math.max(52, 22*this.uiScale+24) }).padding(0)
          .backgroundColor(Color.Transparent).borderRadius(0).enabled(this.active).onClick(() => this.open?.())
      } else {
        Row() { this.body() }.id(this.control).layoutWeight(1).constraintSize({ minHeight: this.subtitle ? Math.max(60, 40*this.uiScale+28) : Math.max(52, 22*this.uiScale+24) })
      }
      if (this.menu.length) {
        Button({type: ButtonType.Circle}) {
          SymbolGlyph($r('sys.symbol.more')).fontSize(20).fontColor([$r('app.color.muted')])
        }.id(this.control+'-actions').width(44).height(44).margin({right:4}).padding(0).backgroundColor(Color.Transparent)
          .accessibilityText($r('app.string.more_actions')).enabled(this.active).bindMenu(this.menu)
      }
    }.width('100%').backgroundColor($r('app.color.panel'))
  }
}

interface DeviceEntry {
  row: ManageRow;
  first: boolean;
  last: boolean;
}
@Component
export struct DeviceManagementList {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop rows: ManageRow[] = [];
  @Prop locale: string = 'zh-CN';
  @Prop busy: boolean = false;
  @Prop failed: boolean = false;
  @Link offlineExpanded: boolean;
  @Link otherExpanded: boolean;
  @State private refreshing: boolean = false;
  scroller: ListScroller = new ListScroller();
  refresh: () => Promise<void> = async () => {};
  open: (row: ManageRow) => void = () => {};
  act: (row: ManageRow, key: string) => void = () => {};

  private group(section: string): ManageRow[] { return this.rows.filter((row: ManageRow) => row.device?.section === section); }
  private copy(key: string): string { return managementText(this.locale,key); }

  private hasToggle(section:string):boolean {
    return section==='other' || (section==='offline' && this.group(section).length>offlinePreviewCount);
  }
  private visibleDevices(section:string):DeviceEntry[] {
    const rows=this.group(section);
    const visible=section==='offline' && !this.offlineExpanded ? rows.slice(0,offlinePreviewCount) :
      section==='other' && !this.otherExpanded ? [] : rows;
    const lastIsDevice=!this.hasToggle(section);
    return visible.map((row:ManageRow,i:number):DeviceEntry=>({row,first:i===0,last:lastIsDevice && i===visible.length-1}));
  }
  @Builder heading(value: string) {
    Row() {
      Text(value).fontSize(13*this.uiScale).lineHeight(18*this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.faint'))
    }.width('100%').constraintSize({minHeight:Math.max(24,18*this.uiScale)}).padding({left:12,right:12}).margin({bottom:8})
  }
  @Builder swipe(row: ManageRow, rename: boolean) {
    Button({type:ButtonType.Normal}) {
      SymbolGlyph(rename ? $r('sys.symbol.square_and_pencil') : $r('sys.symbol.trash')).fontSize(22)
        .fontColor([rename ? $r('app.color.ink') : $r('app.color.danger')])
    }.id((rename?'management-rename-':'management-remove-')+row.id).width(72).height('100%').backgroundColor($r('app.color.chip'))
      .borderRadius(0).enabled(!this.busy).accessibilityText(rename ? $r('app.string.manage_rename') : $r('app.string.manage_remove'))
      .onClick(() => { this.scroller.closeAllSwipeActions(); this.act(row,rename?'rename':'remove'); })
  }
  @Builder deviceItem(row: ManageRow, first: boolean, last: boolean) {
    ListItem() {
      ManagementListRow({ title:row.title, titleLines:1, subtitle:row.device?.subtitle, ready:row.device?.ready, active:!this.busy,
        icon:row.device?.section==='other' ? $r('sys.symbol.tv_and_rectangle_portrait') : $r('sys.symbol.desktop'),
        control:'management-row-'+row.id, open:()=>this.open(row) })
    }.borderRadius({topLeft:first?12:0,topRight:first?12:0,bottomLeft:last?12:0,bottomRight:last?12:0}).clip(true)
      .swipeAction({start:()=>{this.swipe(row,true);},end:row.actions.includes('remove')?()=>{this.swipe(row,false);}:undefined})
  }
  @Builder groupRows(section:string) {
    ListItem() {
      this.heading(this.copy(section==='online'?'availableSection':section==='offline'?'offlineSection':'other'))
    }.margin({left:16,right:16,top:section==='online'||(section==='offline'&&!this.group('online').length)?0:24})
    ListItemGroup() {
      ForEach(this.visibleDevices(section),(item:DeviceEntry)=>{
        this.deviceItem(item.row,item.first,item.last)
      },(item:DeviceEntry)=>JSON.stringify(item))
      if(this.hasToggle(section)) {
        ListItem() {
          ManagementListRow({title: (section==='other'?this.otherExpanded:this.offlineExpanded) ? this.copy('showFewerOffline') :
            managementText(this.locale,'showAllOffline',{count:this.group(section).length}), control:'management-toggle-'+section,
            open:()=>{ if(section==='other') this.otherExpanded=!this.otherExpanded; else this.offlineExpanded=!this.offlineExpanded; } })
        }.borderRadius({topLeft:section==='other'&&!this.otherExpanded?12:0,topRight:section==='other'&&!this.otherExpanded?12:0,bottomLeft:12,bottomRight:12}).clip(true)
      }
    }.margin({left:16,right:16}).backgroundColor($r('app.color.panel')).borderRadius(12).clip(true)
      .border({width:'1px',color:$r('app.color.line'),radius:12})
      .divider({strokeWidth:'1px',color:$r('app.color.line'),startMargin:16})
  }

  build() {
    Refresh({refreshing:$$this.refreshing}) {
      List({scroller:this.scroller}) {
        if(this.group('online').length) { this.groupRows('online') }
        if(this.group('offline').length) { this.groupRows('offline') }
        if(!this.group('online').length && !this.group('offline').length && !this.failed && !this.busy) {
          ListItem() {
            Column({space:6}) {
              Text(this.copy('emptyTitle')).fontSize(17*this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
              Text(this.copy('emptyCopy')).fontSize(14*this.uiScale).fontColor($r('app.color.muted'))
            }.width('100%').padding(16).alignItems(HorizontalAlign.Start)
          }
        }
        if(this.group('other').length) { this.groupRows('other') }
      }.id('management-list').width('100%').height('100%').contentStartOffset(16).contentEndOffset(32).scrollBar(BarState.Auto)
        .onScrollStart(()=>this.scroller.closeAllSwipeActions())
    }.width('100%').height('100%').onRefreshing(async()=>{try{await this.refresh();}finally{this.refreshing=false;}})
  }
}
