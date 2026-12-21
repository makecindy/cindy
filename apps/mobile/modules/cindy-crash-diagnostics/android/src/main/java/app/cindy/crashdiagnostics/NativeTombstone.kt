package app.cindy.crashdiagnostics

import java.io.EOFException
import java.io.IOException
import java.io.InputStream

internal object NativeTombstone {
  private val buildId = Regex("(?:[a-fA-F0-9]{2}){4,64}")

  fun shouldRead(reason: Int, status: Int) =
    reason == CrashDiagnosticsLogic.EXIT_REASON_CRASH_NATIVE ||
      (reason == CrashDiagnosticsLogic.EXIT_REASON_SIGNALED && status == 11)

  fun read(pid: Int, expectedSignal: Int?, open: () -> InputStream?): String {
    val snapshot = Snapshot()
    val failure = try {
      fun scan(target: Snapshot) = open()?.buffered()?.use { target.scan(Wire(it)) } ?: false
      if (!scan(snapshot)) return "native-trace: missing"
      when {
        snapshot.pid != pid.toLong() || pid <= 0 || snapshot.tid !in 1L..Int.MAX_VALUE ||
          snapshot.signal !in 1L..64L -> "invalid"
        expectedSignal != null && snapshot.signal != expectedSignal.toLong() -> "mismatch"
        snapshot.needsReplay && snapshot.frames == null -> {
          val replay = Snapshot(snapshot.tid)
          if (!scan(replay)) return "native-trace: failed"
          if (replay.pid == 0L || replay.tid == 0L || replay.signal == 0L) return "native-trace: invalid"
          if (replay.pid != snapshot.pid || replay.tid != snapshot.tid ||
            replay.signal != snapshot.signal || replay.code != snapshot.code) return "native-trace: mismatch"
          if (!replay.frames.isNullOrEmpty()) return replay.summary()
          "no_frames"
        }
        snapshot.frames.isNullOrEmpty() -> "no_frames"
        else -> return snapshot.summary()
      }
    } catch (_: EOFException) {
      "truncated"
    } catch (_: IllegalArgumentException) {
      "invalid"
    } catch (_: IOException) {
      "failed"
    } catch (_: RuntimeException) {
      "failed"
    }
    val marker = "native-trace: $failure"
    if (expectedSignal != null || failure == "failed" || snapshot.pid != 0L && snapshot.pid != pid.toLong()) return marker
    val prefix = AnrReader.read(CrashDiagnosticsLogic.MAX_TRACE_BYTES, open).bytes ?: return marker
    val tokens = CrashDiagnosticsLogic.extractNativeBinaryTokens(prefix) ?: return marker
    return "$marker\n$tokens"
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
