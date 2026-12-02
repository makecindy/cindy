import { Workspace, Row as GuestRow, GuestPage } from '../services/workspace';

@Component
export struct SharedGuestPage {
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
    this.generation++;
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
      this.rows = page.rows;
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
      this.rows = [...this.rows.slice(0, boundary).filter((row: GuestRow) => !incoming.has(row.id)), ...page.rows];
    } else {
      this.loadedEarlier = false;
      this.rows = page.rows;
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
      this.rows = [...page.rows, ...this.rows.filter((row: GuestRow) => !older.has(row.id))];
      this.before = page.before || '';
      this.loadedEarlier = true;
    });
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

  build() {
    NavDestination() {
      Column({ space: 8 }) {
        if (!this.taskId) {
          TextInput({ text: this.invite, placeholder: $r('app.string.guest_invitation') })
            .id('guest-invitation').onChange((value: string) => { this.invite = value; })
          Button($r('app.string.guest_join')).id('guest-join').enabled(!this.busy && !!this.invite.trim()).onClick(() => this.openTask())
          List() {
            ForEach(this.list, (row: GuestRow) => {
              ListItem() {
                Button(row.title || $r('app.string.guest_title')).enabled(!this.busy).onClick(() => this.openTask(row.id))
              }
            }, (row: GuestRow) => row.id)
          }.layoutWeight(1)
        } else {
          List() {
            if (this.before) {
              ListItem() {
                Button($r('app.string.older')).enabled(!this.busy).onClick(() => this.earlier())
              }
            }
            ForEach(this.rows, (row: GuestRow) => {
              ListItem() {
                Text(row.title || row.detail || '').fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp).padding(8)
              }
            }, (row: GuestRow) => JSON.stringify([row.id, row.title, row.detail]))
          }.layoutWeight(1)
          Row() {
            TextInput({ text: this.draft }).layoutWeight(1).onChange((value: string) => { this.draft = value; })
            Button($r('app.string.send')).enabled(!this.busy && !!this.draft.trim()).onClick(() => this.send())
          }
        }
        Button($r('app.string.refresh')).enabled(!this.busy).onClick(() => {
          if (this.taskId) this.refreshLive(); else this.refreshList();
        })
        if (this.problem) { Text(this.problem).id('guest-error').fontColor($r('app.color.ink')) }
      }.padding(12).width('100%').height('100%').backgroundColor($r('app.color.canvas'))
    }.title(this.title || $r('app.string.guest_title')).onBackPressed(() => this.back())
  }
}
