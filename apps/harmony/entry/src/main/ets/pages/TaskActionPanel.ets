import { LengthMetrics } from '@kit.ArkUI';
import { pasteboard } from '@kit.BasicServicesKit';
import { TaskActions, ProjectEditor, TaskOption, ProjectDir, ProjectProfile, GoalState, SharingState, SessionUsage, UsageLine, CollaborationState, CostLine, GoalLimits, PrList, PrItem, ResetOffer, WorkerDirectories, QueuedRow } from '../services/taskActions';
import { RunMetrics } from '../services/workspace';
import { OptionRow, ChoiceRow, PillAction, IconAction } from './Controls';
import { managementText } from '../services/homeManagement';
import { usageLabel } from './TaskUsageCard';
import { permissionLabel } from './ComposerControls';

@Component
export struct TaskActionPanel {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop @Watch('load') kind: string = '';
  @Prop parentTask: string = '';
  @Prop draft: string = '';
  @Prop metrics?: RunMetrics = undefined;
  session?: TaskActions;
  projectEditor?: ProjectEditor;
  @Prop @Watch('queueChanged') queued:QueuedRow[] = [];
  @Prop running:boolean = false;
  @State private queueId:string = '';
  @State private queueText:string = '';
  @State private queueFiles:TaskOption[] = [];
  @Prop directory: string = '';
  openFiles: () => void = () => {};
  @State private reset?: ResetOffer = undefined;
  @State private tagEditor: string = '';
  @State private tagName: string = '';
  @State private tagColor: string = '';
  @State private manageTags: boolean = false;
  openUrl: (url:string) => Promise<void> = async () => {};
  close: () => void = () => {};
  failed: (message:string) => void = () => {};
  @State private busy: boolean = false;
  @State private failure: string = '';
  @State private loadFailed: boolean = false;
  @State private rows: TaskOption[] = [];
  @State private profile?: ProjectProfile = undefined;
  @State private notificationsMuted: boolean = false;
  @StorageProp('interfaceLocale') private locale: string = 'zh-CN';
  @State private sharing?: SharingState = undefined;
  @State private goal?: GoalState = undefined;
  @State private collab?: CollaborationState = undefined;
  @State private usage?: SessionUsage = undefined;
  @State private name: string = '';
  @State private icon: string = '';
  @State private path: string = '';
  @State private dirs: ProjectDir[] = [];
  @State private agent: string = '';
  @State private permission: string = 'auto';
  @State private widthVp: number = 250;
  @State private advanced: boolean = false;
  @State private limitsTouched: boolean = false;
  @State private limits: GoalLimits = {maxTurns:null,budgetTokens:null,noProgressLimit:3};
  @State private role: string = '';
  @State private customRole: boolean = false;
  @State private prompt: string = '';
  @State private model: string = '';
  @State private workerOptions: TaskOption[] = [];
  @State private modelsBusy: boolean = false;
  @State private modelsFailed: boolean = false;
  @State private refs?: PrList = undefined;
  @State private legacyRefs: boolean = false;
  @State private archivedRefs: boolean = false;
  @State private addingWorker:boolean = false;
  @State private deviceAgents:string[] = [];
  @State private workerDevice:string = '';
  @State private workerPath:string = '';
  @State private folder?:WorkerDirectories = undefined;
  private modelGeneration: number = 0;
  private generation: number = 0;

  aboutToAppear(): void { this.load(); }
  aboutToDisappear(): void { this.generation++; this.session?.endQueueEdit().catch(() => {}); }
  private swatch(name:string):ResourceColor | undefined {
    if (!name || name==='none') return undefined;
    try { return this.getUIContext().getHostContext()!.resourceManager.getColorByNameSync('tag_'+name); } catch { return undefined; }
  }
  private async load(): Promise<void> {
    const generation = ++this.generation;
    const session = this.session;
    if (!session && !this.projectEditor) return;
    this.addingWorker = false; this.workerDevice = ''; this.workerPath = ''; this.folder = undefined;
    this.tagEditor = ''; this.manageTags = false; this.reset = undefined;
    this.busy = true; this.failure = ''; this.loadFailed = false; this.rows = []; this.profile = undefined; this.goal = undefined;
    this.sharing = undefined; this.collab = undefined; this.usage = undefined; this.path = ''; this.name = '';
    this.modelGeneration++; this.modelsBusy = false; this.modelsFailed = false; this.model = ''; this.workerOptions = [];
    this.role = ''; this.customRole = false; this.prompt = ''; this.advanced = false; this.limitsTouched = false;
    this.limits = {maxTurns:null,budgetTokens:null,noProgressLimit:3}; this.refs = undefined; this.legacyRefs = false; this.archivedRefs = false;
    try {
      if (this.kind === 'x-project') {
        const profile = await (this.projectEditor || session!).project();
        if (generation === this.generation) { this.profile = profile; this.notificationsMuted = profile.notificationsMuted; this.name = profile.name; this.icon = profile.icon; this.dirs = profile.directories; }
        return;
      }
      if (!session) return;
      if (['x-sides', 'x-move', 'x-tags'].includes(this.kind)) {
        const rows = this.kind === 'x-sides' ? await session.sides() : this.kind === 'x-move' ? await session.moves() :
          await session.tags();
        if (generation === this.generation) this.rows = rows;
      } else if (this.kind === 'x-queue') {
        await session.refreshQueue();
      } else if (this.kind === 'x-share') {
        const state = await session.sharing('state');
        if (generation === this.generation) this.sharing = state;
      } else if (this.kind === 'x-goal') {
        const goal = await session.goal('read','');
        if (generation === this.generation) { this.goal = goal; this.name = goal.title || this.draft; }
      } else if (this.kind === 'x-collab') {
        const state = await session.collaboration();
        if (generation === this.generation) {
          this.collab = state; this.deviceAgents = state.agents; this.agent = state.agents[0] || ''; this.selectRole(state.roles[0]);
          if (this.agent) this.loadModels(this.agent);
        }
      } else if (this.kind === 'x-prs') {
        const result = await session.prLinks();
        if (generation === this.generation) this.refs = result;
      } else if (this.kind === 'x-usage') {
        const usage = await session.usage();
        if (generation === this.generation) this.usage = usage;
        const reset = await session.resetOffer().catch(():undefined => undefined);
        if (generation === this.generation) this.reset = reset;
      }
    } catch (err) { if (generation === this.generation) { this.failure = (err as Error).message; this.loadFailed = true; } }
    finally { if (generation === this.generation) this.busy = false; }
  }
  private async run(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    const generation = this.generation;
    this.busy = true; this.failure = '';
    try { await action(); } catch (err) { if (generation === this.generation) this.failure = (err as Error).message; }
    finally { if (generation === this.generation) this.busy = false; }
  }
  private respond(action: () => Promise<void>): void {
    const generation = this.generation, session = this.session;
    this.failure = '';
    action().catch((error: Error) => {
      if (generation === this.generation) this.failure = error.message;
      else if (session?.active()) this.failed(error.message);
    });
  }
  private async finish(action: () => Promise<void>): Promise<void> {
    const generation = this.generation;
    await action();
    if (generation === this.generation) this.close();
  }
  private confirm(message: Resource, action: () => Promise<void>, immediate: boolean = false): void {
    const generation = this.generation;
    this.getUIContext().showAlertDialog({ message, primaryButton:{ value:$r('app.string.cancel'), action:() => {} },
      secondaryButton:{ value:$r('app.string.session_review_action'), action:() => {
        if (generation !== this.generation) return;
        if (immediate) this.respond(action); else this.run(action);
      } } });
  }
  private move(path: string): void {
    this.confirm($r('app.string.session_move_confirm'),async () => { await this.session!.move(path); this.close(); });
  }
  private rate(value?: number): string { return value !== undefined && value > 0 ? value.toFixed(1) + ' tok/s' : '—'; }
  private points(): number[][] {
    const rates = this.metrics?.samples || [];
    const max = Math.max(1,...rates);
    return rates.map((rate: number,i: number) => [2 + i * (this.widthVp - 4) / Math.max(1,rates.length - 1), 62 - 60 * rate / max]);
  }
  @Builder
  valueRow(label: ResourceStr, value: string) {
    Row({ space:12 }) {
      Text(label).layoutWeight(1).fontColor($r('app.color.muted')).fontSize(14 * this.uiScale)
      Text(value).fontColor($r('app.color.ink')).fontSize(15 * this.uiScale)
    }.width('100%').constraintSize({minHeight:44}).padding({left:8,right:8})
  }
  @Builder
  projectForm() {
    TextInput({ text:this.name, placeholder:this.profile?.defaultName }).id('project-name').accessibilityText($r('app.string.session_project_name')).onChange((v: string) => { this.name = v; })
    Text($r('app.string.session_project_icon')).fontColor($r('app.color.muted')).fontSize(14 * this.uiScale)
    Scroll() {
      Row({space:4}) {
        PillAction({ label:$r('app.string.session_default'), prominent:!this.icon, onTap:() => { this.icon = ''; } })
        ForEach(this.profile?.icons || [], (icon: string) => {
          PillAction({label:icon,prominent:icon === this.icon,onTap:() => { this.icon = icon; }})
        }, (icon: string) => icon)
      }
    }.scrollable(ScrollDirection.Horizontal).width('100%')
    if (this.profile?.allowDirectories) {
      Text($r('app.string.session_project_dirs')).fontColor($r('app.color.muted')).fontSize(14 * this.uiScale)
      ForEach(this.dirs,(dir: ProjectDir) => {
        Row() {
          Text(dir.path).layoutWeight(1).fontColor($r('app.color.ink'))
          PillAction({ label:dir.access === 'write' ? $r('app.string.session_write') : $r('app.string.session_read'),
            onTap:() => { this.dirs = this.dirs.map((d: ProjectDir): ProjectDir => d.path === dir.path ? {path:d.path,access:d.access === 'read' ? 'write':'read'} : d); } })
          IconAction({icon:$r('sys.symbol.xmark'),label:$r('app.string.remove_file',dir.path),onTap:() => { this.dirs = this.dirs.filter((d: ProjectDir) => d.path !== dir.path); }})
        }
      },(dir: ProjectDir) => dir.path + dir.access)
      if (this.profile?.allowAddDirectory) {
      Row() {
        TextInput({text:this.path,placeholder:$r('app.string.workspace_path')}).layoutWeight(1).id('project-new-dir').onChange((v: string) => { this.path = v; })
        IconAction({ icon:$r('sys.symbol.plus'),label:$r('app.string.session_add_dir'),available:!!this.path.trim() && this.dirs.length < 10,
          onTap:() => { if (!this.dirs.some((d: ProjectDir) => d.path === this.path.trim())) this.dirs = [...this.dirs,{path:this.path.trim(),access:'read'}]; this.path = ''; } })
      }
      }
    }
    if (this.profile?.allowMute) {
      Row({ space: 12 }) {
        Text(managementText(this.locale, 'muteNotifications')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
        Toggle({ type: ToggleType.Switch, isOn: this.notificationsMuted }).id('project-mute-switch')
          .selectedColor($r('app.color.action')).enabled(!this.busy)
          .accessibilityText(managementText(this.locale, 'muteNotifications'))
          .onChange((value: boolean) => { this.notificationsMuted = value; })
      }.width('100%').constraintSize({ minHeight: 48 })
      Text(managementText(this.locale, 'muteNotificationsHint')).fontSize(13 * this.uiScale)
        .lineHeight(19 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
    }
    PillAction({ label:$r('app.string.save'), prominent:true, available:!this.busy, onTap:() => this.run(() =>
      this.finish(() => (this.projectEditor || this.session!).saveProject(this.name, this.icon, this.dirs, this.notificationsMuted))) })
  }
  private async loadModels(agent:string):Promise<void> {
    const gen = ++this.modelGeneration, page = this.generation;
    this.agent = agent; this.model = ''; this.workerOptions = []; this.modelsBusy = true; this.modelsFailed = false;
    try {
      const rows = await this.session!.workerModels(agent,this.workerDevice);
      if (page === this.generation && gen === this.modelGeneration) this.workerOptions = rows;
    } catch { if (page === this.generation && gen === this.modelGeneration) this.modelsFailed = true; }
    finally { if (page === this.generation && gen === this.modelGeneration) this.modelsBusy = false; }
  }
  private roleName(role:string):ResourceStr {
    if (role === 'reviewer') return $r('app.string.worker_reviewer');
    if (role === 'developer') return $r('app.string.worker_developer');
    if (role === 'tester') return $r('app.string.worker_tester');
    return role;
  }
  private roleTask(role?:TaskOption):string {
    if (role?.detail) return role.detail;
    const key = role?.id === 'reviewer' ? $r('app.string.worker_review_prompt') : role?.id === 'tester' ? $r('app.string.worker_test_prompt') : undefined;
    return key ? this.getUIContext().getHostContext()!.resourceManager.getStringSync(key.id) : '';
  }
  private selectRole(next?:TaskOption):void {
    const prev = this.collab?.roles.find((item:TaskOption) => item.id === this.role);
    if (!this.prompt || this.prompt === this.roleTask(prev)) this.prompt = this.roleTask(next);
    this.role = next?.id || ''; this.customRole = !next;
  }
  private limitValue(n:number):string {
    return n === 0 ? this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.goal_unlimited').id) :
      n >= 1000000 ? String(n/1000000)+'M' : n >= 1000 ? String(n/1000)+'K' : String(n);
  }
  @Builder
  limitRow(label:Resource, options:number[], current:number|null, field:string) {
    Row({space:8}) {
      Text(label).layoutWeight(1).fontColor($r('app.color.ink'))
      Select(options.map((n:number):SelectOption => ({value:this.limitValue(n)}))).selected(options.indexOf(current || 0))
        .value(this.limitValue(current || 0)).id('goal-limit-'+field).onSelect((index:number) => {
          const n = options[index] || null;
          this.limits = {maxTurns:field === 'turns' ? n : this.limits.maxTurns,
            budgetTokens:field === 'tokens' ? n : this.limits.budgetTokens, noProgressLimit:field === 'stalled' ? n : this.limits.noProgressLimit};
          this.limitsTouched = true;
        })
    }.width('100%').constraintSize({minHeight:44})
  }
  private goalStatus(goal:GoalState):ResourceStr {
    switch (goal.state) {
      case 'active': return $r('app.string.goal_active');
      case 'paused': return $r('app.string.goal_paused');
      case 'blocked': return $r('app.string.goal_blocked');
      case 'complete': return $r('app.string.goal_complete');
      case 'budgetLimited': return $r('app.string.goal_capped');
      case 'usageLimited': return goal.reason === 'model service at capacity' ? $r('app.string.goal_capacity') : $r('app.string.goal_quota');
      default: return goal.state;
    }
  }
  @Builder
  goalForm() {
    if (!this.goal?.title) {
      TextArea({text:this.name,placeholder:$r('app.string.session_goal_text')}).id('goal-text').onChange((v: string) => { this.name = v; })
      OptionRow({label:$r('app.string.goal_advanced'),value:'',control:'goal-advanced',action:() => { this.advanced = !this.advanced; }})
      if (this.advanced) {
        this.limitRow($r('app.string.goal_max_turns'),[0,10,20,50,100],this.limits.maxTurns,'turns')
        this.limitRow($r('app.string.goal_budget'),[0,500000,1000000,2000000,5000000],this.limits.budgetTokens,'tokens')
        this.limitRow($r('app.string.goal_no_progress'),[0,2,3,5],this.limits.noProgressLimit,'stalled')
      }
      PillAction({label:$r('app.string.session_start_goal'),prominent:true,available:!!this.name.trim(),
        onTap:() => this.run(() => this.finish(async () => { await this.session!.goal('set',this.name,this.limitsTouched ? this.limits : undefined); }))})
    } else {
      Text(this.goalStatus(this.goal!)).fontColor($r('app.color.muted')).fontSize(13*this.uiScale)
      Text(this.goal!.title).fontColor($r('app.color.ink')).fontSize(16 * this.uiScale)
      this.valueRow($r('app.string.goal_turns'),this.goal!.turns.toLocaleString() + (this.goal!.maxTurns ? ' / '+this.goal!.maxTurns : ''))
      this.valueRow($r('app.string.goal_tokens'),this.goal!.tokens.toLocaleString() + (this.goal!.budgetTokens ? ' / '+this.goal!.budgetTokens.toLocaleString() : ''))
      if (this.goal!.reason && this.goal!.reason !== 'model service at capacity') { Text(this.goal!.reason === 'tool_use_loop_detected' ? $r('app.string.goal_tool_loop') : this.goal!.reason).fontColor($r('app.color.muted')) }
      if (['active','paused','blocked','usageLimited'].includes(this.goal!.state)) {
        PillAction({label:this.goal!.state === 'active' ? $r('app.string.pause') : $r('app.string.goal_resume'),onTap:() => this.changeGoal(this.goal!.state === 'active' ? 'pause':'resume')})
      }
      PillAction({label:$r('app.string.session_clear_goal'),onTap:() => this.confirm($r('app.string.session_clear_goal'),async () => this.applyGoal('clear'))})
    }
  }
  private changeGoal(action:string):void { this.run(() => this.applyGoal(action)); }
  private async applyGoal(action:string):Promise<void> {
    const before = this.goal!, generation = this.generation;
    this.goal = this.session!.goalAfter(before,action);
    if (action === 'clear') this.name = '';
    try {
      const goal = await this.session!.goal(action,'');
      if (generation === this.generation) this.goal = goal;
    } catch (error) {
      if (generation === this.generation) this.goal = before;
      throw error as Error;
    }
  }
  private async managePr(action:string,value:string = ''):Promise<void> {
    const generation = this.generation;
    const refs = await this.session!.prLinks(action,value);
    if (generation === this.generation) { this.refs = refs; if (action === 'add') this.path = ''; }
  }
  private canMoveRef(row:PrItem):boolean {
    return (this.refs?.rows || []).filter((r:PrItem) => !r.archived && !r.legacy && r.pinned === row.pinned)[0]?.id !== row.id;
  }
  @Builder
  prForm() {
    ForEach(this.refs!.rows.filter((r:PrItem) => r.archived ? this.archivedRefs : !r.legacy || this.legacyRefs),(row:PrItem) => {
      OptionRow({label:row.title,value:'',control:'pr-link-'+row.id,action:() => this.run(() => this.openUrl(row.url))})
      if (this.refs!.writable) {
        Flex({wrap:FlexWrap.Wrap,space:{main:LengthMetrics.vp(6)}}) {
          if (row.archived || row.legacy) {
            PillAction({label:$r('app.string.pr_restore'),onTap:() => this.run(() => this.managePr('restore',row.id))})
          } else {
            PillAction({label:row.pinned ? $r('app.string.unpin_task') : $r('app.string.pin_task'),onTap:() => this.run(() => this.managePr(row.pinned ? 'unpin':'pin',row.id))})
            PillAction({label:$r('app.string.pr_remove'),onTap:() => this.run(() => this.managePr('remove',row.id))})
            if (this.canMoveRef(row)) { PillAction({label:$r('app.string.pr_up'),onTap:() => this.run(() => this.managePr('up',row.id))}) }
          }
        }
      }
    },(row:PrItem) => row.id+row.pinned+row.legacy+row.archived)
    if (this.refs!.rows.some((r:PrItem) => r.legacy && !r.archived)) {
      ChoiceRow({label:$r('app.string.pr_history'),selected:this.legacyRefs,multi:true,action:() => { this.legacyRefs = !this.legacyRefs; }})
    }
    if (this.refs!.rows.some((r:PrItem) => r.archived)) {
      ChoiceRow({label:$r('app.string.pr_removed'),selected:this.archivedRefs,multi:true,action:() => { this.archivedRefs = !this.archivedRefs; }})
    }
    if (this.refs!.writable) {
      TextInput({text:this.path,placeholder:$r('app.string.pr_link')}).id('pr-url').onChange((v:string) => { this.path = v; })
      PillAction({label:$r('app.string.pr_add'),available:!!this.path.trim(),onTap:() => this.run(() => this.managePr('add',this.path))})
    }
  }
  @Builder
  queueControls() {
    if (!this.queued.length) { Text($r('app.string.session_empty')).fontColor($r('app.color.muted')) }
    ForEach(this.queued,(row:QueuedRow,i:number) => {
      Column({space:4}) {
        if (this.queueId === row.id) {
          ForEach(this.queueFiles, (file: TaskOption, index: number) => {
            Row({ space: 8 }) {
              Text(file.title).fontSize(14*this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
                .maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
              IconAction({ icon:$r('sys.symbol.xmark'), label:$r('app.string.remove'), controlId:'remove-queue-file-'+index,
                available:!this.busy, onTap:()=>this.run(async()=>{ this.queueFiles=this.session!.changeQueueFile(index); }) })
            }.width('100%')
          }, (file:TaskOption)=>file.id+file.title)
          Row({space:8}) {
            PillAction({ label:$r('app.string.album'), available:!this.busy && this.queueFiles.length<20,
              onTap:()=>this.run(async()=>{ this.queueFiles=await this.session!.addQueueFiles('image'); }) })
            PillAction({ label:$r('app.string.add_file'), available:!this.busy && this.queueFiles.length<20,
              onTap:()=>this.run(async()=>{ this.queueFiles=await this.session!.addQueueFiles('file'); }) })
          }
          TextArea({text:this.queueText}).id('queue-editor').onChange((v:string) => { this.queueText = v; })
          Row({space:8}) {
            PillAction({label:$r('app.string.save'),prominent:true,available:!this.busy && (!!this.queueText.trim() || !!this.queueFiles.length),onTap:() => this.run(async () => {
              await this.session!.saveQueue(row.id,this.queueText); this.queueId = '';
            })}).id('queue-save')
            PillAction({label:$r('app.string.cancel'),onTap:() => this.run(async () => { await this.session!.endQueueEdit(); this.queueId = ''; })})
          }
        } else {
          Text(row.synthetic ? $r('app.string.queue_system') : row.title).width('100%').maxLines(3).textOverflow({overflow:TextOverflow.Ellipsis}).fontColor($r('app.color.ink'))
          if (row.detail) { Text(row.detail).fontSize(13*this.uiScale).fontColor($r('app.color.muted')) }
          if (!this.queueId) {
            Flex({wrap:FlexWrap.Wrap}) {
              IconAction({icon:$r('sys.symbol.square_and_pencil'),label:$r('app.string.message_edit'),available:row.edit,controlId:'queue-edit-'+i,onTap:() => this.run(async () => {
                const text = await this.session!.editQueue(row.id); this.queueId = row.id; this.queueText = text; this.queueFiles = this.session!.queueFiles();
              })})
              IconAction({icon:$r('sys.symbol.arrow_up'),label:$r('app.string.move_up'),available:row.up,controlId:'queue-up-'+i,onTap:() => this.queueAction(row.id,'up')})
              IconAction({icon:$r('sys.symbol.arrow_down'),label:$r('app.string.move_down'),available:row.down,controlId:'queue-down-'+i,onTap:() => this.queueAction(row.id,'down')})
              IconAction({icon:$r('sys.symbol.xmark'),label:$r('app.string.queue_remove'),available:row.remove,controlId:'queue-remove-'+i,onTap:() => this.confirm($r('app.string.queue_remove'),async () => { await this.session!.moveQueue(row.id,'remove'); },true)})
              if (this.running) { PillAction({label:$r('app.string.queue_steer'),available:row.steer,onTap:() => this.queueAction(row.id,'steer')}).id('queue-steer-'+i) }
            }
          }
        }
      }.width('100%').alignItems(HorizontalAlign.Start)
    },(r:QueuedRow) => JSON.stringify([r.id,this.queued.indexOf(r),r.title,r.edit,r.steer,r.remove,r.up,r.down]))
  }
  private queueChanged():void {
    if (this.queueId && !this.queued.some((r:TaskOption) => r.id === this.queueId)) {
      this.queueId = ''; this.queueText = ''; this.session?.endQueueEdit().catch(() => {});
    }
  }
  private queueAction(id:string,action:string):void {
    const generation = this.generation;
    this.respond(async () => {
      const pending = await this.session!.moveQueue(id,action);
      if (pending && generation === this.generation && action === 'steer') this.getUIContext().getPromptAction().showToast({message:$r('app.string.queue_kept')});
    });
  }
  private async chooseWorkerDevice(device:string):Promise<void> {
    const generation = ++this.modelGeneration, page = this.generation;
    this.workerDevice = device; this.workerPath = ''; this.folder = undefined; this.deviceAgents = [];
    this.agent = ''; this.model = ''; this.workerOptions = []; this.modelsBusy = true; this.modelsFailed = false;
    try {
      const agents = device ? await this.session!.workerAgents(device) : this.collab!.agents;
      if (page !== this.generation || generation !== this.modelGeneration) return;
      this.deviceAgents = agents;
      if (agents.length) await this.loadModels(agents[0]); else this.modelsBusy = false;
    } catch { if (page === this.generation && generation === this.modelGeneration) { this.modelsBusy = false; this.modelsFailed = true; } }
  }
  private listWorkerDirs(path:string):void {
    const device = this.workerDevice;
    this.run(async () => {
      const folder = await this.session!.workerDirectory(device,path);
      if (this.workerDevice === device) this.folder = folder;
    });
  }
  private tagForm(row?:TaskOption):void {
    this.tagEditor = row?.id || '+'; this.tagName = row?.title || '';
    this.tagColor = row?.detail || this.session?.tagColors()[0] || '';
  }
  private async editTag(action:string,id:string):Promise<void> {
    await this.session!.manageTag(action,id,this.tagName,this.tagColor);
    this.rows = await this.session!.tags(); this.tagEditor = '';
  }
  @Builder
  tagControls() {
    OptionRow({label:$r('app.string.tags_new'),value:'',control:'tag-create',leadingIcon:$r('sys.symbol.plus'),action:() => this.tagForm()})
    ChoiceRow({label:$r('app.string.tags_manage'),selected:this.manageTags,multi:true,control:'tag-manage',action:() => { this.manageTags = !this.manageTags; this.tagEditor = ''; }})
    if (this.tagEditor) {
      TextInput({text:this.tagName,placeholder:$r('app.string.tags_name')}).id('tag-name').onChange((v:string) => { this.tagName = v; })
      Flex({wrap:FlexWrap.Wrap}) {
        ForEach(this.session!.tagColors(),(color:string) => {
          Button({type:ButtonType.Circle}) {
            Circle().width(this.tagColor === color ? 28 : 20).height(this.tagColor === color ? 28 : 20)
              .fill(this.swatch(color) || $r('app.color.chip')).stroke($r('app.color.muted')).strokeWidth(this.tagColor === color ? 2 : 0.5)
          }.width(44).height(44).padding(0).backgroundColor(Color.Transparent).accessibilityText(color).id('tag-color-'+color).onClick(() => { this.tagColor = color; })
        })
      }
      Row({space:8}) {
        PillAction({label:$r('app.string.save'),available:!!this.tagName.trim(),prominent:true,onTap:() => this.run(() => this.editTag(this.tagEditor === '+' ? 'create':'update',this.tagEditor))}).id('tag-save')
        PillAction({label:$r('app.string.cancel'),onTap:() => { this.tagEditor = ''; }})
        if (this.tagEditor !== '+') {
          PillAction({label:$r('app.string.tag_delete'),onTap:() => this.run(async () => {
            const id = this.tagEditor;
            const count = await this.session!.manageTag('preview',id);
            this.confirm($r('app.string.tags_delete_confirm',count),() => this.editTag('delete',id));
          })})
        }
      }
    }
  }
  private workerModelLabel():ResourceStr {
    const row = this.workerOptions.find((r:TaskOption) => r.id === this.model);
    return row ? row.title : $r('app.string.session_default');
  }
  private modelNames():SelectOption[] {
    const label = this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.session_default').id);
    return [{value:label},...this.workerOptions.map((r:TaskOption):SelectOption => ({value:r.title + (r.detail ? ' · '+r.detail : '')}))];
  }
  private costSource(row:CostLine):ResourceStr {
    if (row.source === 'subscription') return $r('app.string.usage_subscription');
    if (row.source === 'cindy-ai') return 'Cindy AI';
    if (row.source === 'provider') return $r('app.string.usage_provider');
    return $r('app.string.usage_unknown');
  }
  build() {
    Scroll() {
      Column({space:8}) {
        if (this.busy) { LoadingProgress().height(28).width(28).alignSelf(ItemAlign.Center) }
        if (this.failure) {
          Text(this.failure).fontColor($r('app.color.muted')).fontSize(14 * this.uiScale)
          if (this.loadFailed) { PillAction({ label:$r('app.string.retry'), onTap:() => this.load() }) }
        }
        if (!this.busy && !this.loadFailed) {
          if (this.kind === 'x-sides') {
            if (this.parentTask) { OptionRow({label:$r('app.string.session_parent'),value:'',action:() => this.run(() => this.session!.openSide(this.parentTask))}) }
            OptionRow({label:$r('app.string.session_new_side'),value:'',control:'new-side-chat',action:() => this.run(() => this.session!.openSide(''))})
          }
          if (this.kind === 'x-move') {
            OptionRow({label:$r('app.string.dialogue'),value:'',action:() => this.move('')})
            Row() {
              TextInput({text:this.path,placeholder:$r('app.string.workspace_path')}).layoutWeight(1).onChange((v: string) => { this.path = v; })
              PillAction({label:$r('app.string.use_path'),available:!!this.path.trim(),onTap:() => this.move(this.path.trim())})
            }
          }
          if (this.kind === 'x-queue') { this.queueControls() }
          if (this.kind === 'x-tags') { this.tagControls() }
          ForEach(this.rows,(row: TaskOption,index:number) => {
            if (this.kind === 'x-tags') {
              if (this.manageTags) {
                Row() {
                  OptionRow({label:row.title,value:'',control:'tag-edit-'+row.id,action:() => this.tagForm(row)}).layoutWeight(1)
                  IconAction({icon:$r('sys.symbol.arrow_up'),label:$r('app.string.move_up'),available:index>0,controlId:'tag-up-'+row.id,onTap:() => this.run(() => this.editTag('up',row.id))})
                  IconAction({icon:$r('sys.symbol.arrow_down'),label:$r('app.string.move_down'),available:index+1<this.rows.length,controlId:'tag-down-'+row.id,onTap:() => this.run(() => this.editTag('down',row.id))})
                }.width('100%')
              } else {
              ChoiceRow({label:row.title,swatch:this.swatch(row.detail || ''),selected:!!row.selected,multi:true,control:'tag-' + row.id,action:() => this.run(async () => {
                await this.session!.tag(row.id,!row.selected); this.rows = await this.session!.tags();
              })})
              }
            } else {
              OptionRow({label:row.title || $r('app.string.session_sides'),value:row.detail || '',control:'session-option-' + row.id,action:() => {
                if (this.kind === 'x-move') this.move(row.id);
                if (this.kind === 'x-sides') this.run(() => this.session!.openSide(row.id));
              }})
            }
          },(row: TaskOption) => row.id + row.title + row.detail + (row.selected ? '1':'0') + this.rows.indexOf(row))
          if (!this.rows.length && this.kind === 'x-tags') { Text($r('app.string.session_empty')).fontColor($r('app.color.muted')) }
          if (this.kind === 'x-prs' && this.refs) { this.prForm() }
          if (this.kind === 'x-project' && this.profile) { this.projectForm() }
          if (this.kind === 'x-goal' && this.goal) { this.goalForm() }
          if (this.kind === 'x-share' && this.sharing) {
            Text($r('app.string.session_share_consent')).fontColor($r('app.color.muted'))
            if (this.sharing.active) {
              ForEach(this.sharing.members || [],(member:TaskOption) => {
                Row() {
                  Text(member.title).layoutWeight(1).fontColor($r('app.color.ink'))
                  IconAction({icon:$r('sys.symbol.xmark'),label:$r('app.string.share_remove'),controlId:'remove-member-'+member.id,onTap:() => {
                    const shared = this.sharing!.id;
                    this.confirm($r('app.string.share_remove_confirm',member.title),async () => { this.sharing = await this.session!.sharing('remove',member.id,shared); });
                  }})
                }.width('100%')
              },(m:TaskOption) => m.id)
              PillAction({label:$r('app.string.share_close'),onTap:() => {
                const shared = this.sharing!.id;
                this.confirm($r('app.string.share_close_confirm'),async () => { this.sharing = await this.session!.sharing('close','',shared); });
              }}).id('end-task-sharing')
              PillAction({label:$r('app.string.session_invite'),onTap:() => this.run(async () => {
                const state = await this.session!.sharing('invite');
                if (state.link) { await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN,state.link));
                  this.getUIContext().getPromptAction().showToast({message:$r('app.string.copied')}); }
              })})
            } else {
              PillAction({label:$r('app.string.session_start_share'),onTap:() => this.confirm($r('app.string.session_share_consent'),async () => { this.sharing = await this.session!.sharing('open'); })})
            }
          }
          if (this.kind === 'x-collab' && this.collab) {
            if (this.collab.active && !this.addingWorker) {
              ForEach(this.collab.workers,(worker:TaskOption) => {
                OptionRow({label:worker.title,value:worker.detail || '',control:'worker-open-'+worker.id,action:() => this.run(() => this.session!.openWorker(worker.id))})
              },(worker:TaskOption) => worker.id)
              if (this.collab.canAdd) { PillAction({label:$r('app.string.worker_add'),onTap:() => { this.addingWorker = true; }}).id('worker-add') }
              PillAction({label:$r('app.string.session_collab_stop'),onTap:() => this.confirm($r('app.string.session_collab_stop_confirm'),async () => {
                await this.session!.changeCollaboration('','',true); this.close();
              })})
            } else {
              Text($r('app.string.worker_device')).fontColor($r('app.color.muted'))
              ChoiceRow({label:$r('app.string.worker_local'),selected:!this.workerDevice,group:'worker-host',control:'worker-local',action:() => {
                this.chooseWorkerDevice('');
              }})
              ForEach(this.collab.devices,(device:TaskOption) => {
                ChoiceRow({label:device.title,selected:this.workerDevice === device.id,group:'worker-host',control:'worker-host-'+device.id,action:() => {
                  this.chooseWorkerDevice(device.id);
                }})
              },(device:TaskOption) => device.id)
              if (this.workerDevice) {
                TextInput({text:this.workerPath,placeholder:$r('app.string.worker_default_dir')}).id('worker-path').onChange((v:string) => { this.workerPath = v; })
                OptionRow({label:$r('app.string.worker_browse'),value:'',control:'worker-browse',action:() => this.listWorkerDirs(this.workerPath)})
                if (this.folder) {
                  OptionRow({label:$r('app.string.worker_use_dir'),value:this.folder.path,control:'worker-use-dir',action:() => { this.workerPath = this.folder!.path; this.folder = undefined; }})
                  if (this.folder.parent) { OptionRow({label:'..',value:'',action:() => this.listWorkerDirs(this.folder!.parent)}) }
                  ForEach(this.folder.rows,(dir:TaskOption) => { OptionRow({label:dir.title,value:'',leadingIcon:$r('sys.symbol.folder'),action:() => this.listWorkerDirs(dir.id)}) },(r:TaskOption) => r.id)
                }
              }
              Text($r('app.string.worker_role')).fontColor($r('app.color.muted'))
              ForEach(this.collab.roles,(r:TaskOption) => { ChoiceRow({label:this.roleName(r.id),selected:!this.customRole && this.role === r.id,group:'worker-role',action:() => this.selectRole(r)}) })
              if (this.collab.custom) {
                ChoiceRow({label:$r('app.string.worker_role_custom'),selected:this.customRole,group:'worker-role',action:() => this.selectRole()})
                if (this.customRole) { TextInput({text:this.role,placeholder:$r('app.string.worker_role')}).id('worker-role-input').maxLength(32).onChange((v:string) => { this.role = v; }) }
              }
              TextArea({text:this.prompt,placeholder:$r('app.string.worker_prompt')}).id('worker-initial-task').maxLength(2000).onChange((v:string) => { this.prompt = v; })
              ForEach(this.deviceAgents,(agent: string) => { ChoiceRow({label:agent,selected:this.agent === agent,group:'worker-engine',action:() => this.loadModels(agent)}) })
              ForEach(['auto','bypassPermissions'],(mode: string) => { ChoiceRow({label:permissionLabel(mode),selected:this.permission === mode,group:'worker-permission',action:() => { this.permission = mode; }}) })
              Row({space:8}) {
                Text($r('app.string.model')).fontColor($r('app.color.ink')).layoutWeight(1)
                Select(this.modelNames()).selected(this.workerOptions.findIndex((r:TaskOption) => r.id === this.model)+1)
                  .value(this.workerModelLabel()).constraintSize({maxWidth:'74%'}).enabled(!this.modelsBusy).id('worker-model')
                  .onSelect((i:number) => { this.model = this.workerOptions[i-1]?.id || ''; })
              }.width('100%').constraintSize({minHeight:44})
              if (this.modelsFailed) { PillAction({label:$r('app.string.retry'),onTap:() => { if (this.agent) this.loadModels(this.agent); else this.chooseWorkerDevice(this.workerDevice); }}) }
              PillAction({label:this.addingWorker ? $r('app.string.worker_add') : $r('app.string.session_collab_start'),available:!!this.agent && !!this.role.trim() && !this.modelsBusy,onTap:() => this.confirm($r('app.string.session_collab_confirm'),async () => {
                await this.finish(() => this.session!.changeCollaboration(this.agent,this.permission,false,{role:this.role,prompt:this.prompt,model:this.model,device:this.workerDevice,directory:this.workerPath,add:this.addingWorker}));
              })}).id('worker-submit')
            }
          }
          if (this.kind === 'x-usage' && this.usage) {
            PillAction({label:$r('app.string.refresh_task_usage'),onTap:() => this.run(async () => { const generation = this.generation; const usage = await this.session!.usage(true); if (generation === this.generation) { this.usage = usage; this.reset = await this.session!.resetOffer(); } })}).id('usage-refresh')
            if (this.directory) {
              OptionRow({label:$r('app.string.task_files'),value:this.directory,leadingIcon:$r('sys.symbol.folder'),control:'info-directory',action:this.openFiles})
              OptionRow({label:$r('app.string.path_copy'),value:'',control:'info-copy-path',action:() => this.run(async () => {
                await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN,this.directory));
                this.getUIContext().getPromptAction().showToast({message:$r('app.string.copied')});
              })})
            }
            if (this.reset) {
              PillAction({label:$r('app.string.quota_reset'),onTap:() => {
                const offer = this.reset!;
                this.confirm($r('app.string.quota_confirm',offer.count),async () => {
                  let outcome:string;
                  try { outcome = await this.session!.resetQuota(offer.key); }
                  catch (error) {
                    if (!this.session!.hasResetOffer(offer.key)) this.reset = await this.session!.resetOffer();
                    throw error as Error;
                  }
                  this.getUIContext().getPromptAction().showToast({message:outcome === 'reset' ? $r('app.string.quota_reset_done') : $r('app.string.quota_reset_unused')});
                  await this.load();
                });
              }}).id('info-reset-quota')
            }
            if (this.usage.cost) { this.valueRow($r('app.string.session_cost'),this.usage.cost) }
            if (this.usage.breakdown.length) {
              Text($r('app.string.usage_breakdown')).fontColor($r('app.color.ink')).fontWeight(FontWeight.Medium)
              ForEach(['conversation','additional'],(category:string) => {
                if (this.usage!.breakdown.some((r:CostLine) => r.category === category)) {
                  Text(category === 'conversation' ? $r('app.string.usage_chat') : $r('app.string.usage_extra')).fontColor($r('app.color.muted'))
                  ForEach(this.usage!.breakdown.filter((r:CostLine) => r.category === category),(r:CostLine) => {
                    this.valueRow(r.model || $r('app.string.model'),r.cost)
                    Row({space:6}) {
                      if (r.channel) { Text(r.channel).fontSize(13*this.uiScale) }
                      Text(this.costSource(r)).fontSize(13*this.uiScale)
                      Text(r.estimated ? $r('app.string.usage_estimate') : $r('app.string.usage_charged')).fontSize(13*this.uiScale)
                    }
                  })
                }
              })
            }
            if (this.usage.context) { this.valueRow($r('app.string.session_context'),this.usage.context) }
            ForEach(this.usage.contextRows,(line: UsageLine) => { this.valueRow(line.label,line.value) })
            if (this.usage.plan) { this.valueRow($r('app.string.account_plan'),this.usage.plan) }
            if (this.usage.limits.length) {
              Text(this.usage.accountOnly ? $r('app.string.account_limits') : $r('app.string.available_quota')).fontColor($r('app.color.muted')).fontSize(13*this.uiScale)
            }
            ForEach(this.usage.limits,(line: UsageLine) => { this.valueRow(usageLabel(line.label),line.value) })
            if (!this.usage.cost && !this.usage.context && !this.usage.limits.length) { Text($r('app.string.session_none')).fontColor($r('app.color.muted')) }
          }
          if (this.kind === 'x-rate') {
            if ((this.metrics?.samples?.length || 0) > 1) {
              Polyline().points(this.points()).stroke($r('app.color.ink')).strokeWidth(2).fill(Color.Transparent).width('100%').height(64)
                .onAreaChange((_a: Area,b: Area) => { this.widthVp = Number(b.width); })
            }
            this.valueRow($r('app.string.session_last_rate'),this.rate(this.metrics?.latest))
            this.valueRow($r('app.string.session_avg_rate'),this.rate(this.metrics?.average))
            this.valueRow($r('app.string.session_peak_rate'),this.rate(this.metrics?.peak))
            this.valueRow($r('app.string.session_output'),this.metrics?.output?.toLocaleString() || '—')
          }
        }
      }.width('100%').alignItems(HorizontalAlign.Start).padding({top:6,bottom:12,left:4,right:4})
    }.width('100%').height('100%').align(Alignment.Top)
  }
}
