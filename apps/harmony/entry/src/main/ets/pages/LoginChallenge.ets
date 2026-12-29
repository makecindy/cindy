import { webview } from '@kit.ArkWeb';
import { PillAction } from './Controls';

@Component
export struct LoginChallenge {
  @Prop address: string = '';
  @Prop failed: boolean = false;
  fail: (address: string) => void = () => {};
  retry: (address: string) => void = () => {};
  private controller: webview.WebviewController = new webview.WebviewController();
  private active: boolean = true;
  result: (address: string, message: string) => void = () => {};

  private origin(): string { return this.address.split('/captcha/')[0]; }

  private permitted(uri: string, top: boolean): boolean {
    if (top) return uri === this.address && this.address.startsWith('https://');
    return uri === 'about:blank' || uri === 'about:srcdoc' || uri.startsWith('https://challenges.cloudflare.com/');
  }

  private receive(): void {
    const address = this.address;
    if (!this.active || !this.permitted(this.controller.getUrl(), true)) return;
    this.controller.runJavaScript('window.__cindyResult || ""').then((message: string) => {
      if (!this.active || this.address !== address || !message || this.controller.getUrl() !== address) return;
      if (message.length > 4096) { this.fail(address); return; }
      this.result(address, message);
    }).catch(() => { if (this.active) this.fail(address); });
  }

  aboutToDisappear(): void { this.active = false; }

  build() {
    Column({ space: 12 }) {
      Text($r('app.string.auth_captcha_title')).fontSize(18).fontColor($r('app.color.ink'))
      if (this.failed) {
        Text($r('app.string.auth_captcha_failed')).fontSize(14).fontColor($r('app.color.muted'))
        PillAction({ label: $r('app.string.retry'), onTap: () => this.retry(this.address) })
      } else {
        Web({ src: this.address, controller: this.controller })
          .height(240).width('100%').javaScriptAccess(true).fileAccess(false).domStorageAccess(false)
          .databaseAccess(false).multiWindowAccess(false).geolocationAccess(false)
          .onShowFileSelector(() => true).onPermissionRequest(e => e.request.deny())
          .onLoadIntercept(e => !e || !this.permitted(e.data.getRequestUrl(), e.data.isMainFrame()))
          .javaScriptOnDocumentStart([{
            script: 'if (self === top) window.ReactNativeWebView = {postMessage(v) {window.__cindyResult = String(v); document.title = "cindy-login-result"}}',
            scriptRules: [this.origin()]
          }])
          .onTitleReceive(e => { if (e?.title === 'cindy-login-result') this.receive(); })
          .onErrorReceive(e => { if (this.active && e?.request.isMainFrame()) this.fail(e.request.getRequestUrl()); })
          .onHttpErrorReceive(e => { if (this.active && e?.request.isMainFrame()) this.fail(e.request.getRequestUrl()); })
      }
    }.width('100%')
  }
}
