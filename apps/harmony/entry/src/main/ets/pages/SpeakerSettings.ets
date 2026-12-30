import { managementText } from '../services/homeManagement';
import { SpeakerFilter, SpeakerPage, SpeakerView } from '../services/speakerFilter';
import { ChoiceRow, PillAction } from './Controls';

@Component
export struct SpeakerSettings {
  speaker?:SpeakerFilter;
  @Prop locale:string='zh-CN';
  @State private view:SpeakerView={ready:false,enrolled:false,enabled:false,canToggle:false,level:'standard',clips:0};
  @State private action:string='';
  @State private enrolling:boolean=false;
  @State private recording:boolean=false;
  @State private failure:string='';
  @State private unavailable:boolean=false;
  private page?:SpeakerPage;

  aboutToAppear():void { this.start(); }
  aboutToDisappear():void { this.page?.close();this.page=undefined; }

  private start():void {
    this.page=this.speaker?.begin(()=>this.start());
    this.enrolling=false;
    this.unavailable=false;
    this.recording=false;
    this.action='';
    this.run('load');
  }

  private text(key:string):string {
    return managementText(this.locale,'speakerFilter.'+key,
      {size:'29 MB',clips:3,seconds:30,current:this.view.clips+1,index:this.view.clips+1,total:3});
  }
  private async run(action:string,value:string=''):Promise<void> {
    const page=this.page;
    if (!page || this.action) return;
    this.action=action;
    this.failure='';
    try {
      const view=await page.run(action,value,()=>{ if(this.page===page) this.recording=true; });
      if (this.page!==page) return;
      this.view=view;
      if(view.failure) this.failure=this.text('enroll.errors.'+view.failure);
      else if(action==='enroll' || action==='reset') this.enrolling=false;
    } catch(error) {
      if (this.page!==page) return;
      const why=(error as Error).message;
      if (action==='load' || why==='cancelled') this.unavailable=true;
      if (action==='download') this.failure=this.text('model.failed.'+(['disk','checksum','unavailable'].includes(why)?why:'network'));
      else if(action==='record') this.failure=this.text('enroll.errors.'+(why==='too_short'?'too_short':'microphone'));
      else this.failure=this.text('actionFailed');
    } finally {
      if (this.page===page) { this.recording=false;this.action=''; }
    }
  }

  private confirmDelete():void {
    const page=this.page;
    this.getUIContext().showAlertDialog({
      title:this.text('profile.deleteConfirm.title'),message:this.text('profile.deleteConfirm.description'),
      primaryButton:{value:$r('app.string.cancel'),action:()=>{}},
      secondaryButton:{value:this.text('profile.deleteConfirm.confirm'),action:()=>{if(this.page===page)this.run('delete');}}
    });
  }

  @Builder
  hint(text:string) {
    Text(text).fontSize(14).lineHeight(21).fontColor($r('app.color.muted')).width('100%')
  }

  build() {
    Scroll() {
      Column({space:16}) {
        if(this.failure) {
          Text(this.failure).fontColor($r('app.color.danger')).fontSize(14).width('100%')
        }
        if (this.unavailable) {
          PillAction({label:$r('app.string.retry'),onTap:()=>this.start()})
        } else if (this.action && !this.recording) {
          LoadingProgress().width(32).height(32)
          if(this.action==='download') {
            PillAction({label:this.text('model.cancel'),onTap:()=>{this.page?.close();this.start();}})
          } else if(this.action==='enroll') { this.hint(this.text('enroll.saving')) }
        } else if(this.enrolling) {
          if(this.view.clips<3) {
            this.hint(this.text('enroll.description'))
            this.hint(this.text('enroll.step'))
            Text(this.text('enroll.passages.p'+(this.view.clips+1))).fontSize(18).lineHeight(28)
              .fontColor($r('app.color.ink')).width('100%')
            if(this.recording) {
              PillAction({label:this.text('enroll.stop'),prominent:true,onTap:()=>this.page?.stop()}).id('speaker-stop')
            } else {
              PillAction({label:this.text('enroll.record'),prominent:true,onTap:()=>this.run('record')}).id('speaker-start')
            }
          } else {
            PillAction({label:this.text('enroll.submit'),prominent:true,onTap:()=>this.run('enroll')}).id('speaker-save')
          }
          PillAction({label:$r('app.string.cancel'),onTap:()=>{this.page?.close();this.start();}})
        } else {
          this.hint(this.text('hint'))
          if(!this.view.ready) {
            this.hint(this.text('model.needed'))
            PillAction({label:this.text('model.download'),prominent:true,onTap:()=>this.run('download')}).id('speaker-download')
          }
          if (this.view.enrolled) {
            Row() {
              Text(this.text('sectionTitle')).fontSize(16).fontColor($r('app.color.ink')).layoutWeight(1)
              Toggle({type:ToggleType.Switch,isOn:this.view.enabled}).enabled(this.view.canToggle)
                .selectedColor($r('app.color.action')).accessibilityText(this.text('label')).id('speaker-enabled')
                .onChange((on:boolean)=>this.run('toggle',on?'on':'off'))
            }.width('100%').constraintSize({minHeight:48})
            this.hint(this.text('strictness.hint'))
            Column() {
              ForEach(['relaxed','standard','strict'],(level:string)=>{
                ChoiceRow({label:this.text('strictness.options.'+level),group:'voice-level',selected:this.view.level===level,
                  control:'speaker-'+level,action:()=>this.run('level',level)})
              },(level:string)=>level)
            }.width('100%')
          }
          if(this.view.ready) {
            PillAction({label:this.text(this.view.enrolled?'profile.reenroll':'profile.enroll'),prominent:!this.view.enrolled,
              onTap:()=>{this.failure='';this.enrolling=true;}}).id('speaker-enroll')
          }
          if(this.view.enrolled) {
            PillAction({label:this.text('profile.delete'),onTap:()=>this.confirmDelete()}).id('speaker-delete')
          }
        }
      }.width('100%').padding({top:8,bottom:16})
    }.width('100%').layoutWeight(1).align(Alignment.Top)
  }
}
