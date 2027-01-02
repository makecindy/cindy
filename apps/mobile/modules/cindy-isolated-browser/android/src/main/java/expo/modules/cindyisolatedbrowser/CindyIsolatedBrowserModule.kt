package expo.modules.cindyisolatedbrowser

import android.content.Context
import android.view.View.MeasureSpec
import android.view.ViewGroup
import android.widget.FrameLayout
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class CindyIsolatedBrowserModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyIsolatedBrowser")
    View(CindyIsolatedBrowserView::class) {
      Events("onNavigation", "onLoadFailed", "onRendererGone", "onUnavailable")
      Prop("accountScope") { view: CindyIsolatedBrowserView, value: String? -> view.accountScope = value }
      Prop("startAddress") { view: CindyIsolatedBrowserView, value: String? -> view.startAddress = value }
      OnViewDidUpdateProps { view: CindyIsolatedBrowserView -> view.reconcileStart() }
      OnViewDestroys { view: CindyIsolatedBrowserView -> view.release() }
      AsyncFunction("open") { view: CindyIsolatedBrowserView, url: String -> view.open(url) }
      AsyncFunction("back") { view: CindyIsolatedBrowserView -> view.back() }
      AsyncFunction("forward") { view: CindyIsolatedBrowserView -> view.forward() }
      AsyncFunction("reload") { view: CindyIsolatedBrowserView -> view.reload() }
    }
  }
}

class CindyIsolatedBrowserView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  var accountScope: String? = null
  var startAddress: String? = null
  private var mountedScope: String? = null
  private var boundScope: String? = null
  private var retired = false
  private var initialAttempt: Pair<String?, String?>? = null
  private val onNavigation by EventDispatcher<Map<String, Any>>()
  private val onLoadFailed by EventDispatcher<Map<String, Any>>()
  private val onRendererGone by EventDispatcher<Map<String, Any>>()
  private val onUnavailable by EventDispatcher<Map<String, Any>>()
  private val content = FrameLayout(context)
  private val controller = CindyIsolatedBrowserCore(object : CindyIsolatedBrowserCore.Events {
    override fun onUnavailable() { this@CindyIsolatedBrowserView.onUnavailable(emptyMap()) }
    override fun onNavigation(address: String, loading: Boolean, canGoBack: Boolean, canGoForward: Boolean) {
      this@CindyIsolatedBrowserView.onNavigation(mapOf("url" to address, "loading" to loading, "canGoBack" to canGoBack, "canGoForward" to canGoForward))
    }
    override fun onLoadFailed() { this@CindyIsolatedBrowserView.onLoadFailed(emptyMap()) }
    override fun onRendererGone() {
      mountedScope = null
      this@CindyIsolatedBrowserView.onRendererGone(emptyMap())
    }
  })

  init {
    clipChildren = true
    addView(content, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
  }

  fun reconcileStart() {
    if (retired) return
    val scope = accountScope
    val address = startAddress
    if (boundScope != null && boundScope != scope) {
      retired = true
      release()
      onUnavailable(emptyMap())
      return
    }
    val attempt = Pair(scope, address)
    if (initialAttempt == attempt) return
    initialAttempt = attempt
    if (mountedScope != scope) release()
    if (scope == null || address == null || !CindyIsolatedBrowserCore.validWebAddress(address)) return
    if (mountedScope == null) {
      if (!controller.mount(content, scope)) return
      boundScope = scope
      mountedScope = scope
    }
    controller.open(address)
  }

  fun open(url: String): Boolean = mountedScope != null && mountedScope == accountScope && controller.open(url)
  fun back() { if (mountedScope != null && mountedScope == accountScope) controller.back() }
  fun forward() { if (mountedScope != null && mountedScope == accountScope) controller.forward() }
  fun reload() { if (mountedScope != null && mountedScope == accountScope) controller.reload() }
  fun release() { mountedScope = null; controller.unmount() }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    val w = right - left
    val h = bottom - top
    content.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
    content.layout(0, 0, w, h)
  }
}
