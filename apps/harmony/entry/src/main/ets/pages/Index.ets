import { BusinessError } from '@kit.BasicServicesKit';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import { LoginChallenge } from './LoginChallenge';
import { WelcomePages } from './WelcomePages';
import { AppWallpaper } from './AppWallpaper';
import { AfterEditorLayout } from './AfterEditorLayout';
import { BuddyCreate } from './BuddyCreate';
import { MessageActionGlyph } from './CompanionMessageActions';
import { titleTypography } from './titleTypography';
import { window, LengthMetrics, KeyboardAvoidMode as WindowKeyboardAvoidMode } from '@kit.ArkUI';
import { deviceInfo } from '@kit.BasicServicesKit';
import { PreparedAsset } from '../services/imageAnnotation';
import { AttachmentPreviewPage, PreviewBack } from './AttachmentPreviewPage';
import { AttachmentSizes, galleryItems, prefersInline, resolvedAttachment } from '../services/messageAttachments';
import { common } from '@kit.AbilityKit';
import { followSystemLanguage, refreshBubble } from '../services/interfacePreferences';
import { installInputs } from '../services/nativeEntry';
import { ModelBrandIcon } from './ModelBrandIcon';
import { ModelPickerRow, ModelSettingsPanel } from './ModelPickerRow';
import { selectedModel } from '../services/modelPicker';
import { filterUnifiedOptions } from '../services/unifiedModelPicker';
import { ModelSettings, ModelParameterChange, UnifiedPickerFilter, UnifiedPickerSubTab, UnifiedPickerSnapshot } from '../services/workspace';
import { AccountSwitcher } from './AccountSwitcher';
import { HomeManagementPage } from './HomeManagementPage';
import { HomeConnectionAvatar, HomeDrawerMenu } from './HomeDrawerMenu';
import { HomeConnectionNotice } from './HomeConnectionNotice';
import { HomeRemoteGuide } from './HomeRemoteGuide';
import { homeConnectionNotice, HomeNoticeView } from '../services/homeConnection';
import { HomeNetwork } from '../services/homeNetwork';
import { managementText } from '../services/homeManagement';
import { HomeDrawerFrame } from './HomeDrawerFrame';
import { DrawerInsets, homeDrawerInsets } from './homeDrawerInsets';
import { isAccountPanel, isPagePanel, panelAfterNotification, sharePickerAfterUpdate } from './navigationPanels';
import { SharedGuestPage } from './SharedGuestPage';
import { GroupProfilePage, groupSectionTitle } from './GroupProfilePage';
import { CompanionAvatar, companionPortraitKey } from './CompanionAvatar';
import { RoomConversation } from './RoomConversation';
import { sharePixels } from './ShareMessage';
import { MessageFooter } from './MessageFooter';
import { LoginBrand } from './LoginBrand';
import { DeviceNamePage } from './DeviceNamePage';
import { SettingsPage } from './SettingsPage';
import { homeDirectoryState, HomeDirectoryState, homeTaskSwipe, HomeTaskSwipe, homeTaskAccessible, homeTaskKey,
  groupHomeRows, buddySidebarTime, HomeDisplay, readHomeDisplay, matchesHomeDisplay, sortHomeRows, orderHomeGroups, inboxGroups, scheduleInboxRefresh, HomeGroup, matchingCompanions, formatDeviceLabel, automationPreviewText, automationViewAllText, collapseAutomationChildren } from '../services/homeList';
import { messageFileTarget } from '../services/taskModel';
import { TaskActionPanel } from './TaskActionPanel';
import { TaskSnoozeSheet, PiSessionTreePanel, TaskInfoPanel, RewindPreviewPanel } from './TaskMenuSubsheets';
import { TaskPluginsSheet } from './PluginSubsheets';
import { CompanionProfileSheet, CompanionImportSheet, VoiceCallSettingsSheet, VoiceCallTranscriptSheet } from './CompanionSubsheets';
import { ProjectEditor, TaskActions, SessionUsage, TaskOption, ModeChoices, RewindImpact } from '../services/taskActions';
import { TaskUsageCard } from './TaskUsageCard';
import { pasteboard } from '@kit.BasicServicesKit';
import { TaskFileEntry, WorktreeChoice } from '../services/workspace';
import { TaskFilesPage } from './TaskFilesPage';
import { TaskDesktopPage } from './TaskDesktopPage';
import { DirectoryItem, DirectorySource } from './DirectorySource';
import { HistorySource } from './HistorySource';
import { MessageScrollPosition } from './MessageScroll';
import { HistoryMessage, InteractionPanel, TaskErrorCard, WorkElapsed } from './TaskContent';
import { TaskQuestionForm } from './TaskQuestionForm';
import { COMPOSER_BORDER_WIDTH, COMPOSER_BUTTON_SIZE, COMPOSER_TRAILING_INSET, ComposerButton, ComposerModelButton, permissionIcon, permissionLabel } from './ComposerControls';
import { JUMP_SIZE, JumpToBottomButton, ChoiceRow, DirectoryRow, IconAction, PillAction, OptionRow } from './Controls';
import { AutomationGroup, Row as Item, RowTag, FollowUpAnswer, PreferenceOption, Workspace, Companion, CreationHost, ViewState, PendingUpload, Attachment, MediaInfo, Card, FolderList } from '../services/workspace';

const PRIVACY_URL = 'https://cindy.cn/privacy';
const TERMS_URL = 'https://cindy.cn/terms';

interface CodedError extends Error {
  code?: string;
}

interface DirectoryEntry {
  key: string;
  kind: 'match' | 'device' | 'heading' | 'task' | 'automationChild' | 'moreGroup' | 'moreAutomation' | 'empty';
  group?: HomeGroup;
  automation?: AutomationGroup;
  task?: Item;
  swipe?: HomeTaskSwipe;
  attention?: string;
}

const INBOX_COLLAPSED = ['inbox-working', 'inbox-snoozed', 'inbox-archived'];
const DEFAULT_HOME_OPTIONS: HomeDisplay = readHomeDisplay();
const DIRECTORY_ROW_INSETS: Padding = { left: 12, right: 16 };
const AUTOMATION_CHILD_INSETS: Padding = { left: 28, right: 16 };
interface TaskRowContent { item: Item; data: HomeDirectoryState }
interface TaskListContent extends TaskRowContent { child: boolean; entry: DirectoryEntry }
interface HeadingContent { group: HomeGroup; attention: string }
interface StatusContent { status: string; key: string }

@Entry
@Component
struct Index {
  @StorageProp('colorBlindFriendly') private colorBlind: boolean = false;
  @StorageProp('messageTypeScale') private messageScale: number = 1;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @State view: ViewState = { companionsCollapsed: false, showCollapsedCompanionAvatars: true, retryable: false, attachments: [], voice: '', transfer: '', pushStatus: '', pushEnabled: false,
    shareLabel: '', cards: [], activity: '', delivery: '', draft: '', linked: false, paused: false, moreTasks: false,
    hasOlder: false, running: false, ssoWaiting: false, ssoMethods: [], verification: '', accounts: [], account: '',
    relay: '', devices: [], tasks: [], messages: [], live: '', device: '', task: '', error: '' };
  @StorageProp('interfaceLocale') @Watch('localeChanged') private interfaceLocale: string = 'zh-CN';
  @StorageProp('diagnosticsEnabled') @Watch('diagnosticsChanged') private diagnosticLogging: boolean = false;
  private diagnosticsChanged(): void { this.workspace.settings.setDiagnostics(this.diagnosticLogging); }
  private localeChanged(): void { this.workspace.setLocale(this.interfaceLocale); this.refreshDirectory(); }

  @State loginWidth: number = 375;
  @State loginHeight: number = 740;
  @State phone: string = '';
  @State enterprise: boolean = false;
  @State org: string = '';
  @State otp: string = '';
  @State bindingInput: string = '';
  private scanGeneration: number = 0;
  @State @Watch('scheduleRoutes') creating: boolean = false;
  @State taskSearchOpen: boolean = false;
  @State taskQuery: string = '';
  @State searchHit: string = '';
  @State private questionHit: string = '';
  @State private revealQuestion: number = 0;
  private questionHitTimer: number = -1;
  @State searchIds: string[] = [];
  private sessionPanel?: TaskActions;
  private previewBack: PreviewBack = new PreviewBack();
  private childPanel: string = '';
  private parentPanel: string = '';
  private renameGeneration: number = 0;
  private renameEdits: number = 0;
  @State private suggesting: boolean = false;
  @State private menuUsage?: SessionUsage = undefined;
  @State private rewindImpact?: RewindImpact = undefined;
  @State private rewindRowId: string = '';
  private linkedFile?: TaskFileEntry;
  @State renaming: string = '';
  @State actionRow?: Item = undefined;
  @State @Watch('scheduleRoutes') groupProfileKey: string = '';
  @State @Watch('scheduleRoutes') private groupSection: string = '';
  private groupTarget: string = '';
  private groupSaving: boolean = false;
  private paths: NavPathStack = new NavPathStack();
  private routesScheduled: boolean = false;
  @State private directoryData: HomeDirectoryState = homeDirectoryState(this.view);
  @State private nestedDirectory?: HomeDirectoryState = undefined;
  private directorySources = new Map<string, DirectorySource<DirectoryEntry>>();
  private directoryPage: string = 'home';
  private homeScroller = new ListScroller();
  private projectScroller = new ListScroller();
  private shareScroller = new ListScroller();
  private homeProjectEditor?: ProjectEditor;
  private listOptions(data: HomeDirectoryState = this.directoryData): HomeDisplay { return data.homeDisplay || DEFAULT_HOME_OPTIONS; }
  private settingsScroller = new Scroller();
  @State showSearch: boolean = false;
  @State @Watch('scheduleRoutes') pickingShareTarget: boolean = false;
  @State @Watch('refreshDirectory') shareQuery: string = '';
  @State @Watch('refreshDirectory') sortBy: string = 'recent';
  @State @Watch('refreshDirectory') groupProjects: boolean = true;
  @State @Watch('refreshDirectory') groupDevices: boolean = true;
  private attachmentSizes: AttachmentSizes = new AttachmentSizes();
  private previewItems: MediaInfo[] = [];
  private previewIndex: number = -1;
  @State previewGeneration: number = 0;
  @State previewThumbnail: string = '';
  @State previewLoading: boolean = false;
  @State composing: boolean = false;
  @State initializing: boolean = true;
  @State busy: boolean = false;
  @State notice: string = '';
  @State codeSent: boolean = false;
  @State consent: boolean = false;
  @State @Watch('scheduleRoutes') panel: string = '';
  private managementDesktopId: string = '';
  private importHost: string = '';
  private voiceSettingsReturn: string = '';
  @State @Watch('drawerChanged') drawerOpen: boolean = false;
  @State private logoutBusy: boolean = false;
  private drawerIntent: string = '';
  private drawerUsageHost: string = '';
  private homeNetwork: HomeNetwork = new HomeNetwork();
  @State @Watch('refreshDirectory') query: string = '';
  @State companionsExpanded: boolean = false;
  @State @Watch('homeStatusChanged') statusFilter: string = 'active';
  private homeStatusChanged(): void { this.workspace.setHomeStatus(this.statusFilter); this.refreshDirectory(); }
  @State @Watch('refreshDirectory') scope: string = '';
  @State @Watch('refreshDirectory') collapsed: string[] = INBOX_COLLAPSED.slice();
  @State @Watch('refreshDirectory') expandedAutomations: string[] = [];
  @State @Watch('scheduleRoutes') projectList: Item | undefined = undefined;
  @State @Watch('scheduleRoutes') automationList: AutomationGroup | undefined = undefined;
  @State engine: string = '';
  @State engineOptions: string[] = [];
  @State choices: PreferenceOption[] = [];
  @State private modelQuery: string = '';
  @State private modelFilter: string = 'all';
  @State private modelSubTab: string = 'all';
  @State private modelFilters: UnifiedPickerFilter[] = [];
  @State private modelSubTabs: UnifiedPickerSubTab[] = [];
  @State private modelPickerLegacy: boolean = false;
  @State private modelSearchFocused: boolean = false;
  private modelListScroller: Scroller = new Scroller();
  @State private settingsOption?: PreferenceOption = undefined;
  @State private modelSettings?: ModelSettings = undefined;
  @State private loadingModels: boolean = false;
  @State folders: FolderList = { path: '', parent: '', rows: [] };
  @State manualInputHeight?: number = undefined;
  @State measuredInputHeight: number = 48;
  @State availableHeight: number = 640;
  @State composerInset: number = 16;
  @State topInset: number = 0;
  @State bottomInset: number = 0;
  @State private drawerInsets: DrawerInsets = { left: 0, top: 0, right: 0, bottom: 0 };
  @State keyboardShown: boolean = false;
  private appWindow?: window.Window;
  private environmentListener?: number;
  private areaChanged = (event: window.AvoidAreaOptions): void => {
    if (event.type === window.AvoidAreaType.TYPE_SYSTEM || event.type === window.AvoidAreaType.TYPE_CUTOUT ||
      event.type === window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR) this.windowSizeChanged();
  };
  private windowSizeChanged = (): void => {
    if (this.appWindow) this.readWindowInsets(this.appWindow);
  };
  private keyboardChanged = (height: number): void => {
    const closing = this.keyboardShown && height === 0;
    this.keyboardShown = height > 0;
    if (closing && this.inputOpen && !this.panel) this.foldComposer();
  };
  @State private historyPosition: MessageScrollPosition = new MessageScrollPosition();
  private dragStart: number = 48;
  @State pathInput: string = '';
  @State @Watch('projectChanged') project: string = '';
  @State private treeChoice?:WorktreeChoice=undefined;
  @State private useTree:boolean=false;
  @State private sourceBranch:string='';
  private treeQuery:number=0;
  private async projectChanged():Promise<void> {
    const seq=++this.treeQuery, project=this.project,host=this.view.device;
    this.treeChoice=undefined;this.useTree=false;this.sourceBranch='';
    if(!project || !host) return;
    try {
      const choice=await this.workspace.worktreeChoices(project);
      if(seq===this.treeQuery && this.view.device===host && this.project===project){
        this.treeChoice=choice; this.sourceBranch=choice?.sourceBranch || '';
      }
    } catch {}
  }
  private async selectWorktree(on:boolean):Promise<void>{
    const seq=++this.treeQuery,host=this.view.device,project=this.project;
    if(!on){this.useTree=false;return;}
    const choice=await this.workspace.worktreeChoices(project,true);
    if(seq!==this.treeQuery || this.view.device!==host || project!==this.project || !choice) return;
    this.treeChoice=choice;this.sourceBranch=choice.sourceBranch;this.useTree=true;
  }
  @State inputOpen: boolean = false;
  @State @Watch('scheduleRoutes') selectedFile: MediaInfo | undefined = undefined;
  @State previewSource: string = '';
  @StorageProp('voiceAutoSend') private autoSendVoice: boolean = false;
  @State private voiceHeld: boolean = false;
  private holdX: number = 0;
  private holdY: number = 0;
  @State voiceElapsed: number = 0;
  @State private taskMoving: boolean = false;
  @State private homeMoving: boolean = false;
  private voiceTimer: number = -1;
  @State private modes: ModeChoices = {plan:false,collab:false};
  @State private sharingRows:boolean = false;
  @State private selectedRows:string[] = [];
  @State private matches:TaskOption[] = [];
  @State private paletteText:string = '';
  @State private palettePending:boolean = false;
  @State private paletteError:boolean = false;
  private paletteTimer:number = -1;
  private paletteRevision:number = 0;
  private editor: TextAreaController = new TextAreaController();
  private selectionDraft: string | undefined = undefined;
  private selectionStart: number = 0;
  private selectionEnd: number = 0;
  private resumeTyping: boolean = false;
  private caretRevision: number = 0;
  @State resend: number = 0;
  @State cardIndex: number = 0;
  private resendTimer: number = -1;
  private historySource: HistorySource = new HistorySource();
  private scroll: Scroller = new Scroller();
  private pulledHistory: boolean = false;
  private scrollTimer: number = -1;
  private directoryFor(page: string): HomeDirectoryState {
    return page === 'home' ? this.directoryData : this.nestedDirectory || this.directoryData;
  }

  private directorySource(page: string): DirectorySource<DirectoryEntry> {
    let source = this.directorySources.get(page);
    if (!source) {
      source = new DirectorySource<DirectoryEntry>();
      this.directorySources.set(page, source);
    }
    return source;
  }

  private searchKey: string = '';
  private searchTimer: number = -1;
  private searchGeneration: number = 0;
  private results: Item[] = [];
  @State private rowWidth: number = 375;

  private updateMatches(page: string): void {
    const query = page === 'home' && this.showSearch && this.view.account ? this.query.trim() : '';
    const key = query ? JSON.stringify([this.view.account, query, this.scope, this.statusFilter, this.view.relay,
      this.view.devices.filter((device: Item) => !device.offline).map((device: Item) => device.id)]) : '';
    if (this.searchKey === key) return;
    this.searchKey = key;
    const generation = ++this.searchGeneration;
    clearTimeout(this.searchTimer);
    this.results = [];
    if (!query) return;
    this.searchTimer = setTimeout(() => {
      if (generation !== this.searchGeneration || !this.showSearch) return;
      this.workspace.searchHistory(query, this.scope, this.statusFilter).then((hits: Item[]) => {
        if (generation !== this.searchGeneration || this.query.trim() !== query || !this.showSearch) return;
        this.results = hits;
        this.refreshDirectory();
      });
    }, 300);
  }

  private inboxTimer: number = -1;
  private refreshDirectory(): void {
    clearTimeout(this.inboxTimer);
    const page = this.directoryPage;
    if (!this.pageVisible || this.routesScheduled || !['home', 'project', 'automation', 'share'].includes(page)) return;
    this.updateMatches(page);
    const entries = this.view.account ? this.directoryEntries(page) : [];
    const withPr = this.listOptions(this.directoryFor(page)).fields.includes('pr');
    this.directorySource(page).replace(entries, (entry: DirectoryEntry) => this.directoryKey(entry, withPr));
  }

  private updateDirectory(state: ViewState, refresh: boolean = false): void {
    const home = this.directoryPage === 'home';
    const next = homeDirectoryState(state, this.directoryData, this.pageVisible && home);
    if (next !== this.directoryData) {
      if (next.account !== this.directoryData.account) {
        this.directorySources.forEach((source: DirectorySource<DirectoryEntry>) => source.clear());
      }
      this.directoryData = next;
      refresh = true;
    }
    if (this.pageVisible && ['project', 'automation', 'share'].includes(this.directoryPage)) {
      const nested = homeDirectoryState(state, this.nestedDirectory || next);
      if (nested !== this.nestedDirectory) {
        this.nestedDirectory = nested;
        refresh = true;
      }
    } else if (this.nestedDirectory && (home || this.nestedDirectory.account !== state.account)) {
      this.nestedDirectory = undefined;
    }
    if (refresh) this.refreshDirectory();
  }

  private workspace: Workspace = new Workspace((state: ViewState) => {
    const switched = state.task !== this.view.task;
    const notification = !!state.notificationRevision && state.notificationRevision !== this.view.notificationRevision;
    if (notification) {
      if (this.panel === 'manage-desktop') this.managementDesktopId = '';
      if (this.panel === 'task-files') this.linkedFile = undefined;
      this.panel = panelAfterNotification(this.panel);
      this.drawerIntent = ''; this.drawerOpen = false; this.groupProfileKey = '';
      this.closePreview();
    }
    const searchChanged = state.messages !== this.view.messages;
    if (switched || state.device !== this.view.device || state.account !== this.view.account) {
      this.endSearch(); this.questionHit = ''; clearTimeout(this.questionHitTimer);
    }
    const previousTail = this.view.messages[this.view.messages.length - 1];
    const tailChanged = previousTail?.id !== state.messages[state.messages.length - 1]?.id;
    const changed = tailChanged || state.messages.length !== this.view.messages.length || state.live !== this.view.live;
    if (state.account !== this.view.account) { this.attachmentSizes = new AttachmentSizes(); this.companionsExpanded = false; this.scope = ''; this.query = ''; this.showSearch = false; this.shareQuery = ''; this.sortBy = 'recent'; this.groupProjects = true; this.groupDevices = true; this.collapsed = INBOX_COLLAPSED.slice(); this.expandedAutomations = []; this.projectList = undefined; this.automationList = undefined; this.statusFilter = 'active'; }
    const picking = sharePickerAfterUpdate(this.view, state, this.pickingShareTarget);
    if (picking !== this.pickingShareTarget) this.pickingShareTarget = picking;
    if (state.shareVersion !== this.view.shareVersion && state.shareLabel) {
      this.projectList = undefined; this.automationList = undefined; this.shareQuery = ''; this.panel = ''; this.drawerIntent = ''; this.drawerOpen = false;
      this.closePreview();
    } else if (!state.shareLabel) { this.shareQuery = ''; }
    if (this.projectList && !state.devices.some((host: Item) => host.id === this.projectList?.host)) this.projectList = undefined;
    if (this.automationList && !state.devices.some((host: Item) => host.id === this.automationList?.host)) this.automationList = undefined;
    if (this.scope && !state.devices.some((d: Item) => d.id === this.scope)) { this.scope = ''; }
    if (!switched && state.task && tailChanged) this.historyPosition.observeTail(previousTail, state.messages);
    this.historySource.replace(state.messages);
    if (state.device !== this.view.device || switched) this.creating = false;
    if (switched || state.device !== this.view.device || state.account !== this.view.account) {
      const keepAccountPage = !!state.account && state.account === this.view.account && isAccountPanel(this.panel);
      this.taskQuery = ''; this.searchHit = ''; this.searchIds = []; this.linkedFile = undefined;
      this.sessionPanel = undefined; this.menuUsage = undefined; this.childPanel = ''; this.parentPanel = '';
      this.settingsOption = undefined; this.modelSettings = undefined;
      this.dismissPalette(); this.sharingRows = false; this.selectedRows = [];
      this.renameGeneration++; this.suggesting = false;
      this.drawerIntent = ''; this.drawerOpen = false;
      if (!keepAccountPage) this.panel = '';
      this.closePreview(); this.inputOpen = false; this.manualInputHeight = undefined; this.actionRow = undefined; this.cardIndex = 0; this.historyPosition.pin(); this.engine = ''; this.engineOptions = []; this.choices = [];
      this.folders = { path: '', parent: '', rows: [] }; this.project = ''; this.renaming = '';
      this.resetEditorSelection();
    }
    if (this.panel === 'manage-desktop' && (state.account !== this.view.account || !state.devices.some((d:Item)=>d.id===this.managementDesktopId && !d.offline) || state.relay !== 'online')) this.closePanel();
    if (!state.linked && ['task-files', 'task-desktop'].includes(this.panel)) this.panel = '';
    if (this.selectedFile && !this.selectedFile.messageId && this.previewItems.length && this.view.pendingUploads?.length) {
      const prev = this.selectedFile;
      const items: MediaInfo[] = [];
      let selected: MediaInfo | undefined = undefined;
      for (const item of this.previewItems) {
        const pending = this.view.pendingUploads.find((p: PendingUpload) => p.id === item.id);
        let next: MediaInfo | undefined = item;
        if (pending && !state.pendingUploads?.some((p: PendingUpload) => p.id === pending.id)) {
          next = state.attachments.find((a: Attachment) => this.workspace.localPreview(a.id) === pending.previewUri);
        }
        if (next) { items.push(next); if (item.id === prev.id) selected = next; }
      }
      if (this.previewIndex >= 0) {
        if (selected) {
          this.previewItems = items; this.previewIndex = items.indexOf(selected);
          if (selected.id !== prev.id) this.selectedFile = selected;
        } else this.closePreview();
      }
    }
    if (this.view.cloudCompanion && (state.cloudCompanion?.key !== this.view.cloudCompanion.key || state.cloudThread !== this.view.cloudThread)) this.closePreview();
    if (this.cardIndex >= state.cards.length) this.cardIndex = 0;
    if (state.paused && !this.view.paused) this.inputOpen = true;
    if (!state.voice) this.voiceHeld = false;
    if (state.voice !== this.view.voice) {
      clearInterval(this.voiceTimer);
      this.voiceElapsed = 0;
      if (state.voice === '录音中') {
        const started = Date.now();
        this.voiceTimer = setInterval(() => { this.voiceElapsed = Math.floor((Date.now() - started) / 1000); }, 1000);
      }
    }
    const appearanceChanged = !!state.account !== !!this.view.account;
    const voiceEnded = !!this.view.voice && !state.voice;
    const caretChanged = state.voiceCaret !== this.view.voiceCaret || state.voicePreview !== this.view.voicePreview;
    if (!state.draft && this.view.draft) this.manualInputHeight = undefined;
    const routeChanged = notification || state.cloudCompanion?.key !== this.view.cloudCompanion?.key || switched || state.account !== this.view.account || state.shareLabel !== this.view.shareLabel;
    if (this.groupProfileKey && (this.groupProfileKey !== state.cloudCompanion?.key || state.account !== this.view.account)) this.groupProfileKey = '';
    const refreshModel = this.expanded() && (state.model !== this.view.model || state.provider !== this.view.provider || state.agent !== this.view.agent || (!this.view.linked && state.linked));
    if (this.sharingRows && this.selectedRows.length) {
      const visible = new Set(state.messages.filter((r:Item) => this.shareable(r)).map((r:Item) => r.id));
      const kept = this.selectedRows.filter((id:string) => visible.has(id));
      if (kept.length !== this.selectedRows.length) this.selectedRows = kept;
    }
    if (!state.linked || (this.paletteText && state.draft !== this.paletteText)) this.dismissPalette();
    const incoming=!!state.account && (!!this.workspace.invitation || !!this.workspace.guestTarget) && (!this.view.account || this.view.invitationRevision!==state.invitationRevision);
    const incomingRelay = !!state.account && !!this.workspace.settings.relays.invitation &&
      (!this.view.account || this.view.relayInvitationRevision !== state.relayInvitationRevision);
    const focus = state.focusRevision !== this.view.focusRevision ? state.focusClientId : '';
    this.view = state;
    if (focus && state.focusContext?.length) this.panel = 'history-context';
    else if (focus) this.jumpFromQuestion(focus);
    if (incomingRelay) this.panel = 'settings';
    if(incoming) this.panel='shared-guest';
    if (searchChanged && this.taskSearchOpen && this.taskQuery.trim()) {
      const ids = this.workspace.searchTask(this.taskQuery);
      this.searchIds = ids; if (!ids.includes(this.searchHit)) this.searchHit = ids[0] || '';
    }
    if (refreshModel) this.workspace.loadComposerModel();
    if (routeChanged) this.scheduleRoutes();
    else if (!this.routesScheduled) this.updateDirectory(this.view);
    if (!switched && state.voiceCaret !== undefined && (caretChanged || voiceEnded)) {
      const caret = state.voiceCaret;
      const focus = voiceEnded && this.resumeTyping;
      if (voiceEnded) {
        this.resumeTyping = false;
        this.selectionDraft = state.draft; this.selectionStart = caret; this.selectionEnd = caret;
        if (focus || (state.draft && !this.busy)) this.inputOpen = true;
      }
      const revision = ++this.caretRevision;
      this.getUIContext().postFrameCallback(new AfterEditorLayout(() => {
        if (revision !== this.caretRevision || this.view.task !== state.task || this.view.device !== state.device || this.view.voiceCaret !== caret ||
          this.view.voice !== state.voice || this.view.draft !== state.draft || this.view.cards.length || this.selectedFile || this.panel) return;
        if (focus) this.getUIContext().getFocusController().requestFocus(this.creating ? 'first-message' : 'composer');
        this.editor.caretPosition(caret);
      }));
    } else if (voiceEnded) { this.resumeTyping = false; }
    if (appearanceChanged) { this.updateBars(); this.syncHomeNetwork(); }
    if (switched) { this.pulledHistory = false; this.composing = false; }
    if (state.task && this.historyPosition.following && (changed || switched)) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = setTimeout(() => {
        if (this.view.task === state.task && this.historyPosition.following) this.scroll.scrollEdge(Edge.Bottom);
      }, 35);
    }
  }, true);

  aboutToAppear(): void {
    this.environmentListener = this.getUIContext().getHostContext()?.getApplicationContext().on('environment', {
      onConfigurationUpdated: () => {
        followSystemLanguage(this.getUIContext().getHostContext() as common.UIAbilityContext);
        this.updateBars();
      },
      onMemoryLevel: () => {}
    });
    this.updateBars();
    installInputs(this.workspace);
    this.diagnosticsChanged();
    this.getUIContext().setKeyboardAvoidMode(WindowKeyboardAvoidMode.RESIZE);
    this.run(async () => {
      try { await this.workspace.init(this.getUIContext().getHostContext() as common.UIAbilityContext, this.interfaceLocale); }
      finally { this.initializing = false; }
    });
  }

  onWillApplyTheme(): void { this.updateBars(); }

  private readWindowInsets(win: window.Window): void {
    const system = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
    const indicator = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
    const cutout = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
    const bounds = win.getWindowProperties().windowRect;
    const ui = this.getUIContext();
    this.topInset = ui.px2vp(system.topRect.height);
    this.bottomInset = ui.px2vp(indicator.bottomRect.height);
    const next = homeDrawerInsets([system, cutout, indicator], bounds.width, bounds.height, ui.vp2px(1));
    const old = this.drawerInsets;
    if (old.top !== next.top || old.bottom !== next.bottom || old.left !== next.left || old.right !== next.right) {
      this.drawerInsets = next;
    }
  }

  private async updateBars(): Promise<void> {
    const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
    if (!ctx) return;
    try {
      const win = await window.getLastWindow(ctx);
      if (this.appWindow !== win) {
        this.appWindow?.off('avoidAreaChange', this.areaChanged);
        this.appWindow?.off('windowSizeChange', this.windowSizeChanged);
        this.appWindow?.off('keyboardHeightChange', this.keyboardChanged);
        this.appWindow = win;
        win.on('keyboardHeightChange', this.keyboardChanged);
        win.on('avoidAreaChange', this.areaChanged);
        win.on('windowSizeChange', this.windowSizeChanged);
      }
      this.readWindowInsets(win);
      refreshBubble(ctx);
      const colors = ctx.resourceManager;
      const bg = colors.getColorSync((this.view.account ? $r('app.color.canvas') : $r('app.color.login_bg')).id);
      const fg = colors.getColorSync($r('app.color.ink').id);
      const background = '#' + (bg >>> 0).toString(16).padStart(8, '0').slice(-6);
      const foreground = '#' + (fg >>> 0).toString(16).padStart(8, '0').slice(-6);
      win.setWindowBackgroundColor(background);
      await win.setWindowSystemBarProperties({ statusBarColor: this.view.account ? '#00000000' : background, navigationBarColor: this.view.account ? '#00000000' : background,
        statusBarContentColor: foreground, navigationBarContentColor: foreground });
    } catch {}
  }

  private async run(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.notice = '';
    try { await action(); }
    catch (error) { this.notice = (error as Error).message || this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.operation_failed').id); }
    finally { this.busy = false; }
  }

  private respond(action: () => Promise<void>): void {
    const task = this.view.task;
    this.notice = '';
    action().catch((error: Error) => {
      if (this.view.task !== task) return;
      this.notice = error.message || this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.operation_failed').id);
    });
  }

  @State private pageVisible: boolean = true;

  private scheduleRoutes(): void {
    if (!this.groupProfileKey) {
      if (this.groupSection) this.groupSection = '';
      this.groupTarget = '';
      this.groupSaving = false;
    }
    if (!this.groupSection && this.groupTarget) this.groupTarget = '';
    if (this.childPanel && this.panel !== this.childPanel) { this.childPanel = ''; this.parentPanel = ''; }
    if (this.routesScheduled) return;
    this.routesScheduled = true;
    Promise.resolve().then(() => {
      this.routesScheduled = false;
      const next: string[] = [];
      if (this.view.account) {
        if (this.projectList) next.push('project');
        if (this.automationList) next.push('automation');
        if (this.view.task) next.push('task');
        else if (this.view.cloudCompanion) {
          next.push('cloud');
          if (this.view.cloudCompanion.group && this.groupProfileKey === this.view.cloudCompanion.key) {
            if (this.groupSection !== 'topics') next.push('group-profile');
            if (this.groupSection) next.push('group-section-' + this.groupSection);
          }
        }
        else if (this.creating) next.push('new');
        if (this.sharePicker()) next.push('share');
        if (this.panel === 'settings' || this.panel === 'device-name') next.push('settings');
        if (this.panel === 'device-name') next.push('device-name');
        if (this.panel === 'manage-desktop') next.push('manage-devices', 'manage-desktop');
        else if (isAccountPanel(this.panel)) next.push(this.panel);
        if (this.view.task && ['task-files', 'task-desktop'].includes(this.panel)) next.push(this.panel);
        if (this.selectedFile) next.push('preview');
      }
      const top = next[next.length - 1];
      this.directoryPage = top || 'home';
      this.updateDirectory(this.view, true);
      this.workspace.setForeground(this.pageVisible && top === 'task');
      const current = this.paths.getAllPathName();
      for (const page of current) {
        if (!next.includes(page)) this.directorySources.delete(page);
      }
      let common = 0;
      while (common < current.length && common < next.length && current[common] === next[common]) common++;
      if (common === current.length && common === next.length) return;
      if (common + 1 === current.length && common + 1 === next.length) {
        this.paths.replacePath(new NavPathInfo(next[common], undefined));
        return;
      }
      if (common < current.length) {
        if (common) this.paths.popToIndex(common - 1, common === next.length);
        else this.paths.clear(!!this.view.account && !next.length);
      }
      for (let i = common; i < next.length; i++) this.paths.pushPath(new NavPathInfo(next[i], undefined), i === next.length - 1);
    });
  }

  onBackPress(): boolean {
    if (this.drawerOpen) { this.drawerOpen = false; return true; }
    if (this.selectedFile) { if (!this.previewBack.handle?.()) this.closePreview(); return true; }
    if (this.panel) { this.closePanel(); return true; }
    if (this.paletteText) { this.dismissPalette(); return true; }
    if (this.sharingRows) { this.sharingRows = false; this.selectedRows = []; return true; }
    if (this.taskSearchOpen) { this.endSearch(); return true; }
    if (!this.view.account && this.view.loginSaving) return true;
    if (this.view.account && this.view.onboarding) { this.run(() => this.workspace.dismissWelcome()); return true; }
    if (!this.view.account && (this.codeSent || this.enterprise || this.loginStep() || this.view.ssoWaiting)) {
      this.scanGeneration++;
      this.codeSent = false; this.enterprise = false; this.otp = ''; this.bindingInput = ''; this.notice = '';
      clearInterval(this.resendTimer);
      if (this.view.ssoWaiting) this.workspace.cancelSSO().catch((e: Error) => { this.notice = e.message; });
      else this.workspace.clearMethods();
      return true;
    }
    if (this.view.voice) { this.workspace.cancelVoice(); return true; }
    if (this.view.editingMessage) { this.workspace.cancelMessageEdit(); return true; }
    if (this.sharePicker()) { this.workspace.dismissShare(); return true; }
    if (this.creating) {
      this.leaveNewTask().catch((error: Error) => { this.notice = error.message; });
      return true;
    }
    if (this.view.shareLabel) { this.pickingShareTarget = true; return true; }
    if (this.groupProfileKey) {
      if (!this.groupSaving) {
        if (this.groupSection && this.groupSection !== 'topics') this.groupSection = '';
        else this.groupProfileKey = '';
      }
      return true;
    }
    if (this.view.cloudCompanion) { if (this.workspace.closeRoomThread()) return true; this.workspace.closeCloudCompanion(); return true; }
    if (!this.view.task && this.automationList) { this.automationList = undefined; return true; }
    if (!this.view.task && this.projectList) { this.projectList = undefined; return true; }
    if (!this.view.task && this.showSearch) { this.showSearch = false; this.query = ''; return true; }
    if (!this.view.task) return false;
    this.run(() => this.workspace.back());
    return true;
  }

  private async leaveNewTask(): Promise<void> {
    const left = await this.workspace.leaveNew(() => new Promise<boolean>((resolve) => {
      this.getUIContext().showAlertDialog({
        title: $r('app.string.discard_send_title'), message: $r('app.string.discard_send_hint'),
        cancel: () => resolve(false),
        primaryButton: { value: $r('app.string.keep_waiting'), action: () => resolve(false) },
        secondaryButton: { value: $r('app.string.discard_send'), action: () => resolve(true) }
      });
    }));
    if (left) {
      this.creating = false;
      this.foldComposer();
      this.pickingShareTarget = !!this.view.shareLabel;
    }
  }

  private syncHomeNetwork(): void {
    if (this.pageVisible && this.view.account) this.homeNetwork.start((down: boolean) => this.workspace.setNetworkUnavailable(down));
    else this.homeNetwork.stop();
  }

  onPageShow(): void {
    this.pageVisible = true;
    this.syncHomeNetwork();
    this.scheduleRoutes();
  }

  onPageHide(): void {
    clearTimeout(this.inboxTimer);
    this.pageVisible = false; this.drawerIntent = ''; this.homeNetwork.stop();
    this.workspace.setForeground(false);
    this.resumeTyping = false; this.caretRevision++;
    if (this.panel === 'manage-desktop') this.closePanel();
    if (this.panel === 'task-desktop' || this.panel === 'buddy-call') this.panel = '';
    this.workspace.endCompanionCall().catch(()=>{});
    this.workspace.cancelVoice();
    this.workspace.flushDraft().catch((e: Error) => { this.notice = e.message; });
  }

  private async openPolicy(url: string): Promise<void> {
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    await context.startAbility({ action: 'ohos.want.action.viewData', entities: ['entity.system.browsable'], uri: url });
  }

  private deviceLabel(item: Item): string {
    return formatDeviceLabel(item, this.view.devices, this.interfaceLocale);
  }

  private headerTitle(): ResourceStr {
    if (this.view.task) return this.titleCompanion(false)?.title || this.currentTaskItem()?.title || $r('app.string.task');
    return this.view.device ? $r('app.string.tasks') : $r('app.string.hosts');
  }

  private closePreview(): void {
    this.previewGeneration++; this.selectedFile = undefined; this.previewItems = []; this.previewIndex = -1;
    this.previewSource = ''; this.previewThumbnail = ''; this.previewLoading = false;
  }

  private pendingImage(item: PendingUpload): MediaInfo {
    return { id: item.id, path: item.id, name: item.title, mimeType: 'image/*', image: true };
  }

  private openDraftPreview(file: MediaInfo, local: string = ''): Promise<void> {
    this.previewItems = this.view.attachments.filter((a: Attachment) => !!a.mimeType?.startsWith('image/'));
    (this.view.pendingUploads || []).forEach((item: PendingUpload) => {
      if (item.previewUri) this.previewItems.push(this.pendingImage(item));
    });
    this.previewIndex = this.previewItems.findIndex((a: MediaInfo) => a.id === file.id);
    return this.loadPreview(file, local);
  }

  private openMessagePreview(row: Item, file: MediaInfo, thumbnail: string): void {
    this.previewItems = file.slot === undefined ? [] : galleryItems(this.view.cloudCompanion ? [row] : this.view.messages, !!this.view.cloudCompanion);
    this.previewIndex = this.previewItems.findIndex((a: MediaInfo) => a.messageId === file.messageId && a.slot === file.slot);
    this.loadPreview(file, '', thumbnail);
  }

  private async loadPreview(file: MediaInfo, local: string = '', thumbnail: string = ''): Promise<void> {
    const revision = ++this.previewGeneration;
    const room = this.view.cloudCompanion;
    this.selectedFile = file;
    this.previewSource = ''; this.previewThumbnail = thumbnail; this.previewLoading = true;
    try {
      if (local) { this.previewSource = local; }
      else if (room && file.messageId) {
        const resolved = await this.workspace.roomFile(file.messageId, file.id || file.path || '');
        if (revision === this.previewGeneration && this.selectedFile && this.view.cloudCompanion?.key === room.key) {
          this.selectedFile = resolvedAttachment(file, resolved);
          this.previewSource = resolved.url || '';
        }
      } else if (file.path) {
        const cached = this.workspace.localPreview(file.id || file.path);
        if (cached) { this.previewSource = cached; return; }
        const original = await this.workspace.previewMedia(file.path, prefersInline(file));
        if (revision === this.previewGeneration && this.selectedFile) {
          this.selectedFile = resolvedAttachment(file, original);
          this.previewSource = original.uri;
        }
      }
    } catch {
    } finally { if (revision === this.previewGeneration) this.previewLoading = false; }
  }

  private moveImage(offset: number): void {
    if (this.previewIndex < 0) return;
    const index = this.previewIndex + offset;
    const next = this.previewItems[index];
    if (!next) return;
    this.previewIndex = index;
    const pending = this.view.pendingUploads?.find((p: PendingUpload) => p.id === next.id);
    this.loadPreview(next, pending?.previewUri || '', this.workspace.cachedThumbnail(next.path || ''));
  }

  private expanded(): boolean {
    return this.creating || this.inputOpen || !!this.view.voice || this.panel === 'permission' || this.panel === 'model' || this.panel === 'model-settings';
  }

  private foldComposer(): void {
    this.inputOpen = false;
    this.getUIContext().getFocusController().clearFocus();
  }

  private resetEditorSelection(): void {
    this.selectionDraft = undefined;
    this.resumeTyping = false;
    this.caretRevision++;
  }

  private startDictation(): void {
    if (this.composing) return;
    if (this.selectionDraft === this.view.draft) this.workspace.startVoice(this.selectionStart, this.selectionEnd);
    else this.workspace.startVoice();
  }

  private releaseVoice(cancel: boolean): void {
    if (!this.voiceHeld) return;
    this.voiceHeld = false;
    if (cancel || !this.pageVisible || this.busy || this.panel || this.composing) {
      this.workspace.cancelVoice();
      return;
    }
    this.run(() => this.workspace.finishHeldVoice(this.autoSendVoice, async () => {
      if (this.pageVisible && !this.panel && !this.composing && this.autoSendVoice) await this.sendFromComposer();
    }));
  }

  private voiceTouch(event: TouchEvent): void {
    const finger = event.touches[0];
    if (event.type === TouchType.Down && finger) {
      this.holdX = finger.windowX; this.holdY = finger.windowY;
    } else if (this.voiceHeld && (event.type === TouchType.Cancel ||
      (finger && Math.hypot(finger.windowX - this.holdX, finger.windowY - this.holdY) > 44))) {
      this.releaseVoice(true);
    }
  }

  @Builder
  voiceMenu() {
    Menu() {
      MenuItem({ content: $r('app.string.voice_cancel') }).id('cancel-voice').onClick(() => this.workspace.cancelVoice())
    }
  }

  private attachmentCount(): number {
    return this.view.attachments.length + (this.view.pendingUploads?.length || (this.view.transfer && !this.view.uploadPending ? 1 : 0));
  }

  private async editUserMessage(task: string, id: string): Promise<void> {
    await this.workspace.beginMessageEdit(task, id);
    if (this.view.task !== task || this.view.editingMessage !== id) return;
    this.inputOpen = true;
    this.getUIContext().postFrameCallback(new AfterEditorLayout(() => {
      if (this.view.task !== task || this.view.editingMessage !== id) return;
      this.getUIContext().getFocusController().requestFocus('composer');
      this.editor.caretPosition(this.view.draft.length);
    }));
  }

  private dismissPalette():void {
    this.paletteRevision++; clearTimeout(this.paletteTimer); this.paletteText = ''; this.matches = [];
    this.palettePending = false; this.paletteError = false;
  }
  private lookupPalette(text:string):void {
    this.dismissPalette();
    if (!text || !this.view.taskTools || !this.view.linked || this.creating || this.view.editingMessage) return;
    const session = this.workspace.taskActions();
    if (session.paletteKind(text) === 'none') return;
    const revision = this.paletteRevision;
    this.paletteText = text; this.palettePending = true;
    this.paletteTimer = setTimeout(async () => {
      try {
        const choices = await session.palette(text);
        if (this.paletteRevision === revision) this.matches = choices;
      } catch { if (this.paletteRevision === revision) this.paletteError = true; }
      finally { if (this.paletteRevision === revision) this.palettePending = false; }
    },180);
  }
  @Builder
  inlinePalette() {
    if (this.palettePending) { LoadingProgress().height(24).width(24) }
    else if (this.paletteError) { PillAction({label:$r('app.string.retry'),onTap:() => this.lookupPalette(this.view.draft)}).id('palette-retry') }
    else if (!this.matches.length) { Text($r('app.string.palette_empty')).fontColor($r('app.color.muted')).fontSize(13*this.uiScale) }
    else {
      List() {
        ForEach(this.matches,(row:TaskOption,index:number) => {
          ListItem() {
            OptionRow({label:row.title,value:row.detail || '',control:'palette-'+index,action:() => {
              if (this.paletteText !== this.view.draft) return;
              this.dismissPalette(); this.workspace.editDraft(row.id); this.editor.caretPosition(row.id.length);
            }})
          }
        },(r:TaskOption) => r.id)
      }.height(Math.min(170,this.matches.length*48)).width('100%').scrollBar(BarState.Auto)
    }
  }
  private async sendFromComposer(): Promise<void> {
    if (this.view.voice && !await this.workspace.finishVoiceForSend()) return;
    if (!this.view.linked || this.composing || this.view.cards.length || (this.view.transfer && !this.view.uploadPending) || this.view.failedFile || this.view.delivery) return;
    if (this.creating) await this.newTask();
    else if (this.view.task) {
      const draft = this.view.draft;
      this.dismissPalette();
      if (this.view.taskTools && !this.view.editingMessage && draft.trimStart().startsWith('/')) {
        const action = await this.workspace.taskActions().desktopCommand(draft);
        if (action) {
          if (action !== 'side' && this.view.draft === draft) this.workspace.editDraft('');
          if (action === 'goal') this.openAction('goal');
          if (action === 'learn') this.getUIContext().getPromptAction().showToast({message:$r('app.string.learn_started')});
          return;
        }
      }
      try {
        await this.workspace.send(draft);
      } catch (error) {
        const err = error as CodedError;
        if (err.code === 'MODEL_HIDDEN_RESELECT') {
          this.notice = err.message;
          await this.showChoices('model');
          return;
        }
        throw err;
      }
    }
  }

  private togglePlan(): void {
    if (this.busy) return;
    this.panel = '';
    this.run(() => this.workspace.taskActions().plan(!this.view.planEnabled));
  }

  private stopReplacesSend(): boolean {
    return !!this.view.stoppable && !this.view.voice &&
      (!!this.view.sending || (!this.view.draft.trim() && !this.view.attachments.length && !this.view.uploadPending));
  }

  @Builder
  trailingActions() {
    if (this.view.paused) {
      PillAction({ label: $r('app.string.resume'), available: this.view.linked,
        onTap: () => this.respond(() => this.workspace.control(true)) })
    }
    if (this.view.stoppable && !this.stopReplacesSend()) {
      this.stopAction()
    }
    if (this.view.voice && !this.voiceHeld) {
      Button({ type: ButtonType.Capsule }) {
        Row({ space: 4 }) {
          if (this.view.voice === '录音中') {
            Row().width(8).height(8).borderRadius(4).backgroundColor((this.colorBlind ? $r('app.color.accessible_error') : $r('app.color.recording')))
            Text(Math.floor(this.voiceElapsed / 60) + ':' + (this.voiceElapsed % 60).toString().padStart(2, '0')).fontSize(14 * this.uiScale).fontColor($r('app.color.ink'))
          } else { LoadingProgress().width(16).height(16).color($r('app.color.muted')) }
        }
      }.id('finish-voice').height(44).constraintSize({ minWidth: 48 }).padding({ left: 6, right: 6 })
        .backgroundColor($r('app.color.chip')).accessibilityText($r('app.string.voice_finish'))
        .accessibilityDescription($r('app.string.voice_cancel_hint')).bindContextMenu(this.voiceMenu, ResponseType.LongPress)
        .onClick(() => { if (this.view.voice === '录音中') this.workspace.finishVoice(); })
    } else {
      ComposerButton({ icon: $r('app.media.composer_mic'), label: $r('app.string.voice'), controlId: 'voice',
        prominent: this.voiceHeld, available: !this.busy && !this.composing && this.view.linked && !this.view.transfer,
        onTap: () => this.startDictation() })
        .onTouch((event: TouchEvent) => this.voiceTouch(event))
        .priorityGesture(LongPressGesture({ duration: 350, repeat: false }).onAction(() => {
          if (!this.voiceHeld && !this.busy && !this.composing && !this.panel && this.pageVisible) this.voiceHeld = this.workspace.startHeldVoice();
        }).onActionEnd(() => this.releaseVoice(false)).onActionCancel(() => this.releaseVoice(true)))
    }
    if (this.stopReplacesSend()) {
      this.stopAction()
    } else if (!this.voiceHeld && (this.view.voice || this.view.draft.trim() || this.view.attachments.length || this.view.uploadPending || (this.creating && this.view.shareLabel))) {
      ComposerButton({ icon: $r('app.media.composer_send'), glyphSize: 18, label: this.view.voice ? $r('app.string.voice_send') :
        this.view.editingMessage ? $r('app.string.message_resend') : this.creating && this.view.shareLabel ? $r('app.string.share_new') : $r('app.string.send'),
        controlId: this.creating ? 'create-send' : 'send', prominent: true, available: !this.busy && !this.view.sending && !this.composing && this.view.linked &&
          (!this.view.transfer || !!this.view.uploadPending) && !this.view.failedFile && !this.view.delivery && (!this.view.voice || this.view.voice === '录音中'),
        onTap: () => this.run(() => this.sendFromComposer()) })
    }
  }

  @Builder
  stopAction() {
    ComposerButton({ label: $r('app.string.stop'), controlId: 'stop', prominent: true,
      available: this.view.linked, onTap: () => this.respond(() => this.workspace.control(false)) })
  }

  private firstAttachmentPreview(): string {
    for (const file of this.view.attachments) {
      const local = file.mimeType?.startsWith('image/') && this.workspace.localPreview(file.id);
      if (local) return local;
    }
    return this.view.pendingUploads?.find((item: PendingUpload) => !!item.previewUri)?.previewUri || '';
  }

  @Builder
  photoRemove(name: string, control: string, pending: boolean, remove: () => void) {
    Button({ type: ButtonType.Normal }) {
      SymbolGlyph($r('sys.symbol.xmark')).fontSize(12).fontColor([$r('app.color.on_action')]).padding(4)
        .backgroundColor($r('app.color.action')).borderRadius(12)
    }.width(44).height(44).position({ x: 40, y: 0 }).align(Alignment.TopEnd).padding(2).backgroundColor(Color.Transparent)
      .id(control).accessibilityText($r('app.string.remove_file', name)).enabled(!this.busy || (pending && !this.creating)).onClick(remove)
  }

  @Builder
  pendingFile(item: PendingUpload, index: number) {
    if (item.previewUri) {
      Stack({ alignContent: Alignment.BottomStart }) {
        Button({ type: ButtonType.Normal }) {
          Stack() {
            Image(item.previewUri).width(72).height(72).objectFit(ImageFit.Cover)
            if (item.failed) {
              Text($r('app.string.retry_upload')).fontSize(13 * this.uiScale).fontColor($r('app.color.on_action'))
                .padding(4).backgroundColor($r('app.color.action')).borderRadius(8)
            } else {
              LoadingProgress().width(22).height(22).padding(2).color($r('app.color.on_action')).backgroundColor($r('app.color.action')).borderRadius(11)
            }
          }
        }.width(72).height(72).padding(0).borderRadius(12).backgroundColor($r('app.color.chip'))
          .id(item.failed ? (index ? 'retry-' + item.id : 'retry-upload') : 'preview-' + item.id)
          .accessibilityText(item.failed ? $r('app.string.retry_upload_named', item.title) : $r('app.string.preview_image_named', item.title))
          .enabled(!item.failed || (!this.busy && this.view.linked))
          .onClick(() => {
            if (item.failed) this.uploadAttachment('', item.id);
            else this.openDraftPreview(this.pendingImage(item), item.previewUri);
          })
        this.photoRemove(item.title, index ? 'cancel-' + item.id : 'cancel-upload', true,
          () => this.workspace.removeUpload(item.id))
      }.width(84).height(84).id(index ? 'upload-' + item.id : 'pending-upload')
    } else {
      Row({ space: 4 }) {
        if (!item.failed) { LoadingProgress().width(16).height(16).color($r('app.color.muted')) }
        Text(item.title).fontSize(13 * this.uiScale).fontColor($r('app.color.ink'))
          .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).constraintSize({ maxWidth: 100 })
        if (item.failed) {
          Button($r('app.string.retry_upload'), { type: ButtonType.Capsule }).id(index ? 'retry-' + item.id : 'retry-upload').height(44)
            .fontSize(13 * this.uiScale).backgroundColor($r('app.color.chip')).fontColor($r('app.color.ink'))
            .accessibilityText($r('app.string.retry_upload_named', item.title))
            .enabled(!this.busy && this.view.linked).onClick(() => this.uploadAttachment('', item.id))
        }
        IconAction({ icon: $r('sys.symbol.xmark'), label: $r('app.string.remove_file', item.title),
          controlId: index ? 'cancel-' + item.id : 'cancel-upload', available: !(this.creating && this.busy), onTap: () => this.workspace.removeUpload(item.id) })
      }.id(index ? 'upload-' + item.id : 'pending-upload').padding({ left: 6 }).borderRadius(10).backgroundColor($r('app.color.chip'))
    }
  }

  @Builder
  composer() {
    Column({ space: 3 }) {
      if (this.view.companionQuote && !this.view.editingMessage) {
        Button('↩ ' + this.view.companionQuote.excerpt + '   ×').fontSize(16 * this.messageScale).id('companion-reply-draft').width('100%').height(40)
          .fontColor($r('app.color.ink')).backgroundColor($r('app.color.chip')).onClick(() => this.workspace.quoteCompanion(''))
      }
      if (this.view.editingMessage) {
        Row({ space: 8 }) {
          Text($r('app.string.message_editing')).fontSize(14 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
          Button($r('app.string.cancel'), { type: ButtonType.Capsule }).id('message-edit-cancel')
            .fontSize(14 * this.uiScale).height(44).fontColor($r('app.color.ink')).backgroundColor(Color.Transparent)
            .accessibilityText($r('app.string.message_edit_cancel')).enabled(!this.busy && !this.view.editSubmitting)
            .onClick(() => this.workspace.cancelMessageEdit())
        }.width('100%').padding({ left: 10 })
        if (this.view.editFileCount) {
          Text($r('app.string.message_edit_files', this.view.editFileCount)).fontSize(13 * this.uiScale)
            .fontColor($r('app.color.muted')).alignSelf(ItemAlign.Start).margin({ left: 10 })
        }
      }
      if (this.expanded()) {
        Button({ type: ButtonType.Normal }) {
          Row().width(40).height(4).borderRadius(2).backgroundColor($r('app.color.line'))
        }.id('resize-composer').height(17).width(68).padding(0).responseRegion({ x: 0, y: -8, width: 68, height: 32 }).backgroundColor(Color.Transparent).accessibilityText($r('app.string.collapse_input'))
          .onClick(() => this.foldComposer())
          .gesture(PanGesture({ direction: PanDirection.Vertical })
            .onActionStart(() => { this.dragStart = this.measuredInputHeight; })
            .onActionUpdate((e: GestureEvent) => {
              this.manualInputHeight = Math.max(48, Math.min(this.availableHeight * 0.42, this.dragStart - e.offsetY));
            }).onActionEnd((e: GestureEvent) => { if (this.dragStart <= 48 && e.offsetY > 32) this.foldComposer(); }))
      }
      if (this.expanded() && this.attachmentCount() > 0) {
        Scroll() {
          Flex({ wrap: FlexWrap.Wrap, alignItems: ItemAlign.Center, space: { main: LengthMetrics.vp(6), cross: LengthMetrics.vp(6) } }) {
            ForEach(this.view.attachments, (f: Attachment) => {
              if (f.mimeType?.startsWith('image/') && this.workspace.localPreview(f.id)) {
                Stack({ alignContent: Alignment.BottomStart }) {
                  Button({ type: ButtonType.Normal }) {
                    Image(this.workspace.localPreview(f.id)).width(72).height(72).objectFit(ImageFit.Cover)
                  }.id('preview-' + f.id).width(72).height(72).padding(0).borderRadius(12).backgroundColor($r('app.color.chip')).accessibilityText(f.name)
                    .onClick(() => this.run(() => this.openDraftPreview(f, this.workspace.localPreview(f.id))))
                  this.photoRemove(f.name, 'remove-' + f.id, false, () => this.run(() => this.workspace.removeFile(f.id)))
                }.width(84).height(84)
              } else {
                Row() {
                  Button({ type: ButtonType.Normal }) {
                    Row({ space: 6 }) {
                      SymbolGlyph($r('sys.symbol.doc')).fontSize(21)
                      Text(f.name).maxLines(2).fontSize(14 * this.uiScale).fontColor($r('app.color.ink')).constraintSize({ maxWidth: 120 })
                    }
                  }.id('preview-' + f.id).height(44).backgroundColor(Color.Transparent)
                    .onClick(() => this.run(() => this.openDraftPreview(f, this.workspace.localPreview(f.id))))
                  IconAction({ icon: $r('sys.symbol.xmark'), label: $r('app.string.remove_file', f.name), controlId: 'remove-' + f.id,
                    available: !this.busy, onTap: () => this.run(() => this.workspace.removeFile(f.id)) })
                }.backgroundColor($r('app.color.chip')).borderRadius(10)
              }
            }, (f: Attachment) => f.id)
            if (this.view.transfer && !this.view.uploadPending && !this.view.pendingUploads?.length) {
              Row({ space: 4 }) {
                LoadingProgress().width(16).height(16).color($r('app.color.muted'))
                Text(this.view.transfer).fontSize(13 * this.uiScale).fontColor($r('app.color.ink'))
                IconAction({ icon: $r('sys.symbol.xmark'), label: $r('app.string.cancel_file'), controlId: 'cancel-upload',
                  available: !(this.creating && this.busy), onTap: () => this.workspace.cancelTransfer() })
              }.id('pending-upload')
            }
            ForEach(this.view.pendingUploads || [], (item: PendingUpload, index: number) => {
              this.pendingFile(item, index)
            }, (item: PendingUpload, index: number) => JSON.stringify([item.id, item.failed, item.uploading, index]))
          }.width('100%')
        }.id('attachment-tray').align(Alignment.TopStart).width('100%')
          .constraintSize({ maxHeight: Math.max(84, Math.min(204, this.availableHeight * 0.28)) })
          .scrollable(ScrollDirection.Vertical).scrollBar(BarState.Auto)
      }
      Row({ space: 6 }) {
        if (!this.expanded()) {
          ComposerButton({ icon: $r('app.media.composer_add'), label: $r('app.string.add_file'), controlId: 'compact-add',
            available: !this.busy && this.view.linked && !this.view.pickingFiles && (!this.view.transfer || !!this.view.uploadPending), onTap: () => this.openAddMenu() })
          if (this.attachmentCount() > 0) {
            Button({ type: ButtonType.Capsule }) {
              Stack({ alignContent: Alignment.BottomEnd }) {
                if (this.firstAttachmentPreview()) {
                  Image(this.firstAttachmentPreview()).width(34).height(34).borderRadius(8).objectFit(ImageFit.Cover)
                  if (this.attachmentCount() > 1) {
                    Text('+' + (this.attachmentCount() - 1).toString()).fontSize(11 * this.uiScale).fontColor($r('app.color.on_action'))
                      .padding({ left: 3, right: 3 }).backgroundColor($r('app.color.action')).borderRadius(6)
                  }
                } else {
                  Text(this.attachmentCount().toString()).fontSize(13 * this.uiScale).fontColor($r('app.color.ink'))
                }
              }
            }.id('attachment-badge').height(44).constraintSize({ minWidth: 44 }).padding({ left: 5, right: 5 })
              .backgroundColor($r('app.color.chip')).accessibilityText($r('app.string.show_attachments', this.attachmentCount()))
              .onClick(() => { this.inputOpen = true; this.getUIContext().getFocusController().requestFocus(this.creating ? 'first-message' : 'composer'); })
          }
        }
        Stack({ alignContent: Alignment.TopStart }) {
          TextArea({ placeholder: this.creating ? $r('app.string.first_input') : $r('app.string.composer_continue'), controller: this.editor,
            text: this.view.voice ? this.view.voicePreview : this.view.draft }).id(this.creating ? 'first-message' : 'composer')
            .width('100%').height(this.expanded() ? this.manualInputHeight : 44)
            .constraintSize({ minHeight: this.expanded() ? 48 : 44, maxHeight: this.expanded() ? Math.max(48, this.availableHeight * 0.42) : 44 })
            .onAreaChange((_: Area, area: Area) => { this.measuredInputHeight = Number(area.height); })
            .fontSize(16 * this.messageScale).fontColor($r('app.color.ink')).backgroundColor(Color.Transparent)
            .accessibilityLevel(this.view.voice ? 'no' : 'auto')
            .align(this.expanded() ? Alignment.TopStart : Alignment.Start)
            .maxLines(this.expanded() ? undefined : 1)
            .textOverflow(this.expanded() ? TextOverflow.Clip : TextOverflow.Ellipsis)
            .padding({ left: 4, right: 4, top: this.expanded() ? 5 : 0, bottom: this.expanded() ? 3 : 0 })
            .onFocus(() => { this.inputOpen = true; })
            .onBlur(() => { if (!this.panel) { this.inputOpen = false; } })
            .onTextSelectionChange((start: number, end: number) => {
              if (!this.view.voice) {
                this.selectionStart = start; this.selectionEnd = end; this.selectionDraft = this.view.draft;
              }
            })
            .onWillInsert(() => !this.view.voice && !this.view.waitingToCreate && !this.view.editSubmitting)
            .onWillDelete(() => !this.view.voice && !this.view.waitingToCreate && !this.view.editSubmitting)
            .onChange((value: string, preview?: PreviewText) => {
              if (this.view.voice) return;
              this.composing = !!preview?.value;
              if (!this.composing) { this.workspace.editDraft(value); this.lookupPalette(value); }
            })
          if (this.view.voice) {
            Button({ type: ButtonType.Normal }) {}.id('voice-edit-draft').width('100%').height(this.measuredInputHeight).position({ x: 0, y: 0 })
              .backgroundColor(Color.Transparent).accessibilityText($r('app.string.voice_resume_typing'))
              .accessibilityDescription(this.view.voicePreview || '')
              .onClick(() => { this.resumeTyping = true; this.workspace.finishVoice(); })
          }
        }.layoutWeight(1)
        if (!this.expanded()) { this.trailingActions() }
      }.width('100%')
      if (this.expanded()) {
        Row({ space: 6 }) {
          ComposerButton({ icon: $r('app.media.composer_add'), label: $r('app.string.add_file'), controlId: 'add-attachment',
            available: !this.busy && this.view.linked && !this.view.pickingFiles && (!this.view.transfer || !!this.view.uploadPending),
            onTap: () => this.openAddMenu() })
          if (this.view.permission) {
            ComposerButton({ icon: permissionIcon(this.view.choosingPermission || this.view.permission),
              label: permissionLabel(this.view.choosingPermission || this.view.permission), controlId: 'choose-permission',
              available: !this.busy && this.view.linked, onTap: () => this.run(() => this.showChoices('permission')) })
          }
          Row() {
            if (this.view.model || this.creating) {
              ComposerModelButton({ model: this.view.choosingModel?.model || this.view.model || '', option: this.view.choosingModel || this.view.modelInfo,
                modelGroupName: this.view.choosingModel ? (this.view.choosingModel.kind === 'group' ? this.view.choosingModel.title : '') : this.view.modelGroupName || '',
                effort: (this.view.choosingModel ? this.view.choosingModel.effort : this.view.effort) || '',
                fast: !this.view.choosingModel && !!this.view.fastMode && this.view.modelInfo?.supportsFast !== false,
                warning: this.view.choosingModel ? '' : this.view.modelWarning || '', locale: this.interfaceLocale,
                available: !this.busy && this.view.linked && !this.view.running,
                open: () => this.run(() => this.showChoices('model')),
                changeEffort: (effort: string) => { this.run(() => this.workspace.setComposerEffort(effort)); } })
            }
          }.layoutWeight(1).justifyContent(FlexAlign.Start).onAppear(() => this.workspace.loadComposerModel())
          this.trailingActions()
        }.width('100%')
      }
    }.width('100%').alignItems(HorizontalAlign.Center).justifyContent(FlexAlign.Center)
      .padding({ left: this.expanded() ? 12 : 8, right: COMPOSER_TRAILING_INSET - COMPOSER_BORDER_WIDTH, top: this.expanded() ? 4 : 2, bottom: this.expanded() ? 8 : 2 }).constraintSize({ minHeight: 50 }).borderWidth(COMPOSER_BORDER_WIDTH)
      .borderColor($r('app.color.line')).borderRadius(this.expanded() ? 12 : 30).backgroundColor($r('app.color.panel'))
  }

  private openDetails(): void {
    this.menuUsage = undefined;
    this.childPanel = ''; this.parentPanel = ''; this.panel = 'detail';
    if (!this.view.taskTools || this.view.taskCompanion || !this.view.linked) return;
    const session = this.workspace.taskActions();
    this.sessionPanel = session;
    session.usage().then((value: SessionUsage) => {
      if (this.panel === 'detail' && this.sessionPanel === session) this.menuUsage = value;
    }).catch(() => {});
  }

  private openChild(next: string): void {
    this.parentPanel = this.panel;
    this.childPanel = next;
    this.panel = next;
  }
  private goalLabel():ResourceStr {
    switch (this.view.goalStatus) {
      case 'active': return $r('app.string.goal_active');
      case 'paused': return $r('app.string.goal_paused');
      case 'blocked': return $r('app.string.goal_blocked');
      case 'complete': return $r('app.string.goal_complete');
      case 'budgetLimited': return $r('app.string.goal_capped');
      case 'usageLimited': return $r('app.string.goal_quota');
      default: return this.view.goalStatus || '';
    }
  }
  private openAddMenu():void {
    this.panel = 'attachments';
    this.modes = {plan:false,collab:!!this.view.collabActive};
    if (!this.view.taskTools || this.creating || !this.view.linked) return;
    const task = this.view.task, host = this.view.device;
    this.workspace.taskActions().modes().then((choices:ModeChoices) => {
      if (task === this.view.task && host === this.view.device && this.panel === 'attachments') this.modes = choices;
    }).catch(() => {});
  }
  private openAction(kind: string): void {
    this.homeProjectEditor = undefined;
    this.sessionPanel = this.workspace.taskActions();
    this.openChild('x-' + kind);
  }
  private async copyTaskLink(): Promise<void> {
    const value = this.workspace.taskActions().link();
    await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN,value));
    this.getUIContext().getPromptAction().showToast({message:$r('app.string.copied')});
  }
  private confirmAction(title: Resource, message: ResourceStr, action: () => Promise<void>): void {
    const task = this.view.task, host = this.view.device;
    this.getUIContext().showAlertDialog({title, message, primaryButton:{value:$r('app.string.cancel'),action:() => {}},
      secondaryButton:{value:title,action:() => { if (task === this.view.task && host === this.view.device) this.run(action); }}});
  }
  private async messageAction(row: Item, action: string): Promise<void> {
    const session = this.workspace.taskActions();
    if (action === 'side') { await session.openSide('',(row.messageText || row.title).slice(0,4000)); return; }
    if (action === 'delete') {
      this.confirmAction($r('app.string.session_delete_message'),$r('app.string.session_delete_confirm'),() => session.removeMessage(row.id));
    } else if (action === 'rewind') {
      const impact = await session.previewRewind(row.id);
      this.sessionPanel = session;
      this.rewindImpact = impact;
      this.rewindRowId = row.id;
      this.openChild('x-rewind');
    }
  }
  private isRowSnoozed(item?: Item): boolean {
    if (!item?.snoozedUntil) return false;
    const ms = Date.parse(item.snoozedUntil);
    return Number.isFinite(ms) && ms > Date.now();
  }
  private compactCurrentTask(): void {
    const session = this.workspace.taskActions();
    this.confirmAction($r('app.string.session_compact'), $r('app.string.session_compact_confirm'), async () => {
      await session.compact();
      this.panel = '';
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.session_compact_done') });
    });
  }
  private currentTaskItem(): Item | undefined {
    return this.view.tasks.find((r: Item) => r.id === this.view.task)
      || (this.view.taskItem?.id === this.view.task ? this.view.taskItem : undefined);
  }
  private async currentTaskAction(action: string): Promise<void> {
    const item = this.currentTaskItem();
    if (!item) return;
    const scoped: Item = { id:item.id, title:item.title, host:this.view.device };
    await this.updateHomeTask(scoped,action);
    this.panel = '';
  }

  private async openTaskLink(url: string): Promise<void> {
    if (/^https?:\/\//i.test(url)) { await this.openPolicy(url); return; }
    const target = messageFileTarget(url, this.view.taskDirectory || '');
    if (!this.view.linked || !target) {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.task_file_unavailable') });
      return;
    }
    this.linkedFile = target; this.panel = 'task-files';
  }

  private endSearch():void { this.taskSearchOpen=false; this.taskQuery=''; this.searchHit=''; this.searchIds=[]; }
  @Builder
  searchToolbar() {
    Column() {
      Row({space:2}) {
        Search({value:this.taskQuery,placeholder:$r('app.string.search_session')}).id('session-search-input').layoutWeight(1)
          .onChange((q:string)=>this.findInTask(q))
        Text(this.taskQuery.trim() ? (this.searchHit ? this.searchIds.indexOf(this.searchHit)+1 : 0)+' / '+this.searchIds.length : '')
          .fontSize(12*this.uiScale).fontColor($r('app.color.muted'))
        IconAction({icon:$r('sys.symbol.chevron_up'),label:$r('app.string.previous_match'),controlId:'previous-match',
          available:!!this.searchIds.length,onTap:()=>this.findInTask(this.taskQuery,-1)})
        IconAction({icon:$r('sys.symbol.chevron_down'),label:$r('app.string.next_match'),controlId:'next-match',
          available:!!this.searchIds.length,onTap:()=>this.findInTask(this.taskQuery,1)})
        IconAction({icon:$r('sys.symbol.xmark'),label:$r('app.string.close'),controlId:'close-session-search',onTap:()=>this.endSearch()})
      }.width('100%')
      if (this.view.hasOlder && this.view.linked) {
        Button($r('app.string.older')).id('search-earlier').height(36).fontSize(13*this.uiScale).backgroundColor(Color.Transparent)
          .fontColor($r('app.color.muted')).onClick(()=>this.run(async()=>{await this.workspace.older(); if(this.taskSearchOpen) this.findInTask(this.taskQuery);}))
      }
    }.width('100%').padding({left:8,right:8})
  }

  private historyTimer: number = -1;
  private findInTask(query: string, step: number = 0): void {
    if (!step) {
      clearTimeout(this.historyTimer);
      const task = this.view.task, host = this.view.device;
      const current = (): boolean => this.taskSearchOpen && this.taskQuery === query && this.view.task === task && host === this.view.device;
      if (task && query.trim() && this.view.linked && this.view.hasOlder) {
        this.historyTimer = setTimeout(() => {
          if (!current()) return;
          this.workspace.searchHistory(query, host, 'all', task).then(async (hits: Item[]) => {
            if (!current()) return;
            const hit = hits.find((row: Item) => !this.view.messages.some((item: Item) => item.id === row.clientId || item.clientId === row.clientId));
            if (hit?.clientId && !this.searchIds.length) await this.workspace.focusHistory(hit.clientId, current);
          }).catch(() => {});
        }, 350);
      }
    }
    const ids = this.workspace.searchTask(query);
    let i = ids.indexOf(this.searchHit);
    i = query !== this.taskQuery || i < 0 ? 0 : (i + step + ids.length) % ids.length;
    this.taskQuery = query; this.searchIds = ids; this.searchHit = ids[i] || '';
    if (!this.searchHit) return;
    const index = this.view.messages.findIndex((row: Item) => row.id === this.searchHit);
    if (index < 0) return;
    this.historyPosition.following = false;
    this.scroll.scrollToIndex(index + this.historyLeadingItems(), false, ScrollAlign.CENTER);
  }

  private jumpFromQuestion(clientId: string): void {
    const id = this.workspace.revealQuestionMessage(clientId);
    const index = this.view.messages.findIndex((row: Item) => row.id === id);
    if (index < 0) {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.room_quote_outside') });
      return;
    }
    this.historyPosition.following = false;
    this.historyPosition.away = true;
    this.questionHit = id;
    const task = this.view.task;
    setTimeout(() => {
      if (task !== this.view.task || this.questionHit !== id) return;
      const target = this.view.messages.findIndex((row: Item) => row.id === id);
      if (target >= 0) this.scroll.scrollToIndex(target + this.historyLeadingItems(), false, ScrollAlign.CENTER);
    }, 0);
    clearTimeout(this.questionHitTimer);
    this.questionHitTimer = setTimeout(() => { this.questionHit = ''; }, 1800);
  }

  private async submitFollowUp(item: Item, drafts: FollowUpAnswer[]): Promise<void> {
    const task = this.view.task;
    const active = await this.workspace.sendQuestionFollowUp(task, item.id, drafts);
    if (active && this.view.task === task) {
      const index = this.view.cards.findIndex((card: Card) => card.id === active);
      if (index >= 0) { this.cardIndex = index; this.revealQuestion++; }
    }
  }

  private historyLeadingItems(): number {
    return this.view.hasOlder && this.view.linked && this.view.messages.length < 10 ? 1 : 0;
  }

  private lastTaskItem(): number {
    return this.historySource.totalCount() - 1 + this.historyLeadingItems() + (this.view.taskError && !this.sharingRows ? 1 : 0);
  }

  private shareable(item:Item):boolean {
    return (item.role === 'user' || item.role === 'assistant') && !!(item.messageText || item.title || item.media?.length);
  }
  private selectRow(id:string,on:boolean):void {
    if (on !== this.selectedRows.includes(id)) this.selectedRows = on ? [...this.selectedRows,id] : this.selectedRows.filter((v:string) => v !== id);
  }
  @Builder
  poster(items:Item[]) {
    Column({space:14}) {
      Text(this.headerTitle()).fontWeight(FontWeight.Bold).fontColor($r('app.color.ink')).width('100%')
      ForEach(items,(row:Item) => {
        HistoryMessage({item:row,cards:this.workspace.answerCards(),linked:this.view.linked,sizes:this.attachmentSizes,
          loadImage:(f:MediaInfo,visible:() => boolean,refresh:boolean) => this.workspace.thumbnail(f,visible,refresh)})
      },(row:Item) => row.id)
    }.width(360).padding(16).backgroundColor($r('app.color.canvas'))
  }
  private async exportRows():Promise<void> {
    const task = this.view.task, device = this.view.device;
    const items = this.view.messages.filter((r:Item) => this.shareable(r) && this.selectedRows.includes(r.id));
    if (!items.length) return;
    const current = ():boolean => this.sharingRows && this.view.task === task && this.view.device === device;
    const ui = this.getUIContext();
    const inline = galleryItems(items);
    for (let offset=0; offset<inline.length && current(); offset+=3) {
      await Promise.all(inline.slice(offset,offset+3).map((f:MediaInfo) => this.workspace.thumbnail(f,current,false)));
    }
    if (!current()) return;
    const height = items.reduce((total:number,row:Item) => total + 64 + 220*(row.media?.length || 0) +
      (row.messageText || row.title).split('\n').reduce((sum:number,line:string) => sum + Math.max(1,Math.ceil(line.length/17))*24*this.messageScale,0),64);
    if (height*360>12000000) throw new Error(ui.getHostContext()!.resourceManager.getStringSync($r('app.string.share_too_long').id));
    const scale = Math.min(1,Math.sqrt(12000000/(ui.vp2px(360)*ui.vp2px(height))));
    const pixels = await ui.getComponentSnapshot().createFromBuilder(() => this.poster(items),350,true,{scale:scale});
    await sharePixels(ui,pixels,current);
    if (current()) { this.sharingRows = false; this.selectedRows = []; }
  }
  @Builder
  taskHistory() {
    List({ scroller: this.scroll }) {
      if (this.view.hasOlder && this.view.linked && this.view.messages.length < 10) {
        ListItem() { PillAction({ label: $r('app.string.older'), available: !this.busy,
          onTap: () => this.run(() => this.workspace.older()) }) }
      }
      LazyForEach(this.historySource, (item: Item, index: number) => {
        ListItem() {
          Column() {
            if (item.stamp) { Text(item.stamp).id('task-time-group').fontSize(12 * this.uiScale).fontColor($r('app.color.muted')).padding(6) }
            Row({ space: 10 }) {
              if (this.sharingRows && this.shareable(item)) {
                Checkbox().select(this.selectedRows.includes(item.id)).id('share-check-'+item.id)
                  .accessibilityText(item.title.slice(0,45)).onChange((on:boolean) => this.selectRow(item.id,on))
              }
              if (item.role === 'assistant' && this.view.taskCompanion) {
                if (item.continued) { Blank().width(28) }
                else {
                  CompanionAvatar({ row: this.titleCompanion(false)!, portraitSize: 28,
                    load: (c: Companion, v: () => boolean) => this.workspace.companionAvatar(c, v) })
                }
              }
              Column() {
                HistoryMessage({ item: item, cards:this.workspace.answerCards(), linked: this.view.linked,
                  questionWritable: this.view.linked && !this.view.taskCompanion && !this.sharingRows,
                  followUp: (drafts: FollowUpAnswer[]) => this.submitFollowUp(item, drafts),
                  questionJump: (id: string) => this.jumpFromQuestion(id), toggleWork: () => { this.historyPosition.following = false; this.workspace.toggleWork(item.id); }, locateQuote: (clientId: string) => {
                  const index = this.view.messages.findIndex((r: Item) => r.clientId === clientId);
                  if (index >= 0) {
                    this.historyPosition.following = false;
                    this.scroll.scrollToIndex(index + (this.view.hasOlder && this.view.linked && this.view.messages.length < 10 ? 1 : 0), true, ScrollAlign.CENTER);
                  }
                  else this.getUIContext().getPromptAction().showToast({ message: $r('app.string.room_quote_outside') });
                }, files: !!this.view.taskDirectory, openLink: (url: string) => this.run(() => this.openTaskLink(url)),
              sizes: this.attachmentSizes,
              loadImage: (file: MediaInfo, visible: () => boolean, refresh: boolean) => this.workspace.thumbnail(file, visible, refresh),
              preview: (file: MediaInfo, thumbnail: string) => this.openMessagePreview(item, file, thumbnail) })
              }.layoutWeight(1)
            }.id('task-body-' + item.id).padding({ left: (item.depth || 0) * (item.workStep ? 12 : 10) }).borderWidth({ left: item.workStep ? 2 : item.depth ? 1 : 0 }).borderColor($r('app.color.line')).width('100%').alignItems(VerticalAlign.Top).backgroundColor($r('app.color.canvas'))
            if (item.actions && !this.sharingRows) {
              MessageFooter({ row: item,selectShare:() => { this.sharingRows = true; this.selectedRows = [item.id]; }, task: this.view.task, editing: this.view.editingMessage === item.id,
                managed:!!this.view.taskTools && this.view.linked, canRewind:!!this.view.canEditHistory,
                canSide:!this.view.sideParent && !!this.view.sideAvailable,
                manage:(action: string) => this.run(() => this.messageAction(item,action)), companion: !!this.view.taskCompanion,
                reply: () => { this.workspace.quoteCompanion(item.id); this.inputOpen = true; this.getUIContext().getFocusController().requestFocus('composer'); },
                link: (task: string, id: string) => this.workspace.messageLink(task, id),
                addLink: (_href: string) => { this.workspace.addReference(this.view.task, item.id); this.inputOpen = true; },
                edit: (task: string, id: string) => this.run(() => this.editUserMessage(task, id)),
                fork: (task: string, id: string) => this.run(() => this.workspace.forkMessage(task, id)) })
            }
          }.width('100%').borderWidth(this.searchHit === item.id || this.questionHit === item.id ? 1 : 0).borderColor($r('app.color.muted')).borderRadius(8)
        }.padding({ left: 16, right: 16, top: item.workStep || (index === 0 && !(this.view.hasOlder && this.view.linked && this.view.messages.length < 10)) ? 0 : 14 })
      }, (item: Item) => this.historySource.key(item))
      if (this.view.taskError && !this.sharingRows) {
        ListItem() {
          TaskErrorCard({
            cardId: 'task-projection-error',
            rawError: this.view.taskError.rawError,
            reason: this.view.taskError.reason || '',
            waitingForComputer: this.view.taskError.waitingForComputer === true,
            resumeAt: this.view.taskError.resumeAt || 0,
            cancelWait: () => this.run(() => this.workspace.cancelUsageLimitWait()),
            retryable: this.view.taskError.retryable,
            dismissable: true,
            busy: this.busy,
            linked: this.view.linked,
            onRetry: () => this.respond(() => this.workspace.retryTaskError()),
            onDismiss: () => this.respond(() => this.workspace.clearTaskError()),
          })
        }.padding({ left: 16, right: 16, top: 14, bottom: 14 })
      }
    }.id('history').height('100%').width('100%').maintainVisibleContentPosition(true)
      .onAreaChange((_old: Area, area: Area) => {
        this.historyPosition.resize(this.scroll, this.lastTaskItem(), Number(area.height));
      })
      .onWillScroll((offset: number, state: ScrollState, source: ScrollSource) => {
        this.historyPosition.beforeScroll(source);
        if (offset < 0 && state === ScrollState.Scroll && !this.pulledHistory && this.view.hasOlder &&
          this.view.linked && !this.busy && this.scroll.currentOffset().yOffset <= 1) {
          this.pulledHistory = true;
          this.run(() => this.workspace.older());
        }
      }).onDidScroll((delta: number) => { this.historyPosition.measure(this.scroll, this.lastTaskItem(), delta); })
      .onScrollStart(() => { this.taskMoving = true; })
      .onScrollStop(() => { this.taskMoving = false; this.pulledHistory = false; }).onReachEnd(() => { this.historyPosition.pin(); })
  }

  @Builder
  taskContent() {
    Stack({ alignContent: Alignment.BottomEnd }) {
      this.taskHistory()
      if (this.historyPosition.away || this.historyPosition.unread) {
        JumpToBottomButton({ unread: this.historyPosition.unread, bottomInset: 6,
          rightInset: this.composerInset + COMPOSER_TRAILING_INSET + (COMPOSER_BUTTON_SIZE - JUMP_SIZE) / 2,
          onTap: () => { this.historyPosition.jump(this.scroll, this.lastTaskItem()); } })
      }
    }.width('100%').layoutWeight(1)
    Column({ space: 6 }) {
      if (this.view.delivery) {
        Column({ space: 4 }) {
          if (this.view.pendingLabel) { Text(this.view.pendingLabel).fontSize(16 * this.messageScale).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis }) }
          Text(this.view.delivery).fontSize(13 * this.uiScale).fontColor($r('app.color.warning'))
          PillAction({ label: this.view.editRecoverable ? $r('app.string.message_edit_recover') : this.view.retryable ? $r('app.string.retry_last') : $r('app.string.verify_delivery'),
            available: !this.busy && this.view.linked, onTap: () => this.run(() => this.view.editRecoverable ? this.workspace.recoverMessageEdit() : this.view.retryable ? this.workspace.retryOriginal() : this.workspace.checkDelivery()) })
        }.alignSelf(ItemAlign.End).padding(8).backgroundColor($r('app.color.chip')).borderRadius(12)
      }
      if (this.view.cards.length && !this.sharingRows) {
        if (this.view.cards.length > 1) {
          Button((this.cardIndex + 1).toString() + ' / ' + this.view.cards.length.toString()).fontSize(16 * this.uiScale).accessibilityText($r('app.string.other_requests'))
            .onClick(() => { this.cardIndex = (this.cardIndex + 1) % this.view.cards.length; })
        }
        ForEach(this.view.cards.slice(this.cardIndex, this.cardIndex + 1), (card: Card) => {
          if (card.kind === 'ask_user_question') {
            TaskQuestionForm({ card: this.view.cards[this.cardIndex], reveal: this.revealQuestion, jump: (id: string) => this.jumpFromQuestion(id), available: this.view.linked,
              edit: (key: string, value: string | null, selected: boolean) => this.workspace.editAnswer(card.id, key, value, selected),
              submit: () => this.respond(() => this.workspace.decide(card.id, 'answer')),
              close: () => this.respond(() => this.workspace.decide(card.id, 'close')) })
          } else {
            InteractionPanel({ card: this.view.cards[this.cardIndex], available: this.view.linked,
              openLink: (url: string) => this.run(() => this.openPolicy(url)),
              decide: (choice: string, key?: string) => this.respond(() => this.workspace.decide(card.id, choice, key)) })
          }
        }, (card: Card) => card.id + (card.formIdentity || ''))
      } else {
        if (!this.sharingRows && (this.view.running || this.view.stopping)) {
          Row({ space: 8 }) {
            MessageActionGlyph({ icon: $r('app.media.task_prompt_sparkle'), glyphSize: 14, tint: (this.colorBlind ? $r('app.color.accessible_running') : $r('app.color.running')) })
            Text(this.view.stopping ? $r('app.string.stopping') : $r('app.string.composer_thinking')).fontSize(14 * this.uiScale).lineHeight(20 * this.uiScale).fontWeight(FontWeight.Medium).fontColor((this.colorBlind ? $r('app.color.accessible_running') : $r('app.color.running'))).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
            if (this.view.metrics) {
              Button({type:ButtonType.Normal}) { WorkElapsed({ metrics:this.view.metrics }) }
                .id('task-token-rate').padding({left:4,right:4}).height(32).backgroundColor(Color.Transparent)
                .accessibilityText($r('app.string.session_rate')).onClick(() => this.openAction('rate'))
            }
          }.id('task-run-status').width('100%').padding({ left: 12, right: 12 })
        } else if (!this.sharingRows && this.view.prompt && !this.panel && !this.busy) {
          Row() {
            Button({ type: ButtonType.Capsule }) {
              Row({ space: 8 }) {
                MessageActionGlyph({ icon: $r('app.media.task_prompt_sparkle'), glyphSize: 18 })
                Text(this.view.prompt).fontSize(14 * this.uiScale).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1).fontColor($r('app.color.ink'))
              }.padding({ left: 14 })
            }.id('task-prompt').backgroundColor(Color.Transparent).layoutWeight(1).height(44)
              .onClick(() => { if (this.workspace.acceptPrompt()) { this.inputOpen = true; this.getUIContext().getFocusController().requestFocus('composer'); } })
            IconAction({ icon: $r('sys.symbol.xmark'), label: $r('app.string.task_prompt_dismiss'), controlId: 'task-prompt-dismiss', onTap: () => this.workspace.dismissPrompt() })
          }.width('100%').borderRadius(24).backgroundColor($r('app.color.chip')).margin({ bottom: 6 })
        }
        if (!this.sharingRows && this.view.taskTools && this.view.queue?.length) {
          OptionRow({label:$r('app.string.queue_count',this.view.queue.length),value:'',control:'task-queue',action:() => this.openAction('queue')})
        }
        if (!this.sharingRows && this.paletteText && this.paletteText === this.view.draft && !this.panel) { this.inlinePalette() }
        if (!this.sharingRows && this.view.goalTitle && this.view.taskTools) {
          OptionRow({label:this.view.goalTitle,value:this.goalLabel(),leadingIcon:$r('sys.symbol.flag'),control:'task-goal-bar',action:() => this.openAction('goal')})
        }
        if (this.sharingRows) {
          Row({space:8}) {
            PillAction({label:$r('app.string.cancel'),onTap:() => { this.sharingRows = false; this.selectedRows = []; }}).id('share-cancel')
            PillAction({label:$r('app.string.share_select_all'),onTap:() => {
              const ids = this.view.messages.filter((r:Item) => this.shareable(r)).map((r:Item) => r.id);
              this.selectedRows = ids.every((id:string) => this.selectedRows.includes(id)) ? [] : ids;
            }}).id('share-all')
            PillAction({label:$r('app.string.share_export',this.selectedRows.length),available:this.selectedRows.length>0 && !this.busy,prominent:true,onTap:() => this.run(() => this.exportRows())}).id('share-export')
          }.width('100%').justifyContent(FlexAlign.SpaceBetween)
        } else { this.composer() }
      }
    }.width('100%').padding({ left: this.composerInset, right: this.composerInset })
  }

  @Builder
  consentRow() {
    Row({ space: 2 }) {
      Checkbox().select(this.consent).accessibilityText($r('app.string.consent'))
        .selectedColor($r('app.color.action')).onChange((value: boolean) => { this.consent = value; })
      Text($r('app.string.agree')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
      Text($r('app.string.terms')).fontSize(13 * this.uiScale).fontColor($r('app.color.ink')).height(44)
        .decoration({ type: TextDecorationType.Underline }).onClick(() => this.run(() => this.openPolicy(TERMS_URL)))
      Text($r('app.string.and')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
      Text($r('app.string.privacy')).fontSize(13 * this.uiScale).fontColor($r('app.color.ink')).height(44)
        .decoration({ type: TextDecorationType.Underline }).onClick(() => this.run(() => this.openPolicy(PRIVACY_URL)))
    }.width('100%').justifyContent(FlexAlign.Center)
  }

  private async requestCode(): Promise<void> {
    if (!await this.workspace.code('+86' + this.phone)) return;
    this.sentCode();
  }
  private sentCode(): void {
    this.codeSent = true; this.resend = 60;
    clearInterval(this.resendTimer);
    const until = Date.now() + 60000;
    this.resendTimer = setInterval(() => {
      this.resend = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      if (!this.resend) clearInterval(this.resendTimer);
    }, 500);
  }

  private loginStep(): boolean {
    return !!(this.view.verification || this.view.accounts.length || this.view.signup || this.view.binding || this.view.captcha || this.view.qrWaiting);
  }
  private withConsent(action: () => Promise<void>): void {
    if (this.consent) { this.run(action); return; }
    this.getUIContext().showAlertDialog({ message: $r('app.string.agreement_title'),
      primaryButton: { value: $r('app.string.cancel'), action: () => {} },
      secondaryButton: { value: $r('app.string.agree_continue'), action: () => { this.consent = true; this.run(action); } } })
  }
  private async scanCode(): Promise<void> {
    const generation = ++this.scanGeneration;
    let scanned: scanBarcode.ScanResult;
    try {
      scanned = await scanBarcode.startScanForResult(this.getUIContext().getHostContext() as common.UIAbilityContext,
        { scanTypes: [scanCore.ScanType.QR_CODE], enableAlbum: true });
    } catch (e) {
      if ((e as BusinessError).code === 1000500002) return;
      throw new Error(this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.operation_failed').id));
    }
    if (generation === this.scanGeneration && !this.view.account) await this.workspace.scanLogin(scanned.originalValue);
  }
  private submitPhone(): void {
    if (this.codeSent) {
      this.run(async () => { await this.workspace.login('+86' + this.phone, this.otp); this.otp = ''; this.phone = ''; this.codeSent = false; });
    } else this.withConsent(() => this.requestCode());
  }

  aboutToDisappear(): void {
    clearTimeout(this.inboxTimer);
    this.homeNetwork.stop();
    clearTimeout(this.questionHitTimer);
    this.dismissPalette();
    if (this.environmentListener !== undefined) {
      this.getUIContext().getHostContext()?.getApplicationContext().off('environment', this.environmentListener);
      this.environmentListener = undefined;
    }
    this.resetEditorSelection();
    this.appWindow?.off('keyboardHeightChange', this.keyboardChanged);
    this.appWindow?.off('avoidAreaChange', this.areaChanged);
    this.appWindow?.off('windowSizeChange', this.windowSizeChanged);
    this.appWindow = undefined;
    clearInterval(this.resendTimer);
    clearInterval(this.voiceTimer);
    clearTimeout(this.scrollTimer);
  }

  private u(px: number): number { return px * this.loginWidth / 750; }

  @Builder
  otpInput() {
    TextInput({ placeholder: this.view.verificationChannel === 'email' || this.view.binding === 'email' ? $r('app.string.auth_code_placeholder') : $r('app.string.sms'), text: this.otp }).fontSize(16 * this.uiScale).id('otp').type(InputType.Number)
      .maxLength(6).inputFilter('[0-9]').textAlign(TextAlign.Center).height(this.u(80))
      .onChange((value: string) => { this.otp = value; })
  }

  @Builder
  loginForm() {
    Stack({ alignContent: Alignment.TopStart }) {
      Column() {
        Text(this.enterprise ? $r('app.string.sso_org') : this.codeSent ? $r('app.string.phone_code_title') : $r('app.string.app_login'))
          .fontSize(this.u(32) * this.uiScale).fontWeight(FontWeight.Bold).fontColor($r('app.color.ink')).margin({ top: this.u(31) })
        if (this.enterprise || this.codeSent) {
          Text(this.enterprise ? $r('app.string.org_hint') : '+86 ' + this.phone).fontSize(this.u(20) * this.uiScale).lineHeight(this.u(25) * this.uiScale)
            .fontColor($r('app.color.muted')).maxLines(2).textAlign(TextAlign.Center).width('79.41%')
        }
      }.width('100%')
      if (this.enterprise || this.codeSent) {
        IconAction({ icon: $r('sys.symbol.chevron_left'), label: $r('app.string.back'), controlId: 'login-back', onTap: () => { this.onBackPress(); } })
      }
      Column() {
        if (this.enterprise) {
          TextInput({ placeholder: $r('app.string.org_id'), text: this.org }).fontSize(16 * this.uiScale).id('org').height(this.u(80)).enabled(!this.busy)
            .onChange((value: string) => { this.org = value; this.workspace.clearMethods(); })
          Text($r('app.string.org_help')).fontSize(this.u(22) * this.uiScale).fontColor($r('app.color.muted')).margin({ top: 4 }).alignSelf(ItemAlign.Start)
        } else if (this.codeSent) { this.otpInput() }
        else {
          Row({ space: 5 }) {
            Text('+86').fontSize(this.u(28) * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
            TextInput({ placeholder: $r('app.string.phone'), text: this.phone }).fontSize(16 * this.uiScale).id('phone').type(InputType.PhoneNumber)
              .layoutWeight(1).backgroundColor(Color.Transparent).maxLength(11).height(this.u(80))
              .onChange((value: string) => { this.phone = value; this.otp = ''; })
          }.width('100%').height(this.u(80)).padding({ left: this.u(31), right: 8 }).borderRadius(32).backgroundColor($r('app.color.chip'))
        }
      }.width('79.41%').position({ x: '10.295%', y: this.u(158) })
      Button(this.codeSent ? $r('app.string.sign_in') : $r('app.string.next_step')).fontSize(16 * this.uiScale).primaryLogin()
        .width('79.41%').height(this.u(80)).position({ x: '10.295%', y: this.u(300) })
        .enabled(!this.busy && (this.enterprise ? !!this.org.trim() : /^1[3-9][0-9]{9}$/.test(this.phone) && (!this.codeSent || /^\d{6}$/.test(this.otp))))
        .onClick(() => { if (this.enterprise) this.run(() => this.workspace.discover(this.org)); else this.submitPhone(); })
      if (this.codeSent) {
        Button(this.resend ? $r('app.string.again_in', this.resend) : $r('app.string.new_code')).height(this.u(60))
          .position({ x: '10.295%', y: this.u(238) }).backgroundColor(Color.Transparent).fontColor($r('app.color.muted')).fontSize(13 * this.uiScale)
          .enabled(!this.busy && !this.resend).onClick(() => this.run(() => this.requestCode()))
      }
    }.width('100%').height(this.u(440))
    ForEach(this.view.ssoMethods, (item: Item) => {
      PillAction({ label: item.title, available: !this.busy, onTap: () => this.run(() => this.workspace.startSSO(item.id)) })
    }, (item: Item) => item.id)
  }

  @Builder
  login() {
    Scroll() {
      Column({ space: 0 }) {
        LoginBrand({ stageWidth: this.loginWidth, stageHeight: this.loginHeight })
        Column({ space: 16 }) {
          if (this.loginStep() && !this.view.ssoWaiting) {
            Row() {
              IconAction({ icon: $r('sys.symbol.chevron_left'), label: $r('app.string.back'), controlId: 'login-step-back',
                onTap: () => { this.onBackPress(); } })
            }.width('100%')
          }
          if (this.view.ssoWaiting) {
            LoadingProgress().width(28).height(28)
            Text($r('app.string.sso_wait')).sectionTitle(this.uiScale)
            PillAction({ label: $r('app.string.sso_cancel'), onTap: () => { this.onBackPress(); } })
          } else if (this.view.captcha) {
            LoginChallenge({ address: this.view.captcha, failed: !!this.view.captchaFailed,
              fail: (address: string) => this.workspace.failCaptcha(address),
              retry: (address: string) => this.workspace.retryCaptcha(address),
              result: (address: string, message: string) => {
                this.run(async () => { if (await this.workspace.captchaResult('+86' + this.phone, address, message)) this.sentCode(); })
              } })
          } else if (this.view.qrWaiting) {
            LoadingProgress().width(28).height(28)
            Text($r('app.string.auth_qr_waiting_title')).sectionTitle(this.uiScale)
            Text($r('app.string.auth_qr_waiting_subtitle')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted'))
          } else if (this.view.signup) {
            Text($r('app.string.auth_signup_title')).sectionTitle(this.uiScale)
            if (this.view.signupTarget) { Text(this.view.signupTarget).fontSize(16 * this.uiScale).fontColor($r('app.color.muted')) }
            PillAction({ label: $r('app.string.auth_signup_create'), prominent: true, available: !this.busy,
              onTap: () => this.run(() => this.workspace.signup()) })
          } else if (this.view.binding) {
            Text(this.view.binding === 'phone' ? $r('app.string.auth_bind_phone_title') : $r('app.string.auth_bind_email_title')).sectionTitle(this.uiScale)
            if (this.view.bindContact) {
              Text(this.view.bindContact).fontSize(16 * this.uiScale).fontColor($r('app.color.muted'))
              this.otpInput()
              PillAction({ label: $r('app.string.verify'), prominent: true, available: !this.busy && this.otp.length === 6,
                onTap: () => this.run(async () => { await this.workspace.bindAccount(this.otp); this.otp = ''; }) })
            } else {
              TextInput({ placeholder: this.view.binding === 'phone' ? $r('app.string.phone') : $r('app.string.auth_email_placeholder'),
                text: this.bindingInput }).id('binding-contact').type(this.view.binding === 'phone' ? InputType.PhoneNumber : InputType.Email)
                .enabled(!this.busy).onChange((input: string) => { this.bindingInput = input; })
            }
            PillAction({ label: $r('app.string.get_code'), available: !this.busy && !!this.bindingInput.trim(),
              onTap: () => this.run(() => this.workspace.bindingCode(this.bindingInput)) })
          } else if (this.view.verification) {
            Text($r('app.string.verify_for', this.view.verification)).sectionTitle(this.uiScale)
            PillAction({ label: $r('app.string.get_code'), onTap: () => this.run(() => this.workspace.verificationCode()) })
            this.otpInput()
            Button($r('app.string.verify')).fontSize(16 * this.uiScale).primaryLogin().enabled(!this.busy && /^\d{6}$/.test(this.otp))
              .onClick(() => this.run(async () => { await this.workspace.verifyOrganization(this.otp); this.otp = ''; }))
          } else if (this.view.accounts.length) {
            Text($r('app.string.choose_account')).sectionTitle(this.uiScale)
            ForEach(this.view.accounts, (item: Item) => {
              DirectoryRow({ title: item.title, targetId: item.id, available: !this.busy, open: () => this.run(() => this.workspace.choose(item.id)) })
            }, (item: Item) => item.id)
          } else {
            this.loginForm()
            ForEach(this.view.savedAccounts||[],(item:Item)=>{
              DirectoryRow({title:item.title,targetId:item.id,available:!this.busy,open:()=>this.run(()=>this.workspace.switchAccount(item.id))})
            },(item:Item)=>item.id)
          }
          this.errorNotice()
        }.padding(this.view.ssoWaiting || this.loginStep() ? 20 : 0).width('90.67%').borderRadius(16).backgroundColor($r('app.color.login_card'))
        if (!this.enterprise && !this.codeSent && !this.loginStep() && !this.view.ssoWaiting) {
          Row({ space: 12 }) {
          Button('SSO', { type: ButtonType.Circle }).width(44).height(44).fontSize(13 * this.uiScale)
            .backgroundColor($r('app.color.action')).fontColor($r('app.color.on_action')).accessibilityText($r('app.string.use_sso'))
            .onClick(() => { this.enterprise = true; this.notice = ''; })
            PillAction({ label: $r('app.string.auth_signup_scan'), available: !this.busy, onTap: () => this.withConsent(() => this.scanCode()) })
            if (!this.view.social) {
              PillAction({ label: $r('app.string.auth_choose_method'), available: !this.busy, onTap: () => this.withConsent(() => this.workspace.providerOptions()) })
            }
          }.margin({ top: this.u(30) })
          ForEach(this.view.social || [], (id: string) => {
            PillAction({ label: id === 'wechat' ? $r('app.string.auth_wechat') : id === 'apple' ? $r('app.string.auth_apple') : $r('app.string.auth_google'),
              available: !this.busy, onTap: () => this.withConsent(() => this.workspace.startSSO(id, true)) })
          })
          this.consentRow()
        }
      }.width('100%').constraintSize({ maxWidth: 440 }).padding({ bottom: 16 })
    }.width('100%').height('100%').align(Alignment.Top).scrollBar(BarState.Off)
      .onAreaChange((_: Area, next: Area) => {
        this.loginWidth = Math.min(440, Number(next.width));
        this.loginHeight = Number(next.height);
      })
  }

  private changeScope(id: string): void {
    this.scope = id;
    this.companionsExpanded = false;

    this.workspace.setHomeScope(id);
  }

  private async selectHost(id: string): Promise<void> {
    if (this.view.device !== id) {
      if (this.view.task) await this.workspace.back();
      if (this.view.device) await this.workspace.back();
      await this.workspace.openDevice(id);
    }
    this.panel = '';
  }

  private async chooseHost(id: string): Promise<void> {
    const restoring = this.panel === 'new-host';
    const draft = restoring ? this.workspace.snapshotNew() : undefined;
    const sameHost = this.view.device === id;
    const project = this.view.device === id ? this.project : '';
    const owner = this.view.account;
    const selectingScope = this.panel === 'hosts';
    await this.selectHost(id);
    if (selectingScope && this.view.account === owner) { this.changeScope(id); }
    if (restoring && this.view.account === owner && this.view.device === id) {
      this.creating = true;
      if (!sameHost || !this.view.agent) {
        this.workspace.beginNew(draft);
        await this.workspace.configureNew();
      }
      this.project = project;
    }
  }

  private hostOffline(id: string): boolean {
    return this.view.relay !== 'online' || !!this.view.devices.find((r: Item) => r.id === id)?.offline;
  }

  private directoryOffline(id: string, data: HomeDirectoryState): boolean {
    return data.relay !== 'online' || !data.devices.some((r: Item) => r.id === id && !r.offline);
  }

  private directoryHostName(id: string): string {
    const host = this.directoryData.devices.find((r: Item) => r.id === id);
    return host ? formatDeviceLabel(host, this.directoryData.devices, this.interfaceLocale) : '';
  }

  private scopedRows(sharing: boolean = false, data: HomeDirectoryState = this.directoryData): Item[] {
    const allowed = data.devices.map((r: Item) => r.id);
    return (data.homeIndex || []).filter((r: Item) => allowed.includes(r.host || ''))
      .filter((r: Item) => sharing ? !this.directoryOffline(r.host || '', data) && r.status !== 'archived' : !this.scope || this.scope === r.host);
  }

  private homeRows(page: string, data: HomeDirectoryState): Item[] {
    const sharing = page === 'share';
    const project = page === 'project' ? this.projectList : undefined;
    const query = (sharing ? this.shareQuery : project ? '' : this.query).trim().toLowerCase();
    const now = Date.now();
    const scoped = this.scopedRows(sharing, data);
    const candidates = page === 'home'
      ? scoped.concat(this.workspace.historicalWorkerRows(this.statusFilter, query, this.scope))
      : scoped;
    const rows = candidates.filter((r: Item) => page !== 'home' || matchesHomeDisplay(r, this.listOptions(data), now)).filter((r: Item) => (!project || (r.host === project.host && r.project === project.project)) && (sharing || (this.statusFilter === 'all' || (page === 'home' && this.listOptions(data).inbox && this.statusFilter === 'active') || (r.status === 'archived') === (this.statusFilter === 'archived'))) &&
      (r.title + ' ' + (r.project || '') + ' ' + (r.summary || '')).toLowerCase().includes(query));
    return sortHomeRows(rows, !sharing && this.sortBy === 'created', !sharing && this.listOptions(data).priority);
  }

  private rowTime(item: Item, data: HomeDirectoryState): string {
    const stamp = this.listOptions(data).inbox && item.status === 'archived' && item.archivedAt ? item.archivedAt : (item.updated || '');
    const date = new Date(stamp);
    if (!Number.isFinite(date.getTime())) return '';
    return date.toDateString() === new Date().toDateString() ?
      date.getHours().toString().padStart(2, '0') + ':' + date.getMinutes().toString().padStart(2, '0') :
      (date.getMonth() + 1).toString() + '/' + date.getDate().toString();
  }

  private groupKey(item: Item): string { return JSON.stringify([item.host || '', item.project || '']); }

  private homeGroupingLabel(): Resource {
    if (this.groupDevices && this.view.devices.length > 1) {
      return this.groupProjects ? $r('app.string.computer_and_project') : $r('app.string.computer');
    }
    return this.groupProjects ? $r('app.string.project') : $r('app.string.ungrouped');
  }

  private groups(page: string, data: HomeDirectoryState): HomeGroup[] {
    if (page === 'automation') {
      const target = this.automationList;
      if (!target) return [];
      const homeRows = this.homeRows('home', data);
      const liveGroups = groupHomeRows(homeRows, this.groupProjects, false, true, [], []);
      let liveItems: Item[] | undefined = undefined;
      for (const group of liveGroups) {
        for (const row of group.rows) {
          if (row.automationGroup?.key === target.key) { liveItems = row.automationGroup.items; break; }
        }
        if (liveItems) break;
      }
      if (!liveItems) {
        const liveById = new Map<string, Item>();
        for (const row of homeRows) {
          if (row.host === target.host) liveById.set(row.id, row);
        }
        const remaining: Item[] = [];
        for (const item of target.items) {
          const found = liveById.get(item.id);
          if (found) remaining.push(found);
        }
        liveItems = remaining;
      }
      return groupHomeRows(liveItems, false, true, false, [], [], false);
    }
    const rows = this.homeRows(page, data);
    if (page === 'home' && this.listOptions(data).inbox) {
      const now = Date.now();
      this.inboxTimer = scheduleInboxRefresh(rows, now, () => this.refreshDirectory());
      return inboxGroups(rows, now);
    }
    const groups = groupHomeRows(rows, this.groupProjects, page !== 'home', page === 'home' && this.listIsFiltered(),
      !this.groupDevices || this.scope || this.query.trim() ? [] : data.devices.map((device: Item) => device.id), this.collapsed, page === 'home');
    return this.listOptions(data).projectOrder === 'custom' ? orderHomeGroups(groups, this.listOptions(data).manual) : groups;
  }

  private currentTask(entry: DirectoryEntry, data: HomeDirectoryState): Item {
    if (entry.task?.automationGroup) return entry.task;
    return data.tasks.get(homeTaskKey(entry.task!)) || entry.task!;
  }

  private toggleAutomationGroup(key: string): void {
    this.expandedAutomations = this.expandedAutomations.includes(key)
      ? this.expandedAutomations.filter((item: string) => item !== key)
      : this.expandedAutomations.concat(key);
  }

  private directoryEntries(page: string): DirectoryEntry[] {
    const data = this.directoryFor(page);
    const entries: DirectoryEntry[] = [];
    if (page === 'home' && this.query.trim() && this.showSearch) {
      this.results.forEach((hit: Item, index: number) => {
        if (this.scope && hit.host !== this.scope) return;
        entries.push({ kind: 'match', key: JSON.stringify(['match',hit.host,hit.id,hit.clientId,index,hit.summary]), task: hit });
      });
    }
    for (const group of this.groups(page, data)) {
      if (group.kind === 'device') {
        entries.push({ key: group.key, kind: 'device', group });
        continue;
      }
      if (group.kind !== 'task') {
        const attention = this.collapsed.includes(group.key) ? this.groupAttention(group) : '';
        entries.push({ key: group.key, kind: 'heading', group, attention });
        if (this.collapsed.includes(group.key) && !this.listIsFiltered()) continue;
      }
      for (const task of group.rows) {
        entries.push({ key: group.kind === 'pinned' ? 'pinned:' + homeTaskKey(task) : homeTaskKey(task), kind: 'task', task,
          swipe: homeTaskSwipe(task, data, page === 'share') });
        if (task.automationGroup && this.expandedAutomations.includes(task.automationGroup.key)) {
          const collapsedChildren = collapseAutomationChildren(task.automationGroup.items, Date.now());
          for (const child of collapsedChildren.rows) {
            entries.push({ key: 'auto-child:' + task.automationGroup.key + ':' + homeTaskKey(child), kind: 'automationChild', task: child,
              swipe: homeTaskSwipe(child, data, page === 'share') });
          }
          if (collapsedChildren.hiddenCount > 0) {
            entries.push({ key: 'more-auto:' + task.automationGroup.key, kind: 'moreAutomation', automation: task.automationGroup });
          }
        }
      }
      if (group.kind === 'project' && (group.hiddenCount || 0) > 0) entries.push({ key: 'more-' + group.key, kind: 'moreGroup', group });
    }
    const matchedBuddies = page === 'home' && this.showsBuddies() && this.matchingCompanions().length > 0;
    if (!entries.length && !matchedBuddies) entries.push({ key: 'empty', kind: 'empty' });
    return entries;
  }

  private async browse(path: string): Promise<void> {
    const origin = this.panel;
    const folders = await this.workspace.browse(path);
    if (this.creating && this.panel === origin) { this.folders = folders; this.panel = 'browse'; }
  }

  private rowAvailable(item: Item, data: HomeDirectoryState): boolean {
    return !this.busy && (!data.sharing || !this.directoryOffline(item.host || '', data));
  }

  private basename(path: string): string { return path.split(/[\\/]/).filter((s: string) => !!s).pop() || path; }

  private startNew(loadDefaults: boolean = true): void {
    this.resetEditorSelection();
    this.project = ''; this.engine = ''; this.inputOpen = false; this.manualInputHeight = undefined;
    this.creating = true; this.panel = this.view.device && (!this.view.shareLabel || !this.hostOffline(this.view.device)) ? '' : 'new-host';
    this.workspace.beginNew();
    if (this.view.linked && loadDefaults) this.run(() => this.workspace.configureNew());
  }

  private async openRow(row: Item): Promise<void> {
    const share = this.view.shareVersion;
    if (this.creating) { this.workspace.cancelNew(); this.creating = false; }
    if (this.view.task && this.view.task !== row.id) await this.workspace.back();
    await this.selectHost(row.host || '');
    if (this.view.task !== row.id) await this.workspace.openTask(row.id);
    if (this.view.shareVersion === share) this.pickingShareTarget = false;
  }

  private async createShareTarget(): Promise<void> {
    const share = this.view.shareVersion;
    if (this.view.task) await this.workspace.back();
    if (this.view.shareVersion !== share || !this.view.shareLabel) return;
    this.pickingShareTarget = false;
    if (!this.creating) {
      this.startNew(false);
      if (this.view.linked) await this.workspace.configureNew();
    }
  }

  private applyPickerSnapshot(snap: UnifiedPickerSnapshot | null): void {
    if (!snap) return;
    this.choices = snap.options;
    this.modelFilters = snap.filters;
    this.modelSubTabs = snap.subTabs;
    this.modelPickerLegacy = !!snap.legacy;
  }

  private filteredModelChoices(): PreferenceOption[] {
    if (this.panel !== 'model' || this.modelPickerLegacy) return this.choices;
    return filterUnifiedOptions(this.choices, {
      filter: this.modelFilter,
      subTab: this.modelSubTab,
      query: this.modelQuery,
      locale: this.interfaceLocale,
    });
  }

  private scrollToSelectedModel(): void {
    const visible = this.filteredModelChoices();
    const index = visible.findIndex((opt: PreferenceOption) =>
      opt.sectionKind !== 'favorites' &&
      selectedModel(opt, this.view.model, this.view.provider, this.view.agent, this.view.agentDeviceId, this.view.modelGroupId));
    if (index > 2) {
      setTimeout(() => {
        if (this.panel === 'model') this.modelListScroller.scrollToIndex(index, false, ScrollAlign.CENTER);
      }, 60);
    }
  }

  private quotaBadgeColor(level: string): ResourceColor {
    if (level === 'critical' || level === 'empty') return $r('app.color.danger');
    if (level === 'low' || level === 'warning') return $r('app.color.warning');
    return $r('app.color.faint');
  }

  private applyChoice(kind: string, id: string): void {
    if (this.busy) return;
    if (!this.creating && this.panel === kind) this.panel = '';
    this.run(async () => {
      await this.workspace.applyPreference(kind, id);
      if (this.panel === kind) this.panel = '';
    });
  }

  private async showChoices(kind: string): Promise<void> {
    if (kind === 'model') {
      this.panel = 'model';
      this.choices = [];
      this.modelQuery = '';
      this.modelFilter = 'all';
      this.modelSubTab = 'all';
      this.modelFilters = [];
      this.modelSubTabs = [];
      this.modelPickerLegacy = false;
      this.modelSearchFocused = false;
      this.loadingModels = true;
      try {
        const snap = await this.workspace.loadModelPicker();
        if (this.panel === 'model') {
          this.applyPickerSnapshot(snap);
          this.scrollToSelectedModel();
        }
      } finally {
        this.loadingModels = false;
      }
      return;
    }
    const origin = this.panel;
    this.choices = [];
    if (kind === 'engines') this.engineOptions = await this.workspace.engines();
    else this.choices = await this.workspace.preferences(kind);
    if ((this.creating || !!this.view.task) && this.panel === origin) this.panel = kind;
  }

  private async chooseEngine(engine: string): Promise<void> {
    await this.workspace.configureNew(engine);
    if (this.creating && this.panel === 'engines') {
      this.engine = engine;
      if (this.parentPanel === 'model') await this.showChoices('model');
      else this.panel = '';
    }
  }

  private async showModelSettings(option: PreferenceOption): Promise<void> {
    const settings = await this.workspace.modelSettings(option.id);
    if (this.panel !== 'model') return;
    this.settingsOption = option;
    this.modelSettings = settings;
    this.openChild('model-settings');
  }

  private async quickChangeModelParameter(option: PreferenceOption, change: ModelParameterChange): Promise<void> {
    await this.workspace.setModelParameter(option.id, change);
    const snap = this.workspace.modelPickerSnapshot();
    if (snap) this.applyPickerSnapshot(snap);
  }

  private async changeModelParameter(change: ModelParameterChange): Promise<void> {
    const option = this.settingsOption;
    if (!option) return;
    try {
      const settings = await this.workspace.setModelParameter(option.id, change);
      const snap = this.workspace.modelPickerSnapshot();
      if (snap) {
        this.applyPickerSnapshot(snap);
        const updated = snap.options.find((o: PreferenceOption) => o.id === option.id || (o.provider === option.provider && o.canonicalModelId && o.canonicalModelId === option.canonicalModelId));
        if (updated) this.settingsOption = updated;
      }
      if (this.panel === 'model-settings') this.modelSettings = settings;
    } catch (error) {
      if (this.panel === 'model-settings' && this.settingsOption?.id === option.id) {
        const restored = await this.workspace.modelSettings(option.id);
        if (this.panel === 'model-settings' && this.settingsOption?.id === option.id) this.modelSettings = restored;
      }
      throw error as Error;
    }
  }

  private async toggleCurrentModelFavorite(): Promise<void> {
    const option = this.settingsOption;
    if (!option) return;
    const result = await this.workspace.toggleModelFavorite(option.id);
    if (result.snapshot) {
      this.applyPickerSnapshot(result.snapshot);
      const updated = result.snapshot.options.find((o: PreferenceOption) => o.id === option.id);
      if (updated) this.settingsOption = updated;
    }
    if (this.panel === 'model-settings' && this.settingsOption) {
      this.modelSettings = await this.workspace.modelSettings(this.settingsOption.id);
    }
  }

  private async restoreCurrentModelRecommended(): Promise<void> {
    const option = this.settingsOption;
    if (!option) return;
    const result = await this.workspace.restoreModelRecommended(option.id);
    if (result.snapshot) {
      this.applyPickerSnapshot(result.snapshot);
      const updated = result.snapshot.options.find((o: PreferenceOption) => o.id === result.optionId);
      if (updated) this.settingsOption = updated;
    }
    if (this.panel === 'model-settings') this.modelSettings = result.settings;
  }

  private hostName(id: string): string {
    const host = this.view.devices.find((r: Item) => r.id === id);
    return host ? this.deviceLabel(host) : '';
  }

  private async newTask(): Promise<void> {
    const text = this.view.draft.trim();
    if (!this.view.shareLabel && !text && !this.view.attachments.length && !this.view.uploadPending) return;
    const sharing = !!this.view.shareLabel;
    const version = this.view.shareVersion;
    const cleanupKey = await this.workspace.pendingWorktreeCleanup();
    if (cleanupKey) {
      const approved = await new Promise<boolean>((resolve: (v:boolean)=>void): void => {
        this.getUIContext().showAlertDialog({ message:$r('app.string.feedback_worktree_pending'),
          primaryButton:{value:$r('app.string.cancel'),action:()=>resolve(false)},
          secondaryButton:{value:$r('app.string.worktree_retry_cleanup'),action:()=>resolve(true)},cancel:()=>resolve(false) });
      });
      if (!approved || cleanupKey !== await this.workspace.pendingWorktreeCleanup()) return;
    }
    const created = await this.workspace.create('', this.project.trim(), text, this.engine, sharing, this.useTree && this.treeChoice ? {baseRepo:this.treeChoice.baseRepo, sourceBranch:this.sourceBranch,branches:this.treeChoice.branches} : undefined, cleanupKey);
    if (created && sharing && this.view.shareVersion === version && this.view.shareLabel && this.view.task) {
      await this.workspace.acceptShare();
    }
  }

  private closePanel(): void {
    if (this.panel === 'manage-desktop') { this.managementDesktopId = ''; this.panel = 'manage-devices'; return; }
    if (this.panel === 'voice-call-settings') {
      const target = this.voiceSettingsReturn;
      this.voiceSettingsReturn = '';
      this.panel = target;
      return;
    }
    if (this.panel === 'companion-import') { this.importHost = ''; this.panel = 'home-add-buddy'; return; }
    if(this.panel==='buddy-call')this.workspace.endCompanionCall().catch(()=>{});
    if (this.panel === 'rename') { this.renameGeneration++; this.suggesting = false; }
    if (this.panel === 'x-rewind') { this.rewindImpact = undefined; this.rewindRowId = ''; }
    if (this.panel === this.childPanel && this.childPanel) {
      const previous = this.parentPanel;
      this.childPanel = ''; this.parentPanel = '';
      if (previous === 'detail') this.openDetails();
      else this.panel = previous;
      return;
    }
    if (this.panel === 'rename' || this.panel === 'row-actions' || this.panel === 'row-snooze') this.actionRow = undefined;
    if (this.panel === 'new-host' && !this.view.device) { this.creating = false; this.workspace.cancelNew(); }
    if (this.panel === 'browse' || this.panel === 'path') this.panel = 'projects';
    else if (['home-engines','home-days','home-projects'].includes(this.panel)) this.panel = 'home-filters';
    else if (['home-layout','home-info','home-filters','home-project-order','status', 'sort', 'group', 'companion-display'].includes(this.panel)) this.panel = 'display';
    else this.panel = '';
  }

  private isSheet(): boolean { return !!this.panel && !isPagePanel(this.panel); }
  private sharePicker(): boolean { return !!this.view.shareLabel && this.pickingShareTarget; }

  private openRename(): void {
    if (!this.view.task || !this.view.linked || this.busy) return;
    this.actionRow = undefined;
    this.renaming = this.currentTaskItem()?.title || '';
    this.suggesting = false; this.renameGeneration++;
    this.openChild('rename');
  }

  private async suggestName(): Promise<void> {
    if (this.suggesting || this.actionRow || this.panel !== 'rename') return;
    const generation = ++this.renameGeneration, edits = this.renameEdits;
    this.suggesting = true;
    try {
      const title = await this.workspace.taskActions().suggestTitle();
      if (this.renameGeneration === generation && this.panel === 'rename' && this.renameEdits === edits) this.renaming = title;
    } catch {
      if (this.renameGeneration === generation) this.getUIContext().getPromptAction().showToast({message:$r('app.string.operation_failed')});
    } finally { if (this.renameGeneration === generation) this.suggesting = false; }
  }

  private buddyCallStatusLabel(phase: string): string {
    const showMicMuted = this.view.callMuted && (phase === 'listening' || phase === 'thinking');
    const status = this.view.callError || (showMicMuted ? 'muted' : phase);
    return this.getUIContext().getHostContext()!.resourceManager.getStringByNameSync('buddy_call_' + status);
  }

  private filterLabel(value: string): ResourceStr {
    return value === 'active' ? $r('app.string.ready_tasks') : value === 'archived' ? $r('app.string.archived') : $r('app.string.all_tasks');
  }

  private homeLabel(key:string):Resource {
    switch (key) {
      case 'inbox': return $r('app.string.home_opt_inbox');
      case 'inbox-inbox': return $r('app.string.home_opt_inbox_inbox');
      case 'inbox-working': return $r('app.string.home_opt_inbox_working');
      case 'inbox-snoozed': return $r('app.string.home_opt_inbox_snoozed');
      case 'inbox-archived': return $r('app.string.home_opt_inbox_archived');
      case 'list': return $r('app.string.home_opt_list');
      case 'text': return $r('app.string.home_opt_text');
      case 'layout': return $r('app.string.home_opt_layout');
      case 'project-order': return $r('app.string.home_opt_project_order');
      case 'activity': return $r('app.string.home_opt_activity');
      case 'custom': return $r('app.string.home_opt_custom');
      case 'info': return $r('app.string.home_opt_info');
      case 'harness': return $r('app.string.home_opt_harness');
      case 'time': return $r('app.string.home_opt_time');
      case 'project': return $r('app.string.home_opt_project');
      case 'buddy': return $r('app.string.home_opt_buddy');
      case 'pr': return $r('app.string.home_opt_pr');
      case 'tokens': return $r('app.string.home_opt_tokens');
      case 'cost': return $r('app.string.home_opt_cost');
      case 'filters': return $r('app.string.home_opt_filters');
      case 'engines': return $r('app.string.home_opt_engines');
      case 'days': return $r('app.string.home_opt_days');
      case 'reset': return $r('app.string.home_opt_reset');
      case 'priority': return $r('app.string.home_opt_priority');
      case 'automation': return $r('app.string.home_opt_automation');
      case 'buddies': return $r('app.string.home_opt_buddies');
      case 'projects': return $r('app.string.home_opt_projects');
      case 'external': return $r('app.string.home_opt_external');
      case 'add-buddy': return $r('app.string.home_opt_add_buddy');
      case 'add-group': return $r('app.string.home_opt_add_group');
      case 'name': return $r('app.string.home_opt_name');
      case 'members': return $r('app.string.home_opt_members');
      case 'up': return $r('app.string.home_opt_up');
      case 'down': return $r('app.string.home_opt_down');
      case 'tasks': return $r('app.string.home_opt_tasks');
      case 'all': return $r('app.string.home_opt_all');
      case 'cc': return $r('app.string.home_opt_cc');
      case 'pi': return $r('app.string.home_opt_pi');
      case 'codex': return $r('app.string.home_opt_codex');
      case '1': return $r('app.string.home_opt_1');
      case '3': return $r('app.string.home_opt_3');
      case '7': return $r('app.string.home_opt_7');
      case '30': return $r('app.string.home_opt_30');
      case '0': return $r('app.string.home_opt_0');
      case 'network': return $r('app.string.home_opt_network');
      case 'running': return $r('app.string.home_opt_running');
      case 'done': return $r('app.string.home_opt_done');
      case 'unread': return $r('app.string.home_opt_unread');
      default: return $r('app.string.display_options');
    }
  }

  private selectDisplay(kind:string, value:string):void {
    const opts = readHomeDisplay(JSON.stringify(this.listOptions()));
    if (kind === 'layout') opts.layout = value;
    else if (kind === 'project-order') opts.projectOrder = value;
    else if (kind === 'days') opts.days = Number(value);
    else if (kind === 'inbox') opts.inbox = !opts.inbox;
    else if (kind === 'priority') opts.priority = value === 'priority';
    else if (kind === 'automation') opts.hideAutomation = !opts.hideAutomation;
    else if (kind === 'buddies') opts.hideBuddies = !opts.hideBuddies;
    else if (kind === 'reset') {
      opts.days = 0; opts.engines = []; opts.projects = []; opts.hideAutomation = false; opts.hideBuddies = false;
      this.statusFilter = 'active';
    } else {
      const items = kind === 'info' ? opts.fields : kind === 'engines' ? opts.engines : opts.projects;
      const changed = items.includes(value) ? items.filter((v:string) => v !== value) : items.concat(value);
      if (kind === 'info') opts.fields = changed;
      else if (kind === 'engines') opts.engines = changed;
      else opts.projects = changed;
    }
    this.workspace.changeHomeDisplay(opts);
  }

  private displaySelected(kind:string, value:string):boolean {
    const opts = this.listOptions();
    if (kind === 'info') return opts.fields.includes(value);
    if (kind === 'engines') return opts.engines.includes(value);
    if (kind === 'days') return opts.days === Number(value);
    return kind === 'layout' ? opts.layout === value : opts.projectOrder === value;
  }

  private manualProjects():HomeGroup[] {
    return orderHomeGroups(groupHomeRows(this.scopedRows(), true, false, true).filter((g:HomeGroup) => g.kind === 'project'), this.listOptions().manual);
  }

  private moveProject(key: string, step: number): void {
    const keys = this.manualProjects().map((g: HomeGroup) => g.key);
    const index = keys.indexOf(key);
    if (index < 0 || index+step<0 || index+step>=keys.length) return;
    const current = keys.splice(index,1)[0];
    keys.splice(index+step,0,current);
    const opts = readHomeDisplay(JSON.stringify(this.listOptions())); opts.manual = keys;
    this.workspace.changeHomeDisplay(opts);
  }

  @Builder
  displayChoices(kind:string, values:string[]) {
    ForEach(values,(value:string) => {
      ChoiceRow({label:this.homeLabel(value),group:kind,control:'display-'+kind+'-'+value,
        selected:this.displaySelected(kind,value),multi:kind === 'engines' || kind === 'info',
        action:() => this.selectDisplay(kind,value)})
    },(value:string)=>value)
  }

  @Builder
  optionLink(kind:string, value:ResourceStr = '') {
    OptionRow({label:this.homeLabel(kind),value,control:'display-'+kind,action:() => { this.panel = 'home-'+kind; }})
  }

  private panelTitle(): ResourceStr {
    if (this.panel.startsWith('home-')) return this.homeLabel(this.panel.slice(5));
    switch (this.panel) {
      case 'hosts': case 'new-host': return $r('app.string.select_host');
      case 'accounts': return $r('app.string.manage_accounts');
      case 'settings': return $r('app.string.settings');
      case 'companion-display': return $r('app.string.companions');
      case 'display': return $r('app.string.display_options');
      case 'sort': return $r('app.string.sort_by');
      case 'status': return $r('app.string.task_status');
      case 'group': return $r('app.string.group_by');
      case 'attachments': return $r('app.string.add_file');
      case 'row-actions': return this.actionRow?.title || $r('app.string.task');
      case 'rename': return $r('app.string.rename');
      case 'x-sides': return $r('app.string.session_sides');
      case 'x-move': return $r('app.string.session_move');
      case 'x-tags': return $r('app.string.session_tags');
      case 'x-share': return $r('app.string.session_share');
      case 'x-project': return $r('app.string.session_project');
      case 'x-prs': return $r('app.string.pr_manage');
      case 'x-queue': return $r('app.string.queue_title');
      case 'x-usage': return $r('app.string.session_usage');
      case 'history-context': return $r('app.string.search_session');
      case 'x-info': return $r('app.string.session_info');
      case 'x-snooze': case 'row-snooze': return $r('app.string.snooze_task');
      case 'x-tree': return $r('app.string.session_branches');
      case 'x-rewind': return $r('app.string.session_rewind');
      case 'x-plugins': return $r('app.string.manage_plugins');
      case 'companion-profile': return $r('app.string.companion_profile_title');
      case 'companion-import': return $r('app.string.companion_import_title');
      case 'voice-call-settings': return $r('app.string.voice_call_settings_title');
      case 'buddy-call': return this.view.taskCompanion?.title || $r('app.string.buddy_call_start');
      case 'x-rate': return $r('app.string.session_rate');
      case 'x-goal': return $r('app.string.session_goal');
      case 'x-collab': return $r('app.string.session_collab');
      case 'task-search': return $r('app.string.search_session');
      case 'detail': return this.headerTitle();
      case 'engines': return $r('app.string.engine');
      case 'projects': case 'path': case 'browse': return $r('app.string.workspace_label');
      case 'model': return $r('app.string.model');
      case 'model-settings': return this.settingsOption?.title || $r('app.string.settings');
      case 'permission': return $r('app.string.permission_mode');
      default: return this.creating ? $r('app.string.create_new') : this.view.shareLabel ? $r('app.string.choose_target') : this.headerTitle();
    }
  }

  @Builder
  homeHostMenu() {
    Menu() {
      MenuItem({ content: $r('app.string.all_hosts') }).selected(!this.scope).selectIcon(true).id('menu-all-hosts')
        .onClick(() => { this.changeScope(''); })
      ForEach(this.view.devices, (host: Item) => {
        MenuItem({ content: this.deviceLabel(host), labelInfo: host.offline ? $r('app.string.offline') : '' }).selected(this.scope === host.id).selectIcon(true)
          .id('menu-host-' + host.id).onClick(() => this.run(async () => {
            const owner = this.view.account;
            await this.selectHost(host.id);
            if (this.view.account === owner && this.view.device === host.id) { this.changeScope(host.id); }
          }))
      }, (host: Item) => host.id)
      MenuItemGroup() {
        MenuItem({content:$r('app.string.manage_resources')}).id('menu-resources').onClick(()=>{this.panel='manage-resources';})
        MenuItem({content:$r('app.string.guest_title')}).id('menu-shared').onClick(()=>{this.panel='shared-guest';})
      }
    }
  }

  private homeNotice(): HomeNoticeView {
    return homeConnectionNotice({
      relay: this.directoryData.relay,
      networkUnavailable: this.directoryData.networkUnavailable === true,
      connectionIssue: this.directoryData.connectionIssue || '',
      devices: this.directoryData.devices,
      homeIndex: this.directoryData.homeIndex || [],
      scope: this.scope,
      manualUnsyncedHosts: this.directoryData.manualUnsyncedHosts || [],
      hostName: (id: string) => this.directoryHostName(id),
    }, this.interfaceLocale);
  }

  private showsRemoteGuide(): boolean {
    return !!this.directoryData.homeGuide && !this.showSearch && !this.query.trim();
  }

  @Builder
  homeBar() {
    Row({ space: 4 }) {
      Button({type:ButtonType.Circle}) {
        HomeConnectionAvatar({name:this.view.account,image:this.view.accountAvatar,connection:this.view.avatarConnection || 'connecting',
          networkUnavailable:this.view.networkUnavailable === true,connectionIssue:this.view.connectionIssue || '',
          backgrounded:this.view.backgrounded === true,
          active:this.pageVisible && !this.drawerOpen && !this.panel && !this.view.task && !this.view.cloudCompanion && !this.creating && !this.projectList && !this.automationList})
      }.id('navigation').width(44).height(44).padding(0).backgroundColor(Color.Transparent)
        .accessibilityText($r('app.string.navigation')).accessibilityDescription(managementText(this.interfaceLocale,'connection.'+(this.view.avatarConnection || 'connecting')))
        .onClick(()=>{this.drawerOpen=true;})
      if (this.showsRemoteGuide()) {
        Text($r('app.string.app_name')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.ink')).textAlign(TextAlign.Center).layoutWeight(1)
        Blank().width(44)
      } else {
        Button({ type: ButtonType.Normal }) {
          Row({ space: 4 }) {
            Text(this.scope ? this.hostName(this.scope) : $r('app.string.all_hosts')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium)
              .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).fontColor($r('app.color.ink')).constraintSize({ maxWidth: '85%' })
            SymbolGlyph($r('sys.symbol.chevron_down')).fontSize(13).fontColor([$r('app.color.muted')])
          }
        }.id('header-title').height(44).layoutWeight(1).backgroundColor(Color.Transparent).bindMenu(this.homeHostMenu)
        IconAction({ icon: $r('sys.symbol.slider_horizontal_2'), controlId: 'account-menu', label: $r('app.string.display_options'),
          reminder: this.statusFilter === 'archived' ? this.getUIContext().getHostContext()?.resourceManager.getStringSync($r('app.string.archived_filter_hint').id) || '' : '',
          onTap: () => { this.panel = 'display'; } })
      }
    }.width('100%').padding({ left: 12, right: 12 })
  }

  private titleCompanion(cloud: boolean): Companion | undefined {
    const selected = cloud ? this.view.cloudCompanion : this.view.taskCompanion;
    if (!selected) return undefined;
    return this.view.companions?.find((row: Companion) => row.key === selected.key) || selected;
  }

  private projectMarkColor(color?: string): Resource {
    switch (color) {
      case 'red': return $r('app.color.tag_red');
      case 'orange': return $r('app.color.tag_orange');
      case 'yellow': return $r('app.color.tag_yellow');
      case 'green': return $r('app.color.tag_green');
      case 'blue': return $r('app.color.tag_blue');
      case 'purple': return $r('app.color.tag_purple');
      case 'gray': return $r('app.color.tag_gray');
      case 'pink': return $r('app.color.tag_pink');
      case 'coral': return $r('app.color.tag_coral');
      case 'teal': return $r('app.color.tag_teal');
      case 'indigo': return $r('app.color.tag_indigo');
      default: return $r('app.color.ink');
    }
  }

  @Builder
  conversationTitle(cloud: boolean) {
    Row({ space: 8 }) {
      if (cloud ? this.view.cloudCompanion : this.view.taskCompanion) {
        ForEach([this.titleCompanion(cloud)!], (row: Companion) => {
          CompanionAvatar({ row, load: (buddy: Companion, visible: () => boolean) => this.workspace.companionAvatar(buddy, visible) })
        }, (row: Companion) => companionPortraitKey(row))
      }
      else if (!cloud && this.view.taskTools && (this.view.taskDirectory || this.view.dialogue)) {
        Button({type:ButtonType.Normal}) {
          if (this.view.taskMark?.image) {
            Image(this.view.taskMark.image).width(20).height(20).borderRadius(5).objectFit(ImageFit.Cover)
          } else if (this.view.taskMark?.emoji) {
            Text(this.view.taskMark.emoji).fontSize(16).maxLines(1)
          } else if (this.view.taskMark?.letters) {
            Stack({ alignContent: Alignment.Center }) {
              if (this.view.taskMark.color === 'white') {
                Rect().width('100%').height('100%').fill($r('app.color.panel')).stroke($r('app.color.line')).strokeWidth(1)
              } else {
                Rect().width('100%').height('100%').fill(this.projectMarkColor(this.view.taskMark.color)).opacity(0.16)
              }
              Text(this.view.taskMark.letters)
                .id('task-project-letters')
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.view.taskMark.color === 'white' ? $r('app.color.ink') : this.projectMarkColor(this.view.taskMark.color))
                .maxLines(1)
            }.width(20).height(20).borderRadius(5).clip(true)
          } else if (this.view.dialogue) {
            MessageActionGlyph({ icon: $r('app.media.task_dialogue'), glyphSize: 18 })
          } else {
            SymbolGlyph($r('sys.symbol.folder')).fontSize(18).fontColor([$r('app.color.muted')])
          }
        }.id('task-project-settings').width(28).height(44).padding(0).backgroundColor(Color.Transparent)
          .accessibilityText($r('app.string.session_project')).enabled(this.view.linked && !this.view.dialogue)
          .onClick(() => this.openAction('project'))
      }
      Column({ space: 1 }) {
        Text(cloud && this.view.cloudThread ? $r('app.string.room_topic') : cloud ? this.titleCompanion(true)?.title || '' : this.headerTitle())
          .id(cloud ? 'cloud-title' : 'task-title').fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).fontColor($r('app.color.ink'))
        if (cloud && (this.view.cloudThread || this.view.cloudProfile || !this.view.cloudCompanion?.group)) {
          Text(this.view.cloudThread ? this.view.cloudCompanion?.title || '' : this.view.cloudProfile?.running ? $r('app.string.working') :
            this.view.cloudProfile ? $r('app.string.group_member_count', this.view.cloudProfile.members.length) :
              this.hostName(this.view.cloudCompanion?.host || '') ? $r('app.string.room_offline', this.hostName(this.view.cloudCompanion!.host)) : $r('app.string.room_home_offline'))
            .id('room-header-subtitle').fontSize(12 * this.uiScale).maxLines(1).fontColor($r('app.color.muted'))
        }
      }.layoutWeight(1).alignItems(HorizontalAlign.Start).justifyContent(FlexAlign.Center)
    }.width('100%').height('100%').padding({ left: 8, right: 8 })
  }

  @Builder
  cloudTitle() {
    if (this.view.cloudThread) {
      this.conversationTitle(true)
    } else if (this.view.cloudCompanion?.group) {
      Button({ type: ButtonType.Normal }) { this.conversationTitle(true) }
        .id('group-profile-title-button').width('100%').height('100%').padding(0).backgroundColor(Color.Transparent)
        .accessibilityText(this.titleCompanion(true)?.title || '').accessibilityDescription($r('app.string.group_settings'))
        .onClick(() => { this.groupProfileKey = this.view.cloudCompanion?.key || ''; })
    } else if (this.view.cloudCompanion) {
      Button({ type: ButtonType.Normal }) { this.conversationTitle(true) }
        .id('companion-profile-title-button').width('100%').height('100%').padding(0).backgroundColor(Color.Transparent)
        .accessibilityText(this.titleCompanion(true)?.title || '').accessibilityDescription($r('app.string.companion_profile_title'))
        .onClick(() => { this.panel = 'companion-profile'; })
    } else {
      this.conversationTitle(true)
    }
  }

  @Builder
  groupMenu() {
    if (this.view.cloudCompanion?.group && !this.view.cloudThread) {
      Row() {
        if (!this.view.cloudCompanion.host && this.view.cloudProfile) {
          IconAction({ icon: $r('sys.symbol.message_on_message'), controlId: 'group-topics', label: $r('app.string.group_topics'),
            onTap: () => { this.groupProfileKey = this.view.cloudCompanion?.key || ''; this.groupSection = 'topics'; } })
        }
        IconAction({ icon: $r('sys.symbol.gearshape'), controlId: 'group-settings', label: $r('app.string.group_settings'),
          onTap: () => { this.groupProfileKey = this.view.cloudCompanion?.key || ''; } })
      }.height('100%').padding({ right: 12 })
    } else if (this.view.cloudCompanion && !this.view.cloudCompanion.group) {
      Row() {
        IconAction({ icon: $r('sys.symbol.gearshape'), controlId: 'companion-settings', label: $r('app.string.companion_profile_title'),
          onTap: () => { this.panel = 'companion-profile'; } })
      }.height('100%').padding({ right: 12 })
    }
  }

  @Builder
  taskTitle() {
    Row() { this.conversationTitle(false) }
      .height('100%').gesture(TapGesture({ count: 2 }).onAction(() => this.openRename()))
  }

  @Builder
  taskMenu() {
    Row() {
      if(this.view.taskCompanion && this.view.linked) {
        IconAction({icon:$r('sys.symbol.phone'),label:$r('app.string.buddy_call_start'),controlId:'buddy-call',
          onTap:()=>{this.panel='buddy-call';this.run(()=>this.workspace.beginCompanionCall());}})
        IconAction({icon:$r('sys.symbol.person'),label:$r('app.string.companion_profile_title'),controlId:'buddy-profile',
          onTap:()=>{this.panel='companion-profile';}})
      }
      if (this.view.taskTools && !this.view.taskCompanion) {
        IconAction({ image: $r('app.media.task_monitor'), label: $r('app.string.task_desktop'), controlId: 'task-desktop',
          available: this.view.linked, onTap: () => { this.panel = 'task-desktop'; } })
        IconAction({ icon: $r('sys.symbol.folder'), label: $r('app.string.task_files'), controlId: 'task-files',
          available: !!this.view.taskDirectory && this.view.linked, onTap: () => { this.linkedFile = undefined; this.panel = 'task-files'; } })
      }
      IconAction({ image: $r('app.media.message_more'), controlId: 'account-menu', label: $r('app.string.task_info'),
        onTap: () => this.openDetails() })
    }.height('100%').padding({ right: 12 })
  }

  @Builder
  infoRow(label: Resource, value: ResourceStr) {
    Row({ space: 12 }) {
      Text(label).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width(84)
      Text(value).layoutWeight(1).fontSize(15 * this.uiScale).fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
    }.width('100%').constraintSize({ minHeight: 44 }).padding({ left: 12, right: 12 })
  }

  private drawerChanged(): void { if (this.drawerOpen) this.drawerIntent = ''; }

  private focusHomeSearch(): void {
    this.getUIContext().postFrameCallback(new AfterEditorLayout(() => {
      if (this.pageVisible && this.showSearch && !this.drawerOpen && !this.panel && !this.view.task && !this.pickingShareTarget) {
        this.getUIContext().getFocusController().requestFocus('search-tasks');
      }
    }));
  }

  private drawerClosed(): void {
    const target = this.drawerIntent;
    this.drawerIntent = '';
    if (!target || !this.pageVisible || !this.view.account || this.panel || this.view.task || this.creating || this.pickingShareTarget) return;
    if (target === 'drawer-accounts') this.panel = 'accounts';
    if (target === 'drawer-search') {
      if (this.showSearch) this.focusHomeSearch();
      else this.showSearch = true;
    }
  }

  private chooseDrawer(key: string, host?: string): void {
    if (!this.drawerOpen) return;
    if (key === 'drawer-logout') { this.confirmLogout(); return; }
    this.drawerOpen = false;
    if (key === 'drawer-search' || key === 'drawer-accounts') { this.drawerIntent = key; return; }
    if (key === 'settings') { this.notice = ''; this.panel = 'settings'; return; }
    if (key === 'drawer-usage') this.drawerUsageHost = host || '';
    this.panel = 'manage-' + key.slice('drawer-'.length);
  }

  @Builder
  drawer() {
    HomeDrawerMenu({active:this.drawerOpen && this.pageVisible, binding:this.workspace.management.drawer.binding(),
      reads:this.workspace.management.drawer, badgeRevision:this.view.drawerBadgeRevision || 0, locale:this.interfaceLocale,
      name:this.view.account, email:this.view.accountEmail, image:this.view.accountAvatar, organization:this.view.accountOrg,
      orgLogo:this.view.accountOrgLogo, connection:this.view.avatarConnection || 'connecting',
      networkUnavailable:this.view.networkUnavailable === true, connectionIssue:this.view.connectionIssue || '',
      backgrounded:this.view.backgrounded === true, logoutBusy:this.logoutBusy,
      choose:(key:string,host?:string)=>this.chooseDrawer(key,host)})
  }

  private confirmSwitchAccount(id?:string):void {
    const owner=this.view.account;
    this.getUIContext().showAlertDialog({title:$r('app.string.manage_accounts'),message:$r('app.string.manage_account_switch'),
      primaryButton:{value:$r('app.string.cancel'),action:()=>{}},
      secondaryButton:{value:$r('app.string.manage_allow'),action:()=>{
        if(this.panel==='accounts'&&this.view.account===owner)this.run(async()=>{await this.workspace.switchAccount(id);this.panel='';});
      }}});
  }

  private confirmLogout(): void {
    if (this.logoutBusy) return;
    const owner = this.view.account;
    this.getUIContext().showAlertDialog({ message: $r('app.string.logout_confirm'),
      primaryButton: { value: $r('app.string.cancel'), action: () => {} },
      secondaryButton: { value: $r('app.string.sign_out'), action: () => this.run(async () => {
        if (this.view.account !== owner || this.logoutBusy) return;
        this.logoutBusy = true;
        try {
          await this.workspace.logout(); this.phone = ''; this.org = ''; this.otp = ''; this.consent = false; this.codeSent = false; this.enterprise = false;
        } finally { this.logoutBusy = false; }
      }) } });
  }

  @Builder
  sheetOptions() {
    if (this.panel === 'accounts') {
      AccountSwitcher({name:this.view.account,email:this.view.accountEmail,avatar:this.view.accountAvatar,saved:this.view.savedAccounts||[],
        busy:this.busy,select:(id?:string)=>this.confirmSwitchAccount(id)})
    } else if (this.panel === 'hosts' || this.panel === 'new-host') {
      List() {
        if (this.panel === 'hosts') {
          ListItem() { ChoiceRow({ label: $r('app.string.all_hosts'), group: 'hosts', selected: !this.scope, action: () => { this.changeScope(''); this.panel = ''; }, control: 'all-hosts' }) }.sheetInset()
        }
        ForEach(this.view.devices, (item: Item) => {
          ListItem() { ChoiceRow({ label: this.deviceLabel(item), control: item.id, group: this.panel,
            selected: this.panel === 'new-host' ? item.id === this.view.device : item.id === this.scope,
            detail: item.offline ? this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.offline').id) : '',
            available: !this.busy && (this.panel !== 'new-host' || !this.hostOffline(item.id)),
            action: () => this.run(() => this.chooseHost(item.id)) }) }.sheetInset()
        }, (item: Item) => item.id)
      }.layoutWeight(1).width('100%')
    } else if (this.panel === 'engines') {
      ChoiceRow({ label: $r('app.string.host_default'), group: 'engine', selected: !this.engine, action: () => { this.run(() => this.chooseEngine('')); }, control: 'engine-default' })
      ForEach(this.engineOptions, (id: string) => {
        ChoiceRow({ label: id, group: 'engine', selected: id === this.engine, action: () => { this.run(() => this.chooseEngine(id)); }, control: 'engine-' + id })
      })
    } else if (this.panel === 'projects') {
      List() {
        ListItem() { ChoiceRow({ label: $r('app.string.dialogue'), group: 'project', selected: !this.project, action: () => { this.project = ''; this.panel = ''; }, control: 'dialogue' }) }.sheetInset()
        ListItem() { OptionRow({ label: $r('app.string.browse_computer'), value: '', action: () => this.run(() => this.browse(this.project || '~')), control: 'browse-computer' }) }.sheetInset()
        ListItem() { OptionRow({ label: $r('app.string.other_path'), value: '', action: () => { this.pathInput = this.project; this.panel = 'path'; }, control: 'choose-path' }) }.sheetInset()
        ForEach(Array.from(new Set(this.view.tasks.map((t: Item) => t.project || '').filter((p: string) => !!p))), (path: string) => {
          ListItem() { ChoiceRow({ label: this.basename(path), detail: path, control: 'project-' + path, group: 'project', selected: this.project === path, action: () => { this.project = path; this.panel = ''; } }) }.sheetInset()
        })
      }.layoutWeight(1).width('100%')
    } else if (this.panel === 'browse') {
      this.infoRow($r('app.string.workspace_label'), this.folders.path)
      if (this.folders.parent) { OptionRow({ label: $r('app.string.parent_folder'), value: '', action: () => this.run(() => this.browse(this.folders.parent)), control: 'parent-folder' }) }
      List() {
        ForEach(this.folders.rows, (dir: Item) => {
          ListItem() { DirectoryRow({ title: dir.title, targetId: dir.id, open: () => this.run(() => this.browse(dir.id)) }) }.sheetInset()
        }, (dir: Item) => dir.id)
      }.layoutWeight(1).width('100%')
      PillAction({ label: $r('app.string.use_path'), prominent: true, onTap: () => { this.project = this.folders.path; this.panel = ''; } })
    } else if (this.panel === 'path') {
      TextInput({ placeholder: $r('app.string.workspace_path'), text: this.pathInput }).fontSize(16 * this.uiScale).id('project-dir').onChange((v: string) => { this.pathInput = v; })
      PillAction({ label: $r('app.string.use_path'), available: !!this.pathInput.trim(), onTap: () => { this.project = this.pathInput.trim(); this.panel = ''; } })
    } else if (this.panel === 'attachments') {
      Text($r('app.string.add_group')).fontColor($r('app.color.muted')).fontSize(13*this.uiScale)
      OptionRow({ label:$r('app.string.album'),value:'',leadingIcon:$r('sys.symbol.picture'),action:() => this.pickAttachment('image'),control:'pick-image' })
      OptionRow({ label:$r('app.string.session_camera'),value:'',leadingIcon:$r('sys.symbol.camera'),action:() => this.pickAttachment('camera'),control:'pick-camera' })
      OptionRow({ label:$r('app.string.file'),value:'',leadingIcon:$r('sys.symbol.folder'),action:() => this.pickAttachment('file'),control:'pick-file' })
      if (this.view.task && this.view.taskTools && this.view.linked && !this.view.taskCompanion) {
        Text($r('app.string.mode_group')).fontColor($r('app.color.muted')).fontSize(13*this.uiScale)
        if (this.modes.plan) {
          OptionRow({label:$r('app.string.session_plan'),value:'',checked:this.view.planEnabled,leadingIcon:$r('sys.symbol.list_bullet'),control:'task-plan',
            action:() => this.togglePlan()})
        }
        OptionRow({label:$r('app.string.session_goal'),value:this.goalLabel(),leadingIcon:$r('sys.symbol.flag'),action:() => this.openAction('goal'),control:'task-goal'})
        if (this.modes.collab) {
          OptionRow({label:$r('app.string.session_collab'),value:this.view.collabActive ? $r('app.string.mode_active') : '',leadingIcon:$r('sys.symbol.person_2'),action:() => this.openAction('collab'),control:'task-collab'})
        }
        Text($r('app.string.session_plugins')).fontColor($r('app.color.muted')).fontSize(13*this.uiScale)
        OptionRow({label:$r('app.string.select_plugin'),value:'',leadingIcon:$r('sys.symbol.square_grid_2x2'),action:() => {
          const text = this.workspace.taskActions().pluginTrigger(this.view.draft);
          this.panel = ''; this.inputOpen = true; this.workspace.editDraft(text); this.lookupPalette(text);
          this.getUIContext().postFrameCallback(new AfterEditorLayout(() => {
            this.getUIContext().getFocusController().requestFocus('composer'); this.editor.caretPosition(text.length);
          }));
        },control:'task-plugins'})
      }
    } else if (this.panel === 'display') {
      OptionRow({label:this.homeLabel(this.listOptions().inbox ? 'tasks':'inbox'),control:'display-inbox',action:() => {
        this.selectDisplay('inbox',''); this.panel = '';
      }})
      OptionRow({ label: $r('app.string.task_status'), value: this.filterLabel(this.statusFilter), showReminder: this.statusFilter === 'archived',
        action: () => { this.panel = 'status'; }, control: 'display-status' })
      OptionRow({ label: $r('app.string.group_by'), value: this.homeGroupingLabel(), action: () => { this.panel = 'group'; }, control: 'display-group' })
      OptionRow({ label: $r('app.string.sort_by'), value: this.listOptions().priority ? this.homeLabel('priority') : this.sortBy === 'created' ? $r('app.string.by_created') : $r('app.string.recent'), action: () => { this.panel = 'sort'; }, control: 'display-sort' })
      this.optionLink('project-order', this.homeLabel(this.listOptions().projectOrder))
      this.optionLink('layout', this.homeLabel(this.listOptions().layout))
      this.optionLink('info')
      this.optionLink('filters')
      OptionRow({ label: $r('app.string.companions'), value: '', action: () => { this.panel = 'companion-display'; }, control: 'display-companions' })
      OptionRow({ label: $r('app.string.refresh'), value: '', action: () => { this.panel = ''; this.run(() => this.workspace.reconnect()); }, control: 'refresh-home' })
    } else if (this.panel === 'buddy-call' && this.view.taskCompanion) {
      VoiceCallTranscriptSheet({
        workspace: this.workspace,
        buddy: this.view.taskCompanion,
        statusText: this.view.callPhase && this.view.callPhase !== 'idle' ? this.buddyCallStatusLabel(this.view.callPhase) : '',
        callPhase: this.view.callPhase || '',
        callMuted: !!this.view.callMuted,
        callText: this.view.callText || '',
        callTurns: this.view.callTurns || [],
        modelName: this.view.callModelName || '',
        voiceName: this.view.callVoice || '',
        onToggleMute: () => this.run(() => this.workspace.muteCompanionCall()),
        onOpenSettings: () => { this.voiceSettingsReturn = 'buddy-call'; this.panel = 'voice-call-settings'; },
        onEndCall: () => this.closePanel(),
      })
    } else if (this.panel === 'companion-profile' && (this.view.taskCompanion || (this.view.cloudCompanion && !this.view.cloudCompanion.group))) {
      CompanionProfileSheet({
        workspace: this.workspace,
        buddy: (this.view.taskCompanion || this.view.cloudCompanion)!,
        hostName: this.hostName((this.view.taskCompanion || this.view.cloudCompanion)!.host),
        isCloud: !!this.view.cloudCompanion && !this.view.cloudCompanion.group,
        onOpenVoiceSettings: () => { this.voiceSettingsReturn = 'companion-profile'; this.panel = 'voice-call-settings'; },
        onDeleted: () => {
          this.panel = '';
          this.run(async () => {
            if (this.view.cloudCompanion) this.workspace.closeCloudCompanion();
            else await this.workspace.back();
            await this.workspace.refreshCompanions();
          });
        },
      })
    } else if (this.panel === 'companion-import') {
      CompanionImportSheet({
        workspace: this.workspace,
        initialHost: this.importHost,
        hosts: (this.view.creationHosts || []).filter((h: CreationHost) => h.bot),
        devices: this.view.devices,
        onImported: (key: string) => {
          this.importHost = '';
          this.panel = '';
          if (key) this.run(async () => { await this.workspace.refreshCompanions(); await this.workspace.openCompanion(key); });
        },
      })
    } else if (this.panel === 'voice-call-settings' && (this.view.taskCompanion || (this.view.cloudCompanion && !this.view.cloudCompanion.group))) {
      VoiceCallSettingsSheet({
        workspace: this.workspace,
        hostId: (this.view.taskCompanion || this.view.cloudCompanion)!.host,
        botId: (this.view.taskCompanion || this.view.cloudCompanion)!.id,
        botName: (this.view.taskCompanion || this.view.cloudCompanion)!.title,
      })
    } else if (this.panel === 'home-add-buddy') {
      BuddyCreate({workspace:this.workspace,hosts:this.view.creationHosts || [],
        devices:this.view.devices,buddies:this.view.companions || [],
        openImport:(hostId:string)=>{ this.importHost = hostId; this.panel = 'companion-import'; },
        close:(key:string)=>{
          if (this.panel !== 'home-add-buddy') return;
          this.panel=''; if (key) this.run(()=>this.workspace.openCompanion(key));
        }})
    } else if (this.panel === 'home-layout') {
      this.displayChoices('layout',['list','text'])
    } else if (this.panel === 'home-info') {
      this.displayChoices('info',['buddy','project','harness','time','pr','tokens','cost'])
    } else if (this.panel === 'home-project-order') {
      this.displayChoices('project-order',['activity','custom'])
      if (this.listOptions().projectOrder === 'custom') {
        ForEach(this.manualProjects(),(group:HomeGroup, index:number) => {
          Row() {
            Text(group.head.projectName || this.basename(group.head.project || '')).fontColor($r('app.color.ink')).layoutWeight(1).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
            IconAction({icon:$r('sys.symbol.arrow_up'),label:this.homeLabel('up'),controlId:'project-up-'+index,available:index>0,onTap:()=>this.moveProject(group.key,-1)})
            IconAction({icon:$r('sys.symbol.arrow_down'),label:this.homeLabel('down'),controlId:'project-down-'+index,available:index+1<this.manualProjects().length,onTap:()=>this.moveProject(group.key,1)})
          }.width('100%').padding({ left:12 })
        }, (group: HomeGroup, index: number) => JSON.stringify([group.key, index, group.head.projectName]))
      }
    } else if (this.panel === 'home-filters') {
      OptionRow({label:$r('app.string.task_status'),value:this.filterLabel(this.statusFilter),control:'search-status',action:() => {this.panel='status';}})
      this.optionLink('engines', this.listOptions().engines.join(', ') || this.homeLabel('all'))
      this.optionLink('days', this.homeLabel(this.listOptions().days.toString()))
      this.optionLink('projects', this.listOptions().projects.length ? this.listOptions().projects.length.toString() : this.homeLabel('all'))
      ChoiceRow({label:this.homeLabel('automation'),multi:true,selected:this.listOptions().hideAutomation,control:'hide-automation',action:()=>this.selectDisplay('automation','')})
      ChoiceRow({label:this.homeLabel('buddies'),multi:true,selected:this.listOptions().hideBuddies,control:'hide-buddies',action:()=>this.selectDisplay('buddies','')})
      OptionRow({label:this.homeLabel('reset'),control:'reset-home-filters',action:()=>this.selectDisplay('reset','')})
    } else if (this.panel === 'home-engines') {
      this.displayChoices('engines',['cc','codex','pi'])
    } else if (this.panel === 'home-days') {
      this.displayChoices('days',['0','1','3','7','30'])
    } else if (this.panel === 'home-projects') {
      ForEach(Array.from(new Set(this.scopedRows().map((r:Item)=>this.groupKey(r)))),(key:string)=>{
        ChoiceRow({label:this.projectName(key),multi:true,selected:this.listOptions().projects.includes(key),control:'search-project-'+key,action:()=>{
          this.selectDisplay('projects',key);
        }})
      },(key:string)=>key)
    } else if (this.panel === 'companion-display') {
      Row({ space: 12 }) {
        Text($r('app.string.show_collapsed_avatars')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
          .accessibilityLevel('no').onClick(() => this.workspace.setCompanionDisplay('showCollapsedCompanionAvatars', !this.view.showCollapsedCompanionAvatars))
        Toggle({ type: ToggleType.Switch, isOn: this.view.showCollapsedCompanionAvatars }).id('show-collapsed-avatars')
          .selectedColor($r('app.color.action')).accessibilityText($r('app.string.show_collapsed_avatars'))
          .onChange((on: boolean) => this.workspace.setCompanionDisplay('showCollapsedCompanionAvatars', on))
      }.width('100%').constraintSize({ minHeight: 48 }).padding({ left: 12, right: 12 })
    } else if (this.panel === 'status') {
      ForEach(['active', 'archived', 'all'], (filter: string) => {
        ChoiceRow({ label: this.filterLabel(filter), group: 'status', selected: this.statusFilter === filter,
          showReminder: filter === 'archived' && this.statusFilter === filter, action: () => { this.statusFilter = filter; this.panel = ''; }, control: 'status-' + filter })
      })
    } else if (this.panel === 'sort') {
      ChoiceRow({label:this.homeLabel('priority'), group:'sort',selected:this.listOptions().priority,control:'sort-priority',
        action:()=>{this.selectDisplay('priority','priority');this.panel='';}})
      ChoiceRow({ label: $r('app.string.recent'), group: 'sort', selected: !this.listOptions().priority && this.sortBy === 'recent', action: () => { this.selectDisplay('priority',''); this.sortBy = 'recent'; this.panel = ''; }, control: 'recent' })
      ChoiceRow({ label: $r('app.string.by_created'), group: 'sort', selected: !this.listOptions().priority && this.sortBy === 'created', action: () => { this.selectDisplay('priority',''); this.sortBy = 'created'; this.panel = ''; }, control: 'sort-created' })
    } else if (this.panel === 'group') {
      if (this.view.devices.length > 1) {
        ChoiceRow({ label: $r('app.string.computer'), multi: true, selected: this.groupDevices,
          action: () => { this.groupDevices = !this.groupDevices; this.panel = ''; }, control: 'group-device' })
      }
      ChoiceRow({ label: $r('app.string.project'), multi: true, selected: this.groupProjects, action: () => { this.groupProjects = !this.groupProjects; this.panel = ''; }, control: 'group-project' })
      ChoiceRow({ label: $r('app.string.ungrouped'), multi: true, selected: !this.groupProjects && !(this.groupDevices && this.view.devices.length > 1), action: () => { this.groupProjects = false; this.groupDevices = false; this.panel = ''; }, control: 'group-flat' })
    } else if (this.panel === 'history-context') {
      List({ initialIndex: Math.max(0, (this.view.focusContext || []).findIndex((row: Item) =>
        row.id === this.view.focusClientId || row.clientId === this.view.focusClientId) - 1) }) {
        ForEach(this.view.focusContext || [], (row: Item) => {
          ListItem() {
            Text(row.messageText || row.title || row.detail || row.media?.[0]?.name || '…')
              .width('100%').padding(12).fontSize(16 * this.uiScale).lineHeight(24 * this.uiScale)
              .fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
              .backgroundColor(row.id === this.view.focusClientId || row.clientId === this.view.focusClientId ? $r('app.color.chip') : Color.Transparent)
          }
        }, (row: Item) => row.id)
      }.width('100%').layoutWeight(1)
    } else if (this.panel === 'x-info') {
      TaskInfoPanel({
        session: this.sessionPanel,
        computer: this.hostName(this.view.device),
        workspaceLabel: this.currentTaskItem()?.project || $r('app.string.dialogue'),
        workspacePath: this.view.taskDirectory || '',
        engine: this.view.agent || '',
        model: this.view.modelInfo?.title || this.view.model || '',
        permission: this.view.permission ? permissionLabel(this.view.permission) : '',
        canOpenFiles: !!this.view.taskDirectory && this.view.linked,
        extraDirs: this.view.extraDirs || [],
        canEditExtraDirs: this.sessionPanel ? this.sessionPanel.canEditExtraDirs() : false,
        openFiles: () => { this.linkedFile = undefined; this.openChild('task-files'); }
      })
    } else if (this.panel === 'x-snooze') {
      TaskSnoozeSheet({
        locale: this.interfaceLocale,
        snoozed: this.isRowSnoozed(this.currentTaskItem()),
        busy: this.busy,
        choose: (until: string | null) => this.run(async () => {
          const item = this.currentTaskItem();
          if (!item) return;
          const scoped: Item = { id: item.id, title: item.title, host: this.view.device };
          await this.updateHomeTask(scoped, until ? 'snooze' : 'unsnooze', until || '');
          this.panel = '';
        })
      })
    } else if (this.panel === 'row-snooze' && this.actionRow) {
      TaskSnoozeSheet({
        locale: this.interfaceLocale,
        snoozed: this.isRowSnoozed(this.actionRow),
        busy: this.busy,
        choose: (until: string | null) => this.run(async () => {
          const row = this.actionRow;
          if (!row) return;
          await this.updateHomeTask(row, until ? 'snooze' : 'unsnooze', until || '');
          this.actionRow = undefined;
          this.panel = '';
        })
      })
    } else if (this.panel === 'x-tree') {
      PiSessionTreePanel({
        session: this.sessionPanel,
        disabled: this.busy || !!this.view.running,
        onNavigated: () => { this.panel = ''; }
      })
    } else if (this.panel === 'x-rewind' && this.rewindImpact) {
      RewindPreviewPanel({
        impact: this.rewindImpact,
        busy: this.busy,
        cancel: () => this.closePanel(),
        confirm: () => this.run(async () => {
          const id = this.rewindRowId;
          const session = this.sessionPanel || this.workspace.taskActions();
          if (id) await session.rewindTo(id);
          this.rewindImpact = undefined;
          this.rewindRowId = '';
          this.panel = '';
        })
      })
    } else if (this.panel === 'x-plugins') {
      TaskPluginsSheet({
        session: this.sessionPanel,
        openPluginManager: () => { this.panel = 'manage-plugins'; }
      })
    } else if (this.panel.startsWith('x-')) {
      TaskActionPanel({kind:this.panel,projectEditor:this.homeProjectEditor,queued:this.view.queue || [],running:!!this.view.running,directory:this.view.taskDirectory || '',openFiles:() => { this.linkedFile = undefined; this.openChild('task-files'); },session:this.sessionPanel,openUrl:(url: string) => this.openPolicy(url),metrics:this.view.metrics,parentTask:this.view.sideParent || '',
        draft:this.view.draft,failed:(message:string) => { this.notice = message; },close:() => { this.panel = ''; }})
    } else if (this.panel === 'detail') {
      Scroll() {
        Column() {
          if (this.view.taskCompanion && this.view.linked) {
            OptionRow({ label: $r('app.string.companion_profile_title'), value: '', leadingIcon: $r('sys.symbol.person'), control: 'task-companion-profile', action: () => { this.panel = 'companion-profile'; } })
            OptionRow({ label: $r('app.string.voice_call_settings_title'), value: '', leadingIcon: $r('sys.symbol.phone'), control: 'task-voice-settings', action: () => { this.voiceSettingsReturn = 'detail'; this.panel = 'voice-call-settings'; } })
          }
          if (this.view.taskTools && this.view.linked && !this.view.taskCompanion) {
            TaskUsageCard({ title: this.view.modelInfo?.title || this.view.model || '', brand: this.view.modelInfo?.brand,
              usage: this.menuUsage, onOpen: () => this.openAction('info') })
            OptionRow({ label: $r('app.string.session_info'), value: '', leadingIcon: $r('sys.symbol.info_circle'), control: 'task-info', action: () => this.openAction('info') })
            OptionRow({ label: $r('app.string.task_desktop'), value: '', leadingIcon: $r('sys.symbol.desktop'), control: 'menu-task-desktop', action: () => this.openChild('task-desktop') })
            OptionRow({ label: $r('app.string.task_files'), value: '', leadingIcon: $r('sys.symbol.folder'), control: 'menu-task-files', action: () => { this.linkedFile = undefined; this.openChild('task-files'); } }).enabled(!!this.view.taskDirectory)
            if (this.view.sideAvailable) { OptionRow({label:$r('app.string.session_sides'),value:'',leadingImage:$r('app.media.task_dialogue'),action:() => this.openAction('sides'),control:'task-sides'}) }
            if (this.view.agent === 'pi') {
              OptionRow({label:$r('app.string.session_branches'),value:'',leadingIcon:$r('sys.symbol.list_bullet'),action:() => this.openAction('tree'),control:'task-tree'})
            }
            if (!this.view.running) {
              OptionRow({label:$r('app.string.session_compact'),value:'',leadingIcon:$r('sys.symbol.arrow_down_right_and_arrow_up_left'),action:() => this.compactCurrentTask(),control:'task-compact'})
            }
          }
          OptionRow({ label: $r('app.string.rename'), value: '', leadingIcon: $r('sys.symbol.square_and_pencil'), action: () => this.openRename(), control: 'rename-task' }).enabled(this.view.linked && !this.busy)
          OptionRow({ label: $r('app.string.search_session'), value: '', leadingIcon: $r('sys.symbol.magnifyingglass'), action: () => { this.panel = ''; this.taskSearchOpen = true; }, control: 'search-session' })
          if (this.view.taskTools && this.view.linked && !this.view.taskCompanion) {
            OptionRow({label:$r('app.string.session_link'),value:'',leadingIcon:$r('sys.symbol.link'),action:() => this.run(() => this.copyTaskLink()),control:'task-link'})
            if (this.currentTaskItem()) {
              OptionRow({label:this.pinLabel(this.currentTaskItem()!),value:'',action:() => this.run(() => this.currentTaskAction(this.currentTaskItem()?.pinnedAt ? 'unpin':'pin')),control:'task-pin'})
              OptionRow({label:this.isRowSnoozed(this.currentTaskItem()) ? $r('app.string.snooze_clear') : $r('app.string.snooze_task'),value:'',action:() => this.openAction('snooze'),control:'task-snooze'})
            }
            if (this.view.canMove) { OptionRow({label:$r('app.string.session_move'),value:'',action:() => this.openAction('move'),control:'task-move'}) }
            OptionRow({label:$r('app.string.session_share'),value:'',action:() => this.openAction('share'),control:'task-share'})
            OptionRow({label:$r('app.string.pr_manage'),value:'',action:() => this.openAction('prs'),control:'task-pr-links'})
            OptionRow({label:$r('app.string.session_tags'),value:'',action:() => this.openAction('tags'),control:'task-tags'})
            OptionRow({label:$r('app.string.manage_plugins'),value:'',action:() => this.openAction('plugins'),control:'task-plugins'})
            if (this.currentTaskItem()) {
              OptionRow({label:this.archiveLabel(this.currentTaskItem()!),value:'',action:() => this.run(() => this.currentTaskAction(this.currentTaskItem()?.status === 'archived' ? 'restore':'archive')),control:'task-archive'})
            }
            OptionRow({label:$r('app.string.session_delete_task'),value:'',action:() => {
              const session = this.workspace.taskActions();
              this.confirmAction($r('app.string.session_delete_task'),$r('app.string.session_delete_task_confirm'),() => session.deleteTask());
            },control:'task-delete'})
          }
          this.infoRow($r('app.string.computer'), this.hostName(this.view.device))
          this.infoRow($r('app.string.workspace_label'), this.currentTaskItem()?.project || $r('app.string.dialogue'))
          if (this.view.agent) { this.infoRow($r('app.string.engine'), this.view.agent) }
          if (this.view.model) { this.infoRow($r('app.string.model'), this.view.modelInfo?.title || this.view.model) }
          if (this.view.permission) { this.infoRow($r('app.string.permission_mode'), permissionLabel(this.view.permission)) }
          if (this.view.hasOlder && this.view.linked) {
            OptionRow({ label: $r('app.string.older'), value: '', action: () => { this.panel = ''; this.run(async () => {
              this.historyPosition.following = false; this.scroll.scrollEdge(Edge.Top); await this.workspace.older();
            }); }, control: 'task-older' })
          }
        }.width('100%').padding({ left: 16, right: 16 })
      }.align(Alignment.Top).layoutWeight(1)
    } else if (this.panel === 'row-actions' && this.actionRow) {
      this.taskRowMenu(this.actionRow)
    } else if (this.panel === 'rename') {
      if (!this.actionRow && this.view.taskTools) {
        PillAction({label:$r('app.string.rename_suggest'),available:!this.suggesting && !this.busy,onTap:() => this.suggestName()}).id('rename-suggest')
      }
      TextInput({ text: this.renaming }).fontSize(16 * this.uiScale).id('rename-input').maxLength(200).onChange((v: string) => { this.renameEdits++; this.renaming = v; })
      PillAction({ label: $r('app.string.save'), prominent: true, available: !this.busy && !!this.renaming.trim(), onTap: () => this.run(async () => {
        if (this.actionRow) await this.updateHomeTask(this.actionRow, 'rename', this.renaming);
        else await this.workspace.rename(this.renaming);
        this.actionRow = undefined; this.panel = '';
      }) })
    } else if (this.panel === 'model-settings' && this.settingsOption && this.modelSettings) {
      ModelSettingsPanel({ option: this.settingsOption, settings: this.modelSettings, agent: this.view.agent || '',
        locale: this.interfaceLocale, available: !this.busy && this.view.linked && !this.view.running,
        change: (patch: ModelParameterChange) => { this.run(() => this.changeModelParameter(patch)); },
        toggleFavorite: () => { this.run(() => this.toggleCurrentModelFavorite()); },
        restoreRecommended: () => { this.run(() => this.restoreCurrentModelRecommended()); } })
    } else if (this.panel === 'model' || this.panel === 'permission') {
      if (this.panel === 'model' && !this.modelPickerLegacy) {
        Column({ space: 8 }) {
          Row({ space: 8 }) {
            SymbolGlyph($r('sys.symbol.magnifyingglass')).fontSize(16).fontColor([$r('app.color.muted')])
            TextInput({
              text: this.modelQuery,
              placeholder: managementText(this.interfaceLocale, 'models.picker.searchPlaceholder') || '搜索模型…',
            })
              .id('model-search-input')
              .layoutWeight(1)
              .fontSize(14 * this.uiScale)
              .fontColor($r('app.color.ink'))
              .placeholderColor($r('app.color.faint'))
              .backgroundColor(Color.Transparent)
              .padding({ left: 0, right: 0, top: 6, bottom: 6 })
              .onChange((val: string) => { this.modelQuery = val; })
              .onFocus(() => { this.modelSearchFocused = true; })
              .onBlur(() => { this.modelSearchFocused = false; })
            if (this.modelQuery) {
              Button({ type: ButtonType.Circle }) {
                SymbolGlyph($r('sys.symbol.xmark')).fontSize(12).fontColor([$r('app.color.muted')])
              }.width(24).height(24).padding(0).backgroundColor(Color.Transparent)
                .id('model-search-clear')
                .onClick(() => { this.modelQuery = ''; })
            }
          }.margin({ left: 16, right: 16 }).padding({ left: 12, right: 10, top: 2, bottom: 2 }).borderRadius(10).backgroundColor($r('app.color.chip'))
          if (this.modelFilters.length > 1) {
            Scroll() {
              Row({ space: 6 }) {
                ForEach(this.modelFilters, (tile: UnifiedPickerFilter, idx: number) => {
                  if (tile.kind === 'remote' && idx > 0 && this.modelFilters[idx - 1].kind !== 'remote') {
                    Row().width(1).height(24).backgroundColor($r('app.color.line')).margin({ left: 2, right: 2 })
                  }
                  Button({ type: ButtonType.Normal }) {
                    Column({ space: 2 }) {
                      Row({ space: 4 }) {
                        if (tile.kind === 'all') {
                          SymbolGlyph($r('sys.symbol.square_grid_2x2')).fontSize(15)
                            .fontColor([this.modelFilter === tile.id ? $r('app.color.on_action') : $r('app.color.ink')])
                        } else if (tile.kind === 'group') {
                          SymbolGlyph($r('sys.symbol.wand_and_stars')).fontSize(15)
                            .fontColor([this.modelFilter === tile.id ? $r('app.color.on_action') : $r('app.color.ink')])
                        } else if (tile.brand) {
                          ModelBrandIcon({ brand: tile.brand, control: 'filter-' + tile.id, glyphSize: 16 })
                        }
                        Text(tile.label)
                          .fontSize(12 * this.uiScale)
                          .fontWeight(this.modelFilter === tile.id ? FontWeight.Medium : FontWeight.Regular)
                          .fontColor(this.modelFilter === tile.id ? $r('app.color.on_action') : $r('app.color.ink'))
                          .maxLines(1)
                        if (tile.quotaRemaining !== undefined) {
                          Text(`${tile.quotaRemaining}%`)
                            .fontSize(11 * this.uiScale)
                            .fontColor(this.modelFilter === tile.id ? $r('app.color.on_action') : this.quotaBadgeColor(tile.quotaLevel || ''))
                            .maxLines(1)
                        }
                      }.alignItems(VerticalAlign.Center)
                      if (tile.remoteDeviceName) {
                        Text(tile.remoteDeviceName)
                          .fontSize(10 * this.uiScale)
                          .fontColor(this.modelFilter === tile.id ? $r('app.color.on_action') : $r('app.color.faint'))
                          .maxLines(1)
                      }
                    }.padding({ left: 10, right: 10, top: 6, bottom: 6 })
                  }.id('model-filter-' + tile.id).constraintSize({ minHeight: 34 }).padding(0).borderRadius(10)
                    .backgroundColor(this.modelFilter === tile.id ? $r('app.color.action') : $r('app.color.chip'))
                    .accessibilitySelected(this.modelFilter === tile.id)
                    .onClick(() => { this.modelFilter = tile.id; })
                }, (tile: UnifiedPickerFilter) => tile.id)
              }.padding({ left: 16, right: 16 })
            }.scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off).width('100%')
          }
          if (!this.modelQuery.trim() && this.modelFilter === 'all' && this.modelSubTabs.length > 1) {
            Scroll() {
              Row({ space: 6 }) {
                ForEach(this.modelSubTabs, (tab: UnifiedPickerSubTab) => {
                  Button({ type: ButtonType.Capsule }) {
                    Text(tab.label)
                      .fontSize(12 * this.uiScale)
                      .fontWeight(this.modelSubTab === tab.key ? FontWeight.Medium : FontWeight.Regular)
                      .fontColor(this.modelSubTab === tab.key ? $r('app.color.on_action') : $r('app.color.muted'))
                      .padding({ left: 12, right: 12, top: 5, bottom: 5 })
                  }.id('model-subtab-' + tab.key).constraintSize({ minHeight: 30 }).padding(0)
                    .backgroundColor(this.modelSubTab === tab.key ? $r('app.color.action') : $r('app.color.chip'))
                    .accessibilitySelected(this.modelSubTab === tab.key)
                    .onClick(() => { this.modelSubTab = tab.key; })
                }, (tab: UnifiedPickerSubTab) => tab.key)
              }.padding({ left: 16, right: 16 })
            }.scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off).width('100%')
          }
        }.width('100%').padding({ left: 0, right: 0, top: 4, bottom: 4 })
      }
      List({ scroller: this.panel === 'model' ? this.modelListScroller : undefined }) {
        if (this.creating && this.panel === 'model' && this.modelPickerLegacy) {
          ListItem() { OptionRow({ label: $r('app.string.engine'), value: this.view.agent || $r('app.string.host_default'), action: () => this.run(async () => {
            const engines = await this.workspace.engines();
            if (this.panel === 'model') { this.engineOptions = engines; this.openChild('engines'); }
          }), control: 'picker-engine' }) }.sheetInset()
        }
        ForEach(this.filteredModelChoices(), (opt: PreferenceOption) => {
          if (opt.sectionBrand) {
            ListItem() {
              Row({ space: 8 }) {
                if (opt.sectionKind === 'favorites') {
                  SymbolGlyph($r('sys.symbol.star_fill')).fontSize(15).fontColor([$r('app.color.warning')])
                } else if (opt.sectionKind === 'group') {
                  SymbolGlyph($r('sys.symbol.wand_and_stars')).fontSize(15).fontColor([$r('app.color.ink')])
                } else {
                  ModelBrandIcon({ brand: opt.sectionBrand, control: 'provider-' + (opt.sectionKey || opt.provider || '') })
                }
                Text(opt.sectionTitle || opt.summary).fontSize(13 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted'))
                  .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
                if (opt.sectionQuota) {
                  Text(opt.sectionQuota).fontSize(12 * this.uiScale).fontColor($r('app.color.faint')).maxLines(1)
                }
              }.padding({ left: 12, right: 12, top: 10, bottom: 4 }).width('100%').accessibilityGroup(true)
            }.sheetInset()
          }
          ListItem() {
            if (this.panel === 'model') {
              ModelPickerRow({ option: opt,
                selected: selectedModel(opt, this.view.model, this.view.provider, this.view.agent, this.view.agentDeviceId, this.view.modelGroupId),
                available: !this.busy && this.view.linked && !this.view.running,
                locale: this.interfaceLocale,
                choose: () => this.applyChoice('model', opt.id),
                configure: () => this.run(() => this.showModelSettings(opt)),
                quickChange: (patch: ModelParameterChange) => { this.run(() => this.quickChangeModelParameter(opt, patch)); } })
            } else {
              ChoiceRow({ label: permissionLabel(opt.id, opt.title), detail: opt.summary || '', description: opt.summary || '',
                control: 'pref-' + opt.id, group: 'permission', selected: opt.id === this.view.permission,
                available: !this.busy && this.view.linked && !this.view.running, action: () => this.applyChoice('permission', opt.id) })
            }
          }.sheetInset()
        }, (opt: PreferenceOption) => opt.listKey || opt.id)
        if (this.loadingModels) {
          ListItem() { LoadingProgress().width(24).height(24).margin(16) }.sheetInset()
        } else if (this.panel === 'model' && this.notice && !this.choices.length) {
          ListItem() { PillAction({ label: $r('app.string.retry'), available: !this.busy && this.view.linked,
            onTap: () => this.run(() => this.showChoices('model')) }).id('model-retry') }.sheetInset()
        } else if (!this.filteredModelChoices().length) {
          ListItem() {
            Text(this.panel === 'model' && this.modelSubTab === 'favorites'
              ? (managementText(this.interfaceLocale, 'models.unified.favoritesEmpty') || $r('app.string.no_choices'))
              : this.panel === 'model' && this.modelQuery.trim()
                ? (managementText(this.interfaceLocale, 'models.picker.noResults') || $r('app.string.no_choices'))
                : $r('app.string.no_choices'))
              .fontSize(15 * this.uiScale).fontColor($r('app.color.muted')).padding(16)
          }.sheetInset()
        }
      }.layoutWeight(1).width('100%')
    }
  }

  private pickAttachment(kind: string): void {
    this.panel = '';
    this.inputOpen = true;
    this.uploadAttachment(kind);
  }

  private async uploadAttachment(kind: string, retryId?: string): Promise<void> {
    this.notice = '';
    try {
      if (kind) await this.workspace.addFile(kind);
      else await this.workspace.retryFile(retryId);
    } catch (e) {
      if (!this.view.failedFile) this.notice = (e as Error).message;
    }
  }

  private projectName(key: string): ResourceStr {
    const row = this.scopedRows().find((r: Item) => this.groupKey(r) === key);
    if (!row) return $r('app.string.all_projects');
    return row.project ? (this.scope ? this.basename(row.project) : this.hostName(row.host || '') + ' · ' + this.basename(row.project)) : $r('app.string.dialogue');
  }

  private sheetGutter(): number {
    return ['hosts', 'new-host', 'projects', 'browse', 'filter', 'detail', 'model', 'model-settings', 'permission', 'accounts', 'x-info', 'x-tree', 'x-rewind'].includes(this.panel) ? 0 : 16;
  }

  @Builder
  sheetContent() {
    Column({ space: 4 }) {
      Row() {
        IconAction({ icon: $r('sys.symbol.chevron_left'), label: $r('app.string.back'), controlId: 'sheet-back', available: !this.busy, onTap: () => this.closePanel() })
        Text(this.panelTitle()).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).textAlign(TextAlign.Center).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).layoutWeight(1)
        Blank().width(44)
      }.width('100%').padding({ left: 16, right: 16 })
      this.errorNotice()
      if (['display','home-projects','home-project-order','home-info','home-filters','home-days','home-engines'].includes(this.panel)) {
        Scroll() { Column({space:4}) { this.sheetOptions() }.width('100%').padding({left:16,right:16}) }
          .width('100%').layoutWeight(1).scrollBar(BarState.Auto)
      } else {
        Column({ space: 4 }) { this.sheetOptions() }
          .layoutWeight(1).width('100%').padding({ left: this.sheetGutter(), right: this.sheetGutter() })
      }
    }.width('100%').height('100%').padding({ bottom: 12 })
  }

  @Builder
  newForm() {
    Column({ space: 6 }) {
      Blank().layoutWeight(1)
      OptionRow({ label: $r('app.string.computer'), value: this.hostName(this.view.device) || $r('app.string.select_host'), action: () => { this.panel = 'new-host'; }, control: 'new-task-host' })
      if (this.view.legacyPicker) {
        OptionRow({ label: $r('app.string.engine'), value: this.view.agent || $r('app.string.host_default'), action: () => this.run(() => this.showChoices('engines')), control: 'new-task-engine' })
      }
      OptionRow({ label: $r('app.string.workspace_label'), value: this.project ? this.basename(this.project) : $r('app.string.dialogue'), action: () => { this.panel = 'projects'; }, control: 'new-task-project' })
      if (this.treeChoice) {
        Row(){
          Text($r('app.string.worktree_use')).fontColor($r('app.color.ink')).layoutWeight(1)
          Toggle({type:ToggleType.Switch,isOn:this.useTree}).id('new-worktree').accessibilityText($r('app.string.worktree_use'))
            .onChange((on:boolean)=>{ if(on!==this.useTree) this.run(()=>this.selectWorktree(on)); })
        }.height(44).width('100%')
      }
      if (this.useTree && this.treeChoice) {
        Row(){
          Text($r('app.string.worktree_branch')).fontColor($r('app.color.ink')).layoutWeight(1)
          Select(this.treeChoice.branches.map((v:string):SelectOption=>({value:v}))).value(this.sourceBranch)
            .onSelect((i:number)=>{this.sourceBranch=this.treeChoice?.branches[i] || this.sourceBranch;})
        }.height(44).width('100%')
      }
      this.composer()
    }.width('100%').layoutWeight(1).padding({ left: 16, right: 16 })
  }

  private showsBuddies(): boolean {
    const options = this.listOptions();
    return !options.projects.length && !options.engines.length && !options.hideBuddies && this.statusFilter !== 'archived';
  }

  private listIsFiltered(): boolean {
    const options = this.listOptions();
    return !!this.query.trim() || !!options.projects.length || !!options.engines.length ||
      !!options.days || options.hideAutomation || options.hideBuddies || this.statusFilter !== 'active';
  }

  private matchingCompanions(): Companion[] {
    const days = this.listOptions().days;
    const cutoff = Date.now() - days * 86400000;
    return matchingCompanions(this.directoryData.companions || [], this.query, '')
      .filter((row: Companion) => !days || (row.updated || 0) >= cutoff);
  }

  private buddyTime(timestamp: number): string {
    const manager = this.getUIContext().getHostContext()!.resourceManager;
    return buddySidebarTime(timestamp, (resource: string, count: number) => manager.getStringByNameSync(resource, count));
  }

  private companionSummary(row: Companion): string {
    if (row.recentCall) return this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.call_history').id);
    return row.preview || row.subtitle || this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.companion_no_preview').id);
  }

  private companionDescription(row: Companion): string {
    if (row.mutedMode) return managementText(this.interfaceLocale, 'group.settings.notifications.' + row.mutedMode);
    return row.group ? this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.group_chat').id) : '';
  }

  @Builder
  homePortrait(row:Companion, size:number) {
    Stack({alignContent:Alignment.BottomEnd}) {
      CompanionAvatar({ row, portraitSize:size, load:(buddy:Companion,visible:()=>boolean)=>this.workspace.companionAvatar(buddy,visible) })
      if (row.badge && row.badge !== 'idle') {
        Circle().width(10).height(10).fill(row.badge === 'error' ? (this.colorBlind ? $r('app.color.accessible_error') : $r('app.color.status_error')) : row.badge === 'running' ? (this.colorBlind ? $r('app.color.accessible_running') : $r('app.color.running')) :
          row.badge === 'done' ? (this.colorBlind ? $r('app.color.accessible_done') : $r('app.color.status_done')) : row.badge === 'awaiting' ? (this.colorBlind ? $r('app.color.accessible_awaiting') : $r('app.color.status_awaiting')) : $r('app.color.buddy_unread'))
          .stroke($r('app.color.canvas')).strokeWidth(2).id('buddy-dot-'+row.key)
      }
    }.width(size).height(size)
  }

  private canCreateBuddy():boolean {
    return !this.query.trim() && this.directoryData.canCreateBuddy;
  }

  @Builder
  buddyListItem(row: Companion) {
    ListItem() {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 12 }) {
          this.homePortrait(row,44)
          Column() {
            Row({ space: 4 }) {
              Text(row.title).id('companion-name').fontSize(18 * this.uiScale).lineHeight(28 * this.uiScale)
                .fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis }).flexShrink(1)
              if (row.external) {
                Text(this.homeLabel('external')).id('buddy-external-' + row.key).fontSize(11 * this.uiScale)
                  .lineHeight(16 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.buddy_external'))
                  .backgroundColor($r('app.color.buddy_external_surface')).padding({ left: 6, right: 6 }).borderRadius(4)
              }
              Blank().layoutWeight(1)
              if (row.updated) {
                Text(this.buddyTime(row.updated)).fontSize(13 * this.uiScale).lineHeight(22 * this.uiScale)
                  .fontColor($r('app.color.faint')).id('buddy-time-' + row.key)
              }
            }.width('100%')
            Row({ space: 4 }) {
              Text(this.companionSummary(row)).id(row.recentCall || row.preview ? 'companion-preview' : 'companion-subtitle')
                .fontSize(15 * this.uiScale).lineHeight(26 * this.uiScale).fontColor($r('app.color.muted'))
                .layoutWeight(1).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
              if (row.mutedMode) {
                SymbolGlyph($r('sys.symbol.bell_slash')).fontSize(15).fontColor([$r('app.color.muted')]).id('buddy-muted-' + row.key)
              } else if (row.unread && row.unread > 0) {
                Text((row.mentioned ? '@ ' : '') + (row.unread > 99 ? '99+' : row.unread.toString()))
                  .fontSize(13 * this.uiScale).lineHeight(22 * this.uiScale).fontWeight(FontWeight.Medium)
                  .fontColor(row.group && !row.mentioned ? $r('app.color.muted') : $r('app.color.buddy_unread')).id('buddy-unread-' + row.key)
              } else if (!row.group && row.unreadHint) {
                Circle().width(8).height(8).fill($r('app.color.buddy_unread')).accessibilityText(this.homeLabel('unread'))
              }
            }.width('100%')
          }.alignItems(HorizontalAlign.Start).layoutWeight(1)
        }.width('100%')
      }.id('companion-row-' + row.key).constraintSize({ minHeight: 78 }).width('100%').padding({left:16,right:16}).backgroundColor(Color.Transparent)
        .onVisibleAreaChange([0], (visible: boolean, ratio: number) => {
          if (!row.group && !row.actor) this.workspace.loadCompanionCall(row.key, visible && ratio > 0);
        })
        .onDisAppear(() => { if (!row.group && !row.actor) this.workspace.loadCompanionCall(row.key, false); })
        .accessibilityText([row.title, this.companionSummary(row)].join('，')).accessibilityDescription(this.companionDescription(row)).onClick(() => this.run(() => this.workspace.openCompanion(row.key)))
    }
  }

  private quietGroupCount(): number {
    return this.matchingCompanions().reduce((count: number, row: Companion) =>
      count + (row.group && !row.mentioned && !row.mutedMode ? (row.unread || (row.unreadHint ? 1 : 0)) : 0), 0);
  }

  @Builder
  groupCountBadge() {
    if (this.quietGroupCount() > 0) {
      Text(this.quietGroupCount() > 99 ? '99+' : String(this.quietGroupCount())).id('companions-group-unread')
        .fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).backgroundColor($r('app.color.chip'))
        .padding({ left: 7, right: 7, top: 2, bottom: 2 }).borderRadius(12)
    }
  }

  @Builder
  companionSection() {
    if (this.canCreateBuddy() || this.matchingCompanions().length || (this.directoryData.companionError && !this.query.trim())) {
      ListItem() {
        Row() {
          Button({ type: ButtonType.Normal }) {
            Row({ space: 8 }) {
              SymbolGlyph(this.directoryData.companionsCollapsed && !this.query.trim() ? $r('sys.symbol.chevron_right') : $r('sys.symbol.chevron_down'))
                .fontSize(14).width(22).fontColor([$r('app.color.muted')])
              SymbolGlyph($r('sys.symbol.person_2')).fontSize(19).fontColor([$r('app.color.muted')])
              Text($r('app.string.companions')).fontSize(16 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
              if (this.matchingCompanions().length && (!this.directoryData.companionsCollapsed || this.query.trim() || !this.directoryData.showCollapsedCompanionAvatars)) {
                Text(this.matchingCompanions().length.toString()).id('companions-count').fontSize(14 * this.uiScale).fontColor($r('app.color.muted'))
              }
              if (this.directoryData.companionsCollapsed && !this.query.trim()) { this.groupCountBadge() }
              Blank()
            }.width('100%')
          }.id('companions-header').height(56).layoutWeight(1).padding(DIRECTORY_ROW_INSETS).backgroundColor(Color.Transparent)
            .onClick(() => {
              if (this.query.trim()) return;
              if (!this.directoryData.companionsCollapsed) this.companionsExpanded = false;
              this.workspace.setCompanionDisplay('companionsCollapsed', !this.directoryData.companionsCollapsed);
            })
          if (this.canCreateBuddy() && (!this.directoryData.companionsCollapsed || !this.directoryData.showCollapsedCompanionAvatars || !this.matchingCompanions().length)) {
            IconAction({icon:$r('sys.symbol.plus'),label:this.homeLabel('add-buddy'),controlId:'companions-add',onTap:()=>{this.panel='home-add-buddy';}})
          }
          if (this.directoryData.companionError && !this.query.trim()) {
            IconAction({ icon: $r('sys.symbol.arrow_clockwise'), label: $r('app.string.companions_retry'), controlId: 'companions-retry',
              onTap: () => this.run(() => this.workspace.refreshCompanions()) })
          }
        }.width('100%')
      }
      if (!this.directoryData.companionsCollapsed || this.query.trim()) {
        ForEach(this.companionsExpanded || this.query.trim() ? this.matchingCompanions() : this.matchingCompanions().slice(0, 3), (row: Companion) => {
          this.buddyListItem(row)
        }, (row: Companion) => JSON.stringify([companionPortraitKey(row), row.preview, row.subtitle, row.recentCall, row.badge, row.unread, row.mentioned, row.mutedMode, row.external, row.updated]))
        if (!this.query.trim() && this.matchingCompanions().length > 3) {
          ListItem() {
            Button({type:ButtonType.Normal}) {
              Row({space:6}) {
                Text(this.companionsExpanded ? $r('app.string.companions_less') : $r('app.string.companions_all', this.matchingCompanions().length)).fontSize(15*this.uiScale).fontColor($r('app.color.muted'))
                if (!this.companionsExpanded) { this.groupCountBadge() }
                SymbolGlyph(this.companionsExpanded ? $r('sys.symbol.chevron_up') : $r('sys.symbol.chevron_down')).fontSize(12).fontColor([$r('app.color.faint')])
                Blank()
              }.width('100%')
            }.id('companions-show-all').width('100%').height(48).padding({left:72,right:16}).backgroundColor(Color.Transparent)
              .onClick(() => { this.companionsExpanded = !this.companionsExpanded; })
          }
        }
      } else if (this.directoryData.showCollapsedCompanionAvatars && this.matchingCompanions().length) {
        ListItem() {
          Scroll() {
            Row({ space: 8 }) {
              ForEach(this.matchingCompanions(), (row: Companion) => {
                Button({ type: ButtonType.Normal }) {
                  Column({ space: 4 }) {
                    this.homePortrait(row,36)
                    Text(row.title).fontSize(12 * this.uiScale).lineHeight(16 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
                      .width('100%').maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).textAlign(TextAlign.Center)
                  }.width('100%')
                }.id('companion-strip-' + row.key).width(48).padding({ top: 6, bottom: 6 }).borderRadius(8).backgroundColor(Color.Transparent)
                  .accessibilityText(row.title).accessibilityDescription(this.companionDescription(row))
                  .onClick(() => this.run(() => this.workspace.openCompanion(row.key)))
              }, (row: Companion) => JSON.stringify([companionPortraitKey(row),row.badge,row.mutedMode]))
              if (this.canCreateBuddy()) {
                Button({ type:ButtonType.Normal }) {
                  Column({space:4}) {
                    SymbolGlyph($r('sys.symbol.plus')).width(36).height(36).fontSize(20).fontColor([$r('app.color.muted')]).backgroundColor($r('app.color.chip')).borderRadius(18)
                    Text(this.homeLabel('add-buddy')).fontSize(12*this.uiScale).maxLines(1).textOverflow({ overflow:TextOverflow.Ellipsis }).fontColor($r('app.color.muted'))
                  }
                }.id('companions-strip-add').width(48).height(64).padding(0).backgroundColor(Color.Transparent).onClick(()=>{this.panel='home-add-buddy';})
              }
            }.padding({ left: 16, right: 16, bottom: 12 })
          }.id('companions-strip').width('100%').align(Alignment.Start).scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off)
        }
      }
    }
  }

  @Builder
  cloudConversation() {
    if (this.view.cloudCompanion) {
      ForEach([JSON.stringify([this.view.cloudCompanion.key, this.view.cloudThread || ''])], (_: string) => {
        RoomConversation({ workspace: this.workspace, buddy: this.view.cloudCompanion!, rows: this.view.cloudMessages || [],
          profile: this.view.cloudProfile, root: this.view.cloudRoot, pending: this.view.cloudPending,
          more: this.view.cloudOlder || false, loading: this.view.cloudLoading || false, failed: this.view.cloudError || false,
          move: this.view.homeMove || '', target: this.view.homeTarget || '', homeName: this.hostName(this.view.cloudCompanion!.host),
          connected: !this.view.cloudCompanion!.host || !this.hostOffline(this.view.cloudCompanion!.host),
          sizes: this.attachmentSizes, preview: (row: Item, file: MediaInfo, thumbnail: string) => this.openMessagePreview(row, file, thumbnail),
          openLink: (url: string) => this.run(() => this.openPolicy(url)) })
      }, (key: string) => key)
    }
  }

  private directoryKey(entry: DirectoryEntry, withPr: boolean): string {
    if (entry.kind === 'device') return entry.key + (this.directoryOffline(entry.group!.head.host || '', this.directoryData) ? ':off' : ':on');
    if (entry.kind === 'heading') return JSON.stringify([entry.key, entry.group!.total, entry.attention, entry.group!.head.projectSettings, entry.group!.head.allowProjectMute, entry.group!.head.projectMuted, entry.group!.head.projectName, entry.group!.head.projectIcon, entry.group!.head.id]);
    if (entry.kind === 'moreGroup') return JSON.stringify([entry.key, entry.group!.total]);
    if (entry.kind === 'moreAutomation') return JSON.stringify([entry.key, entry.automation!.total, this.interfaceLocale]);
    if (entry.kind === 'task' && entry.task?.automationGroup) {
      const g = entry.task.automationGroup;
      return JSON.stringify([entry.key, g.total, g.unreadCount, g.waitingCount, g.running, g.allStopped, g.nextFireAt || 0, this.expandedAutomations.includes(g.key), entry.task.rightStatus || '', entry.task.updated || '', this.interfaceLocale]);
    }
    if (entry.kind === 'task' || entry.kind === 'automationChild') {
      return JSON.stringify([entry.key, withPr, entry.swipe?.leading, entry.swipe?.trailing]);
    }
    return entry.key;
  }

  @Builder
  directoryItem(page: string, entry: DirectoryEntry) {
    if (entry.kind === 'device') {
      ListItem() {
        Button({ type: ButtonType.Normal }) {
          Row({ space: 8 }) {
            SymbolGlyph(this.collapsed.includes(entry.key) ? $r('sys.symbol.chevron_right') : $r('sys.symbol.chevron_down'))
              .fontSize(14).width(16).fontColor([this.directoryOffline(entry.group!.head.host || '', this.directoryData) ? $r('app.color.faint') : $r('app.color.muted')])
            SymbolGlyph($r('sys.symbol.desktop'))
              .fontSize(18).width(22).fontColor([this.directoryOffline(entry.group!.head.host || '', this.directoryData) ? $r('app.color.faint') : $r('app.color.muted')])
            Text(this.directoryHostName(entry.group!.head.host || '')).fontSize(16 * this.uiScale)
              .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).flexShrink(1)
            if (this.directoryOffline(entry.group!.head.host || '', this.directoryData)) {
              Text($r('app.string.offline')).fontSize(13 * this.uiScale).fontColor($r('app.color.faint'))
            }
          }.width('100%').opacity(this.directoryOffline(entry.group!.head.host || '', this.directoryData) ? 0.55 : 1)
        }.id('device-section-' + entry.group!.head.host).height(56).width('100%').padding(DIRECTORY_ROW_INSETS).backgroundColor(Color.Transparent)
          .onClick(() => this.toggleHomeGroup(entry.key))
      }
    } else if (entry.kind === 'match') {
      ListItem() {
        DirectoryRow({ title: entry.task!.summary || entry.task!.title,
          subtitle: this.directoryHostName(entry.task!.host || '') + ' · ' + entry.task!.title,
          targetId: 'history-hit-' + entry.task!.clientId, available: !this.busy,
          open: () => this.run(() => this.workspace.openSearchResult(entry.task!)) })
      }
    } else if (entry.kind === 'heading') {
      ListItem() { this.projectHeading({ group: entry.group!, attention: entry.attention || '' }) }
        .swipeAction({ end: page === 'home' && entry.group!.kind === 'project' && !!entry.group!.head.project &&
          homeTaskAccessible(entry.group!.head, this.directoryData) ? {
            builder: () => { this.projectSwipe(entry.group!.head); }, actionAreaDistance: this.swipeDistance(60),
            onAction: () => this.newInProject(entry.group!.head)
          } : undefined })
    } else if (entry.kind === 'task' || entry.kind === 'automationChild') {
      this.taskListItem({ item: this.currentTask(entry, this.directoryFor(page)), data: this.directoryFor(page), child: entry.kind === 'automationChild', entry: entry })
    } else if (entry.kind === 'moreAutomation') {
      ListItem() {
        Button(automationViewAllText(entry.automation!.total, this.interfaceLocale)).id('view-all-auto-' + entry.automation!.key).height(44)
          .padding({ left: 28, right: 16 }).fontColor($r('app.color.muted')).fontSize(14 * this.uiScale).backgroundColor(Color.Transparent)
          .onClick(() => { this.automationList = entry.automation; })
      }
    } else if (entry.kind === 'moreGroup') {
      ListItem() {
        Button($r('app.string.view_group', entry.group!.total)).id('view-all-' + entry.group!.key).height(44)
          .fontColor($r('app.color.muted')).fontSize(14 * this.uiScale).backgroundColor(Color.Transparent)
          .onClick(() => this.run(async () => {
            const project = entry.group!.head;
            await this.selectHost(project.host || '');
            if (this.view.device === project.host) this.projectList = project;
          }))
      }
    } else if (entry.kind === 'empty') {
      ListItem() {
        Column({ space: 12 }) {
          Text((page === 'share' ? this.shareQuery : this.query).trim() ? $r('app.string.no_matches') : !this.directoryFor(page).devices.length ? $r('app.string.no_hosts') :
            this.directoryFor(page).device && this.directoryOffline(this.directoryFor(page).device, this.directoryFor(page)) ? $r('app.string.offline_empty') : $r('app.string.no_tasks')).fontSize(15 * this.uiScale).fontColor($r('app.color.muted'))
          if ((page === 'share' ? this.shareQuery : this.query).trim()) {
            PillAction({ label: $r('app.string.clear_search'), onTap: () => { if (page === 'share') this.shareQuery = ''; else this.query = ''; } })
          } else if (!this.directoryFor(page).devices.length) {
            PillAction({ label: $r('app.string.refresh'), onTap: () => this.run(() => this.workspace.devices()) })
          } else if (page !== 'share' && this.statusFilter !== 'active') {
            PillAction({ label: $r('app.string.ready_tasks'), onTap: () => { this.statusFilter = 'active'; } })
          }
        }.width('100%').padding(24)
      }
    }
  }

  @Builder
  directory(page: string) {
    if ((page === 'home' && this.showSearch) || page === 'share') {
      Row() {
        Search({ placeholder: page === 'share' ? $r('app.string.search_task') : $r('app.string.search_home'), value: page === 'share' ? this.shareQuery : this.query }).textFont({ size: 16 * this.uiScale }).placeholderFont({ size: 16 * this.uiScale }).id('search-tasks').height(40).layoutWeight(1)
          .enableKeyboardOnFocus(true).onAppear(()=>{if (page === 'home') this.focusHomeSearch();})
          .cancelButton({ style: CancelButtonStyle.INPUT }).onChange((v: string) => { if (page === 'share') this.shareQuery = v; else this.query = v; })
        if (page === 'home') {
          IconAction({icon:$r('sys.symbol.slider_horizontal_2'),label:this.homeLabel('filters'),controlId:'search-home-filters',onTap:()=>{this.panel='home-filters';}})
        }
        if (page !== 'share') { IconAction({ icon: $r('sys.symbol.xmark'), label: $r('app.string.close'), controlId: 'close-search',
          onTap: () => { this.showSearch = false; this.query = ''; } }) }
      }.padding({ left: 16, right: 16 })
    }
    if (page === 'share' && this.directoryFor(page).devices.some((d: Item) => !this.directoryOffline(d.id, this.directoryFor(page)))) {
      OptionRow({ label: $r('app.string.create_new'), value: '', action: () => this.run(() => this.createShareTarget()), control: 'share-new-task' })
    }
    Stack({ alignContent: Alignment.Top }) {
      Stack({ alignContent: Alignment.BottomEnd }) {
        List({ space: 0, scroller: page === 'project' || page === 'automation' ? this.projectScroller : page === 'share' ? this.shareScroller : this.homeScroller }) {
          if (page === 'home' && this.showsRemoteGuide()) {
            ListItem() {
              HomeRemoteGuide({ guide: this.directoryData.homeGuide!, locale: this.interfaceLocale,
                checking: this.busy, onCheck: () => this.run(() => this.workspace.checkHomeAccess()) })
            }
          } else if (page === 'home' && !this.query.trim() && this.directoryData.directoryStatus && this.directoryData.directoryStatus !== 'ready') {
            ListItem() {
              Column({ space: 12 }) {
                if (this.directoryData.directoryStatus === 'offline') {
                  Text($r('app.string.feedback_network_offline')).fontSize(15 * this.uiScale).fontColor($r('app.color.muted'))
                } else if (this.directoryData.directoryStatus === 'failed') {
                  Text(managementText(this.interfaceLocale, 'connectionNotice.syncFailed')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink'))
                  PillAction({ label: $r('app.string.retry'), available: !this.busy, onTap: () => this.run(() => this.workspace.checkHomeAccess()) })
                } else {
                  LoadingProgress().width(24).height(24).color($r('app.color.muted'))
                  Text(managementText(this.interfaceLocale, 'remoteGuide.loading')).fontSize(15 * this.uiScale).fontColor($r('app.color.muted'))
                }
              }.width('100%').padding(32)
            }
          } else {
            if (page === 'home' && this.showsBuddies()) {
              this.companionSection()
            }
            LazyForEach(this.directorySource(page), (row: DirectoryItem<DirectoryEntry>) => {
              this.directoryItem(page, row.entry)
            }, (row: DirectoryItem<DirectoryEntry>) => row.key)
          }
      }.width('100%').height('100%').cachedCount(3).contentEndOffset(76)
        .onAreaChange((_: Area, area: Area) => { this.rowWidth = Number(area.width); })
        .onScrollStart(() => { this.homeMoving = true; }).onScrollStop(() => { this.homeMoving = false; })
      if (page === 'home' && !this.showsRemoteGuide() && this.directoryData.devices.length) {
        Button({ type: ButtonType.Circle }) { SymbolGlyph($r('sys.symbol.square_and_pencil')).fontSize(23).fontColor([$r('app.color.on_action')]) }
          .id('new-task').width(55).height(55).margin({ right: 16, bottom: 8 }).backgroundColor($r('app.color.action'))
          .accessibilityText($r('app.string.create_new')).onClick(() => this.startNew())
      }
      }.width('100%').height('100%')
      if (page === 'home') {
        HomeConnectionNotice({
          notice: this.homeNotice(),
          busy: this.busy,
          onRefresh: () => this.run(() => this.workspace.refreshHome()),
        })
      }
    }.layoutWeight(1).width('100%')
  }

  private updateHomeTask(item: Item, action: string, title: string = ''): Promise<void> {
    return this.workspace.changeHomeTask(item.host || '', item.id, action, title, (names: string[]) => {
      return new Promise<boolean>((resolve) => this.getUIContext().showAlertDialog({
        message: $r('app.string.archive_schedules', names.join('、')), cancel: () => resolve(false),
        primaryButton: { value: $r('app.string.cancel'), action: () => resolve(false) },
        secondaryButton: { value: $r('app.string.archive_task'), action: () => resolve(true) }
      }));
    });
  }

  private chooseRowAction(item: Item, action: string): void {
    if (this.busy || this.sharePicker() || !homeTaskAccessible(item, this.view)) return;
    const scroller = this.projectList || this.automationList ? this.projectScroller : this.homeScroller;
    scroller.closeAllSwipeActions();
    if (action === 'more') {
      this.actionRow = item; this.panel = 'row-actions';
    } else if (action === 'rename') {
      this.actionRow = item; this.renaming = item.title; this.openChild('rename');
    } else if (action === 'snooze') {
      this.actionRow = item; this.openChild('row-snooze');
    } else if (action === 'move' || action === 'tags') {
      this.actionRow = item;
      this.homeProjectEditor = undefined;
      this.run(async () => {
        this.sessionPanel = await this.workspace.homeTaskActions(item.host || '', item.id);
        this.openChild('x-' + action);
      });
    } else if (action === 'copy-link') {
      const link = this.workspace.homeTaskLink(item.host || '', item.id);
      this.closePanel();
      if (link) {
        pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, link)).then(() => {
          this.getUIContext().getPromptAction().showToast({ message: $r('app.string.copied') });
        }).catch(() => {});
      }
    } else if (action === 'delete') {
      this.getUIContext().showAlertDialog({
        title: $r('app.string.session_delete_task'),
        message: $r('app.string.session_delete_task_confirm'),
        primaryButton: { value: $r('app.string.cancel'), action: () => {} },
        secondaryButton: { value: $r('app.string.session_delete_task'), action: () => {
          this.closePanel();
          this.run(() => this.updateHomeTask(item, 'delete'));
        } }
      });
    } else { this.closePanel(); this.run(() => this.updateHomeTask(item, action)); }
  }

  private pinLabel(item: Item): Resource {
    return item.pinnedAt ? $r('app.string.unpin_task') : $r('app.string.pin_task');
  }

  private archiveLabel(item: Item): Resource {
    return item.status === 'archived' ? $r('app.string.restore_task') : $r('app.string.archive_task');
  }

  @Builder
  taskRowMenu(item: Item) {
    Scroll() {
      Column() {
        if (item.status !== 'archived' || item.pinnedAt) {
          OptionRow({ label: this.pinLabel(item), value: '', control: 'row-menu-pin',
            action: () => this.chooseRowAction(item, item.pinnedAt ? 'unpin' : 'pin') })
        }
        OptionRow({ label: this.isRowSnoozed(item) ? $r('app.string.snooze_clear') : $r('app.string.snooze_task'), value: '',
          control: 'row-menu-snooze', action: () => this.chooseRowAction(item, 'snooze') })
        OptionRow({ label: $r('app.string.rename'), value: '', control: 'row-menu-rename', action: () => this.chooseRowAction(item, 'rename') })
        OptionRow({ label: $r('app.string.session_move'), value: '', control: 'row-menu-move', action: () => this.chooseRowAction(item, 'move') })
        OptionRow({ label: $r('app.string.session_tags'), value: '', control: 'row-menu-tags', action: () => this.chooseRowAction(item, 'tags') })
        OptionRow({ label: $r('app.string.session_link'), value: '', control: 'row-menu-link', action: () => this.chooseRowAction(item, 'copy-link') })
        OptionRow({ label: this.archiveLabel(item), value: '', control: 'row-menu-archive',
          action: () => this.chooseRowAction(item, item.status === 'archived' ? 'restore' : 'archive') })
        OptionRow({ label: $r('app.string.session_delete_task'), value: '', control: 'row-menu-delete',
          action: () => this.chooseRowAction(item, 'delete') })
      }.width('100%')
    }.width('100%').layoutWeight(1)
  }

  private swipeDistance(width: number): number {
    return Math.max(24, Math.min(248, Math.max(160, this.rowWidth * 0.55)) - width);
  }

  private newInProject(row: Item): void {
    if (this.busy || this.sharePicker() || !row.host || !row.project || !homeTaskAccessible(row, this.view)) return;
    const owner = this.view.account;
    this.run(async () => {
      await this.selectHost(row.host!);
      if (owner !== this.view.account || this.view.device !== row.host || !this.view.linked || this.sharePicker()) return;
      this.startNew(false);
      this.project = row.project!;
      await this.workspace.configureNew();
    });
  }

  @Builder
  projectSwipe(row: Item) {
    Row() {
      IconAction({ icon: $r('sys.symbol.square_and_pencil'), label: $r('app.string.create_new'),
        controlId: 'project-swipe-new', onTap: () => this.newInProject(row) })
    }.width(60).justifyContent(FlexAlign.Center)
  }

  private chooseSwipeAction(entry: DirectoryEntry, action: string): void {
    if (this.busy) return;
    const latest = this.view.homeIndex?.find((row: Item) => row.host === entry.task?.host && row.id === entry.task?.id);
    if (!latest) return;
    const swipe = homeTaskSwipe(latest, this.view, this.sharePicker());
    if (swipe && (action === 'more' || action === swipe.leading || action === swipe.trailing)) this.chooseRowAction(latest, action);
  }

  @Builder
  swipeTaskAction(entry: DirectoryEntry, leading: boolean) {
    Row() {
      if (!leading) {
        IconAction({ icon: $r('sys.symbol.ellipsis_circle'), label: $r('app.string.more_actions'),
          controlId: 'row-swipe-more', onTap: () => this.chooseSwipeAction(entry, 'more') })
      }
      Button(leading ? this.pinLabel(entry.task!) : this.archiveLabel(entry.task!)).id(leading ? 'row-swipe-pin' : 'row-swipe-archive')
        .height(44).fontSize(14 * this.uiScale).backgroundColor($r('app.color.chip')).fontColor($r('app.color.ink'))
        .onClick(() => this.chooseSwipeAction(entry, leading ? entry.swipe!.leading : entry.swipe!.trailing))
    }.enabled(!this.busy)
  }

  private taskIdentity(item: Item): string {
    const resources = this.getUIContext().getHostContext()!.resourceManager;
    if (item.status === 'archived') return resources.getStringSync($r('app.string.archived').id);
    if (item.lead) return resources.getStringSync($r('app.string.row_lead').id);
    if (item.attached) return resources.getStringSync($r('app.string.row_attached').id);
    if (item.agentKind === 'cc' || item.agentKind === 'claude-code') return 'Claude Code';
    if (item.agentKind === 'codex') return 'Codex';
    if (item.agentKind === 'pi') return 'Pi';
    return item.agentKind || resources.getStringSync($r('app.string.row_engine').id);
  }

  private taskBuddy(item: Item, data: HomeDirectoryState):Companion | undefined {
    return item.botId ? data.companions?.find((r:Companion) => r.host === item.host && r.id === item.botId) : undefined;
  }
  private rowDetails(item: Item, data: HomeDirectoryState):string {
    const fields = this.listOptions(data).fields;
    const details:string[] = [];
    if (fields.includes('project') && !this.projectList && !this.automationList && (!this.groupProjects || this.listOptions(data).inbox) && item.project) details.push(item.projectName || this.basename(item.project));
    if (fields.includes('pr') && item.prLabel) details.push(item.prLabel);
    if (fields.includes('tokens') && item.tokenLabel) details.push(item.tokenLabel);
    if (fields.includes('cost') && item.costLabel) details.push(item.costLabel);
    return details.join(' · ');
  }
  private tagTint(color:string):ResourceColor {
    try { return this.getUIContext().getHostContext()!.resourceManager.getColorByNameSync('tag_' + color); }
    catch { return $r('app.color.faint'); }
  }
  private taskPreviewText(item: Item): string {
    if (item.automationGroup) return automationPreviewText(item.automationGroup, this.interfaceLocale, Date.now());
    return item.summary || '';
  }

  private taskHasPreview(item: Item, data: HomeDirectoryState): boolean {
    if (this.listOptions(data).layout === 'text') return false;
    const preview = this.taskPreviewText(item);
    return !!preview && (!!item.automationGroup || preview !== item.title);
  }

  private taskMarkColor(item: Item, data: HomeDirectoryState): Resource {
    return item.status !== 'archived' && item.running && this.rowStatus(item, data) === 'running'
      ? (this.colorBlind ? $r('app.color.accessible_running') : $r('app.color.running')) : $r('app.color.faint');
  }

  private showsCodexMark(item: Item): boolean {
    return item.agentKind === 'codex' && item.status !== 'archived' && !item.lead && !item.attached;
  }

  @Builder
  taskMark($$: TaskRowContent) {
    Stack({ alignContent: Alignment.Center }) {
      if ($$.item.status === 'archived' || $$.item.lead || $$.item.attached) {
        SymbolGlyph($$.item.status === 'archived' ? $r('sys.symbol.archivebox') : $$.item.lead ? $r('sys.symbol.person_2') : $r('sys.symbol.link'))
          .fontSize($$.item.lead && $$.item.status !== 'archived' ? 20 : 18).fontColor([this.taskMarkColor($$.item, $$.data)])
      } else if ($$.item.agentKind === 'codex' || $$.item.agentKind === 'pi' || $$.item.agentKind === 'cc' || $$.item.agentKind === 'claude-code') {
        Stack() {
          Image($$.item.agentKind === 'codex' ? $r('app.media.agent_codex') : $$.item.agentKind === 'pi' ? $r('app.media.agent_pi') : $r('app.media.agent_claude'))
            .width('100%').height('100%')
          Rect().width('100%').height('100%').fill(this.taskMarkColor($$.item, $$.data)).blendMode(BlendMode.SRC_IN)
        }.width($$.item.agentKind === 'cc' || $$.item.agentKind === 'claude-code' ? 19 : 18).aspectRatio(1)
          .blendMode(BlendMode.SRC_OVER, BlendApplyType.OFFSCREEN)
      } else {
        SymbolGlyph($r('sys.symbol.square_grid_2x2')).fontSize(18).fontColor([this.taskMarkColor($$.item, $$.data)])
      }
      if ($$.item.status !== 'archived' && ($$.item.hasDraft || $$.item.localDraft)) {
        SymbolGlyph(this.showsCodexMark($$.item) ? $r('sys.symbol.pencil_line') : $r('sys.symbol.square_and_pencil'))
          .id('draft-' + $$.item.id).fontSize(9).fontColor([$r('app.color.muted')])
          .width(12).height(12).position({ x: 15, y: 15 })
          .backgroundColor(this.showsCodexMark($$.item) ? Color.Transparent : $r('app.color.canvas')).borderRadius(6)
          .accessibilityText($r('app.string.row_draft'))
      }
      if ($$.item.remote && $$.item.status !== 'archived' && !$$.item.lead && !$$.item.attached) {
        if ($$.item.agentKind === 'codex') {
          Image($r('app.media.codex_remote_signal')).width(24).height(24).fillColor(this.taskMarkColor($$.item, $$.data))
            .accessibilityText($r('app.string.row_remote'))
        } else {
          SymbolGlyph($r('sys.symbol.link')).fontSize(10).fontColor([this.taskMarkColor($$.item, $$.data)])
            .position({ x: 14, y: 0 }).backgroundColor($r('app.color.canvas')).accessibilityText($r('app.string.row_remote'))
        }
      }
    }.width(24).height(24)
      .translate({ y: this.taskHasPreview($$.item, $$.data) ? -5 : 0 }).id('identity-' + $$.item.id).accessibilityText(this.taskIdentity($$.item))
  }

  @Builder
  taskListItem($$: TaskListContent) {
    ListItem() {
      Stack({ alignContent: Alignment.Bottom }) {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 12 }) {
          if (this.listOptions($$.data).fields.includes('buddy') && this.taskBuddy($$.item, $$.data)) {
            CompanionAvatar({row:this.taskBuddy($$.item, $$.data)!,portraitSize:24,load:(b:Companion,active:()=>boolean) => this.workspace.companionAvatar(b,active)})
          } else if (this.listOptions($$.data).fields.includes('harness')) { this.taskMark({ item: $$.item, data: $$.data }) }
          Column() {
            Row({ space: 4 }) {
              Text($$.item.title).fontSize(18 * this.uiScale).lineHeight(28 * this.uiScale).fontWeight(FontWeight.Medium)
                .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).fontColor($r('app.color.ink')).flexShrink(1)
              if ($$.item.automationGroup) {
                SymbolGlyph(this.expandedAutomations.includes($$.item.automationGroup.key) ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right'))
                  .id('auto-chevron-' + $$.item.automationGroup.key).fontSize(14).fontColor([$r('app.color.muted')])
              }
              if ($$.item.tags?.length) {
                Row() {
                  ForEach($$.item.tags, (tag: RowTag) => {
                    Circle().width(10).height(10).fill(this.tagTint(tag.color === 'none' ? 'white' : tag.color))
                      .stroke(tag.color === 'white' || tag.color === 'none' ? $r('app.color.line') : $r('app.color.canvas'))
                      .strokeWidth(1).margin({ left: -4 }).accessibilityText(tag.name)
                  }, (tag: RowTag) => tag.id)
                }.padding({ left: 4 }).constraintSize({ maxWidth: '45%' }).clip(true)
              }
            }.width('100%')
            if (this.rowDetails($$.item, $$.data)) {
              Text(this.rowDetails($$.item, $$.data)).fontSize(13 * this.uiScale).lineHeight(18 * this.uiScale).fontColor($r('app.color.faint')).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
            }
            if (this.taskHasPreview($$.item, $$.data)) {
              Text(this.taskPreviewText($$.item)).fontSize(15 * this.uiScale).lineHeight(26 * this.uiScale).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).fontColor($r('app.color.muted'))
            }
          }.alignItems(HorizontalAlign.Start).layoutWeight(1)
          Column({ space: 2 }) {
            this.taskStatus({ item: $$.item, data: $$.data })
            if ($$.item.scheduled || $$.item.pinnedAt) {
              Row({ space: 4 }) {
                if ($$.item.scheduled) {
                  Stack({ alignContent: Alignment.BottomEnd }) {
                    SymbolGlyph($r('sys.symbol.timer')).fontSize(15).fontColor([$r('app.color.muted')])
                    if ($$.item.scheduleStopped) {
                      SymbolGlyph($r('sys.symbol.pause_fill')).fontSize(8)
                        .fontColor([$r('app.color.muted')]).backgroundColor($r('app.color.canvas'))
                    }
                  }.id('schedule-' + $$.item.id).accessibilityText($$.item.scheduleStopped ? $r('app.string.row_stopped_schedule') : $r('app.string.row_scheduled'))
                }
                if ($$.item.pinnedAt) {
                  SymbolGlyph($r('sys.symbol.pin')).id('pin-' + $$.item.id).fontSize(14).fontColor([$r('app.color.muted')]).accessibilityText($r('app.string.row_pinned'))
                }
              }
            }
          }.alignItems(HorizontalAlign.End)
        }.padding({ top: 4, bottom: 4 }).width('100%')
      }.id($$.item.automationGroup ? 'auto-group-' + $$.item.automationGroup.key : (!this.scope && $$.data.devices.length > 1 ? JSON.stringify(['task', $$.item.host, $$.item.id]) : $$.item.id))
        .constraintSize({ minHeight: this.taskHasPreview($$.item, $$.data) ? 78 : 60 }).width('100%').padding($$.child ? AUTOMATION_CHILD_INSETS : DIRECTORY_ROW_INSETS).backgroundColor(Color.Transparent).enabled(this.rowAvailable($$.item, $$.data))
        .priorityGesture(LongPressGesture({ repeat: false }).onAction(() => { if (!$$.item.automationGroup) this.chooseRowAction($$.item, 'more'); }))
        .accessibilityDescription(this.statusDescription($$.item, $$.data))
        .onClick(() => {
          if (this.panel) return;
          if ($$.item.automationGroup) this.toggleAutomationGroup($$.item.automationGroup.key);
          else this.run(() => this.openRow($$.item));
        })
      if (!($$.item.automationGroup && this.expandedAutomations.includes($$.item.automationGroup.key))) {
        Divider().strokeWidth('1px').color($r('app.color.line')).padding({ left: $$.child ? 64 : 48 }).hitTestBehavior(HitTestMode.None)
      }
      }.width('100%')
    }.onVisibleAreaChange([0], (on:boolean,ratio:number) => { if (!$$.item.automationGroup) this.workspace.visibleHomePr($$.item.host || '',$$.item.id,on && ratio>0 && this.listOptions($$.data).fields.includes('pr')); })
      .onDisAppear(() => { if (!$$.item.automationGroup) this.workspace.visibleHomePr($$.item.host || '',$$.item.id,false); }).swipeAction({
      start: $$.entry.swipe?.leading ? {
        builder: () => { this.swipeTaskAction($$.entry, true); }, actionAreaDistance: this.swipeDistance(80),
        onAction: () => this.chooseSwipeAction($$.entry, $$.entry.swipe!.leading)
      } : undefined,
      end: $$.entry.swipe?.trailing ? {
        builder: () => { this.swipeTaskAction($$.entry, false); }, actionAreaDistance: this.swipeDistance(124),
        onAction: () => this.chooseSwipeAction($$.entry, $$.entry.swipe!.trailing)
      } : undefined
    })
  }

  private rowStatus(row: Item, data: HomeDirectoryState): string {
    if (!row.host || !data.liveHosts.includes(row.host)) return 'time';
    return row.rightStatus || (row.running ? 'running' : 'time');
  }

  private groupAttention(group: HomeGroup): string {
    for (const state of ['error', 'awaiting', 'done']) {
      if (group.rows.some((row: Item) => !this.directoryOffline(row.host || '', this.directoryData) && this.rowStatus(row, this.directoryData) === state)) return state;
    }
    return '';
  }

  private statusLabel(status: string): Resource {
    if (status === 'error') return $r('app.string.task_error');
    if (status === 'awaiting') return $r('app.string.task_awaiting');
    if (status === 'done') return $r('app.string.task_done');
    return $r('app.string.working');
  }

  private statusDescription(item: Item, data: HomeDirectoryState): string {
    const resources = this.getUIContext().getHostContext()!.resourceManager;
    const parts: string[] = [this.taskIdentity(item)];
    if (item.status !== 'archived' && (item.hasDraft || item.localDraft)) parts.push(resources.getStringSync($r('app.string.row_draft').id));
    if (item.remote && !item.attached && !item.lead && item.status !== 'archived') parts.push(resources.getStringSync($r('app.string.row_remote').id));
    if (item.pinnedAt) parts.push(resources.getStringSync($r('app.string.row_pinned').id));
    if (item.scheduled) parts.push(resources.getStringSync((item.scheduleStopped ? $r('app.string.row_stopped_schedule') : $r('app.string.row_scheduled')).id));
    const status = this.rowStatus(item, data);
    const offline = this.directoryOffline(item.host || '', data);
    parts.push(offline || status === 'time' ? this.rowTime(item, data) : resources.getStringSync(this.statusLabel(status).id));
    if (offline) parts.push(resources.getStringSync($r('app.string.offline').id));
    return parts.filter((part: string) => !!part).join(' · ');
  }

  @Builder
  statusMark($$: StatusContent) {
    Stack() {
      if ($$.status === 'running') {
        LoadingProgress().width(16).height(16).color($r('app.color.muted'))
      } else {
        Row().width(9).height(9).borderRadius(5).backgroundColor($$.status === 'error' ? (this.colorBlind ? $r('app.color.accessible_error') : $r('app.color.status_error')) :
          $$.status === 'awaiting' ? (this.colorBlind ? $r('app.color.accessible_awaiting') : $r('app.color.status_awaiting')) : (this.colorBlind ? $r('app.color.accessible_done') : $r('app.color.status_done')))
      }
    }.id('status-' + $$.key + '-' + $$.status).width(18).height(18).accessibilityText(this.statusLabel($$.status))
  }

  @Builder
  taskStatus($$: TaskRowContent) {
    if (this.directoryOffline($$.item.host || '', $$.data) || this.rowStatus($$.item, $$.data) === 'time') {
      if (this.listOptions($$.data).fields.includes('time')) {
        Text(this.rowTime($$.item, $$.data))
          .fontSize(13 * this.uiScale).lineHeight(18 * this.uiScale).fontColor($r('app.color.faint'))
      }
    } else { this.statusMark({ status: this.rowStatus($$.item, $$.data), key: $$.item.id }) }
  }

  private openProjectSettings(item: Item): void {
    this.run(async () => {
      this.homeProjectEditor = this.workspace.homeProject(item.host || '', item.id);
      this.sessionPanel = undefined;
      this.panel = 'x-project';
    });
  }

  private projectOptions(item: Item): MenuElement[] {
    const mute = !item.projectMuted;
    return [
      { value: this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.session_project').id),
        action: () => this.openProjectSettings(item) },
      { value: managementText(this.interfaceLocale, mute ? 'muteNotifications' : 'unmuteNotifications'),
        action: () => this.run(() => this.workspace.setHomeProjectMuted(item, mute)) }
    ];
  }

  @Builder
  projectHeading($$: HeadingContent) {
    Row() {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 8 }) {
          SymbolGlyph(this.collapsed.includes($$.group.key) ? $r('sys.symbol.chevron_right') : $r('sys.symbol.chevron_down')).fontSize(12).width(22).fontColor([$r('app.color.muted')])
          if ($$.group.head.projectIcon && $$.group.kind === 'project') {
            Text($$.group.head.projectIcon).fontSize(18)
          } else {
            SymbolGlyph($$.group.kind === 'inbox' ? $r('sys.symbol.list_bullet') : $$.group.kind === 'pinned' ? $r('sys.symbol.pin') : $r('sys.symbol.folder')).fontSize(18).width(22).fontColor([$r('app.color.muted')])
          }
          Text($$.group.kind === 'inbox' ? this.homeLabel($$.group.key) : $$.group.kind === 'pinned' ? $r('app.string.pinned_tasks') : $$.group.head.projectName || this.basename($$.group.head.project || ''))
            .fontSize(16 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
          if ($$.group.kind === 'project' && $$.group.head.projectMuted) {
            SymbolGlyph($r('sys.symbol.bell_slash')).fontSize(15).fontColor([$r('app.color.muted')])
              .accessibilityText(managementText(this.interfaceLocale, 'mutedBadge'))
          }
          if ($$.group.kind === 'project' && !this.scope && (!this.groupDevices || !!this.query.trim()) && this.directoryData.devices.length > 1) {
            Text(this.directoryHostName($$.group.head.host || '')).fontSize(12 * this.uiScale).fontColor($r('app.color.faint')).maxLines(1).constraintSize({maxWidth:'34%'})
          }
        }.width('100%')
      }.layoutWeight(1).height(56).padding(0).backgroundColor(Color.Transparent).onClick(() => this.toggleHomeGroup($$.group.key))
      if ($$.group.kind === 'project' && $$.group.head.projectSettings && !this.busy && homeTaskAccessible($$.group.head, this.directoryData)) {
        if ($$.group.head.allowProjectMute) {
          Button({ type: ButtonType.Normal }) {
            SymbolGlyph($r('sys.symbol.ellipsis_circle')).fontSize(20).fontColor([$r('app.color.muted')])
          }.id('home-project-settings-' + $$.group.key).width(44).height(44).padding(0).backgroundColor(Color.Transparent)
            .accessibilityText($r('app.string.session_project')).bindMenu(this.projectOptions($$.group.head))
        } else {
          IconAction({ icon: $r('sys.symbol.gearshape'), label: $r('app.string.session_project'), controlId: 'home-project-settings-' + $$.group.key,
            onTap: () => this.openProjectSettings($$.group.head) })
        }
      }
      Text($$.group.total.toString()).fontSize(13 * this.uiScale).fontColor($r('app.color.faint')).onClick(() => this.toggleHomeGroup($$.group.key))
      if ($$.attention) { this.statusMark({ status: $$.attention, key: $$.group.key }) }
    }.width('100%').padding(DIRECTORY_ROW_INSETS).border({width:{top:'1px',bottom:'1px'}, color:$r('app.color.line')})
  }

  private toggleHomeGroup(key: string): void {
    this.collapsed = this.collapsed.includes(key) ? this.collapsed.filter((g: string) => g !== key) : this.collapsed.concat(key);
  }

  @Builder
  errorNotice() {
    if (this.notice || (this.panel !== 'settings' && this.view.error)) {
      Text(/no invoke-result|first socket write|timed? ?out|socket.*closed/i.test(this.notice || this.view.error) ? this.homeLabel('network') : this.notice || this.view.error).fontSize(14 * this.uiScale).lineHeight(20 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
        .padding(8).backgroundColor($r('app.color.chip')).borderRadius(8).copyOption(CopyOptions.InApp)
    }
  }

  @Builder
  pageNotices(page: string) {
    if (this.view.shareLabel && (page === 'share' || page === 'task')) {
      Column({ space: 4 }) {
        if (this.view.shareText) { Text(this.view.shareText).maxLines(3).textOverflow({ overflow: TextOverflow.Ellipsis }).fontSize(15 * this.uiScale).fontColor($r('app.color.ink')) }
        if (this.view.shareFiles?.length) {
          Text($r('app.string.file_count', this.view.shareFiles.length)).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
          Scroll() {
            Row({ space: 8 }) {
              ForEach(this.view.shareFiles, (name: string, i: number) => {
                Row({ space: 4 }) {
                  if (this.workspace.shareImage(i)) {
                    Image(this.workspace.shareImage(i)).width(42).height(42).borderRadius(6).objectFit(ImageFit.Cover)
                  } else { SymbolGlyph($r('sys.symbol.doc')).fontSize(20) }
                  Text(name).fontSize(13 * this.uiScale).maxLines(1).constraintSize({ maxWidth: 130 }).textOverflow({ overflow: TextOverflow.Ellipsis })
                }.padding(6).backgroundColor($r('app.color.chip')).borderRadius(8)
              }, (name: string, i: number) => i.toString() + name)
            }
          }.scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off).width('100%')
        }
        Flex({ wrap: FlexWrap.Wrap, alignItems: ItemAlign.Center, space: { main: LengthMetrics.vp(6) } }) {
          if (page === 'task') {
            PillAction({ label: $r('app.string.choose_target'), onTap: () => { this.pickingShareTarget = true; } })
            PillAction({ label: $r('app.string.share_draft'), available: !this.busy && this.view.linked, onTap: () => this.run(() => this.workspace.acceptShare()) })
            PillAction({ label: $r('app.string.share_drop'), onTap: () => this.workspace.dismissShare() })
          }
        }
      }.width('100%').alignItems(HorizontalAlign.Start).padding(8).backgroundColor($r('app.color.panel')).borderRadius(12)
    }
    if (page !== 'home' && page !== 'settings' && this.view.device && !this.view.linked) {
      PillAction({ label: $r('app.string.reconnect'), available: !this.busy && this.view.relay === 'online',
        onTap: () => this.run(() => this.workspace.reconnect()) })
    } else if (page !== 'home' && page !== 'settings' && this.view.relay !== 'online') {
      Text($r('app.string.connecting')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
    }
    this.errorNotice()
  }

  @Builder
  screen(page: string) {
    Stack() {
      AppWallpaper({ moving: page === 'task' ? this.taskMoving : this.homeMoving })
      this.screenContent(page)
    }.width('100%').height('100%')
  }

  @Builder
  screenContent(page: string) {
    Column({ space: 6 }) {
      this.pageNotices(page)
      if (page === 'new') {
        if (this.creating) { this.newForm() }
      } else if (page === 'task') {
        if (this.view.shareLabel) { this.infoRow($r('app.string.choose_target'), this.headerTitle()) }
        else if (this.view.task) {
          if (this.taskSearchOpen) { this.searchToolbar() }
          this.taskContent()
        }
      } else if (page === 'settings') {
        SettingsPage({ settingsService: this.workspace.settings, dictionary: () => this.workspace.voiceDictionary(), prompts: !!this.view.promptEnabled, changePrompts: (v: boolean) => this.workspace.changePrompts(v), scroller: this.settingsScroller, account: this.view.account, email: this.view.accountEmail || '', avatar: this.view.accountAvatar || '',
            relay: this.view.relay, pushEnabled: this.view.pushEnabled, pushStatus: this.view.pushStatus, pushDetail: this.view.pushDetail || '', busy: this.busy,
            selfName: this.view.selfName || 'Cindy HarmonyOS', pushPreview: this.view.pushPreview ?? true,
            editDeviceName: () => { this.panel = 'device-name'; },
            relayInvitation: this.view.relayInvitationRevision || 0,
            changePreview: (enabled: boolean) => this.run(() => this.workspace.changePushPreview(enabled)),
            changePush: (enabled: boolean) => this.run(() => this.workspace.changePush(enabled)),
            openNotifications: () => this.run(() => this.workspace.notificationSettings()),
            openSharedTasks: () => { this.panel = 'shared-guest'; },
            openPrivacy: () => this.run(() => this.openPolicy(PRIVACY_URL)), openTerms: () => this.run(() => this.openPolicy(TERMS_URL)),
            logout: () => this.confirmLogout() }).layoutWeight(1)
      } else {
        this.directory(page)
      }
    }.width('100%').height('100%')
  }

  @Builder
  destination(page: string) {
    if (page === 'task') {
      NavDestination() { this.screen(page) }
        .title(this.taskTitle(), { backgroundColor: $r('app.color.canvas') })
        .menus(this.taskMenu()).onBackPressed(() => this.onBackPress())
    } else if (page === 'cloud') {
      NavDestination() { this.cloudConversation() }
        .title(this.cloudTitle(), { backgroundColor: $r('app.color.canvas') }).menus(this.groupMenu())
        .onBackPressed(() => this.onBackPress())
    } else if (page === 'manage-desktop') {
      TaskDesktopPage({workspace:this.workspace, deviceId:this.managementDesktopId, close:()=>this.closePanel()})
    } else if(page.startsWith('manage-')) {
      HomeManagementPage({workspace:this.workspace,openTask:async(host:string,id:string)=>{this.closePanel();await this.openRow({id,host,title:''});},openUrl:(url:string)=>{this.openPolicy(url);},kind:page.slice(7), initialHost:page==='manage-usage' ? this.drawerUsageHost : '',locale:this.interfaceLocale,devices:this.view.devices,
        openDesktop:(id:string)=>{this.managementDesktopId=id;this.panel='manage-desktop';},
        showDeviceTasks:(id:string)=>this.run(async()=>{const owner=this.view.account;await this.selectHost(id);if(this.view.account===owner && this.view.device===id)this.changeScope(id);}),close:()=>this.closePanel()})
    } else if (page === 'shared-guest') {
      SharedGuestPage({workspace:this.workspace,locale:this.interfaceLocale, revision:this.view.guestRevision || 0, stopping:!!this.view.guestStopping, lost:this.view.guestLost||0, incoming:this.view.invitationRevision||0, close:()=>this.closePanel()})
    } else if (page === 'task-files') {
      TaskFilesPage({ workspace: this.workspace, initial: this.linkedFile, rootTitle: this.view.taskDirectory?.split(/[\\/]/).filter((name: string) => !!name).pop() || '',
        locale: this.interfaceLocale, close: () => this.closePanel(), addToDraft: (path:string) => {
          this.workspace.addFilePathToDraft(path); this.closePanel(); this.inputOpen=true;
        } })
    } else if (page === 'task-desktop') {
      TaskDesktopPage({ workspace: this.workspace, close: () => this.closePanel() })
    } else if (page === 'group-profile' || page.startsWith('group-section-')) {
      NavDestination() {
        if (this.view.cloudCompanion?.group && this.groupProfileKey === this.view.cloudCompanion.key) {
          GroupProfilePage({ workspace: this.workspace, locale: this.interfaceLocale, section: page.slice(14), target: this.groupTarget,
            group: this.titleCompanion(true)!, profile: this.view.cloudProfile, loading: this.busy || !!this.view.cloudLoading,
            older: !!this.view.cloudOlder, thread: !!this.view.cloudThread,
            openSection: (section: string, target: string) => { this.groupTarget = target; this.groupSection = section; },
            saving: (busy: boolean) => { this.groupSaving = busy; },
            openTopic: (id: string) => { this.groupProfileKey = ''; this.run(() => this.workspace.openRoomThread(id)); },
            load: (member: Companion, visible: () => boolean) => this.workspace.companionAvatar(member, visible),
            retry: () => this.run(() => this.workspace.retryGroupProfile()) })
        }
      }.title(page === 'group-section-topics' ? $r('app.string.group_topics') : groupSectionTitle(page.slice(14), this.interfaceLocale, this.view.cloudProfile, this.groupTarget),
        titleTypography(this.uiScale, $r('app.color.canvas'))).onBackPressed(() => this.onBackPress())
    } else if (page === 'preview') {
      NavDestination() {
        if (this.selectedFile) {
          AttachmentPreviewPage({ file: this.selectedFile, source: this.previewSource, thumbnail: this.previewThumbnail,
            generation: this.previewGeneration, loading: this.previewLoading, close: () => this.closePreview(),
            backHandler:this.previewBack, fromDraft:!this.selectedFile.messageId,
            resolveOriginal:async (path:string):Promise<string> => (await this.workspace.previewMedia(path,true)).uri,
            canCompose: !!this.view.task && this.view.linked && !this.view.cloudCompanion &&
              (!!this.selectedFile.messageId || this.view.attachments.some((a:Attachment) => a.id === this.selectedFile?.id)),
            addPicture: async (asset: PreparedAsset): Promise<void> => {
              const selected = this.previewGeneration;
              const replace = this.selectedFile?.messageId ? undefined : this.selectedFile?.id;
              if (await this.workspace.addPicture(asset,replace) && selected === this.previewGeneration) { this.closePreview(); this.inputOpen = true; }
            }, move: (offset: number) => this.moveImage(offset),
            retry: () => { if (this.selectedFile) this.loadPreview(this.selectedFile, '', this.previewThumbnail); } })
        }
      }.hideTitleBar(true).onBackPressed(() => this.onBackPress())
    } else if (page === 'device-name') {
      DeviceNamePage({ currentName: this.view.selfName || 'Cindy HarmonyOS',
        saveName: (value: string | null) => this.workspace.renameSelf(value),
        close: () => { if (this.panel === 'device-name') this.panel = 'settings'; } })
    } else if (page === 'settings' && deviceInfo.sdkApiVersion >= 14) {
      NavDestination() { this.screen(page) }
        .title($r('app.string.settings'), titleTypography(this.uiScale, $r('app.color.canvas')))
        .onBackPressed(() => this.onBackPress())
    } else if (page === 'settings') {
      NavDestination() { this.screen(page) }
        .title(this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.settings').id),
          titleTypography(this.uiScale, $r('app.color.canvas'))).onBackPressed(() => this.onBackPress())
    } else {
      NavDestination() { this.screen(page) }
        .title(page === 'project' ? this.basename(this.projectList?.project || '') :
          page === 'automation' ? (this.automationList?.title || '') :
          page === 'share' ? $r('app.string.choose_target') : $r('app.string.create_new'), titleTypography(this.uiScale))
        .onBackPressed(() => this.onBackPress())
    }
  }

  @Builder
  homeNavigation() {
    Navigation(this.paths) { this.screen('home') }
      .mode(NavigationMode.Stack).titleMode(NavigationTitleMode.Mini).hideBackButton(true)
      .title(this.homeBar()).navDestination(this.destination).width('100%').height('100%')
  }

  @Builder
  workspacePages() {
    HomeDrawerFrame({
      open: $drawerOpen, closed:()=>this.drawerClosed(), pageTop:this.topInset, pageBottom:(this.keyboardShown ? 0 : this.bottomInset) + 8,
      menuInsets:this.drawerInsets, keyboardShown:this.keyboardShown,
      edgeEnabled: !this.view.cloudCompanion && !this.view.task && !this.creating && !this.projectList && !this.automationList &&
        !this.selectedFile && !this.panel && !this.showSearch && !this.view.shareLabel,
      page: () => { this.homeNavigation(); },
      menu: () => { this.drawer(); }
    })
  }

  build() {
    Stack() {
      Column().width('100%').height('100%').backgroundColor(this.view.account ? $r('app.color.canvas') : $r('app.color.login_bg'))
        .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
      Column({ space: 6 }) {
        if (this.initializing) {
          Blank()
          LoginBrand({ stageWidth: this.loginWidth, stageHeight: this.availableHeight })
          LoadingProgress().width(22).height(22).color($r('app.color.muted')).accessibilityText($r('app.string.connecting'))
          Blank()
        } else if (!this.view.account) { this.login() }
        else if (this.view.onboarding) { WelcomePages({ finish: () => this.run(() => this.workspace.dismissWelcome()) }) }
        else { this.workspacePages() }
      }.padding({ top: this.view.account && !this.initializing ? 0 : this.topInset, bottom: this.view.account && !this.initializing || this.keyboardShown ? 0 : this.bottomInset })
        .width('100%').height('100%').onAreaChange((_: Area, area: Area) => {
          this.availableHeight = Number(area.height); this.composerInset = Number(area.width) < 380 ? 12 : 16;
          if (this.initializing) this.loginWidth = Math.min(440, Number(area.width));
        })
    }.bindSheet(this.isSheet(), this.sheetContent(), {
      height: (this.panel === 'model' && (this.modelSearchFocused || !!this.modelQuery.trim())) || ['browse','x-tags','x-collab','x-queue','x-info','x-tree','companion-profile','companion-import','voice-call-settings','buddy-call'].includes(this.panel) ? SheetSize.LARGE : SheetSize.MEDIUM, dragBar: true, showClose: false,
      backgroundColor: $r('app.color.panel'), onWillDismiss: (event: DismissSheetAction) => {
        this.closePanel();
        if (!this.isSheet()) event.dismiss();
      }
    }).width('100%').height('100%').backgroundColor(this.view.account ? $r('app.color.canvas') : $r('app.color.login_bg'))
  }
}

@Extend(Button) function primaryLogin() {
  .width('100%').fontWeight(FontWeight.Medium)
    .fontColor($r('app.color.on_action')).backgroundColor($r('app.color.action'))
}

@Extend(Text) function sectionTitle(scale: number) {
  .fontSize(20 * scale).lineHeight(28 * scale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
}

@Extend(ListItem) function sheetInset() {
  .padding({ left: 16, right: 16 })
}
