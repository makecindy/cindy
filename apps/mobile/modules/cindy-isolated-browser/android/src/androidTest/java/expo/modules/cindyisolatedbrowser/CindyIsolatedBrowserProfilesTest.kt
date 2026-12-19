package expo.modules.cindyisolatedbrowser

import android.webkit.CookieManager
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

class CindyIsolatedBrowserProfilesTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()

  private fun featureAvailable(): Boolean {
    val result = AtomicBoolean()
    instrumentation.runOnMainSync { result.set(WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) }
    return result.get()
  }

  private fun createCore(unavailable: () -> Unit = {}) = CindyIsolatedBrowserCore(object : CindyIsolatedBrowserCore.Events {
    override fun onUnavailable() = unavailable.invoke()
    override fun onNavigation(address: String, loading: Boolean, canGoBack: Boolean, canGoForward: Boolean) = Unit
    override fun onLoadFailed() = Unit
    override fun onRendererGone() = Unit
  })

  private fun seed(manager: CookieManager, url: String, cookie: String) {
    val complete = CountDownLatch(1)
    val ok = AtomicBoolean()
    instrumentation.runOnMainSync {
      manager.setCookie(url, cookie) { accepted -> ok.set(accepted); complete.countDown() }
    }
    assertTrue(complete.await(8, TimeUnit.SECONDS))
    assertTrue(ok.get())
  }

  @Test
  fun standaloneProfilesDoNotReadOrClearEachOtherOrDefaultStore() {
    assumeTrue("Installed System WebView lacks multi-profile support", featureAvailable())
    val url = "https://cindy-probe-" + UUID.randomUUID().toString().take(8) + ".invalid"
    val scopeA = UUID.randomUUID().toString().replace("-", "").repeat(2)
    val scopeB = UUID.randomUUID().toString().replace("-", "").repeat(2)
    val default = CookieManager.getInstance()
    val cookiesA = AtomicReference<CookieManager>()
    val cookiesB = AtomicReference<CookieManager>()
    val coreA = createCore()
    val coreB = createCore()
    seed(default, url, "proof_default=retained; Path=/; Secure")
    try {
      instrumentation.runOnMainSync {
        val parentA = FrameLayout(instrumentation.targetContext)
        val parentB = FrameLayout(instrumentation.targetContext)
        assertTrue(coreA.mount(parentA, scopeA))
        assertTrue(coreB.mount(parentB, scopeB))
        cookiesA.set(WebViewCompat.getProfile(parentA.getChildAt(0) as WebView).cookieManager)
        cookiesB.set(WebViewCompat.getProfile(parentB.getChildAt(0) as WebView).cookieManager)
        assertNull(cookiesA.get().getCookie(url))
        assertNull(cookiesB.get().getCookie(url))
      }
      seed(cookiesA.get(), url, "proof_private=one; Path=/; Secure")
      instrumentation.runOnMainSync {
        assertFalse(cookiesB.get().getCookie(url)?.contains("proof_private=one") ?: false)
        assertEquals("proof_default=retained", default.getCookie(url))
        coreA.unmount()
        val rebuilt = FrameLayout(instrumentation.targetContext)
        assertTrue(coreA.mount(rebuilt, scopeA))
        assertEquals("proof_private=one", WebViewCompat.getProfile(rebuilt.getChildAt(0) as WebView).cookieManager.getCookie(url))
        assertEquals("proof_default=retained", default.getCookie(url))
      }
    } finally {
      instrumentation.runOnMainSync { coreA.unmount(); coreB.unmount() }
    }
  }

  @Test
  fun unsupportedProviderCreatesNoWebView() {
    assumeTrue("This test requires a provider without multi-profile support", !featureAvailable())
    instrumentation.runOnMainSync {
      val rejected = AtomicBoolean()
      val core = createCore { rejected.set(true) }
      val parent = FrameLayout(instrumentation.targetContext)
      assertFalse(core.mount(parent, "a".repeat(64)))
      assertEquals(0, parent.childCount)
      assertTrue(rejected.get())
    }
  }
}
