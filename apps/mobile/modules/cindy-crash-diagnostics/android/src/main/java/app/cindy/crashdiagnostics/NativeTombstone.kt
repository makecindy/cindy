package app.cindy.crashdiagnostics

import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.PushbackInputStream
import java.util.zip.GZIPInputStream
import java.util.zip.ZipException

internal object NativeTombstone {
  private const val MAX_GZIP_COMPRESSED_BYTES = 4L * 1024L * 1024L
  private const val MAX_GZIP_DECOMPRESSED_BYTES = 4L * 1024L * 1024L
  private val buildId = Regex("(?:[a-fA-F0-9]{2}){4,64}")
  private val textPidHeader = Regex("""(?m)^(?:-----\s+pid\s+|pid:\s*)(\d{1,9})\b""")
  private val tombstonePidHeader = Regex("""(?m)^pid:\s*(\d{1,9})\b""")
  private val anrDumpHeader = Regex("""(?m)^-----\s+pid\b""")
  private val textSignalNumber = Regex("""(?m)\bsignal\s+(\d{1,2})\b""")
  private val segvTextMarker = Regex("""\b(?:signal\s+11|SIGSEGV)\b""")
  private val conflictingFatalSignal = Regex(
    """\b(?:SIGABRT|SIGBUS|SIGFPE|SIGILL|SIGTRAP|SIGKILL|SIGSYS|SIGPIPE|(?:BUS|FPE|ILL|ABRT)_[A-Z0-9_]+)\b""",
  )
  private val fallbackAllowedFailures = setOf(
    "truncated",
    "no_frames",
    "invalid_wire",
    "invalid_text",
    "invalid_tid",
    "invalid_signal",
  )

  fun shouldRead(reason: Int, status: Int) =
    reason == CrashDiagnosticsLogic.EXIT_REASON_CRASH_NATIVE ||
      (reason == CrashDiagnosticsLogic.EXIT_REASON_SIGNALED && status == 11)

  fun shouldReadReasonName(reason: String, status: Int) =
    reason == "native_crash" || (reason == "signaled" && status == 11)

  fun read(pid: Int, expectedSignal: Int?, open: () -> InputStream?): String {
    val snapshot = Snapshot()
    var prefix = ByteArray(0)
    val failure = try {
      var scanned = false
      var parseFailure: String? = null
      val opened = withTraceStream(open) { stream ->
        try {
          scanned = snapshot.scan(Wire(stream))
        } catch (_: EOFException) {
          parseFailure = when {
            snapshot.pid != 0L && snapshot.pid != pid.toLong() -> "invalid_pid"
            expectedSignal != null && snapshot.signal in 1L..64L && snapshot.signal != expectedSignal.toLong() -> "mismatch"
            snapshot.pid == 0L && snapshot.tid == 0L && snapshot.signal == 0L && snapshot.frames == null -> {
              stream.drainToLimit()
              classifyTextOrNull(stream.capturedBytes(), pid, expectedSignal) ?: "truncated"
            }
            else -> "truncated"
          }
        } catch (_: IllegalArgumentException) {
          parseFailure = when {
            snapshot.pid != 0L && snapshot.pid != pid.toLong() -> "invalid_pid"
            expectedSignal != null && snapshot.signal in 1L..64L && snapshot.signal != expectedSignal.toLong() -> "mismatch"
            snapshot.pid == 0L && snapshot.tid == 0L && snapshot.signal == 0L && snapshot.frames == null -> {
              stream.drainToLimit()
              classifyTextOrNull(stream.capturedBytes(), pid, expectedSignal) ?: "invalid_wire"
            }
            else -> "invalid_wire"
          }
        } finally {
          prefix = stream.capturedBytes()
        }
      }
      if (!opened) return "native-trace: missing"
      if (parseFailure != null) {
        parseFailure!!
      } else if (!scanned) {
        return "native-trace: missing"
      } else {
        when {
          pid <= 0 || snapshot.pid != pid.toLong() -> "invalid_pid"
          expectedSignal != null && snapshot.signal in 1L..64L && snapshot.signal != expectedSignal.toLong() -> "mismatch"
          snapshot.signal !in 1L..64L -> "invalid_signal"
          snapshot.tid !in 1L..Int.MAX_VALUE -> "invalid_tid"
          snapshot.needsReplay && snapshot.frames == null -> {
            val replay = Snapshot(snapshot.tid)
            var replayScanned = false
            val replayOpened = withTraceStream(open) { stream ->
              replayScanned = replay.scan(Wire(stream))
            }
            if (!replayOpened || !replayScanned) return "native-trace: failed"
            if (replay.pid == 0L) return "native-trace: invalid_pid"
            if (replay.signal == 0L) return "native-trace: invalid_signal"
            if (replay.tid == 0L) return "native-trace: invalid_tid"
            if (replay.pid != snapshot.pid || replay.tid != snapshot.tid ||
              replay.signal != snapshot.signal || replay.code != snapshot.code) return "native-trace: mismatch"
            if (!replay.frames.isNullOrEmpty()) return replay.summary()
            "no_frames"
          }
          snapshot.frames.isNullOrEmpty() -> "no_frames"
          else -> return snapshot.summary()
        }
      }
    } catch (_: GzipFormatException) {
      "invalid_gzip"
    } catch (_: EOFException) {
      "truncated"
    } catch (_: IllegalArgumentException) {
      "invalid_wire"
    } catch (_: IOException) {
      "failed"
    } catch (_: RuntimeException) {
      "failed"
    }
    val marker = "native-trace: $failure"
    if (failure !in fallbackAllowedFailures || prefix.isEmpty()) return marker
    if (snapshot.pid != 0L && snapshot.pid != pid.toLong()) return marker
    val tokens = CrashDiagnosticsLogic.extractNativeBinaryTokens(prefix) ?: return marker
    if (expectedSignal != null && !allowSignaledFallback(failure, snapshot, pid, expectedSignal, prefix, tokens)) {
      return marker
    }
    return "$marker\n$tokens"
  }

  private fun allowSignaledFallback(
    failure: String,
    snapshot: Snapshot,
    pid: Int,
    expectedSignal: Int,
    prefix: ByteArray,
    tokens: String,
  ): Boolean {
    if (failure == "invalid_text") {
      if (expectedSignal != 11) return false
      val text = String(prefix, Charsets.UTF_8)
      if (anrDumpHeader.containsMatchIn(text)) return false
      val matchedPid = tombstonePidHeader.find(text)?.groupValues?.get(1)?.toLongOrNull()
      if (matchedPid != pid.toLong()) return false
      if (!segvTextMarker.containsMatchIn(text)) return false
      return !conflictingFatalSignal.containsMatchIn(tokens)
    }
    if (snapshot.pid == pid.toLong() && snapshot.signal == expectedSignal.toLong()) return true
    if (snapshot.pid == pid.toLong() && snapshot.signal == 0L) {
      return !conflictingFatalSignal.containsMatchIn(tokens)
    }
    if (snapshot.pid == 0L && expectedSignal == 11) {
      return (tokens.contains("SIGSEGV") || tokens.contains("SEGV_")) &&
        !conflictingFatalSignal.containsMatchIn(tokens)
    }
    return false
  }

  private fun isPlainTextPrefix(bytes: ByteArray): Boolean {
    val sampleSize = minOf(bytes.size, 2048)
    if (sampleSize == 0) return false
    val first = bytes[0].toInt() and 0xFF
    if (first == 0 || first == 0x7F || (first < 0x20 && first != 0x09 && first != 0x0A && first != 0x0D)) {
      return false
    }
    for (index in 0 until sampleSize) {
      if (bytes[index].toInt() == 0) return false
    }
    return CrashDiagnosticsLogic.isMostlyPrintableText(bytes)
  }

  private fun classifyTextOrNull(prefix: ByteArray, pid: Int, expectedSignal: Int?): String? {
    if (!isPlainTextPrefix(prefix)) return null
    val text = String(prefix, Charsets.UTF_8)
    val foundPid = textPidHeader.find(text)?.groupValues?.get(1)?.toLongOrNull()
    if (foundPid != null && foundPid != pid.toLong()) return "invalid_pid"
    if (expectedSignal != null && !anrDumpHeader.containsMatchIn(text)) {
      val foundSignal = textSignalNumber.find(text)?.groupValues?.get(1)?.toIntOrNull()
      if (foundSignal != null && foundSignal in 1..64 && foundSignal != expectedSignal) return "mismatch"
    }
    return "invalid_text"
  }

  private fun withTraceStream(open: () -> InputStream?, block: (PrefixCaptureStream) -> Unit): Boolean {
    val raw = open() ?: return false
    raw.use { stream ->
      val magic = ByteArray(2)
      var magicLen = 0
      while (magicLen < 2) {
        val count = stream.read(magic, magicLen, 2 - magicLen)
        if (count <= 0) break
        magicLen += count
      }
      if (magicLen == 0) return false
      val pushback = PushbackInputStream(stream, 2)
      pushback.unread(magic, 0, magicLen)
      val isGzip = magicLen == 2 && (magic[0].toInt() and 0xFF) == 0x1F && (magic[1].toInt() and 0xFF) == 0x8B
      if (isGzip) {
        val gzip = try {
          GZIPInputStream(BoundedCompressedStream(pushback, MAX_GZIP_COMPRESSED_BYTES))
        } catch (_: ZipException) {
          throw GzipFormatException()
        } catch (_: EOFException) {
          throw GzipFormatException()
        }
        gzip.use { gz ->
          block(PrefixCaptureStream(BoundedDecompressedStream(gz, MAX_GZIP_DECOMPRESSED_BYTES), CrashDiagnosticsLogic.MAX_TRACE_BYTES))
        }
      } else {
        block(PrefixCaptureStream(pushback.buffered(), CrashDiagnosticsLogic.MAX_TRACE_BYTES))
      }
      return true
    }
  }

  private class GzipFormatException : IOException()

  private class BoundedCompressedStream(
    private val inner: InputStream,
    private var remaining: Long,
  ) : InputStream() {
    override fun read(): Int {
      if (remaining <= 0L) {
        if (inner.read() == -1) return -1
        throw GzipFormatException()
      }
      val value = inner.read()
      if (value >= 0) remaining--
      return value
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
      if (len == 0) return 0
      if (remaining <= 0L) {
        if (inner.read() == -1) return -1
        throw GzipFormatException()
      }
      val count = inner.read(b, off, minOf(len.toLong(), remaining).toInt())
      if (count > 0) remaining -= count
      return count
    }
  }

  private class BoundedDecompressedStream(
    private val gzip: GZIPInputStream,
    private var remaining: Long,
  ) : InputStream() {
    override fun read(): Int {
      val value = try {
        gzip.read()
      } catch (_: ZipException) {
        throw GzipFormatException()
      } catch (_: EOFException) {
        throw GzipFormatException()
      }
      if (value < 0) return -1
      if (remaining <= 0L) throw GzipFormatException()
      remaining--
      return value
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
      if (len == 0) return 0
      if (remaining <= 0L) {
        val probe = try {
          gzip.read()
        } catch (_: ZipException) {
          throw GzipFormatException()
        } catch (_: EOFException) {
          throw GzipFormatException()
        }
        if (probe == -1) return -1
        throw GzipFormatException()
      }
      val count = try {
        gzip.read(b, off, minOf(len.toLong(), remaining).toInt())
      } catch (_: ZipException) {
        throw GzipFormatException()
      } catch (_: EOFException) {
        throw GzipFormatException()
      }
      if (count > 0) remaining -= count
      return count
    }
  }

  private class PrefixCaptureStream(
    private val inner: InputStream,
    private val limit: Int,
  ) : InputStream() {
    private val buffer = ByteArrayOutputStream()

    override fun read(): Int {
      val value = inner.read()
      if (value >= 0 && buffer.size() < limit) buffer.write(value)
      return value
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
      val count = inner.read(b, off, len)
      if (count > 0 && buffer.size() < limit) {
        buffer.write(b, off, minOf(count, limit - buffer.size()))
      }
      return count
    }

    fun drainToLimit() {
      if (buffer.size() >= limit) return
      val scratch = ByteArray(1024)
      while (buffer.size() < limit) {
        val count = try {
          inner.read(scratch, 0, minOf(scratch.size, limit - buffer.size()))
        } catch (error: GzipFormatException) {
          throw error
        } catch (_: IOException) {
          break
        }
        if (count <= 0) break
        buffer.write(scratch, 0, count)
      }
    }

    fun capturedBytes(): ByteArray = buffer.toByteArray()
  }

  private class Snapshot(private val replayTid: Long = 0L) {
    var pid = 0L
    var tid = 0L
    var signal = 0L
    var code = 0
    var frames: List<String>? = null
    var needsReplay = false

    fun summary() = "native-fault: tid=$tid signal=$signal code=$code\n" + frames!!.joinToString("\n")

    fun scan(wire: Wire): Boolean {
      wire.fields(Long.MAX_VALUE) { tag, value ->
        when (tag) {
          40 -> pid = value
          48 -> tid = value
          82 -> wire.fields(value) { key, number ->
            when (key) {
              8 -> signal = number
              24 -> code = number.toInt()
            }
          }
          130 -> {
            val target = if (replayTid != 0L) replayTid else tid
            if (target == 0L) needsReplay = true else if (frames == null) readEntry(wire, value, target)
          }
        }
        if (frames != null && signal != 0L && pid != 0L && tid != 0L) return true
      }
      return wire.position != 0L
    }

    private fun readEntry(wire: Wire, end: Long, target: Long) {
      var key = 0L
      var threadId = 0L
      var index = 0
      val ordered = mutableListOf<String>()
      wire.fields(end) { field, value ->
        if (field == 8) key = value
        if (field == 18 && (key == 0L || key == target)) {
          wire.fields(value) { item, data ->
            if (item == 8) threadId = data
            if (item == 34 && index < CrashDiagnosticsLogic.MAX_STACK_FRAMES) {
              readFrame(wire, data, index++)?.let(ordered::add)
            }
          }
        }
      }
      if (key == target && threadId == target) frames = ordered
    }

    private fun readFrame(wire: Wire, end: Long, index: Int): String? {
      var pc = 0L
      var module = "unknown"
      var id = "-"
      wire.fields(end) { tag, value ->
        when (tag) {
          8 -> pc = value
          50 -> module = wire.text(value, 1024).substringAfterLast('/').substringAfterLast('!')
            .takeIf { CrashDiagnosticsLogic.NATIVE_PRIORITY_LIBRARY.matches(it) || CrashDiagnosticsLogic.SYSTEM_LIBRARY.matches(it) } ?: "unknown"
          66 -> id = wire.text(value, 128).takeIf { buildId.matches(it) }?.lowercase() ?: "-"
        }
      }
      if (pc <= 0L || module == "unknown" && id == "-") return null
      return "#$index pc ${pc.toString(16)} $module (BuildId: $id)"
    }
  }

  private class Wire(val input: InputStream) {
    var position = 0L
    private val buffer = ByteArray(8192)

    private fun varint(end: Long, allowEnd: Boolean = false): Long? {
      var value = 0L
      for (shift in 0..63 step 7) {
        require(position < end)
        val byte = input.read()
        if (byte == -1) {
          if (allowEnd && shift == 0) return null
          throw EOFException()
        }
        position++
        require(shift != 63 || byte <= 1)
        value = value or ((byte and 127).toLong() shl shift)
        if (byte < 128) return value
      }
      throw IllegalArgumentException()
    }

    private fun consume(end: Long) {
      while (position < end) {
        val count = input.read(buffer, 0, minOf(end - position, buffer.size.toLong()).toInt())
        if (count <= 0) throw EOFException()
        position += count
      }
    }

    fun text(end: Long, limit: Int): String {
      val length = end - position
      if (length > limit) return ""
      val bytes = ByteArray(length.toInt())
      var offset = 0
      while (offset < bytes.size) {
        val count = input.read(bytes, offset, bytes.size - offset)
        if (count <= 0) throw EOFException()
        position += count
        offset += count
      }
      return String(bytes, Charsets.UTF_8)
    }

    inline fun fields(end: Long, visit: (Int, Long) -> Unit) {
      while (position < end) {
        val tag = varint(end, end == Long.MAX_VALUE) ?: return
        require(tag in 8L..0xffffffffL)
        val type = tag.toInt() and 7
        if (end == Long.MAX_VALUE) {
          when (tag.toInt() ushr 3) {
            5, 6, 7 -> require(type == 0)
            8, 9, 10, 16 -> require(type == 2)
          }
        }
        when (type) {
          0 -> visit(tag.toInt(), varint(end)!!)
          1, 2, 5 -> {
            val length = when (type) {
              1 -> 8L
              5 -> 4L
              else -> varint(end)!!
            }
            require(length in 0L..minOf(end - position, Int.MAX_VALUE.toLong()))
            val next = position + length
            if (type == 2) visit(tag.toInt(), next)
            consume(next)
          }
          else -> throw IllegalArgumentException()
        }
      }
    }
  }
}
