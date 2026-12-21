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
  fun computesDensityWithinNormalAndFallbackBudgets() {
    val normalSmall = computeWidgetDrawDensity(158f, 158f, 3f, 2_000_000L)
    assertEquals(3f, normalSmall, 0.001f)

    val fallbackMaxDensity = minOf(3f * WIDGET_FALLBACK_DENSITY_SCALE, WIDGET_FALLBACK_MAX_DENSITY)
    val fallbackLarge = computeWidgetDrawDensity(
      338f,
      354f,
      3f,
      WIDGET_FALLBACK_BITMAP_BUDGET_BYTES,
      maxDensity = fallbackMaxDensity,
    )
    assertTrue(fallbackLarge >= WIDGET_MIN_DRAW_DENSITY)
    assertTrue(fallbackLarge <= fallbackMaxDensity)
    val singleBitmapBytes = 338.0 * fallbackLarge * 354.0 * fallbackLarge * 4.0
    assertTrue(singleBitmapBytes <= WIDGET_FALLBACK_BITMAP_BUDGET_BYTES)

    val floored = computeWidgetDrawDensity(5000f, 5000f, 3f, 100L)
    assertEquals(WIDGET_MIN_DRAW_DENSITY, floored, 0.0001f)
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
}
