package com.xd.cindy.holdtotalk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.io.OutputStream
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class PcmPipeWriterTest {
  private val events: MutableList<String> = Collections.synchronizedList(mutableListOf())

  private inner class RecordingStream(
    private val gate: CountDownLatch? = null,
    private val failWrites: Boolean = false,
  ) : OutputStream() {
    val firstWriteEntered = CountDownLatch(1)
    private val writes = AtomicInteger(0)

    override fun write(b: Int) {
      events.add("write:$b")
    }

    override fun write(b: ByteArray, off: Int, len: Int) {
      events.add("write:${b[off]}")
      if (writes.getAndIncrement() == 0) {
        firstWriteEntered.countDown()
        if (gate != null) {
          try {
            gate.await(5, TimeUnit.SECONDS)
          } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
          }
        }
      }
      if (failWrites) throw IOException("broken pipe")
    }

    override fun flush() {
      events.add("flush")
    }

    override fun close() {
      events.add("close")
    }
  }

  private fun daemonExecutor(): ExecutorService =
    Executors.newSingleThreadExecutor { runnable -> Thread(runnable).apply { isDaemon = true } }

  @Test
  fun drainsEveryQueuedFrameInOrderBeforeFlushCloseAndCallback() {
    val gate = CountDownLatch(1)
    val stream = RecordingStream(gate)
    val executor = daemonExecutor()
    val writer = PcmPipeWriter(stream, executor)
    val drained = CountDownLatch(1)

    writer.enqueue(byteArrayOf(1))
    assertTrue(stream.firstWriteEntered.await(2, TimeUnit.SECONDS))
    writer.enqueue(byteArrayOf(2))
    writer.enqueue(byteArrayOf(3))
    writer.drainAndClose {
      events.add("drained")
      drained.countDown()
    }
    writer.enqueue(byteArrayOf(4))

    gate.countDown()
    assertTrue(drained.await(2, TimeUnit.SECONDS))
    assertTrue(executor.awaitTermination(2, TimeUnit.SECONDS))
    assertEquals(
      listOf("write:1", "write:2", "write:3", "flush", "close", "drained"),
      events.toList(),
    )
  }

  @Test
  fun closeImmediatelyDropsQueuedFramesAndSuppressesLateDrainCallback() {
    val gate = CountDownLatch(1)
    val stream = RecordingStream(gate)
    val executor = daemonExecutor()
    val writer = PcmPipeWriter(stream, executor)
    val drainedCalls = AtomicInteger(0)

    writer.enqueue(byteArrayOf(1))
    assertTrue(stream.firstWriteEntered.await(2, TimeUnit.SECONDS))
    writer.enqueue(byteArrayOf(2))
    writer.drainAndClose { drainedCalls.incrementAndGet() }
    writer.closeImmediately()

    gate.countDown()
    assertTrue(executor.awaitTermination(2, TimeUnit.SECONDS))
    assertEquals(listOf("write:1", "close"), events.toList())
    assertEquals(0, drainedCalls.get())
  }

  @Test
  fun writeFailureClosesPipeOnceAndStillCompletesDrain() {
    val stream = RecordingStream(failWrites = true)
    val executor = daemonExecutor()
    val writer = PcmPipeWriter(stream, executor)
    val drained = CountDownLatch(1)

    writer.enqueue(byteArrayOf(1))
    writer.enqueue(byteArrayOf(2))
    writer.drainAndClose {
      events.add("drained")
      drained.countDown()
    }

    assertTrue(drained.await(2, TimeUnit.SECONDS))
    assertTrue(executor.awaitTermination(2, TimeUnit.SECONDS))
    assertEquals(listOf("write:1", "close", "drained"), events.toList())
  }
}
