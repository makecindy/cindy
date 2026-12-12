package expo.modules.cindyhtmlpreview

import android.content.Context
import android.view.View
import android.view.ViewGroup
import android.view.View.MeasureSpec
import android.widget.FrameLayout
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView
import java.lang.ref.WeakReference

internal object HtmlAppSurfaces {
  val hosts = mutableMapOf<String, WeakReference<HtmlAppHost>>()
  private val slots = mutableListOf<WeakReference<HtmlAppSlot>>()
  fun register(slot: HtmlAppSlot) { slots.add(WeakReference(slot)) }
  fun attach(key: String) {
    hosts[key]?.get()?.updateContentParent()
  }
  fun targetFor(host: HtmlAppHost): ViewGroup? {
    if (hosts[host.surfaceId]?.get() !== host) return null
    slots.removeAll { it.get() == null }
    return slots.mapNotNull { it.get() }.lastOrNull { it.surfaceId == host.surfaceId && it.attached } ?: host
  }
  fun layoutContent(content: FrameLayout, width: Int, height: Int) {
    content.measure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY))
    content.layout(0, 0, width, height)
  }
}

class HtmlAppHost(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  val content: FrameLayout = object : FrameLayout(context) {
    override fun onViewRemoved(child: View) {
      super.onViewRemoved(child)
      if (child.parent === this && indexOfChild(child) == -1) endViewTransition(child)
    }
  }
  private var updatingContentParent = false
  private var updateRequested = false
  internal fun updateContentParent() {
    updateRequested = true
    if (updatingContentParent) return
    updatingContentParent = true
    try {
      do {
        updateRequested = false
        val parent = content.parent as? ViewGroup
        var target = HtmlAppSurfaces.targetFor(this)
        if (parent !== target) {
          if (parent != null) {
            parent.removeView(content)
            if (content.parent === parent) parent.endViewTransition(content)
            target = HtmlAppSurfaces.targetFor(this)
          }
          target?.addView(content, ViewGroup.LayoutParams(-1, -1))
        }
        if (target != null && content.parent === target) HtmlAppSurfaces.layoutContent(content, target.width, target.height)
      } while (updateRequested)
    } finally {
      updatingContentParent = false
    }
  }
  var surfaceId: String = ""
    set(value) {
      if (field == value) return
      if (HtmlAppSurfaces.hosts[field]?.get() === this) HtmlAppSurfaces.hosts.remove(field)
      field = value
      HtmlAppSurfaces.hosts[value] = WeakReference(this)
      HtmlAppSurfaces.attach(value)
    }
  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    if (content.parent === this) HtmlAppSurfaces.layoutContent(content, width, height)
  }
  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    HtmlAppSurfaces.hosts[surfaceId] = WeakReference(this)
    HtmlAppSurfaces.attach(surfaceId)
  }
  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    if (HtmlAppSurfaces.hosts[surfaceId]?.get() === this) HtmlAppSurfaces.hosts.remove(surfaceId)
    updateContentParent()
  }
}

class HtmlAppSlot(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  internal var attached = false
  var surfaceId: String = ""
    set(value) { val previous = field; field = value; HtmlAppSurfaces.attach(previous); HtmlAppSurfaces.attach(value) }
  init { clipChildren = true; HtmlAppSurfaces.register(this) }
  override fun onAttachedToWindow() { super.onAttachedToWindow(); attached = true; HtmlAppSurfaces.attach(surfaceId) }
  override fun onDetachedFromWindow() {
    attached = false
    super.onDetachedFromWindow()
    HtmlAppSurfaces.attach(surfaceId)
  }
  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    for (index in 0 until childCount) {
      (getChildAt(index) as? FrameLayout)?.let { HtmlAppSurfaces.layoutContent(it, width, height) }
    }
  }
}
