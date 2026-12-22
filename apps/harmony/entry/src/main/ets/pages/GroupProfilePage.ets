import { pasteboard } from '@kit.BasicServicesKit';
import { Companion, GroupMember, GroupProfile, Row as GroupRow, Workspace } from '../services/workspace';
import { CompanionAvatar, companionPortraitKey } from './CompanionAvatar';
import { PillAction } from './Controls';
import { MemberListSource } from './MemberListSource';

@Component
export struct GroupProfilePage {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop group: Companion = { key: '', id: '', host: '', title: '', avatar: '' };
  @Prop @Watch('filterMembers') profile?: GroupProfile = undefined;
  @Prop loading: boolean = false;
  @State @Watch('filterMembers') private query: string = '';
  load: (member: Companion, visible: () => boolean) => Promise<string> = async () => '';
  retry: () => void = () => {};

  private source = new MemberListSource<GroupMember>();
  @State private matchCount: number = 0;

  workspace?:Workspace;
  openTopic:(id:string)=>void = ()=>{};
  @State private editing:boolean = false;
  @State private draftName:string = '';
  @State private editingTopic:boolean = false;
  @State private draftTopic:string = '';
  @State private editingDesc:boolean = false;
  @State private draftDesc:string = '';
  @State private choosing:boolean = false;
  @State private topics:boolean = false;
  @Prop older: boolean = false;
  @State private topicList: GroupRow[] = [];
  @State private inviteLink: string = '';
  private async loadTopics(older: boolean): Promise<void> {
    if (!this.workspace || this.busy) return;
    this.busy = true; this.problem = '';
    try {
      if (older) await this.workspace.cloudHistory(true);
      this.topicList = this.workspace.roomTopics();
    } catch(e) { this.problem = (e as Error).message; }
    finally { this.busy = false; }
  }
  private async invitation(): Promise<void> {
    if (!this.workspace || this.busy) return;
    this.busy=true; this.problem='';
    try { this.inviteLink = await this.workspace.groupInvitation(); }
    catch(e) { this.problem=(e as Error).message; }
    finally {this.busy=false;}
  }
  private async revokeInvitation(): Promise<void> {
    if (!this.workspace || this.busy || !this.inviteLink) return;
    this.busy=true; this.problem='';
    try {
      await this.workspace.revokeGroupInvitation();
      this.inviteLink = '';
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.group_invite_revoked') });
    } catch(e) { this.problem=(e as Error).message; }
    finally { this.busy=false; }
  }
  private async changeAvatar(): Promise<void> {
    if (!this.workspace || this.busy) return;
    this.busy=true; this.problem='';
    try {
      const updated = await this.workspace.pickGroupAvatar();
      if (updated) this.getUIContext().getPromptAction().showToast({ message: $r('app.string.group_avatar_updated') });
    } catch(e) { this.problem=(e as Error).message; }
    finally { this.busy=false; }
  }
  private async copyInvite(): Promise<void> {
    if (!this.inviteLink) return;
    await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, this.inviteLink));
    this.getUIContext().getPromptAction().showToast({ message: $r('app.string.copied') });
  }
  @State private busy:boolean = false;
  @State private problem:string = '';

  private label(action:string):Resource {
    switch(action) {
      case 'rename': return $r('app.string.group_edit_name');
      case 'invite': return $r('app.string.group_invite_bots');
      case 'promote': return $r('app.string.group_promote');
      case 'demote': return $r('app.string.group_demote');
      case 'remove': return $r('app.string.group_remove');
      default:return $r('app.string.group_transfer');
    }
  }
  private async change(action:string, member:string = '', value:string = ''):Promise<void> {
    if(this.busy || !this.workspace) return;
    this.busy=true; this.problem='';
    try { await this.workspace.manageGroup(action,member,value); this.choosing=false;this.editing=false;this.editingTopic=false;this.editingDesc=false; }
    catch(e) { this.problem=(e as Error).message; }
    finally {this.busy=false;}
  }
  private confirm(action:string,m:GroupMember):void {
    const key=this.group.key, id=m.id;
    AlertDialog.show({ title:this.label(action),message:m.title,
      primaryButton:{value:$r('app.string.cancel'),action:()=>{}},
      secondaryButton:{value:this.label(action),action:()=>{if(this.group.key===key)this.change(action,id);}} });
  }
  @Builder
  actions(m:GroupMember) {
    Menu() {
      ForEach(this.workspace?.groupChoices(m.id) || [],(action:string)=>{
        MenuItem({content:this.label(action)}).onClick(()=>this.confirm(action,m))
      })
    }
  }
  aboutToAppear(): void { this.filterMembers(); }

  private filterMembers(): void {
    const members = this.profile?.members || [];
    const term = this.query.normalize('NFKC').trim().toLocaleLowerCase();
    const matches = term ? members.filter((m: GroupMember) => m.title.normalize('NFKC').toLocaleLowerCase().includes(term)) : members;
    this.source.replace(matches);
    this.matchCount = matches.length;
  }

  @Builder
  field(label: Resource, value: string) {
    Column({ space: 4 }) {
      Text(label).fontSize(14 * this.uiScale).fontColor($r('app.color.muted'))
      Text(value).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
    }.width('100%').alignItems(HorizontalAlign.Start).padding({ left: 16, right: 16, bottom: 12 })
  }

  @Builder
  member(m: GroupMember) {
    Row({ space: 12 }) {
      CompanionAvatar({ row: m, portraitSize: 38, load: this.load })
      Text(m.title).id('group-member-name').fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
      if (m.role === 'owner' || m.role === 'admin' || m.role === 'guest') {
        Text(m.role === 'owner' ? $r('app.string.group_role_owner') : m.role === 'admin' ? $r('app.string.group_role_admin') : $r('app.string.group_role_guest'))
          .fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
      }
      if (this.workspace?.groupChoices(m.id).length) {
        Button('···').enabled(!this.busy).accessibilityText($r('app.string.group_manage')).bindMenu(this.actions(m))
      }
    }.width('100%').constraintSize({ minHeight: 56 }).padding({ left: 16, right: 16, top: 6, bottom: 6 }).accessibilityGroup(true)
  }

  build() {
    List() {
      ListItem() {
        Row({ space: 12 }) {
          ForEach([this.group], (group: Companion) => {
            CompanionAvatar({ row: group, portraitSize: 48, load: this.load })
          }, (group: Companion) => companionPortraitKey(group))
          Text(this.profile?.title || this.group.title).id('group-profile-name').layoutWeight(1).fontSize(22 * this.uiScale)
            .fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
        }.width('100%').padding(16)
      }
      if (this.profile && this.workspace) {
        if(this.workspace.groupChoices().includes('rename')) {
          ListItem() {
            if (this.editing) {
              Row() {
                TextInput({text:this.draftName}).layoutWeight(1).onChange((v:string)=>{this.draftName=v})
                Button($r('app.string.save')).enabled(!this.busy && !!this.draftName.trim()).onClick(()=>this.change('rename','',this.draftName))
                Button($r('app.string.cancel')).onClick(()=>{this.editing=false})
              }.padding(12)
            } else { PillAction({label:this.label('rename'), onTap:()=>{this.draftName=this.profile!.title;this.editing=true;}}) }
          }
        }
        if(this.workspace.groupChoices().includes('topic')) {
          ListItem() {
            if (this.editingTopic) {
              Row({ space: 6 }) {
                TextInput({ text: this.draftTopic, placeholder: $r('app.string.group_topic') }).layoutWeight(1).onChange((v: string) => { this.draftTopic = v; })
                Button($r('app.string.save')).enabled(!this.busy).onClick(() => this.change('topic', '', this.draftTopic))
                Button($r('app.string.cancel')).onClick(() => { this.editingTopic = false; })
              }.padding(12)
            } else {
              PillAction({ label: $r('app.string.group_edit_topic'), onTap: () => { this.draftTopic = this.profile?.topic || ''; this.editingTopic = true; } })
                .margin({ left: 16, right: 16, bottom: 8 })
            }
          }
        }
        if(this.workspace.groupChoices().includes('description')) {
          ListItem() {
            if (this.editingDesc) {
              Column({ space: 6 }) {
                TextArea({ text: this.draftDesc, placeholder: $r('app.string.group_description') }).width('100%').onChange((v: string) => { this.draftDesc = v; })
                Row({ space: 8 }) {
                  Button($r('app.string.save')).enabled(!this.busy).onClick(() => this.change('description', '', this.draftDesc))
                  Button($r('app.string.cancel')).onClick(() => { this.editingDesc = false; })
                }
              }.padding(12)
            } else {
              PillAction({ label: $r('app.string.group_edit_description'), onTap: () => { this.draftDesc = this.profile?.description || ''; this.editingDesc = true; } })
                .margin({ left: 16, right: 16, bottom: 8 })
            }
          }
        }
        if(this.workspace.groupChoices().includes('assistant')) {
          ListItem() {
            Row({ space: 12 }) {
              Text($r('app.string.group_assistant_toggle')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
              Toggle({ type: ToggleType.Switch, isOn: !!this.profile.assistantEnabled }).id('group-assistant-switch')
                .enabled(!this.busy).selectedColor($r('app.color.action'))
                .onChange((v: boolean) => { if (v !== !!this.profile?.assistantEnabled) this.change('assistant', '', String(v)); })
            }.width('100%').padding({ left: 16, right: 16, top: 8, bottom: 8 })
          }
        }
        if(this.workspace.groupChoices().includes('avatar')) {
          ListItem() {
            Row({ space: 8 }) {
              PillAction({ label: $r('app.string.group_change_avatar'), available: !this.busy, onTap: () => this.changeAvatar() }).id('group-change-avatar')
              PillAction({ label: $r('app.string.group_reset_avatar'), available: !this.busy, onTap: () => this.change('avatar', '', '') }).id('group-reset-avatar')
            }.padding({ left: 16, right: 16, bottom: 8 })
          }
        }
        if(this.workspace.groupChoices().includes('invite')) {
          ListItem() {
            if (this.inviteLink) {
              Column({ space: 8 }) {
                Text(this.inviteLink).copyOption(CopyOptions.LocalDevice).fontSize(13 * this.uiScale).fontColor($r('app.color.ink'))
                  .width('100%').padding(10).backgroundColor($r('app.color.chip')).borderRadius(8)
                Row({ space: 8 }) {
                  PillAction({ label: $r('app.string.copy_path'), available: !this.busy, onTap: () => this.copyInvite() })
                  PillAction({ label: $r('app.string.group_revoke_invite'), available: !this.busy, onTap: () => this.revokeInvitation() }).id('group-revoke-invite')
                }
              }.padding({ left: 16, right: 16, bottom: 8 })
            }
            else { PillAction({label:$r('app.string.group_invite_link'),available:!this.busy,onTap:()=>this.invitation()}).margin({ left: 16, right: 16, bottom: 8 }) }
          }
          ListItem() { PillAction({label:this.label('invite'),onTap:()=>{this.choosing=!this.choosing;}}).margin({ left: 16, right: 16, bottom: 8 }) }
          if (this.choosing) {
            if (!this.workspace.groupInvitees().length) { ListItem() { Text($r('app.string.group_invite_none')).padding(12) } }
            ForEach(this.workspace.groupInvitees(),(m:GroupRow)=>{
              ListItem() { Button(m.title).enabled(!this.busy).onClick(()=>this.change('invite',m.id)) }
            },(m:GroupRow)=>m.id)
          }
        }
        if (!this.group.host) {
          ListItem() { PillAction({label:$r('app.string.group_topics'),onTap:()=>{this.topics=!this.topics;if(this.topics)this.loadTopics(false);}}).margin({ left: 16, right: 16, bottom: 8 }) }
          if (this.topics) {
            ForEach(this.topicList,(t:GroupRow)=>{
              ListItem() { Button(t.title).onClick(()=>this.openTopic(t.id)) }
            },(t:GroupRow)=>t.id)
            if (this.older) { ListItem() { PillAction({label:$r('app.string.older'),available:!this.busy,onTap:()=>this.loadTopics(true)}) } }
            if (!this.topicList.length) { ListItem() { Text($r('app.string.group_no_matches')).padding(12) } }
          }
        }
        if (this.problem) { ListItem() { Text(this.problem).padding(12).fontColor($r('app.color.ink')) } }
      }
      if (this.profile?.topic) { ListItem() { this.field($r('app.string.group_topic'), this.profile!.topic!) } }
      if (this.profile?.description) { ListItem() { this.field($r('app.string.group_description'), this.profile!.description!) } }
      if (this.profile) {
        ListItem() {
          Text($r('app.string.group_member_count', this.profile.members.length)).id('group-member-count')
            .fontSize(16 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).padding({ left: 16, right: 16, top: 12, bottom: 8 })
        }
        if (this.profile.members.length) {
          ListItem() {
            Search({ value: this.query, placeholder: $r('app.string.group_member_search') }).textFont({ size: 16 * this.uiScale }).placeholderFont({ size: 16 * this.uiScale }).id('group-member-search')
              .height(40).cancelButton({ style: CancelButtonStyle.INPUT }).onChange((value: string) => { this.query = value; })
              .margin({ left: 16, right: 16, bottom: 8 })
          }
          if (this.query && this.matchCount === 0) {
            ListItem() {
              Text($r('app.string.group_no_matches')).id('group-no-matches').fontSize(15 * this.uiScale).fontColor($r('app.color.muted')).padding(16)
            }
          } else {
            LazyForEach(this.source, (member: GroupMember) => {
              ListItem() { this.member(member) }
            }, (member: GroupMember) => JSON.stringify([companionPortraitKey(member), member.role]))
          }
        }
      } else {
        ListItem() {
          Row() {
            if (this.loading) { LoadingProgress().width(32).height(32) }
            else { PillAction({ label: $r('app.string.group_profile_retry'), onTap: this.retry }) }
          }.width('100%').justifyContent(FlexAlign.Center).padding(16)
        }
      }
    }.id('group-profile-list').width('100%').height('100%').scrollBar(BarState.Auto).backgroundColor($r('app.color.canvas'))
  }
}
