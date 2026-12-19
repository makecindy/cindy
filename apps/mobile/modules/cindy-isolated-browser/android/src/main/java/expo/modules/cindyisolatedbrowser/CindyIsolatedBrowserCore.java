package expo.modules.cindyisolatedbrowser;

import android.net.Uri;
import android.os.Looper;
import android.view.ViewGroup;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import java.net.URI;
import java.util.regex.Pattern;

final class CindyIsolatedBrowserCore {
  interface Events {
    void onUnavailable();
    void onNavigation(String address, boolean loading, boolean canGoBack, boolean canGoForward);
    void onLoadFailed();
    void onRendererGone();
  }

  private static final Pattern ACCOUNT_SCOPE = Pattern.compile("[a-f0-9]{64}");
  private static final String PROFILE_PREFIX = "cindy-browser-v1-";
  private final Events events;
  private WebView view;
  private boolean loading;

  CindyIsolatedBrowserCore(Events events) {
    this.events = events;
  }

  boolean mount(ViewGroup parent, String accountScope) {
    requireUiThread();
    if (view != null) throw new IllegalStateException("Browser already mounted");
    String profile = profileName(accountScope);
    if (profile == null || !WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
      events.onUnavailable();
      return false;
    }
    WebView next = null;
    try {
      next = new WebView(parent.getContext());
      WebViewCompat.setProfile(next, profile);
      WebSettings settings = next.getSettings();
      settings.setAllowFileAccess(false);
      settings.setAllowContentAccess(false);
      settings.setJavaScriptEnabled(true);
      settings.setDomStorageEnabled(true);
      settings.setGeolocationEnabled(false);
      settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
      settings.setJavaScriptCanOpenWindowsAutomatically(false);
      settings.setSupportMultipleWindows(false);
      settings.setMediaPlaybackRequiresUserGesture(true);
      next.setWebChromeClient(new WebChromeClient() {
        @Override public void onPermissionRequest(PermissionRequest request) { request.deny(); }
      });
      next.setDownloadListener((address, agent, disposition, type, length) -> {});
      next.setWebViewClient(new WebViewClient() {
        @Override public boolean shouldOverrideUrlLoading(WebView current, WebResourceRequest request) {
          return !validWebAddress(request.getUrl().toString());
        }
        @Override public void onPageStarted(WebView current, String address, android.graphics.Bitmap image) {
          if (current != view) return;
          loading = true;
          publish(current, address);
        }
        @Override public void onPageFinished(WebView current, String address) {
          if (current != view) return;
          loading = false;
          publish(current, address);
        }
        @Override public void doUpdateVisitedHistory(WebView current, String address, boolean reload) {
          if (current == view) publish(current, address);
        }
        @Override public void onReceivedError(WebView current, WebResourceRequest request, WebResourceError error) {
          if (current != view || !request.isForMainFrame()) return;
          loading = false;
          events.onLoadFailed();
        }
        @Override public boolean onRenderProcessGone(WebView current, RenderProcessGoneDetail detail) {
          if (current == view) {
            unmount();
            events.onRendererGone();
          }
          return true;
        }
      });
      parent.addView(next, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
      view = next;
      return true;
    } catch (IllegalArgumentException | IllegalStateException | UnsupportedOperationException error) {
      if (next != null) dispose(next);
      events.onUnavailable();
      return false;
    }
  }

  boolean open(String address) {
    requireUiThread();
    if (view == null || !validWebAddress(address)) return false;
    view.loadUrl(address);
    return true;
  }

  void back() { requireUiThread(); if (view != null && view.canGoBack()) view.goBack(); }
  void forward() { requireUiThread(); if (view != null && view.canGoForward()) view.goForward(); }
  void reload() { requireUiThread(); if (view != null) view.reload(); }

  void unmount() {
    requireUiThread();
    WebView previous = view;
    view = null;
    loading = false;
    if (previous != null) dispose(previous);
  }

  private static void dispose(WebView old) {
    if (old.getParent() instanceof ViewGroup) ((ViewGroup) old.getParent()).removeView(old);
    old.destroy();
  }

  private void publish(WebView current, String address) {
    if (validWebAddress(address)) {
      events.onNavigation(address, loading, current.canGoBack(), current.canGoForward());
    }
  }

  static String profileName(String accountScope) {
    return accountScope != null && ACCOUNT_SCOPE.matcher(accountScope).matches() ? PROFILE_PREFIX + accountScope : null;
  }

  static boolean validWebAddress(String input) {
    if (input == null || input.isEmpty()) return false;
    try {
      URI strict = URI.create(input);
      Uri platform = Uri.parse(input);
      String scheme = strict.getScheme();
      return ("https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme))
        && scheme.equalsIgnoreCase(platform.getScheme()) && strict.getHost() != null
        && strict.getRawUserInfo() == null && platform.getUserInfo() == null;
    } catch (IllegalArgumentException error) {
      return false;
    }
  }

  private static void requireUiThread() {
    if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException("Expected Android UI thread");
  }
}
