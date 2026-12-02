import { TaskHtmlView } from './TaskHtmlView';
import { HtmlPreview } from '../services/htmlPreview';
import { pasteboard } from '@kit.BasicServicesKit';
import { MessageBody } from './TaskContent';
import { AnswerFormula } from './AnswerFormula';
import { common } from '@kit.AbilityKit';
import { pdfService, pdfViewManager, PdfView } from '@kit.PDFKit';
import { filePreview } from '@kit.PreviewKit';
import utd from '@ohos.data.uniformTypeDescriptor';
import { Workspace, TaskFileEntry, TaskSearch, PreviewAsset } from '../services/workspace';
import { IconAction, PillAction } from './Controls';
import { directoryRows } from '../services/taskTools';
import { titleTypography } from './titleTypography';

function previewKind(path: string): string {
  const ext = path.match(/\.[a-z0-9]+$/i)?.[0];
  if (!ext) return 'text';
  if (/\.(md|markdown)$/i.test(path)) return 'markdown';
  if (/\.html?$/i.test(path)) return 'html';
  if (/\.(mmd|mermaid)$/i.test(path)) return 'diagram';
  if (/\.(drawio(?:\.svg)?|dio)$/i.test(path)) return 'drawio';
  if (ext.toLowerCase() === '.pdf') return 'pdf';
  try {
    const mime = utd.getTypeDescriptor(utd.getUniformDataTypeByFilenameExtension(ext))?.mimeTypes?.[0] || '';
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('audio/')) return 'audio';
    if (mime.startsWith('video/')) return 'video';
  } catch { /* Other extensions use the text/binary reader. */ }
  return /\.(docx?|xlsx?|pptx?)$/i.test(path) ? 'document' : 'text';
}

@Component
export struct TaskFilesPage {
  workspace?: Workspace;
  close: () => void = () => {};
  addToDraft: (path:string)=>void=()=>{};
  @State private rendered:boolean=true;
  @State private html?:HtmlPreview=undefined;
  private richFile():boolean {return ['markdown','html','diagram','drawio'].includes(this.kind);}
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @State path: string = '';
  initial?: TaskFileEntry;
  @Prop rootTitle: string = '';
  @Prop locale: string = 'zh-CN';
  @State layout: string = 'grid';
  @State sort: string = 'name';
  private directoryEntries: TaskFileEntry[] = [];
  @State file: boolean = false;
  @State rows: TaskFileEntry[] = [];
  @State content: string = '';
  @State matchBlocks: string[] = [];
  @State partial: boolean = false;
  @State loading: boolean = true;
  @State failure: Resource | undefined = undefined;
  @State searching: boolean = false;
  @State contentSearch: boolean = false;
  @State query: string = '';
  @State kind: string = '';
  @State source: string = '';
  private origin: string = '';
  private fromSearch: boolean = false;
  private generation: number = 0;
  private timer: number = -1;
  private asset?: PreviewAsset;
  private cancelDownload?: () => void;
  private pdf?: pdfViewManager.PdfController;
  private finder?: TaskSearch;

  aboutToAppear(): void {
    const first = this.generation;
    this.workspace?.taskFileDisplay().then(prefs => {
      if (this.generation !== first) return;
      this.layout = prefs.view; this.sort = prefs.sort;
    }).catch(() => {}).finally(() => { if (this.generation === first) this.load(this.initial?.relPath || '', !!this.initial && this.initial.type !== 'dir', this.initial); });
  }
  private display(layout: string, sort: string): void {
    this.layout = layout; this.sort = sort;
    this.rows = directoryRows(this.directoryEntries, sort, this.locale);
    this.workspace?.taskFileDisplay({ view: layout, sort }).catch(() => {});
  }
  aboutToDisappear(): void { this.invalidate(); }

  private invalidate(): number {
    clearTimeout(this.timer);
    this.finder?.supersede();
    this.source = '';
    this.cancelDownload?.();
    this.cancelDownload = undefined;
    this.pdf?.releaseDocument();
    this.pdf = undefined;
    this.asset?.dispose?.();
    this.html?.close(); this.html=undefined;
    this.asset = undefined;
    return ++this.generation;
  }

  private async load(path: string, file: boolean, match?: TaskFileEntry): Promise<void> {
    const version = this.invalidate();
    this.path = path; this.file = file; this.rows = []; this.content = ''; this.partial = false;
    this.failure = undefined; this.loading = true; this.matchBlocks = [];
    this.kind = file ? previewKind(path) : '';
    this.rendered=!match?.line;
    try {
      if (file && this.kind !== 'text' && !this.richFile()) {
        const asset = await this.workspace!.taskMedia(path, this.kind, () => version === this.generation, (abort: () => void) => {
          if (version === this.generation) this.cancelDownload = abort; else abort();
        });
        if (version !== this.generation) { asset.dispose?.(); return; }
        this.asset = asset;
        if (this.kind === 'pdf') {
          const pdf = new pdfViewManager.PdfController();
          const result = await pdf.loadDocument(asset.path!);
          if (version !== this.generation || result !== pdfService.ParseResult.PARSE_SUCCESS) {
            pdf.releaseDocument();
            if (version !== this.generation) return;
            throw new Error('INVALID_PDF');
          }
          this.pdf = pdf;
        }
        this.source = asset.url;
      } else {
        const result = await this.workspace!.taskFiles(path, !file);
        if (version !== this.generation) return;
        if (!file) {
          this.directoryEntries = result.entries || [];
          this.rows = directoryRows(this.directoryEntries, this.sort, this.locale);
        }
        this.content = result.text || ''; this.partial = !!result.truncated;
        if (this.kind==='html' && !this.partial)
          this.html = new HtmlPreview(this.workspace!,path,this.content,()=>version===this.generation);
        if (match?.line) {
          const lines = this.content.split('\n');
          const at = match.line - 1;
          if (at >= 0 && at < lines.length) {
            this.matchBlocks = [lines.slice(0, at).join('\n'), lines[at], lines.slice(at + 1).join('\n')];
          } else if (match.excerpt) { this.matchBlocks = [this.content, match.excerpt, '']; }
        }
      }
    } catch (error) {
      if (version === this.generation) this.failure = (error as Error).message === 'BINARY_FILE' ? $r('app.string.task_file_binary') : $r('app.string.operation_failed');
    } finally { if (version === this.generation) this.loading = false; }
  }

  private search(): void {
    const version = this.invalidate();
    this.failure = undefined; this.rows = []; this.loading = false;
    if (!this.query.trim() || (this.contentSearch && this.query.trim().length < 2)) return;
    this.loading = true;
    this.timer = setTimeout(async () => {
      try {
        this.finder ??= this.workspace!.taskFileSearch();
        const matches = await this.finder.search(this.query, this.contentSearch);
        if (version === this.generation) this.rows = matches;
      } catch { if (version === this.generation) this.failure = $r('app.string.operation_failed'); }
      finally { if (version === this.generation) this.loading = false; }
    }, this.contentSearch ? 450 : 60);
  }

  private openEntry(entry: TaskFileEntry): void {
    if (this.searching) { this.searching = false; this.fromSearch = true; }
    this.load(entry.relPath, entry.type !== 'directory', entry);
  }

  private back(): boolean {
    if (this.searching) { this.searching = false; this.finder?.supersede(); this.finder = undefined; this.query = ''; this.load(this.origin, false); }
    else if (this.fromSearch) {
      this.fromSearch = false; this.file = false; this.path = this.origin; this.searching = true; this.search();
    } else if (!this.path) this.close();
    else this.load(this.path.split('/').slice(0, -1).join('/'), false);
    return true;
  }

  private themeInk():string {
    return '#'+(this.getUIContext().getHostContext()!.resourceManager.getColorSync($r('app.color.ink').id)&0xffffff).toString(16).padStart(6,'0');
  }
  private async systemPreview(): Promise<void> {
    const source = this.source;
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    try {
      if (!await filePreview.canPreview(context, source)) throw new Error('NO_PREVIEW');
      if (source === this.source) await filePreview.openPreview(context, { uri: source, mimeType: utd.getTypeDescriptor(utd.getUniformDataTypeByFilenameExtension('.' + this.path.split('.').pop()))?.mimeTypes?.[0] || '', title: this.path.split('/').pop() || '' });
    } catch { if (source === this.source) this.failure = $r('app.string.task_file_binary'); }
  }

  @Builder
  displayMenu() {
    Menu() {
      MenuItemGroup() {
        this.option('grid', $r('app.string.task_files_grid'), true)
        this.option('list', $r('app.string.task_files_list'), true)
      }
      MenuItemGroup() {
        this.option('name', $r('app.string.task_file_name'), false)
        this.option('mtime', $r('app.string.task_files_modified'), false)
        this.option('size', $r('app.string.task_files_size'), false)
      }
    }
  }

  @Builder
  option(value: string, label: Resource, layout: boolean) {
    MenuItem({ content: label }).selected(value === (layout ? this.layout : this.sort)).selectIcon(true).id('task-files-' + value)
      .onClick(() => this.display(layout ? value : this.layout, layout ? this.sort : value))
  }

  @Builder fileMenu() {
    Menu() {
      if (this.richFile()) {
        MenuItem({content:this.rendered?$r('app.string.file_source'):$r('app.string.preview')}).id('task-file-toggle-source').onClick(()=>{this.rendered=!this.rendered;})
      }
      MenuItem({content:$r('app.string.file_to_task')}).id('task-file-add-to-task').onClick(()=>this.addToDraft(this.path))
      MenuItem({content:$r('app.string.file_copy_path')}).onClick(()=>{pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN,this.path));})
    }
  }
  @Builder
  menu() {
    if (this.file) {
      Button({type:ButtonType.Circle}){ SymbolGlyph($r('sys.symbol.ellipsis_circle')).fontSize(20).fontColor([$r('app.color.ink')]) }
        .width(44).height(44).backgroundColor(Color.Transparent).id('task-file-actions').accessibilityText($r('app.string.more_actions')).bindMenu(this.fileMenu)
    } else if (!this.searching) {
      Row() {
        IconAction({ icon: $r('sys.symbol.magnifyingglass'), label: $r('app.string.task_file_search'), controlId: 'task-file-search',
          onTap: () => { this.origin = this.path; this.searching = true; this.search(); } })
        Button({ type: ButtonType.Circle }) {
          SymbolGlyph($r('sys.symbol.ellipsis_circle')).fontSize(20).fontColor([$r('app.color.ink')])
        }.id('task-files-display').width(44).height(44).backgroundColor(Color.Transparent).accessibilityText($r('app.string.more_actions')).bindMenu(this.displayMenu)
      }
    }
  }

  @Builder
  mode(content: boolean, label: Resource) {
    Button(label).height(36).fontSize(14 * this.uiScale).fontColor($r('app.color.ink'))
      .backgroundColor(this.contentSearch === content ? $r('app.color.chip') : Color.Transparent)
      .id(content ? 'file-search-content' : 'file-search-name').onClick(() => { this.contentSearch = content; this.search(); })
  }

  @Builder
  textBlock(value: string) {
    Text(value).fontSize(14 * this.uiScale).fontFamily('monospace').fontColor($r('app.color.ink')).width('100%').padding(12).copyOption(CopyOptions.InApp)
  }

  @Builder
  preview() {
    if (this.kind === 'pdf' && this.pdf) {
      PdfView({ controller: this.pdf, pageLayout: pdfService.PageLayout.LAYOUT_SINGLE, isContinuous: true,
        showScroll: true, pageFit: pdfService.PageFit.FIT_WIDTH }).id('task-file-pdf').width('100%').layoutWeight(1)
    } else if (this.kind === 'image') {
      Image(this.source).id('task-file-image').width('100%').layoutWeight(1).objectFit(ImageFit.Contain).accessibilityText(this.path)
        .onError(() => { this.failure = $r('app.string.operation_failed'); })
    } else if (this.kind === 'audio' || this.kind === 'video') {
      Video({ src: this.source }).id('task-file-player').width('100%').layoutWeight(1).controls(true).autoPlay(false).objectFit(ImageFit.Contain)
        .onError(() => { this.failure = $r('app.string.task_file_binary'); })
    } else if (this.rendered && this.kind==='markdown') {
      Scroll(){MessageBody({value:this.content})}.width('100%').layoutWeight(1).align(Alignment.TopStart).padding(12)
    } else if (this.rendered && ['diagram','drawio'].includes(this.kind)) {
      Scroll(){AnswerFormula({text:this.content,kind:this.kind,ink:this.themeInk(),dark:this.themeInk().toLowerCase()>'#888888'})}.width('100%').layoutWeight(1)
    } else if (this.rendered && this.kind==='html' && this.html) {
      Column(){ TaskHtmlView({preview:this.html}) }.width('100%').layoutWeight(1)
    } else if (this.kind === 'document') {
      PillAction({ label: $r('app.string.open_file'), onTap: () => this.systemPreview() })
    } else {
      if (this.partial) { Text($r('app.string.task_file_partial')).fontColor($r('app.color.muted')) }
      if (this.matchBlocks.length === 3) {
        List({ initialIndex: 1 }) {
          ListItem() { this.textBlock(this.matchBlocks[0]) }
          ListItem() { this.textBlock(this.matchBlocks[1]) }.backgroundColor($r('app.color.chip')).id('task-file-match')
          ListItem() { this.textBlock(this.matchBlocks[2]) }
        }.width('100%').layoutWeight(1)
      } else {
        Scroll() { Column() { this.textBlock(this.content) }.id('task-file-text') }.width('100%').layoutWeight(1).align(Alignment.TopStart)
      }
    }
  }

  build() {
    NavDestination() {
      Column() {
        if (this.searching) {
          TextInput({ text: this.query, placeholder: $r('app.string.task_file_search') }).id('task-file-query')
            .margin({ left: 12, right: 12 }).onChange((v: string) => { this.query = v; this.search(); })
          Row({ space: 4 }) { this.mode(false, $r('app.string.task_file_name')); this.mode(true, $r('app.string.task_file_content')) }
            .alignSelf(ItemAlign.Start).padding(8)
        }
        if (this.loading) { LoadingProgress().width(28).height(28).margin(16) }
        else if (this.failure) {
          Text(this.failure).fontColor($r('app.color.muted')).padding(12)
          PillAction({ label: $r('app.string.task_try_again'), onTap: () => { if (this.searching) this.search(); else this.load(this.path, this.file); } })
        } else if (this.file) { this.preview() }
        else if (!this.rows.length) {
          if (!this.searching || !!this.query.trim()) {
            Text(!this.searching ? $r('app.string.task_folder_empty') : this.contentSearch && this.query.trim().length < 2 ? $r('app.string.task_search_minimum') : $r('app.string.task_no_matches')).padding(20).fontColor($r('app.color.muted'))
          }
        } else if (!this.searching && this.layout === 'grid') {
          Grid() {
            ForEach(this.rows, (entry: TaskFileEntry) => {
              GridItem() {
                Button({ type: ButtonType.Normal }) {
                  Column({ space: 3 }) {
                    SymbolGlyph(entry.type === 'directory' ? $r('sys.symbol.folder') : $r('sys.symbol.doc'))
                      .fontSize(40).fontColor([$r('app.color.muted')]).margin({ bottom: 4 })
                    Text(entry.name).fontSize(14 * this.uiScale).fontColor($r('app.color.ink'))
                      .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
                    Text(entry.meta || '').fontSize(11 * this.uiScale).fontColor($r('app.color.muted')).maxLines(1)
                  }.width('100%')
                }.width('100%').height(100 * this.uiScale).padding(2).backgroundColor(Color.Transparent).onClick(() => this.openEntry(entry))
              }
            }, (entry: TaskFileEntry) => entry.relPath)
          }.id('task-file-list').columnsTemplate('1fr 1fr 1fr').columnsGap(6).rowsGap(8)
            .padding({ top: 8, left: 8, right: 8 }).width('100%').layoutWeight(1)
        } else {
          List() {
            ForEach(this.rows, (entry: TaskFileEntry) => {
              ListItem() {
                Button({ type: ButtonType.Normal }) {
                  Row({ space: 12 }) {
                    SymbolGlyph(entry.type === 'directory' ? $r('sys.symbol.folder') : $r('sys.symbol.doc')).fontSize(20).fontColor([$r('app.color.muted')])
                    Column({ space: 2 }) {
                      Text(entry.name + (entry.line ? ' · ' + entry.line : '')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
                      if (this.searching || entry.meta) { Text(this.searching ? entry.excerpt || entry.relPath : entry.meta).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }) }
                    }.layoutWeight(1).alignItems(HorizontalAlign.Start)
                    SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(12).fontColor([$r('app.color.muted')])
                  }.width('100%').padding({ left: 16, right: 16 })
                }.width('100%').height(this.searching ? 60 : 48).backgroundColor(Color.Transparent).onClick(() => this.openEntry(entry))
              }
            }, (entry: TaskFileEntry) => entry.relPath + ':' + (entry.line || 0))
          }.id('task-file-list').width('100%').layoutWeight(1)
        }
      }.width('100%').height('100%').backgroundColor($r('app.color.canvas'))
    }.title(this.path ? this.path.split('/').pop()! : this.rootTitle || $r('app.string.task_files'), titleTypography(this.uiScale, $r('app.color.canvas')))
      .menus(this.menu()).onBackPressed(() => this.back())
  }
}
