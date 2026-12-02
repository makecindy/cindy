import { webview } from '@kit.ArkWeb';

@Component
export struct AnswerFormula {
  @Prop @Watch('paint') text: string = '';
  @Prop kind: string = 'math';
  @Prop @Watch('paint') ink: string = '';
  @Prop dark: boolean = false;
  @State private boxHeight: number = 56;
  private controller: webview.WebviewController = new webview.WebviewController();
  private mounted: boolean = false;
  private revision: number = 0;
  private async paint(): Promise<void> {
    if (!this.mounted) return;
    const revision = ++this.revision;
    try {
      const js = 'void window.paint(' + JSON.stringify(this.text) + ',' + JSON.stringify(this.ink) + ',' + this.dark + ')';
      await this.controller.runJavaScript(js);
      for (const delay of [40,160,450,800]) {
        await new Promise<void>((resolve) => { setTimeout(resolve,delay); });
        if (!this.mounted || revision !== this.revision) return;
        const value = Number(await this.controller.runJavaScript('document.getElementById("root").getBoundingClientRect().height'));
        if (value > 0 && Number.isFinite(value)) this.boxHeight = Math.max(32,Math.min(620,value+4));
      }
    } catch { /* The surface may be recycled during paint. */ }
  }
  aboutToDisappear(): void { this.mounted=false; this.revision++; }
  build() {
    Web({src:this.kind==='math' ? $rawfile('answer-math.generated.html') : this.kind==='drawio' ? $rawfile('answer-drawio.generated.html') : $rawfile('answer-diagram.generated.html'),controller:this.controller})
      .id('answer-'+this.kind).width('100%').height(this.boxHeight).backgroundColor(Color.Transparent)
      .darkMode(WebDarkMode.Off).javaScriptAccess(true).domStorageAccess(false).blockNetwork(true).fileAccess(false)
      .onLoadIntercept(event => {
        const url=event?.data.getRequestUrl().toLowerCase() || '';
        return !(url.startsWith('resource:') && url.endsWith('/answer-'+this.kind+'.generated.html'));
      })
      .onPageEnd(() => { this.mounted=true; this.paint(); })
  }
}
