import { pasteboard } from '@kit.BasicServicesKit';
import { Companion, GroupMember, GroupProfile, Row as GroupRow, Workspace } from '../services/workspace';
import { GroupEdit, GroupInvitation, GroupManagement, GroupOption } from '../services/groupManagement';
import { DirectoryMember, GroupControl, groupProblem, groupChoices, groupControls, groupDirectory, groupText, transferCandidates } from '../services/groupSettings';
import { CompanionAvatar, companionPortraitKey } from './CompanionAvatar';
import { ChoiceRow, OptionRow, PillAction } from './Controls';
import { MemberListSource } from './MemberListSource';

export function groupSectionTitle(section: string, locale: string, profile?: GroupProfile, target?: string): string {
  switch (section) {
    case 'edit': return groupText(locale, 'editTitle');
    case 'nickname': return groupText(locale, 'myProfile');
    case 'manage': return groupText(locale, 'manage');
    case 'requests': return groupText(locale, 'joinRequestsTitle');
    case 'inviteBot': return groupText(locale, 'inviteBotsItem');
    case 'transferLeave': return groupText(locale, 'transferLeaveTitle');
    case 'mentions': return groupText(locale, 'mask.catchup.title');
    case 'access': return groupText(locale, 'companionTitle', { name: profile?.members.find((m: GroupMember) => m.id === target)?.title || '' });
    default: return groupText(locale, 'settings.title');
  }
}

@Component
export struct GroupProfilePage {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop group: Companion = { key: '', id: '', host: '', title: '', avatar: '' };
  @Prop @Watch('syncProfile') profile?: GroupProfile = undefined;
  @Prop loading: boolean = false;
  @Prop older: boolean = false;
  @Prop thread: boolean = false;
  @Prop locale: string = 'zh-CN';
  section: string = '';
  target: string = '';
  workspace?: Workspace;
  load: (member: Companion, visible: () => boolean) => Promise<string> = async () => '';
  retry: () => void = () => {};
  openTopic: (id: string) => void = () => {};
  openSection: (section: string, target: string) => void = () => {};
  saving: (busy: boolean) => void = () => {};

  private panel?: GroupManagement;
  private alive: boolean = false;
  private source = new MemberListSource<DirectoryMember>();
  private search: (query: string) => DirectoryMember[] = () => [];
  private baseName: string = '';
  private baseTopic: string = '';
  private baseDescription: string = '';
  private revision?: number;
  @State private busy: boolean = false;
  @State private reading: boolean = false;
  @State private loadFailed: boolean = false;
  @State private problem: string = '';
  @State private savingNotifications: boolean = false;
  @State private controlsVersion: number = 0;
  @State private membersTab: boolean = false;
  @State private matchCount: number = 0;
  @State private actions: string[] = [];
  @State private me?: GroupMember = undefined;
  @State private buddy?: GroupMember = undefined;
  @State private mine: DirectoryMember[] = [];
  @State private selected: string = '';
  @State private draftName: string = '';
  @State private draftTopic: string = '';
  @State private draftDescription: string = '';
  @State private nickname: string = '';
  @State private query: string = '';
  @State private items: GroupOption[] = [];
  @State private before: string = '';
  @State private invitation?: GroupInvitation = undefined;

  private t(key: string): string { return groupText(this.locale, key); }
  private named(key: string, name: string): string { return groupText(this.locale, key, { name }); }

  aboutToAppear(): void {
    this.alive = true;
    this.panel = this.workspace?.groupSettings(this.group.key);
    if (this.section === 'topics') this.topics = this.workspace?.roomTopics() || [];
    this.syncProfile();
    this.draftName = this.baseName = this.profile?.title || this.group.title;
    this.draftTopic = this.baseTopic = this.profile?.topic || '';
    this.draftDescription = this.baseDescription = this.profile?.description || '';
    this.revision = this.profile?.revision;
    this.nickname = this.me?.nickname || '';
    if (!this.section && !this.group.host && this.panel) this.read();
    if (this.section === 'requests' || this.section === 'mentions' || this.section === 'inviteBot') this.read();
    if (this.section === 'transferLeave' && this.profile) this.selected = transferCandidates(this.profile)[0]?.id || '';
  }

  aboutToDisappear(): void {
    this.alive = false;
    if (this.busy) this.saving(false);
  }

  private syncProfile(): void {
    this.actions = this.panel ? groupChoices(this.profile) : [];
    this.me = this.profile?.members.find((m: GroupMember) => m.id === this.profile?.self);
    this.buddy = this.profile?.members.find((m: GroupMember) => m.id === this.target && m.owned && !m.assistant && m.kind === 'bot');
    if (!this.section) {
      this.search = groupDirectory(this.profile, this.locale);
      const members = this.search('');
      if (this.query) this.filter(this.query);
      else { this.source.replace(members); this.matchCount = members.length; }
      this.mine = members.filter((m: DirectoryMember) => !!m.owned && !m.assistant && m.kind === 'bot');
      if (!this.actions.includes('invite') || (this.invitation?.publicAddress &&
        (!this.profile?.publicAddress || !this.invitation.link.endsWith('/g/' + this.profile.publicAddress)))) this.invitation = undefined;
    } else if (this.profile && !this.allowedSection()) {
      this.openSection('', '');
    }
  }

  private allowedSection(): boolean {
    if (this.section === 'topics') return !this.thread && !this.group.host;
    if (this.section === 'access') return !!this.buddy && groupChoices(this.profile, this.target).includes('access');
    return this.actions.includes(this.section);
  }

  private filter(query: string): void {
    this.query = query;
    const matches = this.search(query);
    this.source.replace(matches);
    this.matchCount = matches.length;
  }

  private async read(more: boolean = false): Promise<void> {
    if (!this.panel || this.reading) return;
    this.reading = true;
    this.loadFailed = false;
    this.problem = '';
    try {
      if (this.section && (!this.profile || this.profile.settingsStale)) await this.panel.refresh();
      if (!this.alive) return;
      if (this.section === 'requests') {
        const requests = await this.panel.requests();
        if (this.alive) this.items = requests;
      } else if (this.section === 'inviteBot') this.items = this.panel.invitees();
      else if (this.section === 'mentions') {
        const page = await this.panel.mentions(more ? this.before : '');
        if (!this.alive) return;
        this.items = more ? this.items.concat(page.rows) : page.rows;
        this.before = page.before;
      } else if (!this.section) await this.panel.refresh();
    } catch {
      if (this.alive) this.loadFailed = true;
    } finally {
      if (this.alive) this.reading = false;
    }
  }

  private locked(): boolean { return this.busy || this.reading || this.loadFailed || !!this.profile?.settingsStale || !this.panel; }

  private async write(work: (panel: GroupManagement) => Promise<void>, close: boolean = false): Promise<void> {
    if (!this.alive || this.locked() || !this.panel) return;
    this.busy = true;
    this.saving(true);
    this.problem = '';
    try {
      await work(this.panel);
      if (this.alive && close) this.openSection('', '');
    } catch (error) {
      if (this.alive) {
        this.problem = groupProblem(this.locale, error as Error, this.savingNotifications);
        try { this.getUIContext().getPromptAction().showToast({ message: this.problem }); } catch {}
        if (this.section === 'edit' && this.problem === this.t('settings.conflict')) this.revision = this.panel.revision();
        this.controlsVersion++;
      }
    } finally {
      if (this.alive) { this.busy = false; this.savingNotifications = false; this.saving(false); }
    }
  }

  private save(action: string, target: string = '', value: string = '', close: boolean = false): void {
    this.write((panel: GroupManagement) => panel.save(action, target, value), close);
  }

  private saveEdit(): void {
    if (this.section === 'nickname') {
      if (this.nickname.trim() === (this.me?.nickname || '')) this.openSection('', '');
      else this.save('nickname', '', this.nickname, true);
      return;
    }
    const draft: GroupEdit = { name: this.draftName, topic: this.draftTopic, description: this.draftDescription,
      baseName: this.baseName, baseTopic: this.baseTopic, baseDescription: this.baseDescription, revision: this.revision };
    this.write((panel: GroupManagement) => panel.save('edit', '', '', draft), true);
  }

  private confirm(title: ResourceStr, message: string, label: ResourceStr, perform: () => void): void {
    const key = this.group.key;
    this.getUIContext().showAlertDialog({ title, message,
      primaryButton: { value: $r('app.string.cancel'), action: () => { this.controlsVersion++; } },
      secondaryButton: { value: label, action: () => { if (this.alive && this.group.key === key) perform(); } },
      cancel: () => { this.controlsVersion++; } });
  }

  private lifecycle(action: string): void {
    if (action === 'transferLeave') { this.openSection(action, ''); return; }
    const label = this.t('lifecycle.' + action);
    this.confirm(label, this.t('lifecycle.' + action + 'Note'), label, () => this.save(action));
  }

  private memberAction(action: string, m: GroupMember): void {
    if (action === 'access') { this.openSection('access', m.id); return; }
    if (action === 'remove') {
      const mine = m.owned && m.kind === 'bot';
      const hint = mine ? groupText(this.locale, 'removeOwnHint', { name: m.title, group: this.group.title }) : this.t('removeHint');
      this.confirm(this.named('removeTitle', m.title), hint, this.t(mine ? 'removeOwn' : 'settings.remove'),
        () => this.save('remove', m.id, '', this.section === 'access'));
    } else if (action === 'transfer') {
      this.confirm(this.named('transferTitle', m.title), this.t('transferHint'), this.t('transfer'), () => this.save('transfer', m.id));
    } else this.save(action, m.id);
  }

  private async copyInvite(): Promise<void> {
    const link = this.invitation?.link;
    if (!link) return;
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, link));
      if (this.alive) this.getUIContext().getPromptAction().showToast({ message: this.t('copied') });
    } catch { if (this.alive) this.problem = this.t('copyFailed'); }
  }

  private setControl(row: GroupControl, value: string): void {
    if (value === row.value && !(row.id === 'notificationMode' && this.profile?.notificationModeInherited)) return;
    const apply = (): void => {
      if (this.locked()) return;
      this.savingNotifications = row.id === 'notificationMode';
      this.save('control', row.id, value);
    };
    if (row.id === 'chatMode' && value === 'true' && this.profile?.replyMode === 'all') {
      this.confirm(this.t('settings.topicModeSwitchTitle'), this.t('settings.topicModeSwitchMessage'), this.t('settings.topicModeSwitchConfirm'), apply);
    } else if (row.id === 'joinScope' && value === 'org_only') {
      const count = this.profile?.members.filter((m: GroupMember) => m.kind === 'human' && m.external === true).length || 0;
      const note = [count ? groupText(this.locale, 'joinScopeOrgOnlyExistingExternal', { count }) : '',
        this.profile?.publicAddress ? this.t('joinScopeOrgOnlyDisablePublicAddress') : ''].filter((part: string) => !!part).join('\n\n');
      if (note) this.confirm(this.t('joinScopeOrgOnlyConfirmTitle'), note, this.t('joinScopeOrgOnly'), apply);
      else apply();
    } else apply();
  }

  @Builder
  heading(label: ResourceStr) {
    Text(label).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted'))
      .padding({ top: 16, bottom: 8, left: 4 }).width('100%')
  }

  @Builder
  note(label: ResourceStr) {
    Text(label).fontSize(13 * this.uiScale).lineHeight(19 * this.uiScale).fontColor($r('app.color.muted'))
      .padding({ top: 6, bottom: 6, left: 4, right: 4 }).width('100%')
  }

  @Builder
  portrait(member: Companion, size: number) {
    ForEach([member], (row: Companion) => {
      CompanionAvatar({ row, portraitSize: size, load: this.load })
    }, (row: Companion) => companionPortraitKey(row))
  }

  @Builder
  actionRow(label: ResourceStr, id: string, perform: () => void, danger: boolean = false) {
    Button({ type: ButtonType.Normal }) {
      Text(label).width('100%').fontSize(16 * this.uiScale).fontColor(danger ? $r('app.color.danger') : $r('app.color.ink'))
    }.id('group-' + id).constraintSize({ minHeight: 52 }).width('100%').padding({ left: 14, right: 14 })
      .backgroundColor($r('app.color.panel')).borderRadius(12).enabled(!this.locked()).onClick(perform)
  }

  @Builder
  avatarMenu(picture: boolean) {
    Menu() {
      MenuItem({ content: this.t(picture ? 'changeGroupPicture' : 'changeAvatar') }).onClick(() => {
        this.write(async (panel: GroupManagement) => { await panel.pickAvatar(picture); });
      })
      if (picture ? !!this.group.cloudImage : !!this.me?.customAvatar) {
        MenuItem({ content: this.t(picture ? 'resetGroupPicture' : 'resetAvatar') }).onClick(() => this.save(picture ? 'picture' : 'avatar'))
      }
    }
  }

  @Builder
  inviteMenu() {
    Menu() {
      if (!this.group.host) {
        MenuItem({ content: this.t('inviteFriendsItem') }).enabled(this.actions.includes('invite'))
          .onClick(() => this.write(async (panel: GroupManagement) => {
            const result = await panel.invite();
            if (this.alive) this.invitation = result;
          }))
      }
      MenuItem({ content: this.t('inviteBotsItem') }).enabled(this.actions.includes('inviteBot'))
        .onClick(() => this.openSection('inviteBot', ''))
    }
  }

  @Builder
  header() {
    Row({ space: 12 }) {
      if (this.actions.includes('picture')) {
        Button({ type: ButtonType.Normal }) {
          Stack({ alignContent: Alignment.BottomEnd }) {
            this.portrait(this.group, 56)
            SymbolGlyph($r('sys.symbol.camera')).fontSize(14).fontColor([$r('app.color.ink')]).padding(4)
              .backgroundColor($r('app.color.chip')).borderRadius(12)
          }
        }.id('group-change-picture').backgroundColor(Color.Transparent).padding(0).enabled(!this.locked())
          .accessibilityText(this.t('changeGroupPicture')).bindMenu(this.avatarMenu(true))
      } else { this.portrait(this.group, 56) }
      Column({ space: 4 }) {
        Text(this.profile?.title || this.group.title).id('group-profile-name').fontSize(20 * this.uiScale)
          .fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).maxLines(3).textOverflow({ overflow: TextOverflow.Ellipsis })
        if (this.profile) {
          Text(groupText(this.locale, this.profile.members.length === 1 ? 'memberCountOne' : 'memberCount', { count: this.profile.members.length }) +
            (this.me?.role === 'owner' ? ' · ' + this.t('youAreOwner') : this.me?.role === 'admin' ? ' · ' + this.t('youAreAdmin') : ''))
            .id('group-member-count').fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
        }
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
      if (!this.group.host && (this.actions.includes('invite') || this.actions.includes('inviteBot') || this.actions.includes('nickname'))) {
        Button({ type: ButtonType.Normal }) {
          Row({ space: 4 }) {
            SymbolGlyph($r('sys.symbol.person_badge_plus')).fontSize(17).fontColor([$r('app.color.ink')])
            Text(this.t('inviteEntry')).fontSize(15 * this.uiScale).fontColor($r('app.color.ink'))
          }
        }.padding({ left: 8, right: 8 }).id('group-invite').constraintSize({ minHeight: 44 }).backgroundColor(Color.Transparent)
          .accessibilityText(this.t('inviteEntry')).enabled(!this.locked()).bindMenu(this.inviteMenu())
      }
    }.width('100%').padding({ top: 12, bottom: 12 })
  }

  @Builder
  tabs() {
    Row({ space: 4 }) {
      this.tab(false, this.t('tabSettings'))
      this.tab(true, this.t('settings.members') + ' ' + (this.profile?.members.length || 0))
    }.padding(4).borderRadius(14).width('100%').backgroundColor($r('app.color.chip')).margin({ bottom: 8 })
  }

  @Builder
  tab(members: boolean, label: string) {
    Button(label, { type: ButtonType.Normal }).id(members ? 'group-tab-members' : 'group-tab-settings')
      .layoutWeight(1).height(40).borderRadius(11).fontSize(15 * this.uiScale)
      .fontWeight(this.membersTab === members ? FontWeight.Medium : FontWeight.Regular).fontColor($r('app.color.ink'))
      .backgroundColor(this.membersTab === members ? $r('app.color.panel') : Color.Transparent)
      .accessibilityDescription(this.membersTab === members ? $r('app.string.choice_selected') : $r('app.string.choice_unselected'))
      .onClick(() => { this.membersTab = members; })
  }

  @Builder
  inviteContent(invite: GroupInvitation) {
    Column({ space: 6 }) {
      Text(invite.link).width('100%').fontColor($r('app.color.ink')).fontSize(14 * this.uiScale).copyOption(CopyOptions.LocalDevice)
      this.note(invite.publicAddress ? this.t('publicAddressHint') : invite.reusable ? this.t('reusableLink') :
        groupText(this.locale, 'singleUseUntil', { date: new Date(invite.expiresAt || '').toLocaleString(this.locale) }))
      Row({ space: 8 }) {
        PillAction({ label: this.t('copy'), onTap: () => this.copyInvite() })
        if (!invite.publicAddress) {
          PillAction({ label: $r('app.string.group_revoke_invite'), available: !this.locked(), onTap: () => {
            this.write(async (panel: GroupManagement) => { await panel.revoke(invite.link); this.invitation = undefined; });
          } }).id('group-revoke-invite')
        }
        PillAction({ label: this.t('close'), available: !this.busy, onTap: () => { this.invitation = undefined; } })
      }.width('100%')
    }.padding(12).borderRadius(12).backgroundColor($r('app.color.panel')).width('100%')
  }

  @Builder
  controlMenu(row: GroupControl) {
    Menu() {
      ForEach(row.options, (option: GroupOption) => {
        MenuItem({ content: option.title }).selectIcon(true)
          .selected(row.value === option.id && !(row.id === 'notificationMode' && this.profile?.notificationModeInherited))
          .onClick(() => this.setControl(row, option.id))
      }, (option: GroupOption) => option.id)
    }
  }

  @Builder
  controls(personal: boolean) {
    ForEach(groupControls(this.profile, this.locale, personal), (row: GroupControl) => {
      if (row.id === 'mentions') { this.mentionsRow() }
      else { this.control(row) }
    }, (row: GroupControl) => JSON.stringify(row))
  }

  @Builder
  control(row: GroupControl) {
    if (row.section) { this.heading(row.section) }
    if (row.checked !== undefined) {
      Row({ space: 12 }) {
        Text(row.label).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
        ForEach([this.controlsVersion], (_version: number) => {
          Toggle({ type: ToggleType.Switch, isOn: row.checked }).id('group-' + row.id + '-switch')
            .accessibilityText(row.label).enabled(!this.locked()).selectedColor($r('app.color.action'))
            .onChange((on: boolean) => { if (row.checked !== on) this.setControl(row, String(on)); })
        }, (version: number) => String(version))
      }.width('100%').constraintSize({ minHeight: 52 }).padding({ left: 14, right: 12, top: 6, bottom: 6 })
        .backgroundColor($r('app.color.panel')).borderRadius(10)
    } else {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 8 }) {
          Text(row.label).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
          Text(row.id === 'notificationMode' && this.savingNotifications ? this.t('settings.notifications.saving') : row.display).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).constraintSize({ maxWidth: '50%' })
            .maxLines(3).textOverflow({ overflow: TextOverflow.Ellipsis })
          SymbolGlyph($r('sys.symbol.chevron_down')).fontSize(12).fontColor([$r('app.color.faint')])
        }.width('100%').padding({ left: 14, right: 14, top: 10, bottom: 10 })
      }.id('group-' + row.id).padding(0).width('100%').constraintSize({ minHeight: 52 }).borderRadius(10)
        .enabled(!this.locked() && !row.locked).backgroundColor($r('app.color.panel')).bindMenu(this.controlMenu(row))
      if (row.locked && row.id === 'joinScope') { this.note(this.t('orgPolicyLockedHint')) }
      if (row.id === 'notificationMode') { this.note(this.t('settings.notifications.' + row.value + 'Hint')) }
    }
  }

  @Builder
  personRow(m: GroupMember, label: string, value: string, section: string) {
    Button({ type: ButtonType.Normal }) {
      Row({ space: 10 }) {
        this.portrait(m, 32)
        Text(label).layoutWeight(1).fontSize(16 * this.uiScale).fontColor($r('app.color.ink'))
        Text(value).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).maxLines(2)
          .constraintSize({ maxWidth: '42%' }).textOverflow({ overflow: TextOverflow.Ellipsis })
        SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(12).fontColor([$r('app.color.faint')])
      }.padding({ left: 12, right: 12, top: 10, bottom: 10 }).width('100%')
    }.id('group-' + section + '-' + m.id).width('100%').padding(0).constraintSize({ minHeight: 56 })
      .borderRadius(10).backgroundColor($r('app.color.panel')).enabled(!this.locked()).onClick(() => this.openSection(section, m.id))
  }

  @Builder
  requestsRow() {
    OptionRow({ label: this.t('joinRequestsTitle'), value: this.profile?.pendingCount ? String(this.profile.pendingCount) : '',
      control: 'group-requests', leadingIcon: $r('sys.symbol.person_badge_plus'), action: () => this.openSection('requests', '') })
      .enabled(!this.locked())
  }

  @Builder
  mentionsRow() {
    OptionRow({ label: this.t('mask.catchup.title'), control: 'group-mentions', action: () => this.openSection('mentions', '') })
      .enabled(!this.locked())
  }

  @Builder
  settings() {
    if (this.profile?.dissolved) { this.note(this.t('lifecycle.dissolved')) }
    if (this.profile?.topic || this.profile?.description || this.actions.includes('edit')) {
      Row() {
        Text(this.t('info')).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).layoutWeight(1)
        if (this.actions.includes('edit')) {
          Button(this.t('edit')).fontSize(15 * this.uiScale).fontColor($r('app.color.ink')).backgroundColor(Color.Transparent)
            .height(44).id('group-edit').enabled(!this.locked()).onClick(() => this.openSection('edit', ''))
        }
      }.width('100%').constraintSize({ minHeight: 44 }).padding({ left: 4 })
      Column({ space: 6 }) {
        if (this.profile?.topic) {
          Text(this.profile.topic).fontSize(16 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).copyOption(CopyOptions.LocalDevice)
        }
        if (this.profile?.description) {
          Text(this.profile.description).fontSize(15 * this.uiScale).lineHeight(22 * this.uiScale).fontColor($r('app.color.muted')).copyOption(CopyOptions.LocalDevice)
        }
        if (!this.profile?.topic && !this.profile?.description) {
          Text(this.t('infoEmpty')).fontSize(15 * this.uiScale).fontColor($r('app.color.muted'))
        }
      }.alignItems(HorizontalAlign.Start).width('100%').padding(14).backgroundColor($r('app.color.panel')).borderRadius(12)
    }
    if (this.me && this.actions.includes('nickname')) {
      this.heading(this.t('me'))
      this.personRow(this.me, this.t('myProfile'), this.me.nickname || this.me.title, 'nickname')
      this.controls(true)
    }
    if (this.mine.length && this.actions.includes('nickname')) {
      this.heading(this.t('myTeammates'))
      ForEach(this.mine, (m: DirectoryMember) => {
        if (groupChoices(this.profile, m.id).includes('access')) {
          this.personRow(m, m.title, m.accessLabel, 'access')
        } else { this.member(m) }
      }, (m: DirectoryMember) => JSON.stringify(m))
    }
    if (this.actions.includes('manage')) {
      OptionRow({ label: this.t('manage'), control: 'group-manage', leadingIcon: $r('sys.symbol.slider_horizontal_2'),
        action: () => this.openSection('manage', '') }).margin({ top: 16 }).enabled(!this.locked())
      if (this.actions.includes('requests')) { this.requestsRow() }
    }
    Column({ space: 2 }) {
      if (this.actions.includes('leave') || this.actions.includes('transferLeave')) {
        this.actionRow(this.t('lifecycle.leave'), 'leave', () => this.lifecycle(this.actions.includes('transferLeave') ? 'transferLeave' : 'leave'), true)
      }
      if (this.actions.includes('leaveAndDissolve')) {
        this.actionRow(this.t('lifecycle.leaveAndDissolve'), 'leave-dissolve', () => this.lifecycle('leaveAndDissolve'), true)
      } else if (this.actions.includes('dissolve')) {
        this.actionRow(this.t('lifecycle.dissolve'), 'dissolve', () => this.lifecycle('dissolve'), true)
      }
      if (this.actions.includes('hide')) {
        Button(this.t(this.profile?.dissolved ? 'lifecycle.hide' : 'hideQuiet')).height(48).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).id('group-hide')
          .backgroundColor(Color.Transparent).enabled(!this.locked()).onClick(() => this.lifecycle('hide'))
      }
    }.width('100%').margin({ top: 16, bottom: 16 })
  }

  @Builder
  manage() {
    if (this.actions.includes('requests')) {
      this.heading(this.t('joinControlSection'))
      this.requestsRow()
    }
    this.controls(false)
    if (this.actions.includes('archive')) {
      Column() {
        this.actionRow(this.t('archive'), 'archive', () => this.confirm(this.t('archive'), this.t('archiveHint'), this.t('archive'),
          () => this.save('archive')), true)
      }.margin({ top: 18 })
    }
  }

  @Builder
  edit() {
    if (this.section === 'nickname' && this.me) {
      Column({ space: 8 }) {
        this.portrait(this.me, 72)
        if (this.actions.includes('avatar')) {
          Button(this.t('changeAvatar')).id('group-change-avatar').fontSize(15 * this.uiScale).height(44)
            .fontColor($r('app.color.ink')).backgroundColor(Color.Transparent).enabled(!this.locked()).bindMenu(this.avatarMenu(false))
          this.note(this.t('groupAvatarHint'))
        }
      }.width('100%').padding({ top: 16 })
      this.heading(this.t('nickname'))
      TextInput({ text: this.nickname, placeholder: this.me.displayName }).id('group-nickname').maxLength(40)
        .accessibilityText(this.t('nickname')).enabled(!this.busy).onChange((s: string) => { this.nickname = s; })
      this.note(this.t('nicknameHint'))
    } else {
      this.heading(this.t('name'))
      TextInput({ text: this.draftName }).id('group-name').maxLength(40).accessibilityText(this.t('name'))
        .enabled(!this.busy).onChange((s: string) => { this.draftName = s; })
      this.heading(this.t('topic'))
      TextInput({ text: this.draftTopic }).id('group-topic').maxLength(250).accessibilityText(this.t('topic'))
        .enabled(!this.busy).onChange((s: string) => { this.draftTopic = s; })
      this.heading(this.t('description'))
      TextArea({ text: this.draftDescription }).id('group-description').maxLength(2000).accessibilityText(this.t('description'))
        .enabled(!this.busy).constraintSize({ minHeight: 150 }).onChange((s: string) => { this.draftDescription = s; })
      this.note(this.t('descriptionHint'))
    }
  }

  @Builder
  memberMenu(m: DirectoryMember) {
    Menu() {
      ForEach(groupChoices(this.profile, m.id), (action: string) => {
        MenuItem({ content: this.t(action === 'access' ? 'accessMenu' : action === 'transfer' ? 'transfer' :
          action === 'remove' ? 'settings.remove' : action === 'demote' ? 'settings.removeAdmin' : 'settings.makeAdmin') })
          .onClick(() => this.memberAction(action, m))
      }, (action: string) => action)
    }
  }

  @Builder
  memberBody(m: DirectoryMember, menu: boolean) {
    Row({ space: 12 }) {
      this.portrait(m, 38)
      Column({ space: 3 }) {
        Row({ space: 6 }) {
          Text(m.title).id('group-member-name').fontSize(16 * this.uiScale).fontColor($r('app.color.ink'))
            .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).flexShrink(1)
          if (m.external) { Text(this.t('external')).fontSize(12 * this.uiScale).fontColor($r('app.color.warning')) }
          if (m.isSelf) { Text(this.t('you')).fontSize(12 * this.uiScale).fontColor($r('app.color.muted')) }
        }
        if (m.caption) {
          Text(m.caption).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        if (m.accessHint) {
          Text(m.accessHint).fontSize(13 * this.uiScale).lineHeight(19 * this.uiScale).fontColor($r('app.color.muted'))
        }
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
      if (menu) { SymbolGlyph($r('sys.symbol.ellipsis_circle')).fontSize(20).fontColor([$r('app.color.faint')]) }
    }.width('100%').constraintSize({ minHeight: 60 }).padding({ left: 14, right: 14, top: 9, bottom: 9 })
  }

  @Builder
  member(m: DirectoryMember) {
    if (this.panel && groupChoices(this.profile, m.id).length) {
      Button({ type: ButtonType.Normal }) { this.memberBody(m, true) }
        .id('group-member-' + m.id).width('100%').padding(0).borderRadius(10).backgroundColor($r('app.color.panel'))
        .enabled(!this.locked()).accessibilityText([m.title, m.caption, m.external ? this.t('external') : ''].join(' '))
        .accessibilityDescription(m.accessHint).bindMenu(this.memberMenu(m))
    } else {
      Column() { this.memberBody(m, false) }.width('100%').backgroundColor($r('app.color.panel')).borderRadius(10).accessibilityGroup(true)
    }
  }

  @Builder
  access(m: GroupMember) {
    this.heading(this.named('accessQuestion', m.title))
    ForEach([this.controlsVersion], (_version: number) => {
      ForEach(['none', 'chat', 'tools'], (level: string) => {
        ChoiceRow({ label: this.t('access' + this.accessKey(level) + 'Title'), selected: (m.guestAccess || 'chat') === level,
          group: 'group-buddy-access', detail: this.named('access' + this.accessKey(level) + 'Hint', m.title), control: 'group-access-' + level,
          available: !this.locked(), action: () => {
            if ((m.guestAccess || 'chat') === level) return;
            this.controlsVersion++;
            if (level === 'tools') this.confirm(this.named('authorizeTitle', m.title), this.t('toolsHint'), this.t('confirm'),
              () => this.save('access', m.id, level));
            else this.save('access', m.id, level);
          } })
      }, (level: string) => level + m.guestAccess)
    }, (version: number) => String(version))
    if (groupChoices(this.profile, m.id).includes('remove')) {
      Column() {
        this.actionRow(this.t('removeOwn'), 'remove-own', () => this.memberAction('remove', m), true)
        this.note(this.t('removeOwnScope'))
      }.margin({ top: 20 })
    }
  }

  private accessKey(level: string): string { return level === 'none' ? 'None' : level === 'chat' ? 'Chat' : 'Tools'; }

  private decide(item: GroupOption, decision: string): void {
    this.write(async (panel: GroupManagement) => {
      try { await panel.save('decide', item.id, decision); }
      finally {
        if (this.alive && !panel.pending(item.id)) this.items = this.items.filter((r: GroupOption) => r.id !== item.id);
      }
    });
  }

  @Builder
  requests() {
    if (!this.items.length && !this.reading && !this.loadFailed) { this.note(this.t('joinRequestsEmpty')) }
    ForEach(this.items, (item: GroupOption) => {
      Column({ space: 6 }) {
        Text(item.title + (item.external ? ' · ' + this.t('external') : '')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink'))
        if (item.detail) { this.note(item.detail) }
        Flex({ wrap: FlexWrap.Wrap }) {
          PillAction({ label: this.t('joinRequestApprove'), prominent: true, available: !this.locked(), onTap: () => this.decide(item, 'approve') }).margin({ right: 8, bottom: 4 })
          PillAction({ label: this.t('joinRequestReject'), available: !this.locked(), onTap: () => this.decide(item, 'reject') }).margin({ right: 8, bottom: 4 })
          PillAction({ label: this.t('joinRequestRejectAndBan'), available: !this.locked(), onTap: () =>
            this.confirm(this.t('joinRequestRejectAndBan'), item.title, this.t('joinRequestRejectAndBan'), () => this.decide(item, 'reject_and_ban')) })
        }.width('100%')
      }.alignItems(HorizontalAlign.Start).width('100%').padding(12).backgroundColor($r('app.color.panel')).borderRadius(12)
    }, (item: GroupOption) => item.id)
  }

  @Builder
  history() {
    if (!this.items.length && !this.reading && !this.loadFailed) { this.note(this.t('mask.catchup.empty')) }
    ForEach(this.items, (item: GroupOption) => {
      Column({ space: 5 }) {
        Text(item.title).fontSize(14 * this.uiScale).fontColor($r('app.color.muted'))
        Text(item.detail).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).copyOption(CopyOptions.LocalDevice)
        if (item.reply) { this.note(item.reply) }
      }.alignItems(HorizontalAlign.Start).width('100%').padding(14).backgroundColor($r('app.color.panel')).borderRadius(12)
    }, (item: GroupOption) => item.id)
    if (this.before) { PillAction({ label: $r('app.string.older'), available: !this.locked(), onTap: () => this.read(true) }) }
  }

  private filteredInvitees(): GroupOption[] {
    const term = this.query.normalize('NFKC').trim().toLocaleLowerCase();
    return this.items.filter((item: GroupOption) => !term || item.title.normalize('NFKC').toLocaleLowerCase().includes(term));
  }

  @Builder
  inviteBots() {
    Search({ value: this.query, placeholder: this.t('searchTeammates') }).id('group-invite-search').height(44)
      .onChange((s: string) => { this.query = s; })
    if (!this.reading && !this.loadFailed && !this.filteredInvitees().length) {
      this.note(this.query.trim() ? groupText(this.locale, 'inviteBotsNoMatch', { query: this.query.trim() }) : this.t('inviteBotsAllIn'))
    }
    ForEach(this.filteredInvitees(), (m: GroupOption) => {
      OptionRow({ label: m.title, control: 'group-add-' + m.id, leadingIcon: $r('sys.symbol.plus'),
        action: () => this.save('invite', m.id, '', true) }).enabled(!this.locked())
    }, (m: GroupOption) => m.id)
  }

  @State private topics: GroupRow[] = [];
  private async earlierTopics(): Promise<void> {
    if (this.reading || !this.workspace) return;
    this.reading = true;
    try {
      await this.workspace.cloudHistory(true);
      if (this.alive) this.topics = this.workspace.roomTopics();
    } finally { if (this.alive) this.reading = false; }
  }

  @Builder
  topicList() {
    ForEach(this.topics, (topic: GroupRow) => {
      OptionRow({ label: topic.title, value: String(topic.count || ''), control: 'group-topic-' + topic.id,
        action: () => this.openTopic(topic.id) })
    }, (topic: GroupRow) => topic.id)
    if (this.older) { PillAction({ label: $r('app.string.older'), available: !this.reading, onTap: () => this.earlierTopics() }) }
    if (!this.topics.length && !this.older) { this.note(this.t('emptyTopics')) }
  }

  @Builder
  transferPage() {
    this.note(this.t('transferLeaveDescription'))
    this.heading(this.t('transferLeaveLabel'))
    ForEach(transferCandidates(this.profile!), (m: GroupMember) => {
      ChoiceRow({ label: m.title, group: 'group-transfer', control: 'group-transfer-' + m.id, selected: this.selected === m.id,
        available: !this.locked(), action: () => { this.selected = m.id; } })
    }, (m: GroupMember) => m.id)
  }

  @Builder
  editorFooter() {
    Row({ space: 12 }) {
      PillAction({ label: $r('app.string.cancel'), available: !this.busy, onTap: () => this.openSection('', '') })
      if (this.section === 'transferLeave') {
        Button(this.t('transferLeaveConfirm')).height(44).backgroundColor($r('app.color.danger')).fontColor($r('app.color.on_action'))
          .enabled(!this.locked() && !!this.profile && transferCandidates(this.profile!).some((m: GroupMember) => m.id === this.selected))
          .onClick(() => this.save('transferLeave', this.selected))
      } else {
        PillAction({ label: this.t('save'), prominent: true, available: !this.locked() && (this.section !== 'edit' || !!this.draftName.trim()),
          onTap: () => this.saveEdit() }).id('group-save')
      }
    }.width('100%').justifyContent(FlexAlign.End).padding({ top: 12, bottom: 12, left: 16, right: 16 })
  }

  @Builder
  localSettings() {
    this.heading(this.t('name'))
    Row({ space: 8 }) {
      TextInput({ text: this.draftName }).layoutWeight(1).maxLength(40).accessibilityText(this.t('name'))
        .enabled(!this.locked()).onChange((s: string) => { this.draftName = s; })
      PillAction({ label: this.t('save'), available: !this.locked() && !!this.draftName.trim() && this.draftName.trim() !== this.profile?.title,
        onTap: () => this.save('rename', '', this.draftName) })
    }.width('100%')
    this.heading(this.t('settings.members'))
    ForEach(this.search(''), (m: DirectoryMember) => { this.member(m) }, (m: DirectoryMember) => JSON.stringify(m))
    OptionRow({ label: this.t('settings.add'), control: 'group-add', leadingIcon: $r('sys.symbol.plus'),
      action: () => this.openSection('inviteBot', '') }).enabled(!this.locked() && this.actions.includes('inviteBot'))
    this.heading(this.t('settings.projectDir'))
    this.note(this.profile?.projectDirName || this.t('settings.projectDirNone'))
    this.controls(false)
    if (this.actions.includes('delete')) {
      Column() {
        this.actionRow(this.t('settings.delete'), 'delete', () => this.confirm(this.named('settings.deleteConfirmTitle', this.group.title),
          this.t('settings.deleteNote'), this.t('settings.delete'), () => this.save('delete')), true)
      }.margin({ top: 18 })
    }
  }

  @Builder
  body() {
    if (!this.section && !this.group.host) {
      this.header()
      if (this.invitation) { this.inviteContent(this.invitation) }
      if (this.profile) { this.tabs() }
    }
    if (this.loadFailed || (this.profile?.settingsStale && !this.reading) || (!this.profile && !this.loading && !this.reading)) {
      Row({ space: 8 }) {
        Text(this.t('settings.cloudStatus.unavailable')).layoutWeight(1).fontSize(14 * this.uiScale).fontColor($r('app.color.danger'))
        PillAction({ label: this.t('settings.retry'), onTap: () => { if (this.panel) this.read(); else this.retry(); } })
      }.padding(8).width('100%')
    } else if (this.reading || (!this.profile && this.loading)) {
      LoadingProgress().width(28).height(28)
    }
    if (this.problem) { Text(this.problem).fontSize(14 * this.uiScale).fontColor($r('app.color.danger')).padding(8) }
    if (this.profile) {
      if (this.section === 'edit' || this.section === 'nickname') { this.edit() }
      else if (this.section === 'manage') { this.manage() }
      else if (this.section === 'requests') { this.requests() }
      else if (this.section === 'inviteBot') { this.inviteBots() }
      else if (this.section === 'transferLeave') { this.transferPage() }
      else if (this.section === 'access' && this.buddy) { this.access(this.buddy) }
      else if (this.section === 'topics') { this.topicList() }
      else if (this.section === 'mentions') { this.history() }
      else if (this.group.host) { this.localSettings() }
      else if (this.membersTab) {
        Search({ value: this.query, placeholder: this.t('searchMembers') }).id('group-member-search').height(44)
          .textFont({ size: 16 * this.uiScale }).placeholderFont({ size: 16 * this.uiScale })
          .cancelButton({ style: CancelButtonStyle.INPUT }).onChange((s: string) => this.filter(s))
        if (this.query.trim() && !this.matchCount) {
          Text(groupText(this.locale, 'membersNoMatch', { query: this.query.trim() })).id('group-no-matches')
            .fontSize(15 * this.uiScale).fontColor($r('app.color.muted')).padding(16)
        }
      } else { this.settings() }
    }
  }

  build() {
    Column() {
      List({ space: 2 }) {
        ListItem() {
          Column({ space: 3 }) { this.body() }.width('100%').padding({ left: 16, right: 16, top: 6 })
        }
        if (!this.section && this.membersTab && this.profile) {
          LazyForEach(this.source, (m: DirectoryMember) => {
            ListItem() { this.member(m) }.padding({ left: 16, right: 16 })
          }, (m: DirectoryMember) => JSON.stringify([m, this.profile?.managerId, this.profile?.writable]))
        }
        ListItem() { Row().height(20) }
      }.id('group-profile-list').width('100%').layoutWeight(1).scrollBar(BarState.Auto)
      if (this.profile && (this.section === 'edit' || this.section === 'nickname' || this.section === 'transferLeave')) {
        this.editorFooter()
      }
    }.width('100%').height('100%').backgroundColor($r('app.color.canvas'))
  }
}
