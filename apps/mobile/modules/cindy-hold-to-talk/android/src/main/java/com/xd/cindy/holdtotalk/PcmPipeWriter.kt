package com.xd.cindy.holdtotalk

import java.io.OutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

internal class PcmPipeWriter(
  private val writeStream: OutputStream,
  private val writerExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "cindy-android-pcm-writer").apply { isDaemon = true }
  },
) {
  private val draining = AtomicBoolean(false)
  private val aborted = AtomicBoolean(false)
  private val writeClosed = AtomicBoolean(false)

  fun enqueue(bytes: ByteArray) {
    if (bytes.isEmpty() || aborted.get() || draining.get() || writeClosed.get()) return
    runCatching {
      writerExecutor.execute {
        writeChunk(bytes)
      }
    }
  }

  fun drainAndClose(onDrained: () -> Unit) {
    if (!draining.compareAndSet(false, true)) return
    if (aborted.get()) return
    val submitted = runCatching {
      writerExecutor.execute {
        if (!aborted.get()) {
          if (!writeClosed.get()) {
            runCatching { writeStream.flush() }
          }
          closeWriteEnd()
          if (!aborted.get()) {
            onDrained()
          }
        }
      }
    }.isSuccess
    writerExecutor.shutdown()
    if (!submitted && !aborted.get()) {
      closeWriteEnd()
      if (!aborted.get()) {
        onDrained()
      }
    }
  }

  fun closeImmediately() {
    aborted.set(true)
    draining.set(true)
    closeWriteEnd()
    writerExecutor.shutdownNow()
  }

  private fun writeChunk(bytes: ByteArray) {
    if (aborted.get() || writeClosed.get()) return
    runCatching {
      writeStream.write(bytes)
    }.onFailure {
      closeWriteEnd()
    }
  }

  private fun closeWriteEnd() {
    if (writeClosed.compareAndSet(false, true)) {
      runCatching { writeStream.close() }
    }
  }
}
