package app.cindy.agentnet

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentNetLanTest {
  @Test
  fun retriesFailedAndStaleServicesWithoutAnotherFoundEvent() {
    val queue = LanResolveQueue<Any>()
    val failed = Any()
    val stale = Any()
    queue.found("failed", failed)
    queue.found("stale", stale)
    repeat(2) { queue.next() }
    assertNull(queue.next())
    queue.refresh()
    assertEquals("failed" to failed, queue.next())
    assertEquals("stale" to stale, queue.next())
    assertNull(queue.next())
  }

  @Test
  fun rotatesBoundedBatchesAndDropsLostOrReplacedServices() {
    val queue = LanResolveQueue<Any>()
    repeat(129) { queue.found("peer-$it", Any()) }
    repeat(128) { assertEquals("peer-$it", queue.next()?.first) }
    assertNull(queue.next())
    repeat(32) { batch ->
      queue.refresh()
      repeat(4) { assertEquals("peer-${batch * 4 + it}", queue.next()?.first) }
      assertNull(queue.next())
    }
    val old = Any()
    val current = Any()
    queue.found("peer-0", old)
    queue.found("peer-0", current)
    assertFalse(queue.current("peer-0", old))
    assertTrue(queue.current("peer-0", current))
    assertEquals("peer-0" to current, queue.next())
    queue.refresh()
    queue.lost("peer-0")
    assertFalse(queue.current("peer-0", current))
    assertEquals("peer-1", queue.next()?.first)
    queue.clear()
    assertNull(queue.next())
  }
}
