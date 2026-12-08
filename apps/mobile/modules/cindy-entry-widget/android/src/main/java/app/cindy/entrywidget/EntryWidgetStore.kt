package app.cindy.entrywidget

import android.content.Context
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

internal data class EntryTarget(
  val id: String,
  val title: String,
  val subtitle: String,
  val url: String,
  val iconFile: String?,
)

internal object EntryWidgetStore {
  private const val PREFS = "cindy-entry-widget"

  fun snapshotFile(context: Context) = File(context.noBackupFilesDir, "entry-widget-targets.json")

  private fun iconDir(context: Context) = File(context.noBackupFilesDir, "entry-widget-icons").apply { mkdirs() }

  fun targets(context: Context): List<EntryTarget> {
    val file = snapshotFile(context)
    if (!file.exists()) return emptyList()
    return try {
      read(JSONObject(file.readText()))
    } catch (_: Exception) {
      emptyList()
    }
  }

  private fun read(root: JSONObject): List<EntryTarget> {
    val rows = root.optJSONArray("targets") ?: JSONArray()
    val result = ArrayList<EntryTarget>(rows.length())
    for (index in 0 until rows.length()) {
      val row = rows.optJSONObject(index) ?: continue
      val id = row.optString("id").trim()
      val url = row.optString("url").trim()
      if (id.isEmpty() || url.isEmpty()) continue
      result.add(
        EntryTarget(
          id = id,
          title = row.optString("title").trim(),
          subtitle = row.optString("subtitle").trim(),
          url = url,
          iconFile = row.optString("icon").trim().ifEmpty { null },
        ),
      )
    }
    return result
  }

  fun write(context: Context, json: String): Int = try {
    val rows = JSONObject(json).optJSONArray("targets") ?: JSONArray()
    val normalized = JSONArray()
    val directory = iconDir(context)
    val keep = LinkedHashSet<File>()
    for (index in 0 until rows.length()) {
      val row = rows.optJSONObject(index) ?: continue
      val id = row.optString("id").trim()
      val url = row.optString("url").trim()
      if (id.isEmpty() || url.isEmpty()) continue
      val icon = row.optJSONObject("icon")
      val file = icon?.let { iconFile(directory, id, it) }
      if (file != null) keep.add(file)
      normalized.put(
        JSONObject()
          .put("id", id)
          .put("title", row.optString("title"))
          .put("subtitle", row.optString("subtitle"))
          .put("url", url)
          .put("icon", file?.absolutePath ?: ""),
      )
    }
    writeAtomically(snapshotFile(context), JSONObject().put("targets", normalized).toString())
    directory.listFiles()?.forEach { if (it !in keep) it.delete() }
    normalized.length()
  } catch (_: Exception) {
    -1
  }

  private fun iconFile(directory: File, id: String, icon: JSONObject): File? {
    val kind = icon.optString("kind").trim()
    if (kind != "image" && kind != "glyph") return null
    val background = icon.optString("background").trim()
    val text = icon.optString("text").trim()
    val base64 = icon.optString("pngBase64").trim()
    val name = "${Integer.toHexString(id.hashCode())}-${fingerprint(kind, background, text, base64)}.png"
    val file = File(directory, name)
    if (file.length() > 0) return file
    val bitmap = when (kind) {
      "image" -> if (base64.isEmpty()) null else runCatching {
        Base64.decode(base64, Base64.DEFAULT)
      }.getOrNull()?.let { EntryIcons.decode(it) }
      else -> EntryIcons.glyph(text = text, background = background)
    } ?: return null
    return writeIcon(bitmap, file)
  }

  private fun writeIcon(bitmap: android.graphics.Bitmap, file: File): File? {
    val temporary = File(file.parentFile, file.name + ".tmp")
    return try {
      temporary.outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
      if (!temporary.renameTo(file)) {
        file.delete()
        if (!temporary.renameTo(file)) throw IllegalStateException("cannot replace $file")
      }
      file
    } catch (_: Exception) {
      temporary.delete()
      null
    } finally {
      bitmap.recycle()
    }
  }

  private fun fingerprint(vararg parts: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(parts.joinToString("\u0001").toByteArray())
    return digest.take(8).joinToString("") { "%02x".format(it) }
  }

  fun selection(context: Context, appWidgetId: Int): String? =
    preferences(context).getString("target.$appWidgetId", null)?.trim()?.ifEmpty { null }

  fun setSelection(context: Context, appWidgetId: Int, targetId: String) {
    preferences(context).edit().putString("target.$appWidgetId", targetId).apply()
  }

  fun forget(context: Context, appWidgetId: Int) {
    preferences(context).edit().remove("target.$appWidgetId").apply()
  }

  private fun preferences(context: Context) =
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  private fun writeAtomically(file: File, text: String) {
    val temporary = File(file.parentFile, file.name + ".tmp")
    temporary.writeText(text)
    if (!temporary.renameTo(file)) {
      file.delete()
      if (!temporary.renameTo(file)) throw IllegalStateException("cannot replace $file")
    }
  }
}
