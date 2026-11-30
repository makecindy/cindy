import { pasteboard } from '@kit.BasicServicesKit';
import { TaskActions, TaskOption, ProjectDir, ProjectProfile, GoalState, SharingState, SessionUsage, UsageLine, CollaborationState } from '../services/taskActions';
import { RunMetrics } from '../services/workspace';
import { OptionRow, ChoiceRow, PillAction, IconAction } from './Controls';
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
  close: () => void = () => {};
  insertPlugin: (value: string) => void = () => {};
  @State private busy: boolean = false;
  @State private failure: string = '';
  @State private rows: TaskOption[] = [];
  @State private profile?: ProjectProfile = undefined;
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
  private generation: number = 0;

  aboutToAppear(): void { this.load(); }
  aboutToDisappear(): void { this.generation++; }
  private swatch(name:string):ResourceColor | undefined {
    if (!name || name==='none') return undefined;
    try { return this.getUIContext().getHostContext()!.resourceManager.getColorByNameSync('tag_'+name); } catch { return undefined; }
  }
  private async load(): Promise<void> {
    const generation = ++this.generation;
    const session = this.session;
    if (!session) return;
    this.busy = true; this.failure = ''; this.rows = []; this.profile = undefined; this.goal = undefined;
    this.sharing = undefined; this.collab = undefined; this.usage = undefined; this.path = ''; this.name = '';
    try {
      if (['x-sides', 'x-move', 'x-tags', 'x-plugins'].includes(this.kind)) {
        const rows = this.kind === 'x-sides' ? await session.sides() : this.kind === 'x-move' ? await session.moves() :
          this.kind === 'x-tags' ? await session.tags() : await session.plugins();
        if (generation === this.generation) this.rows = rows;
      } else if (this.kind === 'x-project') {
        const profile = await session.project();
        if (generation === this.generation) { this.profile = profile; this.name = profile.name; this.icon = profile.icon; this.dirs = profile.directories; }
      } else if (this.kind === 'x-share') {
        const state = await session.sharing('state');
        if (generation === this.generation) this.sharing = state;
      } else if (this.kind === 'x-goal') {
        const goal = await session.goal('read','');
        if (generation === this.generation) { this.goal = goal; this.name = goal.title || this.draft; }
      } else if (this.kind === 'x-collab') {
        const state = await session.collaboration();
        if (generation === this.generation) { this.collab = state; this.agent = state.agents[0] || ''; }
      } else if (this.kind === 'x-usage') {
        const usage = await session.usage();
        if (generation === this.generation) this.usage = usage;
      }
    } catch (err) { if (generation === this.generation) this.failure = (err as Error).message; }
    finally { if (generation === this.generation) this.busy = false; }
  }
  private async run(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    const generation = this.generation;
    this.busy = true; this.failure = '';
    try { await action(); } catch (err) { if (generation === this.generation) this.failure = (err as Error).message; }
    finally { if (generation === this.generation) this.busy = false; }
  }
  private confirm(message: Resource, action: () => Promise<void>): void {
    const generation = this.generation;
    this.getUIContext().showAlertDialog({ message, primaryButton:{ value:$r('app.string.cancel'), action:() => {} },
      secondaryButton:{ value:$r('app.string.session_review_action'), action:() => { if (generation === this.generation) this.run(action); } } });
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
    PillAction({ label:$r('app.string.save'), prominent:true, onTap:() => this.run(async () => {
      await this.session!.saveProject(this.name,this.icon,this.dirs); this.close();
    }) })
  }
  @Builder
  goalForm() {
    if (!this.goal?.title) {
      TextArea({text:this.name,placeholder:$r('app.string.session_goal_text')}).id('goal-text').onChange((v: string) => { this.name = v; })
      PillAction({label:$r('app.string.session_start_goal'),prominent:true,available:!!this.name.trim(),
        onTap:() => this.run(async () => { this.goal = await this.session!.goal('set',this.name); this.close(); })})
    } else {
      Text(this.goal!.title).fontColor($r('app.color.ink')).fontSize(16 * this.uiScale)
      if (this.goal!.state === 'active' || this.goal!.state === 'paused') {
        PillAction({label:this.goal!.state === 'active' ? $r('app.string.pause') : $r('app.string.resume'),onTap:() => this.run(async () => {
          this.goal = await this.session!.goal(this.goal!.state === 'active' ? 'pause':'resume','');
        })})
      }
      PillAction({label:$r('app.string.session_clear_goal'),onTap:() => this.confirm($r('app.string.session_clear_goal'),async () => { this.goal = await this.session!.goal('clear',''); this.name = ''; })})
    }
  }
  build() {
    Scroll() {
      Column({space:8}) {
        if (this.busy) { LoadingProgress().height(28).width(28).alignSelf(ItemAlign.Center) }
        if (this.failure) {
          Text(this.failure).fontColor($r('app.color.muted')).fontSize(14 * this.uiScale)
          PillAction({ label:$r('app.string.retry'), onTap:() => this.load() })
        }
        if (!this.busy && !this.failure) {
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
          ForEach(this.rows,(row: TaskOption) => {
            if (this.kind === 'x-tags') {
              ChoiceRow({label:row.title,swatch:this.swatch(row.detail || ''),selected:!!row.selected,multi:true,control:'tag-' + row.id,action:() => this.run(async () => {
                await this.session!.tag(row.id,!row.selected); this.rows = await this.session!.tags();
              })})
            } else {
              OptionRow({label:row.title || $r('app.string.session_sides'),value:row.detail || '',control:'session-option-' + row.id,action:() => {
                if (this.kind === 'x-move') this.move(row.id);
                if (this.kind === 'x-sides') this.run(() => this.session!.openSide(row.id));
                if (this.kind === 'x-plugins') { this.insertPlugin(row.id); this.close(); }
              }})
            }
          },(row: TaskOption) => row.id + (row.selected ? '1':'0'))
          if (!this.rows.length && ['x-tags','x-plugins'].includes(this.kind)) { Text($r('app.string.session_empty')).fontColor($r('app.color.muted')) }
          if (this.kind === 'x-project' && this.profile) { this.projectForm() }
          if (this.kind === 'x-goal' && this.goal) { this.goalForm() }
          if (this.kind === 'x-share' && this.sharing) {
            Text($r('app.string.session_share_consent')).fontColor($r('app.color.muted'))
            if (this.sharing.active) {
              ForEach(this.sharing.members || [],(name: string) => { Text(name).fontColor($r('app.color.ink')) })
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
            if (this.collab.active) {
              PillAction({label:$r('app.string.session_collab_stop'),onTap:() => this.confirm($r('app.string.session_collab_stop_confirm'),async () => {
                await this.session!.changeCollaboration('','',true); this.close();
              })})
            } else {
              ForEach(this.collab.agents,(agent: string) => { ChoiceRow({label:agent,selected:this.agent === agent,group:'worker-engine',action:() => { this.agent = agent; }}) })
              ForEach(['auto','bypassPermissions'],(mode: string) => { ChoiceRow({label:permissionLabel(mode),selected:this.permission === mode,group:'worker-permission',action:() => { this.permission = mode; }}) })
              PillAction({label:$r('app.string.session_collab_start'),available:!!this.agent,onTap:() => this.confirm($r('app.string.session_collab_confirm'),async () => {
                await this.session!.changeCollaboration(this.agent,this.permission,false); this.close();
              })})
            }
          }
          if (this.kind === 'x-usage' && this.usage) {
            if (this.usage.cost) { this.valueRow($r('app.string.session_cost'),this.usage.cost) }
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
