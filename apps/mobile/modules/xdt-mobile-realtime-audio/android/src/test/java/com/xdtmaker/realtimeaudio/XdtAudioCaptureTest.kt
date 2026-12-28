package com.xdtmaker.realtimeaudio

import android.media.AudioRecord
import android.util.Base64
import io.mockk.every
import io.mockk.mockk
import io.mockk.mockkConstructor
import io.mockk.mockkStatic
import io.mockk.unmockkAll
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class XdtAudioCaptureTest {
  private data class Read(val size: Int, val mode: Int)
  private data class Reply(val level: Int, val frames: Int)

  private class Microphone(val rate: Int, capacity: Int, replyOnStop: Reply? = Reply(MUTED, 0)) {
    private val reads = LinkedBlockingQueue<Read>()
    private val replies = LinkedBlockingQueue<Reply>()
    private val timestampReads = LinkedBlockingQueue<Unit>()
    @Volatile private var timestampGate: CountDownLatch? = null
    @Volatile private var released = false
    val reader = AtomicReference<Thread>()
    val record = mockk<AudioRecord>(relaxed = true) {
      every { state } returns AudioRecord.STATE_INITIALIZED
      every { recordingState } returns AudioRecord.RECORDSTATE_RECORDING
      every { bufferSizeInFrames } answers {
        check(!released) { "The record was released." }
        capacity
      }
      every { getTimestamp(any(), any()) } answers {
        timestampGate?.let {
          timestampReads.add(Unit)
          it.await()
        }
        AudioRecord.ERROR_INVALID_OPERATION
      }
      every { release() } answers { released = true }
      every { stop() } answers { replyOnStop?.let(replies::add) }
      every { read(any<ShortArray>(), any(), any(), any()) } answers {
        reader.set(Thread.currentThread())
        reads.add(Read(thirdArg(), arg(3)))
        val reply = replies.take()
        if (reply.frames > 0) firstArg<ShortArray>().fill(reply.level.toShort(), 0, reply.frames)
        reply.frames
      }
    }

    fun holdTimestamp(): CountDownLatch = CountDownLatch(1).also { timestampGate = it }

    fun awaitTimestamp() {
      checkNotNull(timestampReads.poll(5, TimeUnit.SECONDS)) { "The reader did not ask for a timestamp." }
    }

    fun awaitRead(): Read = checkNotNull(reads.poll(5, TimeUnit.SECONDS)) { "The reader did not ask for audio." }

    fun reply(level: Int, frames: Int) {
      replies.add(Reply(level, frames))
    }

    fun deliver(level: Int, frames: Int, mode: Int = AudioRecord.READ_BLOCKING, size: Int = rate / 100) {
      assertEquals(Read(size, mode), awaitRead())
      reply(level, frames)
    }

    fun purge(level: Int, frames: Int, size: Int = rate / 100) =
      deliver(level, frames, AudioRecord.READ_NON_BLOCKING, size)
  }

  private class HeldWrite {
    private val entered = CountDownLatch(1)
    private val resumed = CountDownLatch(1)
    private val uncaught = AtomicReference<Throwable>()
    private val reader = AtomicReference<Thread>()

    init {
      mockkConstructor(XdtCaptureBuffer::class)
      every { anyConstructed<XdtCaptureBuffer>().write(any(), any(), any(), any(), any()) } answers {
        if (Thread.currentThread() === reader.get()) {
          entered.countDown()
          resumed.await()
        }
        callOriginal()
      }
    }

    fun hold(microphone: Microphone, level: Int) {
      microphone.awaitRead()
      reader.set(microphone.reader.get())
      reader.get().setUncaughtExceptionHandler { _, error -> uncaught.set(error) }
      microphone.reply(level, 160)
      assertTrue(entered.await(5, TimeUnit.SECONDS))
    }

    fun release() = resumed.countDown()

    fun join() {
      reader.get()?.join(5_000L)
    }

    fun finish() {
      release()
      join()
      assertFalse(reader.get().isAlive)
      assertNull(uncaught.get())
    }
  }

  private val errors = LinkedBlockingQueue<String>()
  private val captures = mutableListOf<XdtAudioCapture>()
  private val heldWrites = mutableListOf<HeldWrite>()

  @Before
  fun setUp() {
    mockkStatic(AudioRecord::class, Base64::class)
    every { AudioRecord.getMinBufferSize(any(), any(), any()) } returns 640
    every { Base64.encodeToString(any(), any()) } answers {
      java.util.Base64.getEncoder().encodeToString(firstArg())
    }
  }

  @After
  fun tearDown() {
    heldWrites.forEach(HeldWrite::release)
    captures.forEach(XdtAudioCapture::stop)
    heldWrites.forEach(HeldWrite::join)
    unmockkAll()
  }

  private fun open(vararg microphones: Microphone): XdtAudioCapture {
    val available = ArrayDeque(microphones.toList())
    val unsupported = mockk<AudioRecord>(relaxed = true) {
      every { state } returns AudioRecord.STATE_UNINITIALIZED
    }
    return XdtAudioCapture { _, rate, _, _, _ ->
      if (available.first().rate == rate) available.removeFirst().record else unsupported
    }.also(captures::add)
  }

  private fun XdtAudioCapture.begin(muted: Boolean = false, round: Long = 0L) =
    start(16_000.0, captureMuted = muted, captureRound = round) { errors.add(it) }

  private fun samples(packets: List<Map<String, Any>>, round: Long): List<Int> = packets.flatMap { packet ->
    assertEquals(round, packet["captureRound"])
    val bytes = java.util.Base64.getDecoder().decode(packet["base64Pcm16"] as String)
    (bytes.indices step 2).map { (bytes[it].toInt() and 0xff) or (bytes[it + 1].toInt() shl 8) }
  }

  private fun assertLive(count: Int, packets: List<Map<String, Any>>, round: Long) =
    assertEquals(List(count) { LIVE }, samples(packets, round))

  @Test
  fun discardsTheWholeBacklogAndKeepsEverythingRecordedAfterIt() {
    for (rate in listOf(16_000, 44_100, 48_000)) {
      val frames = rate / 100
      val microphone = Microphone(rate, frames * 8)
      val capture = open(microphone)
      capture.begin(muted = true, round = 1L)
      microphone.awaitRead()
      assertTrue(capture.updateCaptureMuted(false, 2L))
      microphone.reply(MUTED, frames)
      repeat(3) { microphone.purge(MUTED, frames) }
      microphone.purge(MUTED, 0)
      repeat(8) { microphone.deliver(LIVE, frames) }
      microphone.awaitRead()
      val packets = capture.drain().toMutableList()
      capture.stop()
      packets += capture.drain()
      assertLive(1_280, packets, 2L)
    }
    assertTrue(errors.isEmpty())
  }

  @Test
  fun stopsDiscardingAfterOneFullRecordBuffer() {
    val microphone = Microphone(16_000, 400)
    val capture = open(microphone)
    capture.begin(muted = true, round = 1L)
    microphone.awaitRead()
    capture.updateCaptureMuted(false, 2L)
    microphone.reply(MUTED, 160)
    microphone.purge(MUTED, 160)
    microphone.purge(MUTED, 160)
    microphone.purge(MUTED, 80, size = 80)
    repeat(4) { microphone.deliver(LIVE, 160) }
    microphone.awaitRead()
    capture.stop()
    assertLive(640, capture.drain(), 2L)
  }

  @Test
  fun startsANewBudgetWhenMuteChangesWhileDiscarding() {
    val microphone = Microphone(16_000, 320)
    val capture = open(microphone)
    capture.begin(muted = true, round = 1L)
    microphone.awaitRead()
    capture.updateCaptureMuted(false, 2L)
    microphone.reply(MUTED, 160)
    assertEquals(Read(160, AudioRecord.READ_NON_BLOCKING), microphone.awaitRead())
    capture.updateCaptureMuted(true, 3L)
    capture.updateCaptureMuted(false, 4L)
    microphone.reply(MUTED, 160)
    microphone.purge(MUTED, 160)
    microphone.purge(MUTED, 160)
    repeat(4) { microphone.deliver(LIVE, 160) }
    microphone.awaitRead()
    capture.stop()
    assertLive(640, capture.drain(), 4L)
  }

  @Test
  fun neverJoinsPendingAudioFromTwoRounds() {
    val microphone = Microphone(16_000, 640)
    val capture = open(microphone)
    capture.begin()
    microphone.deliver(LIVE, 160)
    microphone.deliver(MUTED, 160)
    microphone.awaitRead()
    assertLive(160, capture.drain(), 0L)
    capture.updateCaptureMuted(true, 1L)
    capture.updateCaptureMuted(false, 2L)
    assertTrue(capture.drain().isEmpty())
    microphone.reply(MUTED, 160)
    microphone.purge(MUTED, 0)
    repeat(4) { microphone.deliver(LIVE, 160) }
    microphone.awaitRead()
    assertLive(640, capture.drain(), 2L)
  }

  @Test
  fun appliesTheInitialStateFromTheFirstReadAndClearsItOnTheNextStart() {
    val muted = Microphone(16_000, 640)
    val dictation = Microphone(16_000, 640)
    val capture = open(muted, dictation)
    capture.begin(muted = true, round = 5L)
    assertTrue(capture.captureMuted)
    assertEquals(5L, capture.captureRound)
    repeat(4) { muted.deliver(MUTED, 160) }
    muted.awaitRead()
    assertTrue(capture.drain().isEmpty())
    capture.begin()
    assertFalse(capture.captureMuted)
    repeat(4) { dictation.deliver(LIVE, 160) }
    dictation.awaitRead()
    capture.stop()
    assertLive(640, capture.drain(), 0L)
  }

  @Test
  fun rejectsOutdatedAndConflictingRequestsWithoutInterruptingAudio() {
    val microphone = Microphone(16_000, 640)
    val capture = open(microphone)
    capture.begin(round = 4L)
    microphone.deliver(LIVE, 160)
    microphone.awaitRead()
    assertTrue(capture.updateCaptureMuted(false, 4L))
    assertFalse(capture.updateCaptureMuted(true, 4L))
    assertFalse(capture.updateCaptureMuted(true, 3L))
    assertFalse(capture.captureMuted)
    assertEquals(4L, capture.captureRound)
    microphone.reply(LIVE, 160)
    microphone.awaitRead()
    capture.stop()
    assertLive(320, capture.drain(), 4L)
  }

  @Test
  fun aStoppedReaderCannotPublishIntoTheNextCapture() {
    val stuck = Microphone(16_000, 640, replyOnStop = null)
    val next = Microphone(16_000, 640)
    val capture = open(stuck, next)
    capture.begin()
    stuck.awaitRead()
    capture.begin()
    next.awaitRead()
    stuck.reply(MUTED, 160)
    stuck.reader.get().join(5_000L)
    assertFalse(stuck.reader.get().isAlive)
    next.reply(LIVE, 160)
    next.awaitRead()
    capture.stop()
    assertLive(160, capture.drain(), 0L)
    assertTrue(errors.isEmpty())
  }

  @Test
  fun aReaderDelayedInsideAWriteCannotReachTheNextCapture() {
    val write = HeldWrite().also(heldWrites::add)
    val delayed = Microphone(16_000, 640, replyOnStop = null)
    val next = Microphone(16_000, 640)
    val capture = open(delayed, next)
    capture.begin()
    repeat(256) { delayed.deliver(MUTED, 160) }
    write.hold(delayed, MUTED)
    capture.begin()
    next.awaitRead()
    write.finish()
    next.reply(LIVE, 160)
    next.awaitRead()
    capture.stop()
    assertLive(160, capture.drain(), 0L)
    assertFalse(capture.overflowed)
    assertTrue(errors.isEmpty())
  }

  @Test
  fun aWriteFinishedAfterStoppingStaysHidden() {
    val write = HeldWrite().also(heldWrites::add)
    val delayed = Microphone(16_000, 640, replyOnStop = null)
    val capture = open(delayed)
    capture.begin()
    write.hold(delayed, LIVE)
    capture.stop()
    assertTrue(capture.drain().isEmpty())
    assertThrows(IllegalStateException::class.java) { capture.begin() }
    write.finish()
    capture.stop()
    assertTrue(capture.drain().isEmpty())
    assertFalse(capture.overflowed)
    assertTrue(errors.isEmpty())
  }

  @Test
  fun onlyAnOverflowBeforeStoppingIsReported() {
    for (overflowsBeforeStop in listOf(true, false)) {
      val write = HeldWrite().also(heldWrites::add)
      val microphone = Microphone(16_000, 640)
      val capture = open(microphone)
      capture.begin()
      repeat(256) { microphone.deliver(LIVE, 160) }
      write.hold(microphone, LIVE)
      if (overflowsBeforeStop) {
        write.release()
        microphone.awaitRead()
      }
      capture.stop()
      write.finish()
      capture.stop()
      assertEquals(overflowsBeforeStop, capture.overflowed)
      assertLive(256 * 160, capture.drain(), 0L)
    }
    assertTrue(errors.isEmpty())
  }

  @Test
  fun aReaderThatOutlivesItsReleasedRecordExitsQuietly() {
    val microphone = Microphone(16_000, 640)
    val capture = open(microphone)
    capture.begin(muted = true, round = 1L)
    microphone.awaitRead()
    val reader = microphone.reader.get()
    val uncaught = AtomicReference<Throwable>()
    reader.setUncaughtExceptionHandler { _, error -> uncaught.set(error) }
    val timestamp = microphone.holdTimestamp()
    microphone.reply(MUTED, 160)
    microphone.awaitTimestamp()
    capture.updateCaptureMuted(false, 2L)
    capture.stop()
    timestamp.countDown()
    reader.join(5_000L)
    assertFalse(reader.isAlive)
    assertNull(uncaught.get())
    assertTrue(errors.isEmpty())
    assertTrue(capture.drain().isEmpty())
  }

  @Test
  fun keepsTheLastFramesDeliveredWhileStopping() {
    val microphone = Microphone(16_000, 640, replyOnStop = Reply(LIVE, 160))
    val capture = open(microphone)
    capture.begin()
    microphone.deliver(LIVE, 160)
    microphone.awaitRead()
    capture.stop()
    assertLive(320, capture.drain(), 0L)
  }

  @Test
  fun dropsTheLastFramesWhenTheyCrossAMuteChange() {
    val microphone = Microphone(16_000, 640, replyOnStop = Reply(MUTED, 160))
    val capture = open(microphone)
    capture.begin(muted = true, round = 1L)
    microphone.awaitRead()
    capture.updateCaptureMuted(false, 2L)
    capture.stop()
    assertTrue(capture.drain().isEmpty())
  }

  @Test
  fun reportsAReadFailureWhileDiscarding() {
    val microphone = Microphone(16_000, 640)
    val capture = open(microphone)
    capture.begin(muted = true, round = 1L)
    microphone.awaitRead()
    capture.updateCaptureMuted(false, 2L)
    microphone.reply(MUTED, 160)
    microphone.purge(MUTED, AudioRecord.ERROR_DEAD_OBJECT)
    assertEquals(
      "Realtime voice input microphone route became unavailable.",
      errors.poll(5, TimeUnit.SECONDS),
    )
    capture.stop()
    assertTrue(capture.drain().isEmpty())
    assertTrue(errors.isEmpty())
  }

  private companion object {
    const val MUTED = 111
    const val LIVE = 222
  }
}
