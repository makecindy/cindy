import { Row as Account } from '../services/workspace';

@Component
export struct AccountAvatar {
  @StorageProp('uiTypeScale') private uiScale:number=1;
  @Prop name:string='';
  @Prop image:string='';
  @Prop diameter:number=40;
  @Prop monochrome:boolean=false;
  @State private failed:string='';
  build(){
    Stack(){
      Text(Array.from(this.name.trim())[0]?.toLocaleUpperCase()||'C')
        .fontSize(this.diameter*0.45*this.uiScale)
        .fontColor(this.monochrome ? $r('app.color.muted') : $r('app.color.ink'))
      if(this.image && this.image!==this.failed) {
        ForEach([this.image],(url:string)=>{
          Image(url).width(this.diameter).height(this.diameter).objectFit(ImageFit.Cover)
            .grayscale(this.monochrome ? 1 : 0).opacity(this.monochrome ? 0.65 : 1)
            .onError(()=>{if(this.image===url)this.failed=url;})
        },(url:string)=>url)
      }
    }.width(this.diameter).height(this.diameter).borderRadius(this.diameter/2).clip(true).backgroundColor($r('app.color.chip')).accessibilityLevel('no-hide-descendants')
  }
}

@Component
export struct AccountSwitcher {
  @StorageProp('uiTypeScale') private uiScale:number=1;
  @Prop name:string='';
  @Prop email:string='';
  @Prop avatar:string='';
  @Prop saved:Account[]=[];
  @Prop busy:boolean=false;
  select:(target?:string)=>void=()=>{};

  @Builder accountContents(name:string, current:boolean) {
    Row({space:12}) {
      AccountAvatar({name, image:current ? this.avatar : ''})
      Column({space:3}) {
        Text(name).fontSize(16*this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
          .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
        if(current && this.email && this.email!==name) {
          Text(this.email).fontSize(13*this.uiScale).fontColor($r('app.color.faint'))
            .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
        }
      }.alignItems(HorizontalAlign.Start).layoutWeight(1)
      if(current){SymbolGlyph($r('sys.symbol.checkmark')).fontSize(18).fontColor([$r('app.color.ink')]).accessibilityLevel('no')}
    }.width('100%').padding({left:12,right:12,top:8,bottom:8})
  }
  @Builder accountRow(id:string,name:string,current:boolean) {
    if(current) {
      Row(){this.accountContents(name,true)}.id('management-account-current')
        .width('100%').constraintSize({minHeight:64}).accessibilityGroup(true).accessibilitySelected(true)
    } else {
      Button({type:ButtonType.Normal}){this.accountContents(name,false)}
        .id('management-row-'+id).width('100%').constraintSize({minHeight:64}).padding(0)
        .backgroundColor(Color.Transparent).enabled(!this.busy).onClick(()=>this.select(id))
    }
  }
  build(){
    Column({space:8}){
      List(){
        ListItem(){this.accountRow('',this.name,true)}
        ForEach(this.saved,(a:Account)=>{ListItem(){this.accountRow(a.id,a.title,false)}},(a:Account)=>JSON.stringify([a.id,a.title]))
      }.id('management-list').scrollBar(BarState.Auto).layoutWeight(1).width('100%')
      Button($r('app.string.manage_account_add'),{type:ButtonType.Capsule})
        .id('management-account-add').width('100%').constraintSize({minHeight:44}).fontSize(15*this.uiScale)
        .fontColor($r('app.color.ink')).backgroundColor($r('app.color.chip')).enabled(!this.busy).onClick(()=>this.select())
    }.width('100%').height('100%').padding({left:12,right:12,bottom:8})
  }
}
