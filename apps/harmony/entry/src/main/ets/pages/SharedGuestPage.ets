import { pasteboard } from '@kit.BasicServicesKit';
import { IconAction, OptionRow, PillAction } from './Controls';
import { ManagementListRow } from './ManagementRows';
import { MessageBody } from './TaskContent';
import { TaskQuestionHistory } from './TaskQuestionHistory';
import { titleTypography } from './titleTypography';
import { managementText } from '../services/homeManagement';
import { questionHistoryLinks } from '../services/taskQuestions';
import { Attachment, FollowUpAnswer, GuestApproval, GuestDetail, GuestMember, GuestTarget, Workspace, Row as GuestRow } from '../services/workspace';

@Component
export struct SharedGuestPage {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop locale: string = 'zh-CN';
  workspace?: Workspace;
  close: () => void = () => {};
  @Prop @Watch('lostAccess') lost: number = 0;
  @Prop @Watch('receive') incoming: number = 0;
  @Prop @Watch('refreshLive') revision: number = 0;
  @Prop stopping: boolean = false;
  @State private invite: string = '';
  @State private draft: string = '';
  @State private taskId: string = '';
  @State private title: string = '';
  @State private isGuest: boolean = true;
  @State private list: GuestRow[] = [];
  @State private rows: GuestRow[] = [];
  @State private attachments: Attachment[] = [];
  @State private approvals: GuestApproval[] = [];
  @State private armedApprovalKey: string = '';
  @State private detailInfo?: GuestDetail = undefined;
  @State private sheet: string = '';
  @State private inviteCode: string = '';
  @State private before: string = '';
  @State private busy: boolean = false;
  @State private problem: string = '';
  @State private actionProblem: string = '';
  private scroll: Scroller = new Scroller();
  @State private focused: string = '';
  private focusTimer: number = -1;
  private pendingRefresh: boolean = false;
  private pendingLink?: GuestTarget = undefined;
  private linkRevision: number = 0;
  private loadedEarlier: boolean = false;
  private generation: number = 0;

  aboutToAppear(): void {
    this.receive();
    if (!this.busy && !this.taskId) this.refreshList();
  }

  aboutToDisappear(): void {
    this.resetTask();
    this.invite = '';
  }

  private resetTask(): void {
    this.pendingLink = undefined;
    this.generation++; clearTimeout(this.focusTimer); this.focused = ''; this.armedApprovalKey = '';
    this.workspace?.guestTasks.close();
    this.taskId = '';
    this.title = '';
    this.isGuest = true;
    this.rows = [];
    this.attachments = [];
    this.approvals = [];
    this.detailInfo = undefined;
    this.sheet = '';
    this.inviteCode = '';
    this.before = '';
    this.draft = '';
    this.busy = false;
    this.loadedEarlier = false;
    this.pendingRefresh = false;
    this.actionProblem = '';
  }

  private receive(): void {
    if (this.workspace?.guestTarget) {
      const target = this.workspace.guestTarget;
      this.workspace.guestTarget = undefined;
      this.linkRevision++;
      if (this.taskId === target.id) {
        this.pendingLink = target.message ? target : undefined;
        this.followLink();
        return;
      }
      const generation = this.generation;
      const revision = this.linkRevision;
      const open = (): void => {
        if (generation !== this.generation || revision !== this.linkRevision) return;
        if (this.busy || this.taskId) this.resetTask();
        this.openTask(target.id, target);
      };
      if (this.taskId && (this.draft.length || this.attachments.length)) {
        this.getUIContext().showAlertDialog({
          message: $r('app.string.guest_switch_discard'),
          primaryButton: { value: $r('app.string.cancel'), action: () => {} },
          secondaryButton: { value: $r('app.string.guest_open'), action: open }
        });
      } else {
        open();
      }
      return;
    }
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

  private async run(work: (generation: number) => Promise<void>, live: boolean = false): Promise<void> {
    if (this.busy || !this.workspace) return;
    const generation = this.generation;
    this.busy = true;
    this.problem = '';
    if (!live) this.actionProblem = '';
    try {
      await work(generation);
    } catch (error) {
      if (generation === this.generation) this.problem = (error as Error).message;
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        if (this.pendingLink) {
          this.followLink();
        } else if (this.pendingRefresh) {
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

  private followLink(): void {
    if (this.busy || !this.pendingLink) return;
    const target = this.pendingLink;
    this.pendingLink = undefined;
    if (!target.message) return;
    const revision = this.linkRevision;
    this.run(async generation => {
      const page = await this.workspace!.guestTasks.historyForLink(target, {
        title: this.title, rows: this.rows, before: this.before
      }, () => generation === this.generation && revision === this.linkRevision);
      if (generation !== this.generation || revision !== this.linkRevision) return;
      this.loadedEarlier = true;
      this.rows = questionHistoryLinks(page.rows);
      this.before = page.before || '';
      this.focusLink(target);
    });
  }

  private focusLink(target: GuestTarget): void {
    if (!target.message) return;
    const hit = this.rows.find((row: GuestRow) => row.clientId === target.message || row.id === target.message);
    if (!hit) {
      this.problem = this.getUIContext().getHostContext()!.resourceManager.getStringByNameSync('feedback_action_unavailable');
      return;
    }
    const generation = this.generation;
    const revision = this.linkRevision;
    setTimeout(() => {
      if (this.generation === generation && this.linkRevision === revision && this.taskId === target.id) this.jumpTo(hit.id);
    }, 0);
  }

  private openTask(id?: string, expected?: GuestTarget): void {
    this.run(async generation => {
      const target = id || await this.workspace!.guestTasks.join(this.invite);
      if (generation !== this.generation) return;
      const page = await this.workspace!.guestTasks.open(target, expected);
      if (generation !== this.generation) return;
      this.taskId = target;
      this.title = page.title;
      this.isGuest = page.guest !== false;
      this.rows = questionHistoryLinks(page.rows);
      this.before = page.before || '';
      if (expected?.message) {
        this.loadedEarlier = true;
        this.focusLink(expected);
      }
      this.invite = '';
      this.attachments = [];
      const pending = await this.workspace!.guestTasks.pendingApprovals();
      if (generation === this.generation) this.approvals = pending;
    });
  }

  private async readLatest(generation: number): Promise<void> {
    const page = await this.workspace!.guestTasks.history();
    if (generation !== this.generation) return;
    const incoming = new Set<string>(page.rows.map((row: GuestRow) => row.id));
    const boundary = this.rows.findIndex((row: GuestRow) => incoming.has(row.id));
    if (this.loadedEarlier && page.before && boundary >= 0) {
      this.rows = questionHistoryLinks([...this.rows.slice(0, boundary).filter((row: GuestRow) => !incoming.has(row.id)), ...page.rows]);
    } else {
      this.loadedEarlier = false;
      this.rows = questionHistoryLinks(page.rows);
      this.before = page.before || '';
    }
    this.title = page.title;
    this.isGuest = page.guest !== false;
    const pending = await this.workspace!.guestTasks.pendingApprovals();
    if (generation === this.generation) this.approvals = pending;
  }

  private refreshLive(): void {
    if (!this.taskId) return;
    if (this.busy) { this.pendingRefresh = true; return; }
    this.run(generation => this.readLatest(generation), true);
  }

  private earlier(): void {
    if (!this.before) return;
    const cursor = this.before;
    this.run(async generation => {
      const page = await this.workspace!.guestTasks.history(cursor);
      if (generation !== this.generation) return;
      const seen = new Set<string>(this.rows.map((row: GuestRow) => row.id));
      const older = page.rows.filter((row: GuestRow) => !seen.has(row.id));
      this.loadedEarlier = true;
      this.rows = questionHistoryLinks([...older, ...this.rows]);
      this.before = page.before || '';
    });
  }

  private jumpTo(id: string): void {
    const index = this.rows.findIndex((row: GuestRow) => row.id === id);
    if (index < 0) return;
    this.scroll.scrollToIndex(index + (this.before ? 1 : 0), true, ScrollAlign.CENTER);
    this.focused = id;
    clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(() => { this.focused = ''; }, 1800);
  }

  private async followUp(row: GuestRow, drafts: FollowUpAnswer[]): Promise<void> {
    if (!this.workspace || !this.taskId) return;
    const generation = this.generation;
    await this.workspace.guestTasks.followUp(this.taskId, row.id, drafts);
    if (this.generation === generation) await this.readLatest(generation);
  }

  private send(): void {
    this.run(async generation => {
      const text = this.draft;
      const files = this.attachments.slice();
      await this.workspace!.guestTasks.send(text, undefined, files);
      if (generation !== this.generation) return;
      if (this.draft === text) this.draft = '';
      this.attachments = [];
      await this.readLatest(generation);
    });
  }

  private pickFiles(kind: string): void {
    this.sheet = '';
    this.run(async generation => {
      const added = await this.workspace!.guestTasks.pickAttachments(kind, this.attachments);
      if (generation === this.generation && added.length) {
        this.attachments = this.attachments.concat(added);
      }
    });
  }

  private openDetailSheet(): void {
    this.sheet = 'detail';
    this.inviteCode = '';
    this.run(async generation => {
      const info = await this.workspace!.guestTasks.detail(this.taskId);
      if (generation === this.generation) {
        this.detailInfo = info;
        this.isGuest = info.guest;
      }
    });
  }

  private generateInvite(): void {
    this.run(async generation => {
      const code = await this.workspace!.guestTasks.createInvite(this.taskId);
      if (generation !== this.generation) return;
      this.inviteCode = code;
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, code));
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.copied') });
    });
  }

  private confirmLeaveOrClose(): void {
    const leaving = this.isGuest;
    this.getUIContext().showAlertDialog({
      title: leaving ? $r('app.string.guest_leave') : $r('app.string.guest_stop_sharing'),
      message: leaving ? $r('app.string.guest_leave_confirm') : $r('app.string.guest_stop_sharing_confirm'),
      primaryButton: { value: $r('app.string.cancel'), action: () => {} },
      secondaryButton: {
        value: leaving ? $r('app.string.guest_leave') : $r('app.string.guest_stop_sharing'),
        action: () => {
          this.sheet = '';
          this.run(async generation => {
            if (leaving) await this.workspace!.guestTasks.leave(this.taskId);
            else await this.workspace!.guestTasks.stopSharing(this.taskId);
            if (generation !== this.generation) return;
            this.resetTask();
            this.refreshList();
          });
        }
      }
    });
  }

  private confirmRemoveMember(member: GuestMember): void {
    this.getUIContext().showAlertDialog({
      title: $r('app.string.session_share_remove', member.name),
      message: $r('app.string.session_share_remove', member.name),
      primaryButton: { value: $r('app.string.cancel'), action: () => {} },
      secondaryButton: {
        value: $r('app.string.confirm'),
        action: () => {
          this.run(async generation => {
            await this.workspace!.guestTasks.removeMember(this.taskId, member.id);
            const info = await this.workspace!.guestTasks.detail(this.taskId);
            if (generation === this.generation) this.detailInfo = info;
          });
        }
      }
    });
  }

  private resolveApproval(item: GuestApproval, approved: boolean, confirmedKey?: string): void {
    this.armedApprovalKey = '';
    this.respond(async generation => {
      const decision = this.workspace!.guestTasks.resolveApproval(item.id, approved, confirmedKey);
      this.approvals = this.workspace!.guestTasks.approvals();
      try {
        await decision;
      } finally {
        if (generation === this.generation) {
          this.approvals = this.workspace!.guestTasks.approvals();
          this.refreshLive();
        }
      }
    });
  }

  private respond(work: (generation: number) => Promise<void>): void {
    const generation = this.generation;
    this.actionProblem = '';
    work(generation).catch((error: Error) => { if (generation === this.generation) this.actionProblem = error.message; });
  }

  private back(): boolean {
    if (this.sheet) { this.sheet = ''; return true; }
    if (!this.taskId) { this.close(); return true; }
    this.resetTask();
    this.refreshList();
    return true;
  }

  @Builder
  headerMenus() {
    Row({ space: 4 }) {
      if (this.taskId) {
        if (!this.stopping) {
          IconAction({ icon: $r('sys.symbol.stop_circle'), label: $r('app.string.stop'), controlId: 'guest-stop',
            onTap: () => this.respond(() => this.workspace!.guestTasks.stop()) })
        }
        IconAction({ icon: $r('sys.symbol.ellipsis_circle'), label: $r('app.string.more_actions'), controlId: 'guest-detail',
          available: !this.busy, onTap: () => this.openDetailSheet() })
      }
      IconAction({ icon: $r('sys.symbol.arrow_clockwise'), label: $r('app.string.refresh'), controlId: 'guest-refresh',
        available: !this.busy, onTap: () => { if (this.taskId) this.refreshLive(); else this.refreshList(); } })
    }.margin({ right: 8 })
  }

  @Builder
  sheetBody() {
    if (this.sheet === 'attach') {
      Column({ space: 6 }) {
        OptionRow({ label: $r('app.string.photo'), value: '', leadingIcon: $r('sys.symbol.picture'), control: 'guest-attach-image',
          action: () => this.pickFiles('image') })
        OptionRow({ label: $r('app.string.file'), value: '', leadingIcon: $r('sys.symbol.folder'), control: 'guest-attach-file',
          action: () => this.pickFiles('file') })
      }.width('100%').padding(16)
    } else {
      Scroll() {
        Column({ space: 12 }) {
          Text(this.detailInfo?.title || this.title || $r('app.string.guest_title'))
            .fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%')
          if (this.detailInfo?.owner) {
            OptionRow({ label: $r('app.string.guest_create_invite'), value: '', leadingIcon: $r('sys.symbol.link'),
              control: 'guest-create-invite', action: () => this.generateInvite() })
            if (this.inviteCode) {
              Text(this.inviteCode).fontSize(13 * this.uiScale).fontFamily('monospace').fontColor($r('app.color.muted'))
                .copyOption(CopyOptions.InApp).width('100%').padding(10).backgroundColor($r('app.color.chip')).borderRadius(8)
            }
          }
          Divider().strokeWidth('1px').color($r('app.color.line'))
          Text($r('app.string.guest_members', this.detailInfo?.members.length || 0))
            .fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).width('100%')
          if (this.detailInfo?.members.length) {
            ForEach(this.detailInfo.members, (member: GuestMember) => {
              Row({ space: 8 }) {
                Text(member.name).fontSize(15 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
                if (this.detailInfo?.owner) {
                  IconAction({ icon: $r('sys.symbol.xmark'), label: $r('app.string.session_share_remove', member.name),
                    controlId: 'guest-remove-' + member.id, available: !this.busy, onTap: () => this.confirmRemoveMember(member) })
                }
              }.width('100%').padding({ top: 4, bottom: 4 })
            }, (member: GuestMember) => member.id)
          } else {
            Text($r('app.string.guest_members_empty')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
          }
          Divider().strokeWidth('1px').color($r('app.color.line'))
          Button(this.isGuest ? $r('app.string.guest_leave') : $r('app.string.guest_stop_sharing'), { type: ButtonType.Normal })
            .id('guest-leave-action').width('100%').constraintSize({ minHeight: 48 }).borderRadius(12)
            .fontSize(15 * this.uiScale).fontColor($r('app.color.danger')).backgroundColor($r('app.color.chip'))
            .enabled(!this.busy).onClick(() => this.confirmLeaveOrClose())
        }.width('100%').padding(16)
      }.width('100%').height('100%')
    }
  }

  build() {
    NavDestination() {
      Column() {
        if (!this.taskId) {
          Row({ space: 8 }) {
            TextInput({ text: this.invite, placeholder: $r('app.string.guest_invitation') })
              .id('guest-invitation').layoutWeight(1).fontSize(16 * this.uiScale).backgroundColor($r('app.color.chip'))
              .fontColor($r('app.color.ink')).onChange((value: string) => { this.invite = value; })
            PillAction({ label: $r('app.string.guest_join'), prominent: true, available: !this.busy && !!this.invite.trim(), onTap: () => this.openTask() })
              .id('guest-join')
          }.width('100%').padding({ left: 16, right: 16, top: 12, bottom: 12 })
          List() {
            ForEach(this.list, (row: GuestRow, i: number) => {
              ListItem() {
                ManagementListRow({ title: row.title || $r('app.string.guest_title'), icon: $r('sys.symbol.person_2'), chevron: true,
                  active: !this.busy, control: 'guest-task-' + row.id, open: () => this.openTask(row.id) })
              }.margin({ left: 16, right: 16 }).borderRadius({ topLeft: i === 0 ? 16 : 0, topRight: i === 0 ? 16 : 0,
                bottomLeft: i === this.list.length - 1 ? 16 : 0, bottomRight: i === this.list.length - 1 ? 16 : 0 }).clip(true)
            }, (row: GuestRow, i: number) => JSON.stringify([row.id, row.title, i, this.list.length]))
            if (!this.list.length && !this.busy && !this.problem) {
              ListItem() { Text(managementText(this.locale, 'joinedEmpty')).fontSize(15 * this.uiScale).fontColor($r('app.color.muted')).padding(16) }
            }
          }.id('guest-list').width('100%').layoutWeight(1).scrollBar(BarState.Auto)
            .divider({ strokeWidth: '1px', color: $r('app.color.line'), startMargin: 32, endMargin: 32 }).contentEndOffset(24)
        } else {
          if (this.approvals.length) {
            Column({ space: 8 }) {
              ForEach(this.approvals, (item: GuestApproval) => {
                Column({ space: 6 }) {
                  Text(this.armedApprovalKey && item.approvalKey === this.armedApprovalKey ? $r('app.string.review_risk') : item.title)
                    .fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%')
                  if (this.armedApprovalKey && item.approvalKey === this.armedApprovalKey) {
                    Text($r('app.string.risk_notice')).fontSize(13 * this.uiScale).fontWeight(FontWeight.Bold).fontColor($r('app.color.warning')).width('100%')
                  }
                  if (item.risk) {
                    Text(item.risk).fontSize(13 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.warning')).width('100%')
                  }
                  if (item.detail) {
                    Text(item.detail).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).maxLines(3).textOverflow({ overflow: TextOverflow.Ellipsis }).width('100%')
                  }
                  Row({ space: 8 }) {
                    PillAction({ label: $r('app.string.reject'), onTap: () => this.resolveApproval(item, false) })
                    PillAction({
                      label: item.approvalKey && this.armedApprovalKey === item.approvalKey ? $r('app.string.confirm_risk') : $r('app.string.approve'),
                      prominent: true,
                      onTap: () => {
                        if (item.approvalKey && this.armedApprovalKey !== item.approvalKey) {
                          this.armedApprovalKey = item.approvalKey;
                          return;
                        }
                        this.resolveApproval(item, true, item.approvalKey ? this.armedApprovalKey : undefined);
                      },
                    })
                  }.width('100%')
                }.width('100%').padding(12).backgroundColor($r('app.color.panel')).borderRadius(12)
                  .border({ width: '1px', color: $r('app.color.line') })
              }, (item: GuestApproval) => item.id + '|' + (item.approvalKey || ''))
            }.width('100%').padding({ left: 16, right: 16, top: 8 })
          }
          List({ scroller: this.scroll }) {
            if (this.before) { ListItem() { PillAction({ label: $r('app.string.older'), available: !this.busy, onTap: () => this.earlier() }).margin({ left: 16, top: 8, bottom: 8 }) } }
            ForEach(this.rows, (row: GuestRow) => {
              ListItem() {
                if (row.questionHistory) {
                  Column() { TaskQuestionHistory({ receipt: row.questionHistory, rowId: row.id, writable: !this.busy,
                    submit: (drafts: FollowUpAnswer[]) => this.followUp(row, drafts), jump: (target: string) => this.jumpTo(target) }) }.padding({ left: 16, right: 16, top: 6, bottom: 6 })
                } else {
                  Column({ space: 4 }) {
                    if (row.sender || row.role === 'user') {
                      Text(row.sender || $r('app.string.role_user')).fontSize(12 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted'))
                    }
                    MessageBody({ value: row.title || row.detail || '', messageKey: 'guest-' + row.id, linked: true })
                  }.width('100%').alignItems(HorizontalAlign.Start).padding({ left: 16, right: 16, top: 8, bottom: 8 })
                    .backgroundColor(row.role === 'user' ? $r('app.color.chip') : Color.Transparent).borderRadius(10)
                }
              }.borderWidth(this.focused === row.id ? 1 : 0).borderRadius(8).borderColor($r('app.color.muted'))
            }, (row: GuestRow) => JSON.stringify([row.id, row.title, row.detail, row.sender, row.questionHistory]))
          }.width('100%').layoutWeight(1).scrollBar(BarState.Auto)
          if (this.attachments.length) {
            Scroll() {
              Row({ space: 6 }) {
                ForEach(this.attachments, (file: Attachment) => {
                  Row({ space: 4 }) {
                    Text(file.name).fontSize(12 * this.uiScale).fontColor($r('app.color.ink')).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).constraintSize({ maxWidth: 140 })
                    IconAction({ icon: $r('sys.symbol.xmark'), label: $r('app.string.remove_file', file.name), controlId: 'guest-rm-file-' + file.id,
                      available: !this.busy, onTap: () => { this.attachments = this.attachments.filter((f: Attachment) => f.id !== file.id); } })
                  }.padding({ left: 10, right: 4, top: 2, bottom: 2 }).backgroundColor($r('app.color.chip')).borderRadius(12)
                }, (file: Attachment) => file.id)
              }.padding({ left: 16, right: 16, top: 6 })
            }.scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off).width('100%')
          }
          if (this.stopping) {
            Text($r('app.string.stopping')).id('guest-stopping').width('100%').padding({ left: 16, right: 16, top: 6 })
              .fontSize(14 * this.uiScale).fontColor($r('app.color.muted'))
          }
          Row({ space: 8 }) {
            IconAction({ icon: $r('sys.symbol.plus'), label: $r('app.string.add_file'), controlId: 'guest-add-file',
              available: !this.busy, onTap: () => { this.sheet = 'attach'; } })
            TextInput({ text: this.draft, placeholder: $r('app.string.message') }).layoutWeight(1).fontSize(16 * this.uiScale)
              .fontColor($r('app.color.ink')).backgroundColor($r('app.color.panel')).onChange((value: string) => { this.draft = value; })
            PillAction({ label: $r('app.string.send'), prominent: true, available: !this.busy && (!!this.draft.trim() || this.attachments.length > 0), onTap: () => this.send() })
          }.width('100%').padding({ left: 12, right: 16, top: 8, bottom: 8 })
        }
        if (this.problem || this.actionProblem) { Text(this.problem || this.actionProblem).id('guest-error').width('100%').padding(12).fontSize(14 * this.uiScale).fontColor($r('app.color.danger')) }
      }.width('100%').height('100%').backgroundColor($r('app.color.canvas'))
        .bindSheet(!!this.sheet, this.sheetBody(), {
          height: this.sheet === 'attach' ? SheetSize.FIT_CONTENT : SheetSize.MEDIUM,
          dragBar: true, showClose: true, backgroundColor: $r('app.color.panel'),
          onWillDismiss: (event: DismissSheetAction) => { this.sheet = ''; event.dismiss(); }
        })
    }.title(this.title || this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.guest_title').id),
      titleTypography(this.uiScale, $r('app.color.canvas'))).menus(this.headerMenus()).onBackPressed(() => this.back())
  }
}
