package app.cindy.usagewidgets

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UsageWidgetFallbackTest {
  private class FakeBitmap(val label: String) {
    var recycled = false
  }

  @Test
  fun computesDensityWithinRoundedPixelBudgetsIncludingOversizedWidgets() {
    val normalSmall = computeWidgetDrawDensity(158f, 158f, 3f, 2_000_000L)
    assertEquals(3f, normalSmall, 0.001f)
    assertTrue(widgetBitmapByteSize(158f, 158f, normalSmall) <= 2_000_000L)

    val fallbackMaxDensity = minOf(3f * WIDGET_FALLBACK_DENSITY_SCALE, WIDGET_FALLBACK_MAX_DENSITY)
    for ((widthDp, heightDp) in listOf(
      338f to 354f,
      1000f to 800f,
      4000f to 4000f,
      10000f to 1f,
      257f to 255f,
    )) {
      val density = computeWidgetDrawDensity(
        widthDp,
        heightDp,
        3f,
        WIDGET_FALLBACK_BITMAP_BUDGET_BYTES,
        maxDensity = fallbackMaxDensity,
      )
      assertTrue(density > 0f)
      assertTrue(density <= fallbackMaxDensity)
      val actualBytes = widgetBitmapByteSize(widthDp, heightDp, density)
      assertTrue(
        "expected rounded bitmap bytes ($actualBytes) <= ${WIDGET_FALLBACK_BITMAP_BUDGET_BYTES} for ${widthDp}x${heightDp}",
        actualBytes <= WIDGET_FALLBACK_BITMAP_BUDGET_BYTES,
      )
    }

    val oversized1000x800 = computeWidgetDrawDensity(
      1000f,
      800f,
      3f,
      WIDGET_FALLBACK_BITMAP_BUDGET_BYTES,
      maxDensity = fallbackMaxDensity,
    )
    assertTrue(oversized1000x800 < 0.3f)
    assertTrue(widgetBitmapByteSize(1000f, 800f, oversized1000x800) <= WIDGET_FALLBACK_BITMAP_BUDGET_BYTES)

    val tinyBudgetDensity = computeWidgetDrawDensity(5000f, 5000f, 3f, 100L)
    assertTrue(widgetBitmapByteSize(5000f, 5000f, tinyBudgetDensity) <= 100L)
  }

  @Test
  fun recyclesPrimaryBitmapsAndSkipsFallbackOnSuccess() {
    val allocated = mutableListOf<FakeBitmap>()
    var fallbackCalled = false
    var applied: String? = null

    val updated = runWidgetUpdateWithFallback(
      renderPrimary = { track ->
        FakeBitmap("light").also { allocated.add(it); track(it) }
        FakeBitmap("dark").also { allocated.add(it); track(it) }
        "primary-views"
      },
      renderFallback = {
        fallbackCalled = true
        "fallback-views"
      },
      applyUpdate = { applied = it },
      recycle = { it.recycled = true },
    )

    assertTrue(updated)
    assertFalse(fallbackCalled)
    assertEquals("primary-views", applied)
    assertEquals(2, allocated.size)
    assertTrue(allocated.all { it.recycled })
  }

  @Test
  fun recoversFromOutOfMemoryErrorDuringPrimaryRenderAfterRecyclingPartialBitmaps() {
    val primaryBitmaps = mutableListOf<FakeBitmap>()
    val fallbackBitmaps = mutableListOf<FakeBitmap>()
    val failures = mutableListOf<Pair<String, Throwable>>()
    var primaryRecycledBeforeFallback = false
    var applied: String? = null

    val updated = runWidgetUpdateWithFallback(
      renderPrimary = { track ->
        FakeBitmap("size1-light").also { primaryBitmaps.add(it); track(it) }
        FakeBitmap("size1-dark").also { primaryBitmaps.add(it); track(it) }
        throw OutOfMemoryError("simulated bitmap allocation failure")
      },
      renderFallback = { track ->
        primaryRecycledBeforeFallback = primaryBitmaps.isNotEmpty() && primaryBitmaps.all { it.recycled }
        FakeBitmap("fallback-light").also { fallbackBitmaps.add(it); track(it) }
        FakeBitmap("fallback-dark").also { fallbackBitmaps.add(it); track(it) }
        "fallback-views"
      },
      applyUpdate = { applied = it },
      recycle = { it.recycled = true },
      onFailure = { phase, error -> failures.add(phase to error) },
    )

    assertTrue(updated)
    assertTrue(primaryRecycledBeforeFallback)
    assertEquals("fallback-views", applied)
    assertTrue(fallbackBitmaps.all { it.recycled })
    assertEquals(1, failures.size)
    assertEquals("primary", failures.single().first)
    assertTrue(failures.single().second is OutOfMemoryError)
  }

  @Test
  fun recoversFromWrappedBinderFailureDuringUpdateAppWidget() {
    val primaryBitmaps = mutableListOf<FakeBitmap>()
    val fallbackBitmaps = mutableListOf<FakeBitmap>()
    val applied = mutableListOf<String>()

    val updated = runWidgetUpdateWithFallback(
      renderPrimary = { track ->
        FakeBitmap("p1").also { primaryBitmaps.add(it); track(it) }
        "primary-views"
      },
      renderFallback = { track ->
        FakeBitmap("f1").also { fallbackBitmaps.add(it); track(it) }
        "fallback-views"
      },
      applyUpdate = { views ->
        applied.add(views)
        if (views == "primary-views") {
          throw RuntimeException("binder limit", IllegalStateException("TransactionTooLargeException"))
        }
      },
      recycle = { it.recycled = true },
    )

    assertTrue(updated)
    assertEquals(listOf("primary-views", "fallback-views"), applied)
    assertTrue(primaryBitmaps.all { it.recycled })
    assertTrue(fallbackBitmaps.all { it.recycled })
  }

  @Test
  fun abandonsQuietlyAndRecyclesAllBitmapsWhenFallbackAlsoThrowsError() {
    val allBitmaps = mutableListOf<FakeBitmap>()
    val failures = mutableListOf<String>()

    val updated = runWidgetUpdateWithFallback(
      renderPrimary = { track ->
        FakeBitmap("p1").also { allBitmaps.add(it); track(it) }
        throw OutOfMemoryError("primary oom")
      },
      renderFallback = { track ->
        FakeBitmap("f1").also { allBitmaps.add(it); track(it) }
        throw OutOfMemoryError("fallback oom")
      },
      applyUpdate = {},
      recycle = { it.recycled = true },
      onFailure = { phase, _ -> failures.add(phase) },
    )

    assertFalse(updated)
    assertEquals(listOf("primary", "fallback"), failures)
    assertEquals(2, allBitmaps.size)
    assertTrue(allBitmaps.all { it.recycled })
  }

  @Test
  fun abandonsQuietlyAndRecyclesAllBitmapsWhenSecondaryUpdateAlsoFailsWithBinderLimit() {
    val primaryBitmaps = mutableListOf<FakeBitmap>()
    val fallbackBitmaps = mutableListOf<FakeBitmap>()
    val failures = mutableListOf<Pair<String, String>>()

    val updated = runWidgetUpdateWithFallback(
      renderPrimary = { track ->
        FakeBitmap("p-light").also { primaryBitmaps.add(it); track(it) }
        FakeBitmap("p-dark").also { primaryBitmaps.add(it); track(it) }
        "primary-views"
      },
      renderFallback = { track ->
        FakeBitmap("f-light").also { fallbackBitmaps.add(it); track(it) }
        FakeBitmap("f-dark").also { fallbackBitmaps.add(it); track(it) }
        "fallback-views"
      },
      applyUpdate = { views ->
        if (views == "primary-views") {
          throw RuntimeException("binder", IllegalStateException("TransactionTooLargeException"))
        }
        throw IllegalArgumentException("RemoteViews exceeds bitmap memory usage")
      },
      recycle = { it.recycled = true },
      onFailure = { phase, error -> failures.add(phase to error.javaClass.simpleName) },
    )

    assertFalse(updated)
    assertEquals(listOf("primary" to "RuntimeException", "fallback" to "IllegalArgumentException"), failures)
    assertTrue(primaryBitmaps.all { it.recycled })
    assertTrue(fallbackBitmaps.all { it.recycled })
  }
}
