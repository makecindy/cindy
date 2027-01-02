import { PickerBrand } from './modelBrand';
import { common } from '@kit.AbilityKit';
export interface CallLine { role: string; text: string; status?: string }
export interface CallTranscript { startedAt: number; endedAt?: number; lines: CallLine[] }
export interface UsagePart { value: string; estimated: boolean }
export interface ReplyQuote { excerpt: string; authorName?: string; clientId?: string; messageId?: string }
export interface TaskCard { title: string; state: string; summary?: string }
export interface TrackedMention { botId: string; label: string; start: number }
export interface RoomPending { tracked?: TrackedMention[]; signature?: string; text: string; mentionIds: string[]; files: Attachment[]; quoteId: string }
export interface RunMetrics { samples?: number[]; latest?: number; average?: number; peak?: number; output?: number; since: number; tokens: number; rate?: number; until: number }
export interface TodoStep { content: string; status: 'completed' | 'in_progress' | 'pending' }
export interface WorkLine { id: string; title: string; tool: boolean; settled: boolean }
export interface RowTag { id:string; name:string; color:string }
export interface RoomReaction { emoji:string; count:number; me:boolean }
export interface RoomRecipients { all: boolean; allBots?: boolean; botIds: string[] }
export interface FollowUpAnswer { key: string; value: string }
export interface QuestionTarget { clientId: string; kind: 'context' | 'image' }
export interface QuestionHistoryItem { key?: string; label: string; status: string; answers: string[] }
export interface QuestionResponder { kind: string; displayName?: string }
export interface QuestionHistory {
  canFollowUp?: boolean; requestId?: string; origin?: boolean; source?: QuestionTarget;
  followUp?: { status: string; clientId: string }; kind: string; items: QuestionHistoryItem[]; answered: number; reason?: string; responder?: QuestionResponder;
}
export interface AutomationGroup {
  key: string; host: string; title: string; total: number; items: Row[];
  running: boolean; unreadCount: number; waitingCount: number;
  hasUnreadFailedRun: boolean; allStopped: boolean; scheduleStatus: string; nextFireAt?: number;
}
export interface AutomationOrigin { scheduleId?: string; scheduleName?: string }
export interface TaskError { resumeAt?: number; rawError: string; reason?: string; waitingForComputer?: boolean; retryable: boolean; hasRetryText: boolean }
export interface TopicReply { id: string; authorId?: string; author: string; text: string; time?: string }
export interface Row { count?: number; displayName?: string; source?: string; workspaceKind?: string; automationGenerated?: boolean; automationGroup?: AutomationGroup; automationOrigin?: AutomationOrigin; rawError?: string; errorReason?: string; scheduleId?: string; scheduleName?: string; scheduleStatus?: string; scheduleNextFireAt?: number; scheduleLatestRunAt?: number; scheduleUnreadRunIds?: string[]; pendingInteractionCount?: number; sender?: string; snoozedUntil?: string; snoozedAt?: string; inboxHandledAt?: string | null; lastTurnInboxPolicy?: string; lastActivityAt?: string; archivedAt?: string; projectMuted?: boolean; turnInboxPolicy?: string; followingSchedule?: boolean; scheduleUnreadCount?: number; scheduleHasUnreadFailedRun?: boolean; questionHistory?: QuestionHistory; workStep?: boolean; workOutput?: string; repeatCount?: number; mentions?: RoomRecipients; todos?: TodoStep[]; reactions?:RoomReaction[]; prLabel?:string; tokenLabel?:string; costLabel?:string; projectSettings?:boolean; projectName?:string; projectIcon?:string; remoteHostId?:string; tags?:RowTag[]; botId?:string; teammate?:boolean; agentType?:string; duration?:string; rewindable?: boolean; depth?: number; seq?: string; pendingDetails?: boolean; detailError?: boolean; startedAt?: number; workLines?: WorkLine[]; expanded?: boolean; ownBubble?: boolean; stamp?: string; continued?: boolean; quote?: ReplyQuote; interactive?: boolean; taskCard?: TaskCard; authorId?: string; bot?: boolean; replyCount?: number; topicReplies?: TopicReply[]; clientId?: string; createdAt?: string; actions?: boolean; forkable?: boolean; editPlacement?: 'inline' | 'menu'; usage?: UsagePart[]; author?: string; voiceCall?: CallTranscript; agentKind?: string; lead?: boolean; attached?: boolean; remote?: boolean; hasDraft?: boolean; localDraft?: boolean; scheduled?: boolean; scheduleStopped?: boolean; pinnedAt?: string; rightStatus?: string; host?: string; detail?: string; id: string; title: string; running?: boolean; project?: string; summary?: string; updated?: string; created?: string; status?: string; media?: MediaInfo[]; messageText?: string; offline?: boolean; role?: string }
export interface CreationHost { id:string; bot:boolean; group:boolean }
export interface Companion { mutedMode?: string; mentioned?:boolean; badge?:string; phase?:string; unreadHint?:boolean; updated?:number; external?:boolean; unread?:number; active?:boolean; failed?:boolean; group?: boolean; recentCall?: boolean; faces?: Companion[]; preview?: string; subtitle?: string; searchText?: string; key: string; id: string; host: string; title: string; avatar: string; avatarImage?: string; cloudImage?: string; preset?: string; actor?: string }
export interface WorktreeChoice {baseRepo:string; sourceBranch:string; branches:string[]}
export interface GroupMember extends Companion { guestAccess?: string; customAvatar?: boolean; accessRevision?: number; role?: string; kind?: string; owned?: boolean; assistant?: boolean; status?: string;
  displayName?: string; nickname?: string; ownerName?: string; orgName?: string; showOrgName?: boolean; department?: string; departmentPath?: string }
export interface GroupProfile {
  local?: boolean; settingsStale?: boolean; revision?: number; dissolved?: boolean; pendingCount?: number; publicAddress?: string;
  projectDirName?: string; replyMode?: string; notificationMode?: string; notificationModeInherited?: boolean;
  supportsJoinControl?: boolean; supportsGroupAssistant?: boolean; assistantEnabled?: boolean; managerRole?:string; managerId?:string; self?:string; allowAll?:boolean; allowBots?:boolean; writable?: boolean; attachments?: boolean; running?: boolean; title: string; topic?: string; description?: string; members: GroupMember[] }
export type ModelSpeed = boolean | 'ultrafast';
export interface ModelParameterChange { effort?: string; fastMode?: ModelSpeed; agent?: string }
export interface ModelSettings {
  effort: string; fastMode: ModelSpeed; supportsFast: boolean; supportsUltrafast?: boolean;
  kind?: string; agent?: string; agents?: string[]; recommendedAgent?: string;
  favorite?: boolean; favoriteUid?: string; contextLabel?: string; priceLine?: string;
  discountLabel?: string; quotaLabel?: string; providerTitle?: string; remoteDeviceName?: string;
  strategyLabel?: string; sourceCount?: number; disabledReason?: string;
}
export interface UnifiedPickerFilter {
  id: string; label: string; kind: string; brand?: PickerBrand; quotaRemaining?: number;
  quotaLevel?: string; quotaLabel?: string; remoteDeviceId?: string; remoteDeviceName?: string; disabledReason?: string;
}
export interface UnifiedPickerSubTab { key: string; label: string }
export interface UnifiedPickerSnapshot {
  filters: UnifiedPickerFilter[]; subTabs: UnifiedPickerSubTab[]; options: PreferenceOption[];
  favorites: Object[]; legacy?: boolean;
}
export interface ModelFavoriteResult {
  favorite: boolean;
  snapshot: UnifiedPickerSnapshot | null;
}
export interface ModelRestoreResult {
  settings: ModelSettings;
  snapshot: UnifiedPickerSnapshot | null;
  optionId: string;
}
export interface PreferenceOption extends Row {
  brand?: PickerBrand; sourceBrand?: PickerBrand; sectionBrand?: PickerBrand; provider?: string; providerTitle?: string;
  model?: string; canonicalModelId?: string; activeSource?: boolean; kind?: string; listKey?: string;
  agent?: string; agents?: string[]; recommendedAgent?: string;
  efforts?: string[]; defaultEffort?: string; effort?: string; fastMode?: ModelSpeed;
  effortNames?: Record<string, string>; supportsFast?: boolean; supportsUltrafast?: boolean;
  contextWindow?: number; contextLabel?: string; costMarks?: string; priceLine?: string; discountLabel?: string;
  quotaLabel?: string; quotaRemaining?: number; disabled?: boolean; disabledReason?: string;
  sectionKind?: string; sectionKey?: string; sectionTitle?: string; sectionQuota?: string;
  remoteDeviceId?: string; remoteDeviceName?: string; modelGroupId?: string; strategyLabel?: string; sourceCount?: number;
  modelBrandKey?: string; favorite?: boolean; favoriteUid?: string; searchText?: string;
}
export interface Choice { label: string; detail: string; selected: boolean; preview?: string }
export interface Question { key: string; header?: string; valid?: boolean; label: string; multi: boolean; free: boolean; value: string; options: Choice[]; skipped: boolean; skippable: boolean }
export interface Card { source?: QuestionTarget; id: string; revision: number; kind: string; title: string; detail: string; questions: Question[]; formIdentity?: string; closable?: boolean; complete?: boolean; approvalKey?: string; risk?: string; code?: string }
export interface DraftAnnotation { path:string; name:string; mimeType:string; strokes:PictureStroke[]; flattened?:boolean }
export interface MediaInfo { annotation?:DraftAnnotation; annotated?:boolean; image?: boolean; state?: string; desktopOnly?: boolean; slot?: number; messageId?: string; id?: string; url?: string; path?: string; name: string; size?: number; mimeType?: string }
export interface PendingUpload { id: string; previewUri?: string; title: string; failed: boolean; uploading: boolean }
export interface Attachment extends MediaInfo { id: string }
export interface FolderList { path: string; parent: string; rows: Row[] }
export interface NewTaskDraft { owner: string; device: string; text: string; attachments: Attachment[]; media: Map<string, string> }
export interface TaskFileEntry { type: string; relPath: string; name: string; meta?: string; line?: number; excerpt?: string }
export interface TaskFileDisplay { view: string; sort: string }
export interface TaskFiles { entries?: TaskFileEntry[]; text?: string; truncated?: boolean }
export interface TaskSearch { supersede(): void; search(query: string, content: boolean): Promise<TaskFileEntry[]> }
export interface TaskMediaSource { uri: string; size?: number; mimeType?: string }
export interface PictureStroke { points:PicturePoint[] }
export interface PicturePoint { x: number; y: number }
export interface PictureRegion { x0: number; y0: number; x1: number; y1: number }
export interface PreparedPicture { annotation?:DraftAnnotation; replaceId?:string; uri: string; name: string; regions?: PictureRegion[]; annotated?: boolean }
export interface PreviewAsset { url: string; path?: string; dispose?: () => Promise<void> }
export interface DesktopConnection { displays:Row[];displayId:string;clipboard:boolean; canControl: boolean; controlling: boolean; width: number; height: number; platform?: string; switchInputSourceSupported?: boolean; extendedKeys?: boolean }
export interface DesktopPoint { x: number; y: number }
export interface DesktopInput { kind: string; x?: number; y?: number; dx?: number; dy?: number; button?: number; down?: boolean; code?: string; text?: string }
export interface DesktopViewer {
  offer(sdp:string):Promise<string>;iceServers():Promise<string>;clipboard(action:string,text?:string):Promise<string>;
  connect(displayId?:string): Promise<DesktopConnection>; control(enabled: boolean): Promise<boolean>; heartbeat(): Promise<boolean>;
  input(events: DesktopInput[]): Promise<void>; switchInputSource(): Promise<boolean>; frame(): Promise<string>; stop(): Promise<void>;
}
export interface ProjectMark { image?: string; emoji?: string; letters?: string; color?: string }
export interface GuestMember { id: string; name: string; joinedAt: number }
export interface GuestDetail { id: string; title: string; guest: boolean; owner: boolean; members: GuestMember[] }
export interface GuestApproval { id: string; title: string; detail: string; risk?: string; approvalKey?: string }
export interface GuestTarget {id:string; task:string; host:string; message:string}
export interface GuestPage {title:string; rows:Row[]; before?:string; guest?:boolean}
export interface CallTurn { id: string; role: string; text: string; at: number; failed?: boolean }
export interface HomeGuideDevice { deviceId: string; name: string; statusDetail: string }
export interface HomeGuide {
  reason: 'firstRun' | 'offline' | 'remoteDisabled' | 'accessRevoked';
  title: string; copy: string; section: string; devices: HomeGuideDevice[];
}
export interface ViewState {
  homeGuide?: HomeGuide;
  directoryStatus?: 'loading' | 'ready' | 'failed';
  savedAccounts?:Row[]; callPhase?:string;callMuted?:boolean;callError?:string;callText?:string;callTurns?:CallTurn[];callModelName?:string;callVoice?:string; invitationRevision?:number; guestLost?:number; guestRevision?:number; goalTitle?:string; goalStatus?:string; collabActive?:boolean; queue?:import('./taskActions').QueuedRow[]; taskError?: TaskError; taskItem?: Row; sideAvailable?: boolean; canMove?: boolean; canEditHistory?: boolean; planEnabled?: boolean; sideParent?: string; metrics?: RunMetrics; prompt?: string; promptEnabled?: boolean;
  taskDirectory?: string; extraDirs?: string[]; taskMark?: ProjectMark; dialogue?: boolean; taskTools?: boolean;
  relayInvitationRevision?: number;
  focusContext?: Row[]; focusClientId?: string; focusRevision?: number;
  notificationRevision?: number;
  cloudRoot?: Row; cloudThread?: string; cloudPending?: RoomPending; homeMove?: string; homeTarget?: string; companionQuote?: ReplyQuote;
  editingMessage?: string; editSubmitting?: boolean; editFileCount?: number; editRecoverable?: boolean;
  unsyncedHosts?:string[]; manualUnsyncedHosts?:string[]; connectionIssue?:string; networkUnavailable?:boolean; backgrounded?:boolean; homeDisplay?:import('./homeList').HomeDisplay; companionsCollapsed: boolean; showCollapsedCompanionAvatars: boolean;
  creationHosts?:CreationHost[]; companions?: Companion[]; companionError?: boolean; taskCompanion?: Companion; cloudCompanion?: Companion; cloudProfile?: GroupProfile; cloudMessages?: Row[]; cloudOlder?: boolean; cloudLoading?: boolean; cloudError?: boolean;
  liveHosts?: string[]; uploadPending?: boolean; legacyPicker?: boolean; homeIndex?: Row[]; attachments: Attachment[]; transfer: string; voice: string; pushEnabled: boolean; pushPreview?: boolean; selfName?: string; pushStatus: string; pushDetail?: string; shareLabel: string;
  verificationChannel?: string; binding?: string; bindContact?: string; signup?: boolean; signupTarget?: string;
  captcha?: string; captchaFailed?: boolean; qrWaiting?: boolean; social?: string[]; onboarding?: boolean; loginSaving?: boolean;
  ssoWaiting: boolean; ssoMethods: Row[]; verification: string; accounts: Row[]; account: string; accountEmail?: string; accountAvatar?: string; accountOrg?: string; accountOrgLogo?: string; avatarConnection?: string; drawerBadgeRevision?: number; relay: string; devices: Row[]; tasks: Row[]; messages: Row[];
  linked: boolean; moreTasks: boolean; hasOlder: boolean; paused: boolean; running: boolean; sending?: boolean; stoppable?: boolean; stopping?: boolean; guestStopping?: boolean;
  choosingModel?: PreferenceOption; choosingPermission?: string;
  retryable: boolean; activity: string; draft: string; delivery: string; pendingLabel?: string; agent?: string; model?: string; provider?: string; permission?: string; modelInfo?: PreferenceOption; modelWarning?: string; agentDeviceId?: string; modelGroupId?: string; modelGroupName?: string; effort?: string; fastMode?: ModelSpeed; voicePreview?: string; voiceCaret?: number; pendingUploads?: PendingUpload[]; pickingFiles?: boolean; waitingToCreate?: boolean; failedFile?: string; shareVersion?: number; shareFiles?: string[]; shareText?: string; cards: Card[];
  device: string; task: string; live: string; error: string;
}
export interface VoiceTerm { key: string; text: string; aliases: string[] }
export interface DictionaryView { rows: VoiceTerm[]; available: boolean }
export class Workspace {
  setNetworkUnavailable(value:boolean):void;
  beginCompanionCall():Promise<void>;
  endCompanionCall():Promise<void>;
  muteCompanionCall():Promise<void>;
  switchAccount(target?:string):Promise<void>;
  management:import('./homeManagement').HomeManagement;
  settings:import('./settingsService').SettingsService;
  companionDetails:import('./companionDetails').CompanionDetailsService;
  invitation?:string;
  guestTarget?:GuestTarget;
  guestTasks:{list():Promise<Row[]>;join(input:string):Promise<string>;open(id:string,expected?:GuestTarget):Promise<GuestPage>;history(before?:string):Promise<GuestPage>;historyForLink(target:GuestTarget,page:GuestPage,current?:()=>boolean):Promise<GuestPage>;detail(id?:string):Promise<GuestDetail>;leave(id?:string):Promise<void>;stopSharing(id?:string):Promise<void>;removeMember(id:string,memberId:string):Promise<void>;createInvite(id?:string):Promise<string>;stop():Promise<void>;pendingApprovals():Promise<GuestApproval[]>;approvals():GuestApproval[];resolveApproval(requestId:string,approved:boolean,confirmedKey?:string):Promise<void>;pickAttachments(kind:string,existing?:Attachment[]):Promise<Attachment[]>;followUp(task:string,id:string,drafts:FollowUpAnswer[]):Promise<void>;send(text:string,followUp?:Object,attachments?:Attachment[]):Promise<void>;close():void};
  refreshHome():Promise<void>;
  checkHomeAccess():Promise<void>;
  voiceDictionary(): Promise<DictionaryView>;
  loadComposerModel(): void;
  constructor(changed: (state: ViewState) => void, taskHome?: boolean);
  acceptPrompt(): boolean;
  dismissPrompt(): void;
  changePrompts(enabled: boolean): Promise<void>;
  setForeground(visible: boolean): void;
  setLocale(locale: string): void;
  init(context: common.UIAbilityContext, locale?: string): Promise<void>;
  code(phone: string): Promise<boolean>;
  failCaptcha(address: string): void;
  retryCaptcha(address: string): void;
  captchaResult(phone: string, challenge: string, message: string): Promise<boolean>;
  signup(): Promise<void>;
  bindingCode(contact: string): Promise<void>;
  bindAccount(code: string): Promise<void>;
  providerOptions(): Promise<void>;
  scanLogin(raw: string): Promise<void>;
  dismissWelcome(): Promise<void>;
  login(phone: string, code: string): Promise<void>;
  clearMethods(): void;
  discover(org: string): Promise<void>;
  startSSO(id: string, social?: boolean): Promise<void>;
  cancelSSO(): Promise<void>;
  verificationCode(): Promise<void>;
  verifyOrganization(code: string): Promise<void>;
  choose(id: string): Promise<void>;
  devices(): Promise<void>;
  openDevice(id: string): Promise<void>;
  loadCompanionCall(key: string, visible: boolean): Promise<void> | undefined;
  companionAvatar(row: Companion, visible: () => boolean, cachedOnly?: boolean): Promise<string>;
  changeHomeDisplay(options: import('./homeList').HomeDisplay):void;
  setCompanionDisplay(key: 'companionsCollapsed' | 'showCollapsedCompanionAvatars', enabled: boolean): void;
  createHomeCompanion(host:string,kind:string,name:string,members:string[],portrait:string,requestId:string):Promise<string>;
  takeRoomFocus(key:string,thread:string):string;
  seenCompanionMessage(id:string,key:string,thread:string):void;
  openCompanion(key: string): Promise<void>;
  refreshCompanions(): Promise<void>;
  retryGroupProfile(): Promise<void>;
  messageLink(task: string, id: string): string;
  beginMessageEdit(task: string, id: string): Promise<void>;
  cancelMessageEdit(): void;
  recoverMessageEdit(): Promise<void>;
  retryTaskError(): Promise<void>;
  cancelUsageLimitWait(): Promise<void>;
  clearTaskError(): Promise<void>;
  forkMessage(task: string, id: string): Promise<void>;
  quoteCompanion(id: string): void;
  roomMentionIds(text: string, tracked: TrackedMention[]): string[];
  roomEditedMentions(previous: string, text: string, tracked: TrackedMention[], start?: number, end?: number): TrackedMention[];
  saveRoomDraft(key: string, thread: string, draft: RoomPending): void;
  groupSettings(key: string): import('./groupManagement').GroupManagement | undefined;
  groupChoices(member?:string):string[];
  groupInvitation():Promise<string>;
  revokeGroupInvitation():Promise<void>;
  pickGroupAvatar():Promise<boolean>;
  groupInvitees():Row[];
  manageGroup(action:string,member:string,value:string):Promise<void>;
  roomTopics():Row[];
  openRoomThread(id: string): Promise<void>;
  closeRoomThread(): boolean;
  sendRoom(text: string, mentions: string[], files: Attachment[], quote: string): Promise<void>;
  pickRoomFiles(kind: string, files: Attachment[], added: (file: Attachment) => void): Promise<void>;
  reactToRoomMessage(id:string, emoji:string, present:boolean):Promise<void>;
  roomFile(id: string, file: string): Promise<MediaInfo>;
  roomThumbnail(id: string, file: string, visible: () => boolean, refresh?: boolean): Promise<string>;
  roomTargets(): Promise<Row[]>;
  moveRoom(target: string, retry: boolean): Promise<void>;
  closeCloudCompanion(): void;
  cloudHistory(older: boolean): Promise<void>;
  taskFileDisplay(value?: TaskFileDisplay): Promise<TaskFileDisplay>;
  taskFiles(path: string, directory: boolean): Promise<TaskFiles>;
  taskFileSearch(): TaskSearch;
  taskMedia(path: string, kind: string, visible: () => boolean, onCancel?: (abort: () => void) => void): Promise<PreviewAsset>;
  taskDesktop(): DesktopViewer;
  deviceDesktop(host: string, visible: () => boolean): DesktopViewer;
  addReference(task: string, id: string): void;
  answerCards(): import('./richCards').TaskAnswerCards | undefined;
  visibleHomePr(host:string,id:string,on:boolean):void;
  setHomeProjectMuted(item: Row, mute: boolean): Promise<void>;
  homeProject(host: string, id:string): import('./taskActions').ProjectEditor;
  homeTaskLink(host: string, id: string): string;
  homeTaskActions(host: string, id: string): Promise<import('./taskActions').TaskActions>;
  taskActions(): import('./taskActions').TaskActions;
  sendQuestionFollowUp(task: string, id: string, drafts: FollowUpAnswer[]): Promise<string>;
  revealQuestionMessage(clientId: string): string;
  searchHistory(query: string, scope: string, status: string, task?: string): Promise<Row[]>;
  openSearchResult(hit: Row): Promise<void>;
  focusHistory(message: string, current?: () => boolean): Promise<void>;
  searchTask(query: string): string[];
  toggleWork(id: string): void;
  openTask(id: string): Promise<void>;
  addFilePathToDraft(path:string):void;
  worktreeChoices(project:string,list?:boolean):Promise<WorktreeChoice | undefined>;
  pendingWorktreeCleanup():Promise<string>;
  create(title: string, project?: string, firstText?: string, engine?: string, draftOnly?: boolean, worktree?:WorktreeChoice, cleanupKey?:string): Promise<boolean | undefined>;
  snapshotNew(): NewTaskDraft | undefined;
  beginNew(snapshot?: NewTaskDraft): void;
  leaveNew(confirmDiscard: () => Promise<boolean>): Promise<boolean>;
  cancelNew(): void;
  configureNew(engine?: string): Promise<void>;
  changeHomeTask(host: string, id: string, action: string, title: string, confirmArchive: (names: string[]) => Promise<boolean>): Promise<void>;
  rename(title: string): Promise<void>;
  browse(path: string): Promise<FolderList>;
  shareImage(index: number): string;
  engines(): Promise<string[]>;
  preferences(kind: string): Promise<PreferenceOption[]>;
  loadModelPicker(): Promise<UnifiedPickerSnapshot>;
  modelPickerSnapshot(): UnifiedPickerSnapshot | null;
  modelSettings(id: string): Promise<ModelSettings>;
  setModelParameter(id: string, change: ModelParameterChange): Promise<ModelSettings>;
  toggleModelFavorite(id: string): Promise<ModelFavoriteResult>;
  restoreModelRecommended(id: string): Promise<ModelRestoreResult>;
  setComposerEffort(effort: string): Promise<void>;
  applyPreference(kind: string, value: string): Promise<void>;
  removeUpload(id: string): void;
  retryFile(id?: string): Promise<boolean | undefined>;
  reconnect(): Promise<void>;
  historicalWorkerRows(status: string, query: string, scope: string): Row[];
  setHomeScope(id: string): void;
  setHomeStatus(status: string): Promise<void> | void;
  more(): Promise<void>;
  older(): Promise<void>;
  decide(id: string, choice: string, confirmedKey?: string): Promise<void>;
  editAnswer(id: string, key: string, value: string | null, select: boolean): void;
  retryOriginal(): Promise<void>;
  checkDelivery(): Promise<void>;
  control(resume: boolean): Promise<void>;
  editDraft(text: string): void;
  flushDraft(): Promise<void>;
  back(): Promise<void>;
  send(text: string): Promise<void>;
  addPicture(asset: import('./imageAnnotation').PreparedAsset, replaceId?:string): Promise<boolean | undefined>;
  addFile(kind: string, prepared?: PreparedPicture): Promise<boolean | undefined>;
  cachedThumbnail(path: string): string;
  thumbnail(file: MediaInfo, visible: () => boolean, refresh?: boolean): Promise<string>;
  localPreview(id: string): string;
  previewMedia(path: string, preferInline?: boolean): Promise<TaskMediaSource>;
  previewUrl(path: string, preferInline?: boolean): Promise<string>;
  removeFile(id: string): Promise<void>;
  cancelTransfer(): void;
  startHeldVoice(): boolean;
  finishHeldVoice(autoSend: boolean, submit: () => Promise<void>): Promise<void>;
  startVoice(start?: number, end?: number): void;
  finishVoice(): Promise<boolean | undefined>;
  finishVoiceForSend(): Promise<boolean>;
  cancelVoice(): void;
  dismissShare(): void;
  acceptShare(): Promise<void>;
  notificationSettings(): Promise<void>;
  changePushPreview(enabled: boolean): Promise<void>;
  renameSelf(name: string | null): Promise<void>;
  changePush(enabled: boolean): Promise<void>;
  logout(): Promise<void>;
}
