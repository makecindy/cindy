package app.cindy.lightbox

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class LightboxRegionTest {
  private val reading = LightboxViewport(1080, 2400, 20000f / 2400, 0f, 0f)

  @Test
  fun topMiddleAndBottomRetainSourcePixelsAtReadingWidth() {
    for (top in listOf(0, 8800, 17600)) {
      val view = reading.copy(translationY = 8800f - top)
      val region = requireNotNull(view.region(1080, 20000, null))
      assertEquals(1, region.sample)
      assertEquals(0, region.left)
      assertEquals(1080, region.right)
      assertTrue(region.top in 0..top && region.bottom in (top + 2400)..20000)
      assertTrue(region.bottom - region.top <= 3004)
    }
  }

  @Test
  fun reusesNearbyPixelsButChangesRegionAfterAPanOrHigherResolutionZoom() {
    val middle = requireNotNull(reading.region(1080, 20000, null))
    assertSame(middle, reading.copy(translationY = 100f).region(1080, 20000, middle))
    val corner = requireNotNull(reading.copy(zoom = reading.zoom * 2, translationX = -540f,
      translationY = -18800f).region(1080, 20000, middle))
    assertTrue(corner.left > 0 && corner.top > middle.bottom)
    assertEquals(1080, corner.right)
    assertEquals(20000, corner.bottom)
    val coarse = requireNotNull(reading.copy(zoom = 2f).region(1080, 20000, null))
    assertTrue(coarse.sample > 1)
    assertEquals(middle, reading.region(1080, 20000, coarse))
  }

  @Test
  fun boundsTextureAndAreaEvenForOversizedSourcesAndWindows() {
    for (zoom in listOf(1.02f, 2f, 6f, 12f, 50f)) {
      val region = requireNotNull(LightboxViewport(3840, 5120, zoom, 0f, 0f).region(12000, 180000, null))
      val width = (region.right - region.left - 1) / region.sample + 1
      val height = (region.bottom - region.top - 1) / region.sample + 1
      assertTrue(width <= 4096 && height <= 4096 && width * height <= 4194304)
      assertEquals(1, Integer.bitCount(region.sample))
    }
  }

  @Test
  fun ignoresOverviewUnlaidAndOffscreenFrames() {
    assertNull(reading.copy(zoom = 1f).region(1080, 20000, null))
    assertNull(reading.copy(width = 0).region(1080, 20000, null))
    assertNull(reading.copy(translationY = 20000f).region(1080, 20000, null))
  }
}
