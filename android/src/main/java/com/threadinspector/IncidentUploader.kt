package com.threadinspector

import android.util.Log
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.util.concurrent.Executors

// Process-wide, so a reloaded module never runs a second queue over the same incidents.
internal object IncidentUploader {
  private const val TAG = "rnti"
  private const val MAX_BYTES = 5L * 1024 * 1024
  private const val ARCHIVE_TOO_LARGE = 1

  private enum class Put { SENT, REJECTED, RETRY }

  private class Config(
    val url: String,
    val headers: Map<String, String>,
    val incidents: File,
    val markers: File,
    val cache: File,
  )

  @Volatile private var config: Config? = null
  private val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "rnti.upload") }

  // Null when the option is absent or valid; the reason when it is malformed.
  fun configure(upload: Any?, incidents: File, markers: File, cache: File): String? {
    config = null
    if (upload == null || upload == JSONObject.NULL) return null
    if (upload !is JSONObject) return "upload must be an object"
    val url = upload.optString("url", "")
    val scheme = runCatching { URI(url.replace("{name}", "x")).scheme }.getOrNull()
    if (scheme != "https" && scheme != "http") return "upload.url must be an http or https URL"
    val headers = mutableMapOf<String, String>()
    upload.optJSONObject("headers")?.let { h ->
      for (k in h.keys()) (h.opt(k) as? String)?.let { headers[k] = it }
    }
    config = Config(url, headers, incidents, markers, cache)
    return null
  }

  // Serial, so two triggers never send the same incident; a failure leaves the rest for the next start().
  fun uploadPending() {
    executor.execute { runCatching { drain() }.onFailure { Log.w(TAG, "upload failed", it) } }
  }

  private fun drain() {
    val c = config ?: return
    for (path in NativeBridge.nativePendingUploads(c.incidents.absolutePath, c.markers.absolutePath)) {
      val incidentName = File(path).name
      val archiveName = "$incidentName.tar.gz"
      val file = File(c.cache, archiveName)
      val archived = NativeBridge.nativeWriteArchive(path, file.absolutePath, MAX_BYTES)
      if (archived != 0) {
        if (archived == ARCHIVE_TOO_LARGE) NativeBridge.nativeMarkUploaded(c.markers.absolutePath, path)
        continue
      }
      val put = try {
        put(c, file, archiveName, incidentName)
      } finally {
        file.delete()
      }
      if (put == Put.RETRY) return
      NativeBridge.nativeMarkUploaded(c.markers.absolutePath, path)
    }
  }

  private fun put(c: Config, file: File, archiveName: String, incidentName: String): Put {
    val conn = URL(c.url.replace("{name}", archiveName)).openConnection() as HttpURLConnection
    return try {
      conn.requestMethod = "PUT"
      conn.doOutput = true
      conn.connectTimeout = 30_000
      conn.readTimeout = 60_000
      conn.setFixedLengthStreamingMode(file.length())
      conn.setRequestProperty("Content-Type", "application/gzip")
      conn.setRequestProperty("X-Rnti-Incident", incidentName)
      for ((k, v) in c.headers) conn.setRequestProperty(k, v)
      conn.outputStream.use { out -> file.inputStream().use { it.copyTo(out) } }
      val code = conn.responseCode
      if (code !in 200..299) Log.w(TAG, "upload of $incidentName failed: HTTP $code")
      when {
        code in 200..299 -> Put.SENT
        // A 4xx other than timeout or rate limit will not pass on a retry.
        code in 400..499 && code != 408 && code != 429 -> Put.REJECTED
        else -> Put.RETRY
      }
    } catch (e: Exception) {
      Log.w(TAG, "upload of $incidentName failed", e)
      Put.RETRY
    } finally {
      conn.disconnect()
    }
  }
}
