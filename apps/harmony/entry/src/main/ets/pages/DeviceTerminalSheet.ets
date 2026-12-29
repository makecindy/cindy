import { DeviceControls, DeviceTerminal } from '../services/deviceControls';
import { managementText } from '../services/homeManagement';
import { PillAction } from './Controls';

@Component
export struct DeviceTerminalSheet {
  controls?: DeviceControls;
  @Prop locale: string = 'zh-CN';
  @Prop computer: string = '';
  @State private phase: string = 'statusConnecting';
  @State private output: string = '';
  @State private input: string = '';
  @State private sending: boolean = false;
  private terminal?: DeviceTerminal;
  private scroll: Scroller = new Scroller();
  private label(key:string):string { return managementText(this.locale,'terminal.'+key); }

  aboutToAppear():void { this.start(); }
  aboutToDisappear():void {
    this.terminal?.dispose();
    this.terminal=undefined;
    this.output=''; this.input='';
  }
  private async start():Promise<void> {
    this.phase='statusConnecting';
    try {
      this.terminal?.dispose();
      const session = this.controls!.terminal((state:string, text:string)=>{
        this.phase=state; this.output=text;
      });
      this.terminal=session;
      await session.start();
    } catch { this.phase='statusUnavailable'; }
  }
  private async send(value:string, clear:boolean):Promise<void> {
    const terminal=this.terminal;
    if (!terminal || this.sending || this.phase!=='statusRunning') return;
    const original=this.input;
    this.sending=true;
    try {
      await terminal.write(value);
      if (terminal===this.terminal && clear && this.input===original) this.input='';
    } catch {
      if (terminal===this.terminal) { this.phase='statusDisconnected'; terminal.dispose(); }
    } finally { this.sending=false; }
  }
  private submit():void {
    if (/[\r\n]/.test(this.input)) {
      const text=this.input;
      this.getUIContext().showAlertDialog({title:this.computer,message:this.label('confirmMultiline'),
        primaryButton:{value:$r('app.string.cancel'),action:()=>{}},
        secondaryButton:{value:this.label('send'),action:()=>{ if (this.input===text) this.send(text+'\r',true); }}});
      return;
    }
    this.send(this.input+'\r',true);
  }
  build() {
    Column({space:12}) {
      Text(this.computer+' · '+this.label(this.phase)).fontSize(16).fontColor($r('app.color.ink')).maxLines(1)
      Scroll(this.scroll) {
        Text(this.output).width('100%').fontFamily('monospace').fontSize(13).fontColor($r('app.color.ink'))
          .copyOption(CopyOptions.InApp).onAreaChange(()=>this.scroll.scrollEdge(Edge.Bottom))
      }.align(Alignment.TopStart).layoutWeight(1).width('100%').padding(12).backgroundColor($r('app.color.canvas'))
      if (this.phase==='statusRunning') {
        Row({space:8}) {
          ForEach(['Ctrl+C','Tab','Esc','↑','↓'],(label:string,index:number)=>{
            Button(label).height(44).fontSize(14).backgroundColor($r('app.color.chip')).fontColor($r('app.color.ink'))
              .enabled(!this.sending).onClick(()=>this.send(['\u0003','\t','\u001b','\u001b[A','\u001b[B'][index],false))
          })
        }
        Row({space:8}) {
          TextInput({text:this.input,placeholder:this.label('inputPlaceholder')}).id('terminal-input').layoutWeight(1)
            .maxLength(4095).onChange((value:string)=>{this.input=value;}).onSubmit(()=>this.submit())
          PillAction({label:this.label('send'),prominent:true,available:!this.sending,onTap:()=>this.submit()})
        }.width('100%')
      } else if (this.phase!=='statusConnecting') {
        PillAction({label:this.label('reconnect'),onTap:()=>this.start()})
      }
    }.padding(16).height('100%').width('100%')
  }
}
