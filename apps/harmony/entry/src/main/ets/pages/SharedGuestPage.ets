import { IconAction, PillAction } from './Controls';
import { ManagementListRow } from './ManagementRows';
import { TaskQuestionHistory } from './TaskQuestionHistory';
import { titleTypography } from './titleTypography';
import { managementText } from '../services/homeManagement';
import { questionHistoryLinks } from '../services/taskQuestions';
import { FollowUpAnswer, Workspace, Row as GuestRow } from '../services/workspace';

@Component
export struct SharedGuestPage {
  @StorageProp('uiTypeScale') private uiScale:number=1;
  @Prop locale:string='zh-CN';
  workspace?: Workspace;
  close: () => void = () => {};
  @Prop @Watch('lostAccess') lost: number = 0;
  @Prop @Watch('receive') incoming: number = 0;
  @Prop @Watch('refreshLive') revision: number = 0;
  @State private invite: string = '';
  @State private draft: string = '';
  @State private taskId: string = '';
  @State private title: string = '';
  @State private list: GuestRow[] = [];
  @State private rows: GuestRow[] = [];
  @State private before: string = '';
  @State private busy: boolean = false;
  @State private problem: string = '';
  private scroll: Scroller = new Scroller();
  @State private focused: string = '';
  private focusTimer: number = -1;
  private pendingRefresh: boolean = false;
  private loadedEarlier: boolean = false;
  private generation: number = 0;

  aboutToAppear(): void {
    this.receive();
    this.refreshList();
  }

  aboutToDisappear(): void {
    this.resetTask();
    this.invite = '';
  }

  private resetTask(): void {
    this.generation++; clearTimeout(this.focusTimer); this.focused = '';
    this.workspace?.guestTasks.close();
    this.taskId = '';
    this.title = '';
    this.rows = [];
    this.before = '';
    this.draft = '';
    this.busy = false;
    this.loadedEarlier = false;
    this.pendingRefresh = false;
  }

  private receive(): void {
    if (!this.workspace?.invitation) return;
    if (this.taskId || this.busy) this.resetTask();
    this.invite = this.workspace.invitation;
    this.workspace.invitation = undefined;
  }

  private lostAccess(): void {
    this.resetTask();
    this.list = [];
    this.problem = this.getUIContext().getHostContext()!.resourceManager.getStringByNameSync('feedback_guest_closed');
  }

  private async run(work: (generation: number) => Promise<void>): Promise<void> {
    if (this.busy || !this.workspace) return;
    const generation = this.generation;
    this.busy = true;
    this.problem = '';
    try {
      await work(generation);
    } catch (error) {
      if (generation === this.generation) this.problem = (error as Error).message;
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        if (this.pendingRefresh) {
          this.pendingRefresh = false;
          this.refreshLive();
        }
      }
    }
  }

  private refreshList(): void {
    this.run(async generation => {
      const list = await this.workspace!.guestTasks.list();
      if (generation === this.generation) this.list = list;
    });
  }

  private openTask(id?: string): void {
    this.run(async generation => {
      const target = id || await this.workspace!.guestTasks.join(this.invite);
      if (generation !== this.generation) return;
      const page = await this.workspace!.guestTasks.open(target);
      if (generation !== this.generation) return;
      this.taskId = target;
      this.title = page.title;
      this.rows = questionHistoryLinks(page.rows);
      this.before = page.before || '';
      this.invite = '';
    });
  }

  private async readLatest(generation: number): Promise<void> {
    const page = await this.workspace!.guestTasks.history();
    if (generation !== this.generation) return;
    const incoming = new Set<string>(page.rows.map((row: GuestRow) => row.id));
    // Retain earlier pages only when they overlap the refreshed authoritative window.
    const boundary = this.rows.findIndex((row: GuestRow) => incoming.has(row.id));
    if (this.loadedEarlier && page.before && boundary >= 0) {
      this.rows = questionHistoryLinks([...this.rows.slice(0, boundary).filter((row: GuestRow) => !incoming.has(row.id)), ...page.rows]);
    } else {
      this.loadedEarlier = false;
      this.rows = questionHistoryLinks(page.rows);
      this.before = page.before || '';
    }
    this.title = page.title;
  }

  private refreshLive(): void {
    if (!this.taskId) return;
    if (this.busy) { this.pendingRefresh = true; return; }
    this.run(generation => this.readLatest(generation));
  }

  private earlier(): void {
    this.run(async generation => {
      const page = await this.workspace!.guestTasks.history(this.before);
      if (generation !== this.generation) return;
      const older = new Set<string>(page.rows.map((row: GuestRow) => row.id));
      this.rows = questionHistoryLinks([...page.rows, ...this.rows.filter((row: GuestRow) => !older.has(row.id))]);
      this.before = page.before || '';
      this.loadedEarlier = true;
    });
  }

  private jumpTo(clientId: string): void {
    const index = this.rows.findIndex((row: GuestRow) => row.clientId === clientId || row.id === clientId);
    if (index < 0) return;
    this.focused = this.rows[index].id;
    this.scroll.scrollToIndex(index + (this.before ? 1 : 0), false, ScrollAlign.CENTER);
    clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(() => { this.focused = ''; }, 1800);
  }

  private async followUp(row: GuestRow, drafts: FollowUpAnswer[]): Promise<void> {
    const generation = this.generation;
    await this.workspace!.guestTasks.followUp(this.taskId, row.id, drafts);
    if (this.generation === generation) await this.readLatest(generation);
  }

  private send(): void {
    this.run(async generation => {
      const text = this.draft;
      await this.workspace!.guestTasks.send(text);
      if (generation !== this.generation) return;
      if (this.draft === text) this.draft = '';
      await this.readLatest(generation);
    });
  }

  private back(): boolean {
    if (!this.taskId) { this.close(); return true; }
    this.resetTask();
    this.refreshList();
    return true;
  }

  @Builder refreshMenu() {
    IconAction({icon:$r('sys.symbol.arrow_clockwise'),label:$r('app.string.refresh'),controlId:'guest-refresh',
      available:!this.busy,onTap:()=>{ if(this.taskId)this.refreshLive();else this.refreshList(); }}).margin({right:12})
  }

  build() {
    NavDestination() {
      Column() {
        if (!this.taskId) {
          Row({space:8}) {
            TextInput({text:this.invite,placeholder:$r('app.string.guest_invitation')})
              .id('guest-invitation').layoutWeight(1).fontSize(16*this.uiScale).backgroundColor($r('app.color.chip'))
              .fontColor($r('app.color.ink')).onChange((value:string)=>{this.invite=value;})
            PillAction({label:$r('app.string.guest_join'),prominent:true,available:!this.busy&&!!this.invite.trim(),onTap:()=>this.openTask()})
              .id('guest-join')
          }.width('100%').padding({left:16,right:16,top:12,bottom:12})
          List() {
            ForEach(this.list,(row:GuestRow,i:number)=>{
              ListItem(){
                ManagementListRow({title:row.title||$r('app.string.guest_title'),icon:$r('sys.symbol.person_2'),chevron:true,
                  active:!this.busy,control:'guest-task-'+row.id,open:()=>this.openTask(row.id)})
              }.margin({left:16,right:16}).borderRadius({topLeft:i===0?16:0,topRight:i===0?16:0,
                bottomLeft:i===this.list.length-1?16:0,bottomRight:i===this.list.length-1?16:0}).clip(true)
            },(row:GuestRow,i:number)=>JSON.stringify([row.id,row.title,i,this.list.length]))
            if(!this.list.length&&!this.busy&&!this.problem){
              ListItem(){Text(managementText(this.locale,'joinedEmpty')).fontSize(15*this.uiScale).fontColor($r('app.color.muted')).padding(16)}
            }
          }.id('guest-list').width('100%').layoutWeight(1).scrollBar(BarState.Auto)
            .divider({strokeWidth:'1px',color:$r('app.color.line'),startMargin:32,endMargin:32}).contentEndOffset(24)
        } else {
          List({ scroller: this.scroll }) {
            if(this.before){ListItem(){PillAction({label:$r('app.string.older'),available:!this.busy,onTap:()=>this.earlier()})}}
            ForEach(this.rows,(row:GuestRow)=>{
              ListItem(){
                if (row.questionHistory) {
                  Column() { TaskQuestionHistory({ receipt: row.questionHistory, rowId: row.id, writable: !this.busy,
                    submit: (drafts: FollowUpAnswer[]) => this.followUp(row, drafts), jump: (target: string) => this.jumpTo(target) }) }.padding({left:16,right:16})
                } else {
                  Text(row.title||row.detail||'').fontSize(16*this.uiScale).fontColor($r('app.color.ink'))
                    .copyOption(CopyOptions.InApp).padding({left:16,right:16,top:8,bottom:8})
                }
              }.borderWidth(this.focused === row.id ? 1 : 0).borderRadius(8).borderColor($r('app.color.muted'))
            },(row:GuestRow)=>JSON.stringify([row.id,row.title,row.detail,row.questionHistory]))
          }.width('100%').layoutWeight(1).scrollBar(BarState.Auto)
          Row({space:8}) {
            TextInput({text:this.draft,placeholder:$r('app.string.message')}).layoutWeight(1).fontSize(16*this.uiScale)
              .fontColor($r('app.color.ink')).backgroundColor($r('app.color.panel')).onChange((value:string)=>{this.draft=value;})
            PillAction({label:$r('app.string.send'),prominent:true,available:!this.busy&&!!this.draft.trim(),onTap:()=>this.send()})
          }.width('100%').padding({left:16,right:16,top:8,bottom:8})
        }
        if(this.problem){Text(this.problem).id('guest-error').width('100%').padding(12).fontSize(14*this.uiScale).fontColor($r('app.color.danger'))}
      }.width('100%').height('100%').backgroundColor($r('app.color.canvas'))
    }.title(this.title||this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.guest_title').id),
      titleTypography(this.uiScale,$r('app.color.canvas'))).menus(this.refreshMenu()).onBackPressed(()=>this.back())
  }
}
