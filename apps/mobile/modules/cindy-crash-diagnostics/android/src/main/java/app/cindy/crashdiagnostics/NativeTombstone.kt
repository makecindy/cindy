package app.cindy.crashdiagnostics

internal object NativeTombstone {
  private val buildId = Regex("(?:[a-fA-F0-9]{2}){4,64}")
  private val library = Regex("""lib(?:hermes|react|jsi|fabric|turbomodule|reanimated|worklets|cindy|onnx|webrtc|yoga|fbjni)[\w.-]{0,48}\.so|lib(?:c|art|android_runtime|log|utils|c\+\+_shared|hwui|GLESv2|EGL|binder|m|dl)\.so""")

  fun shouldRead(reason: Int, status: Int) =
    reason == CrashDiagnosticsLogic.EXIT_REASON_CRASH_NATIVE ||
      (reason == CrashDiagnosticsLogic.EXIT_REASON_SIGNALED && status == 11)

  fun parse(bytes: ByteArray, pid: Int, expectedSignal: Int?): String? = try {
    val root = Message(bytes, 0, bytes.size)
    val tid = root.number(6)
    val signal = root.child(10)
    val number = signal?.number(1)
    if (pid <= 0 || root.number(5) != pid.toLong() || tid !in 1L..Int.MAX_VALUE ||
      number == null || number !in 1L..64L || (expectedSignal != null && number != expectedSignal.toLong())) {
      null
    } else {
      val entry = root.children(16).firstOrNull { it.number(1) == tid }
      val thread = entry?.child(2)
      if (thread == null || thread.number(1) != tid) null else {
        val frames = thread.children(4).take(CrashDiagnosticsLogic.MAX_STACK_FRAMES)
          .mapIndexedNotNull { index, frame -> formatFrame(index, frame) }.toList()
        if (frames.isEmpty()) null else
          "native-fault: tid=$tid signal=$number code=${signal.number(3).toInt()}\n" + frames.joinToString("\n")
      }
    }
  } catch (_: IllegalArgumentException) {
    null
  }

  private fun formatFrame(index: Int, frame: Message): String? {
    val pc = frame.number(1)
    if (pc <= 0L) return null
    val name = frame.text(6, 1024).substringAfterLast('/').substringAfterLast('!')
    val module = name.takeIf { library.matches(it) } ?: "unknown"
    val id = frame.text(8, 128).takeIf { buildId.matches(it) }?.lowercase() ?: "-"
    if (module == "unknown" && id == "-") return null
    return "#$index pc ${pc.toString(16)} $module (BuildId: $id)"
  }

  private class Message(val bytes: ByteArray, val start: Int, val end: Int) {
    private class Cursor(val bytes: ByteArray, var position: Int, val end: Int) {
      fun varint(): Long {
        var value = 0L
        for (shift in 0..63 step 7) {
          require(position < end)
          val byte = bytes[position++].toInt() and 255
          require(shift != 63 || byte <= 1)
          value = value or ((byte and 127).toLong() shl shift)
          if (byte < 128) return value
        }
        throw IllegalArgumentException()
      }

      fun skip(size: Long) {
        require(size in 0L..(end - position).toLong())
        position += size.toInt()
      }
    }

    private fun fields(field: Int, wire: Int) = sequence {
      val cursor = Cursor(bytes, start, end)
      while (cursor.position < end) {
        val tag = cursor.varint()
        require(tag in 8L..0xffffffffL)
        val type = tag.toInt() and 7
        val length = if (type == 2) cursor.varint() else 0L
        val offset = cursor.position
        when (type) {
          0 -> cursor.varint()
          1 -> cursor.skip(8)
          2 -> cursor.skip(length)
          5 -> cursor.skip(4)
          else -> throw IllegalArgumentException()
        }
        if (tag ushr 3 == field.toLong() && wire == type) yield(Message(bytes, offset, cursor.position))
      }
    }

    fun number(field: Int) = fields(field, 0).firstOrNull()?.let { Cursor(bytes, it.start, it.end).varint() } ?: 0L
    fun children(field: Int) = fields(field, 2)
    fun child(field: Int) = children(field).firstOrNull()
    fun text(field: Int, limit: Int): String {
      val value = child(field) ?: return ""
      val size = value.end - value.start
      return if (size <= limit) String(bytes, value.start, size, Charsets.UTF_8) else ""
    }
  }
}
