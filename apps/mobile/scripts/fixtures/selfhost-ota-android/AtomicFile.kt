package android.util

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption

class AtomicFile(private val file: File) {
  private val pending = File(file.path + ".new")
  fun readFully(): ByteArray = file.readBytes()
  fun startWrite(): FileOutputStream {
    file.parentFile.mkdirs()
    return FileOutputStream(pending)
  }
  fun finishWrite(stream: FileOutputStream) {
    stream.close()
    Files.move(pending.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
  }
  fun failWrite(stream: FileOutputStream) { stream.close(); pending.delete() }
}
object Log {
  fun w(tag: String, message: String): Int { println("[$tag] $message"); return 0 }
}
