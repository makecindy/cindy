import { webview } from '@kit.ArkWeb';
import { HtmlPreview } from '../services/htmlPreview';

@Component
export struct TaskHtmlView {
  preview!: HtmlPreview;
  private web = new webview.WebviewController();

  private response(address:string, method:string):WebResourceResponse {
    const response=new WebResourceResponse();
    response.setResponseIsReady(false);
    const preview=this.preview;
    preview.read(address,method).then(resource=>{
      response.setResponseCode(200);response.setReasonMessage('OK');
      response.setResponseHeader([{headerKey:'Content-Security-Policy',headerValue:preview.policy},
        {headerKey:'Cache-Control',headerValue:'no-store'},{headerKey:'X-Content-Type-Options',headerValue:'nosniff'}]);
      response.setResponseMimeType(resource.mime);response.setResponseEncoding('utf-8');
      response.setResponseData(resource.data);
    }).catch(()=>{
      response.setResponseCode(404);response.setReasonMessage('Not Found');response.setResponseMimeType('text/plain');response.setResponseData('');
    }).finally(()=>response.setResponseIsReady(true));
    return response;
  }

  build() {
    Web({src:this.preview.url,controller:this.web}).id('task-file-html')
      .fileAccess(false).blockNetwork(true).javaScriptAccess(true).domStorageAccess(false).databaseAccess(false)
      .geolocationAccess(false).multiWindowAccess(false).onShowFileSelector(()=>true).onPermissionRequest(e=>e.request.deny())
      .onLoadIntercept(e=>!e || !this.preview.permits(e.data.getRequestUrl(),e.data.isMainFrame()))
      .onInterceptRequest(e=>this.response(e?.request.getRequestUrl() || '',e?.request.getRequestMethod() || ''))
      .width('100%').height('100%')
  }
}
