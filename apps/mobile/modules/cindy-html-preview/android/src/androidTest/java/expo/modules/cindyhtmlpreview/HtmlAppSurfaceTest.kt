package expo.modules.cindyhtmlpreview

import android.app.Activity
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.test.core.app.ActivityScenario
import expo.modules.kotlin.AppContext
import io.mockk.mockk
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class SurfaceTestActivity : Activity()

class HtmlAppSurfaceTest {
  private fun withSurface(action: (FrameLayout, HtmlAppHost, AppContext) -> Unit) {
    ActivityScenario.launch(SurfaceTestActivity::class.java).use { scenario ->
      scenario.onActivity { activity ->
        val root = FrameLayout(activity)
        activity.setContentView(root)
        val appContext = mockk<AppContext>()
        val host = HtmlAppHost(activity, appContext).apply { surfaceId = "page" }
        root.addView(host)
        action(root, host, appContext)
      }
    }
  }

  @Test
  fun exitingSlotsReturnTheSameContentToTheLatestSlotThenTheHost() = withSurface { root, host, appContext ->
    val first = HtmlAppSlot(root.context, appContext).apply { surfaceId = host.surfaceId }
    val second = HtmlAppSlot(root.context, appContext).apply { surfaceId = host.surfaceId }
    val page = WebView(root.context)
    host.content.addView(page)
    val sibling = View(root.context)
    host.content.addView(sibling)
    root.addView(first)
    repeat(2) {
      root.addView(second)
      assertSame(second, host.content.parent)
      root.startViewTransition(second)
      second.startViewTransition(host.content)
      if (it == 0) {
        host.content.startViewTransition(page)
        host.content.startViewTransition(sibling)
      }
      root.removeView(second)
      root.endViewTransition(second)
      assertSame(first, host.content.parent)
      assertEquals(0, second.childCount)
      assertSame(host.content, page.parent)
    }
    first.startViewTransition(host.content)
    root.removeView(first)
    assertSame(host, host.content.parent)
    assertEquals(1, host.childCount)
    host.startViewTransition(host.content)
    root.removeView(host)
    assertNull(host.content.parent)
    assertSame(host.content, page.parent)
    host.content.removeView(page)
    assertNull(page.parent)
    host.content.removeViewAt(0)
    assertNull(sibling.parent)
    page.destroy()
  }

  @Test
  fun changingSurfaceDuringRemovalUsesTheNewDestination() = withSurface { root, host, appContext ->
    val outgoing = HtmlAppSlot(root.context, appContext).apply { surfaceId = host.surfaceId }
    val next = HtmlAppSlot(root.context, appContext).apply { surfaceId = "next" }
    root.addView(outgoing)
    root.addView(next)
    outgoing.setOnHierarchyChangeListener(object : ViewGroup.OnHierarchyChangeListener {
      override fun onChildViewAdded(parent: View, child: View) = Unit
      override fun onChildViewRemoved(parent: View, child: View) {
        host.surfaceId = next.surfaceId
      }
    })
    outgoing.startViewTransition(host.content)
    root.removeView(outgoing)
    assertSame(next, host.content.parent)
    assertEquals(1, next.childCount)
    assertEquals(0, host.childCount)
  }
}
