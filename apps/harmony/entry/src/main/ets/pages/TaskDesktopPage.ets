import { webview } from '@kit.ArkWeb';
import pasteboard from '@ohos.pasteboard';
import { Workspace, Row as DisplayRow, DesktopViewer, DesktopInput, DesktopPoint } from '../services/workspace';
import { desktopPoint } from '../services/taskTools';
import { IconAction, PillAction } from './Controls';
import { titleTypography } from './titleTypography';

@Component
export struct TaskDesktopPage {
  workspace?: Workspace;
  @Prop deviceId: string = '';
  close: () => void = () => {};
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @State source: string = '';
  @State problem: Resource | undefined = undefined;
  @State canControl: boolean = false;
  @State controlling: boolean = false;
  @State changing: boolean = false;
  @State typing: boolean = false;
  @State inputText: string = '';
  private screenWidth: number = 0;
  private screenHeight: number = 0;
  private viewWidth: number = 0;
  private viewHeight: number = 0;
  private pointer?: DesktopPoint;
  private latestMove?: DesktopPoint;
  private moving: boolean = false;
  private viewer: DesktopViewer | undefined;
  private frameTimer: number = -1;
  private lastFrame: number = 0;
  private beatTimer: number = -1;

  @State private displays:DisplayRow[]=[];
  @State private display:string='';
  @State private clipboard:boolean=false;
  @State private rtc:boolean=false;
  @State private connected:boolean=false;
  private web:webview.WebviewController=new webview.WebviewController();
  private webReady:boolean=false;
  private rtcEpoch:number=0;
  private viewEpoch: number = 0;
  private async webValue(expression: string): Promise<string> {
    const value = await this.web.runJavaScript(expression);
    return value.startsWith('"') ? JSON.parse(value) as string : value;
  }
  private async stream(viewer:DesktopViewer):Promise<void> {
    if(!this.webReady || viewer!==this.viewer)return;
    const epoch=++this.rtcEpoch;
    const valid=():boolean=>epoch===this.rtcEpoch && this.viewer===viewer;
    try {
      const servers=await viewer.iceServers();
      if(!valid())return;
      await this.web.runJavaScript('void startStream('+servers+')');
      const start=Date.now();
      while(valid()){
        await new Promise<void>(resolve=>setTimeout(resolve,this.rtc?1500:250));
        if(!valid())return;
        const state=await this.webValue('streamState()');
        if(!valid())return;
        if(state==='failed'||(!this.rtc && Date.now()-start>16000))break;
        if(state==='playing')this.rtc=true;
        if(this.rtc)continue;
        const offer=await this.webValue('takeOffer()');
        if(offer && valid()){
          const sdp=await viewer.offer(offer);
          if(valid())await this.web.runJavaScript('void answerStream('+JSON.stringify(sdp)+')');
        }
      }
    } catch {}
    if (valid()) {
      this.rtc = false;
      this.lastFrame = Date.now();
      this.web.runJavaScript('closeStream()').catch(() => {});
    }
  }
  private async selectDisplay(id:string):Promise<void> {
    if(this.changing||id===this.display)return;
    const stopped = this.stop();
    const epoch = this.viewEpoch;
    await stopped;
    if (epoch === this.viewEpoch && !this.viewer) await this.start(id);
  }
  private async transfer(action:string):Promise<void> {
    const viewer=this.viewer;
    if(!viewer || !this.controlling)return;
    try {
      const board=pasteboard.getSystemPasteboard();
      if(action==='copy'){
        const value=await viewer.clipboard('copy');
        if(this.viewer===viewer && this.controlling)await board.setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN,value));
      }else{
        const data=await board.getData();const value=data.getPrimaryText();
        if(this.viewer===viewer && this.controlling && value)await viewer.clipboard('paste',value);
      }
    }catch(e){ if(this.viewer===viewer)this.getUIContext().getPromptAction().showToast({message:$r('app.string.task_desktop_error')}); }
  }
  private async stop(): Promise<void> {
    this.viewEpoch++;
    this.rtcEpoch++;
    if (this.webReady) {
      try { this.web.runJavaScript('closeStream()').catch(() => {}); } catch {}
    }
    this.rtc=false;this.connected=false;this.webReady=false;
    const viewer = this.viewer;
    this.viewer = undefined; this.source = ''; this.canControl = false; this.controlling = false;
    this.typing = false; this.inputText = ''; this.changing = false; this.pointer = undefined; this.latestMove = undefined;
    clearTimeout(this.frameTimer); clearTimeout(this.beatTimer);
    await viewer?.stop().catch(() => {});
  }

  private fail(error: Error): void {
    this.stop();
    const code = error.message;
    this.problem = code.includes('DISABLED') ? $r('app.string.task_desktop_disabled') :
      code.includes('PERMISSION') ? $r('app.string.task_desktop_denied') :
      code.includes('BUSY') ? $r('app.string.task_desktop_busy') : $r('app.string.task_desktop_error');
  }

  private async start(displayId?:string): Promise<void> {
    if (this.viewer) return;
    this.problem = undefined; this.lastFrame = Date.now();
    let viewer: DesktopViewer | undefined;
    try {
      const epoch = this.viewEpoch;
      viewer = this.deviceId ? this.workspace!.deviceDesktop(this.deviceId, () => this.viewEpoch === epoch) : this.workspace!.taskDesktop();
      this.viewer = viewer;
      const connection = await viewer.connect(displayId);
      if (this.viewer !== viewer) return;
      this.canControl = connection.canControl; this.controlling = connection.controlling;
      this.screenWidth = connection.width; this.screenHeight = connection.height;
      this.displays=connection.displays;this.display=connection.displayId;this.clipboard=connection.clipboard;this.connected=true;
      this.frame(viewer); this.heartbeat(viewer);
    } catch (error) { if (viewer === this.viewer) this.fail(error as Error); }
  }

  private async frame(viewer: DesktopViewer): Promise<void> {
    try {
      const frame = this.rtc?'':await viewer.frame();
      if (this.viewer !== viewer) return;
      if (frame) { this.source = frame; this.lastFrame = Date.now(); }
      else if (!this.rtc && Date.now() - this.lastFrame > 60000) { this.fail(new Error('DESKTOP_FRAME_TIMEOUT')); return; }
      this.frameTimer = setTimeout(() => { this.frame(viewer); }, 1000);
    } catch (error) { if (this.viewer === viewer) this.fail(error as Error); }
  }

  private heartbeat(viewer: DesktopViewer): void {
    this.beatTimer = setTimeout(async () => {
      try {
        const controlling = await viewer.heartbeat();
        if (this.viewer === viewer) {
          if (!this.changing) this.controlling = controlling;
          if (!this.controlling) { this.typing = false; this.inputText = ''; }
          this.heartbeat(viewer);
        }
      } catch (error) { if (this.viewer === viewer) this.fail(error as Error); }
    }, 3000);
  }

  private async toggleControl(): Promise<void> {
    const viewer = this.viewer;
    if (!viewer || this.changing) return;
    const target = !this.controlling;
    this.changing = true; this.controlling = false; this.typing = false; this.inputText = '';
    this.pointer = undefined; this.latestMove = undefined;
    try {
      const granted = await viewer.control(target);
      if (viewer !== this.viewer) return;
      this.controlling = granted;
      if (target && !granted) this.getUIContext().getPromptAction().showToast({ message: $r('app.string.task_desktop_denied') });
    } catch (error) { if (viewer === this.viewer) this.fail(error as Error); }
    finally { if (viewer === this.viewer) this.changing = false; }
  }

  private point(event: GestureEvent): DesktopPoint | undefined {
    const finger = event.fingerList[0];
    return finger && desktopPoint(finger.localX, finger.localY, this.viewWidth, this.viewHeight, this.screenWidth, this.screenHeight);
  }

  private async send(events: DesktopInput[]): Promise<boolean> {
    const viewer = this.viewer;
    if (!viewer || !this.controlling || this.changing || (!this.source && !this.rtc)) return false;
    try {
      await viewer.input(events);
      return this.viewer === viewer;
    } catch (error) {
      if (viewer === this.viewer && this.controlling) this.fail(error as Error);
      return false;
    }
  }

  private clickAt(event: GestureEvent, button: number, count: number): void {
    const point = this.point(event);
    if (!point) return;
    const events: DesktopInput[] = [];
    for (let i = 0; i < count; i++) {
      events.push({ kind: 'button', button, down: true, x: point.x, y: point.y }, { kind: 'button', button, down: false, x: point.x, y: point.y });
    }
    this.send(events);
  }

  private async move(point: DesktopPoint): Promise<void> {
    this.latestMove = point;
    if (this.moving) return;
    this.moving = true;
    try {
      while (this.latestMove && this.pointer && this.controlling) {
        const next = this.latestMove;
        this.latestMove = undefined;
        if (!await this.send([{ kind: 'move', x: next.x, y: next.y }])) break;
      }
    } finally { this.moving = false; }
  }

  private endDrag(): void {
    const point = this.pointer;
    this.latestMove = undefined; this.pointer = undefined;
    if (point) this.send([{ kind: 'button', button: 0, down: false, x: point.x, y: point.y }]);
  }

  private pressKey(code: string): void {
    this.send([{ kind: 'key', down: true, code }, { kind: 'key', down: false, code }]);
  }

  private async switchInputSource(): Promise<void> {
    const viewer = this.viewer;
    if (!viewer || !this.controlling || this.changing || (!this.source && !this.rtc)) return;
    try {
      await viewer.switchInputSource();
    } catch (error) {
      if (viewer === this.viewer && this.controlling) this.fail(error as Error);
    }
  }

  private async submitText(): Promise<void> {
    const value = this.inputText;
    if (!value) {
      this.pressKey('Enter');
      return;
    }
    this.inputText = '';
    await this.send([{ kind: 'text', text: value }]);
  }

  @Builder
  controls() {
    Row({ space: 6 }) {
      if (this.canControl) {
        Button(this.controlling ? $r('app.string.task_control_release') : $r('app.string.task_control_request')).id('task-desktop-control')
          .height(44).fontSize(14 * this.uiScale).enabled(!this.changing).backgroundColor($r('app.color.chip')).fontColor($r('app.color.ink'))
          .onClick(() => this.toggleControl())
      } else { Text($r('app.string.task_view_only')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')) }
      if (this.controlling) {
        IconAction({ icon: $r('sys.symbol.keyboard'), label: $r('app.string.task_desktop_keyboard'), controlId: 'task-desktop-keyboard',
          onTap: () => { this.typing = !this.typing; } })
        Button('文/A').id('task-desktop-switch-ime').height(44).accessibilityText($r('app.string.task_desktop_switch_ime')).backgroundColor(Color.Transparent)
          .fontColor($r('app.color.ink')).onClick(() => { this.switchInputSource(); })
        Button('Esc').id('task-desktop-escape').height(44).backgroundColor(Color.Transparent).fontColor($r('app.color.ink')).onClick(() => this.pressKey('Escape'))
        Button('⌫').id('task-desktop-backspace').height(44).accessibilityText($r('app.string.task_desktop_backspace')).backgroundColor(Color.Transparent)
          .fontColor($r('app.color.ink')).onClick(() => this.pressKey('Backspace'))
        Button('↵').id('task-desktop-enter').height(44).accessibilityText($r('app.string.task_desktop_enter')).backgroundColor(Color.Transparent)
          .fontColor($r('app.color.ink')).onClick(() => this.pressKey('Enter'))
      }
    }.width('100%').justifyContent(FlexAlign.Center)
    if(this.displays.length>1 || this.clipboard && this.controlling) {
      Row({space:6}) {
        if(this.displays.length>1){Select(this.displays.map((d:DisplayRow):SelectOption=>({value:d.title})))
          .id('desktop-displays').selected(this.displays.findIndex((d:DisplayRow)=>d.id===this.display))
          .onSelect((i:number)=>this.selectDisplay(this.displays[i].id))}
        if(this.clipboard && this.controlling){
          Button($r('app.string.desktop_copy_phone')).onClick(()=>this.transfer('copy'))
          PasteButton().onClick((_event:ClickEvent,result:PasteButtonOnClickResult)=>{
            if(result===PasteButtonOnClickResult.SUCCESS)this.transfer('paste');
          })
        }
      }
    }
    if (this.controlling && this.typing) {
      Row({ space: 4 }) {
        TextInput({ text: this.inputText, placeholder: $r('app.string.task_desktop_text') }).id('task-desktop-text').layoutWeight(1).maxLength(4096)
          .onChange((value: string) => { this.inputText = value; })
          .onSubmit(() => { this.submitText(); })
        Button($r('app.string.task_type_text')).id('task-desktop-type').enabled(!!this.inputText)
          .onClick(() => { this.submitText(); })
      }.width('100%').padding({ left: 12, right: 12 })
    }
  }

  aboutToDisappear(): void { this.stop(); }
  build() {
    NavDestination() {
      Column({ space: 12 }) {
        if (this.problem) {
          Text(this.problem).fontColor($r('app.color.muted'))
          PillAction({ label: $r('app.string.task_try_again'), onTap: () => { this.start(); } })
        } else if (this.connected) {
          Stack() {
            Web({src:$rawfile('desktop-stream.html'),controller:this.web}).javaScriptAccess(true).domStorageAccess(false).fileAccess(false).mediaPlayGestureAccess(false)
              .onLoadIntercept(e=>{const url=e?.data.getRequestUrl()||'';return !(url.startsWith('resource:') && url.endsWith('/desktop-stream.html'));})
              .onPageEnd(()=>{this.webReady=true;if(this.viewer)this.stream(this.viewer);}).hitTestBehavior(HitTestMode.None)
              .opacity(this.rtc?1:0).width('100%').height('100%')
            if(!this.rtc && this.source) {Image(this.source).id('task-desktop-frame').width('100%').height('100%').objectFit(ImageFit.Contain)}
            if(!this.rtc && !this.source){LoadingProgress().width(28).height(28)}
          }.width('100%').layoutWeight(1)
            .onAreaChange((_old: Area, area: Area) => { this.viewWidth = Number(area.width); this.viewHeight = Number(area.height); })
            .gesture(GestureGroup(GestureMode.Exclusive,
              PanGesture({ fingers: 2 }).onActionEnd((e: GestureEvent) => {
                this.send([{ kind: 'scroll', dx: Math.max(-2000, Math.min(2000, -e.offsetX)), dy: Math.max(-2000, Math.min(2000, -e.offsetY)) }]);
              }),
              LongPressGesture({ repeat: false }).onAction((e: GestureEvent) => this.clickAt(e, 2, 1)),
              PanGesture({ fingers: 1 }).onActionStart((e: GestureEvent) => {
                const point = this.point(e);
                if (!point || !this.controlling) return;
                this.pointer = point;
                this.send([{ kind: 'button', button: 0, down: true, x: point.x, y: point.y }]);
              }).onActionUpdate((e: GestureEvent) => {
                const point = this.point(e);
                if (this.pointer && point) { this.pointer = point; this.move(point); }
              }).onActionEnd(() => this.endDrag()).onActionCancel(() => this.endDrag()),
              TapGesture({ count: 2 }).onAction((e: GestureEvent) => this.clickAt(e, 0, 2)),
              TapGesture().onAction((e: GestureEvent) => this.clickAt(e, 0, 1))))
          this.controls()
        } else {
          LoadingProgress().width(28).height(28)
          Text($r('app.string.task_desktop_wait')).fontColor($r('app.color.muted'))
        }
      }.width('100%').height('100%').justifyContent(FlexAlign.Center).backgroundColor($r('app.color.canvas'))
    }.title($r('app.string.task_desktop'), titleTypography(this.uiScale, $r('app.color.canvas')))
      .onShown(() => { this.start(); }).onHidden(() => { this.stop(); }).onBackPressed(() => { this.close(); return true; })
  }
}
