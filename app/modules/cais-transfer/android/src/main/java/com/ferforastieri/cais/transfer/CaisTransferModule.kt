package com.ferforastieri.cais.transfer

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Log
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject
import java.io.File
import java.lang.ref.WeakReference

/**
 * Ponte do app com a fila nativa de envio em segundo plano.
 *
 * O envio é feito pelo [TransferService] em Kotlin para continuar com o app
 * fechado; o JavaScript só enfileira, acompanha o andamento e recebe eventos.
 */
class CaisTransferModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CaisTransfer")
    Events("onTransferEvent")

    OnCreate {
      current = WeakReference(this@CaisTransferModule)
    }

    OnDestroy {
      if (current?.get() === this@CaisTransferModule) {
        current = null
      }
    }

    AsyncFunction("startUpload") { optionsJson: String ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("Contexto do app indisponível.")
      val json = JSONObject(optionsJson)
      val id = json.getString("id")
      val serverUrl = json.getString("serverUrl").trim()
      val token = json.getString("token").trim()
      val filePath = json.getString("filePath").trim()
      val accessClientId = json.optString("accessClientId").trim()
      val accessClientSecret = json.optString("accessClientSecret").trim()
      if (id.isEmpty() || serverUrl.isEmpty() || token.isEmpty() || filePath.isEmpty()) {
        throw IllegalArgumentException("Dados de envio incompletos.")
      }
      if (accessClientId.isNotEmpty() != accessClientSecret.isNotEmpty()) {
        throw IllegalArgumentException("Token do Cloudflare Access incompleto.")
      }
      val now = System.currentTimeMillis()
      val job = TransferJob(
        id = id,
        serverUrl = serverUrl,
        token = token,
        deviceId = json.optString("deviceId"),
        targetUserId = json.optLong("targetUserId"),
        username = json.optString("username"),
        targetName = json.optString("targetName").ifBlank { "outro aparelho" },
        filePath = filePath,
        fileName = json.optString("fileName").ifBlank { "arquivo" },
        mimeType = json.optString("mimeType").ifBlank { "application/octet-stream" },
        size = json.optLong("size", 0).coerceAtLeast(0),
        bytesSent = 0,
        status = "queued",
        error = null,
        createdAt = now,
        updatedAt = now,
        completedAt = null,
        accessClientId = accessClientId,
        accessClientSecret = accessClientSecret,
      )
      JobStore.enqueue(context, job)
      try {
        TransferService.start(context)
        true
      } catch (error: Exception) {
        Log.e(TAG, "não foi possível iniciar o serviço de envio", error)
        JobStore.update(context, id) {
          it.copy(
            status = "failed",
            error = "Não foi possível iniciar o envio em segundo plano.",
            updatedAt = System.currentTimeMillis(),
          )
        }
        false
      }
    }

    AsyncFunction("cancelUpload") { transferId: String ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      val updated = JobStore.update(context, transferId) {
        it.copy(
          status = "cancelled",
          error = "Envio cancelado.",
          updatedAt = System.currentTimeMillis(),
        )
      }
      if (updated != null) {
        emitTransferEvent(
          mapOf(
            "id" to updated.id,
            "fileName" to updated.fileName,
            "targetName" to updated.targetName,
            "size" to updated.size.toDouble(),
            "bytesSent" to updated.bytesSent.toDouble(),
            "status" to updated.status,
            "error" to (updated.error ?: ""),
            "updatedAt" to updated.updatedAt.toDouble(),
          )
        )
        true
      } else {
        false
      }
    }

    AsyncFunction("getJobs") {
      val context = appContext.reactContext ?: return@AsyncFunction "[]"
      JobStore.publicJson(context)
    }

    AsyncFunction("saveToDownloads") { rawPath: String, rawName: String, mimeType: String ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("Contexto do app indisponível.")
      saveToDownloads(context, rawPath, rawName, mimeType)
    }
  }

  private fun saveToDownloads(
    context: Context,
    rawPath: String,
    rawName: String,
    mimeType: String,
  ): String {
    val source = File(uriToPath(rawPath))
    if (!source.isFile) {
      throw IllegalStateException("O arquivo recebido não está mais no aparelho.")
    }
    val name = sanitizeName(rawName)
    val resolvedMime = mimeType.ifBlank { "application/octet-stream" }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val resolver = context.contentResolver
      val values = ContentValues().apply {
        put(MediaStore.Downloads.DISPLAY_NAME, name)
        put(MediaStore.Downloads.MIME_TYPE, resolvedMime)
        put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/Cais")
        put(MediaStore.Downloads.IS_PENDING, 1)
      }
      val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: throw IllegalStateException("Não foi possível criar o arquivo em Downloads.")
      try {
        resolver.openOutputStream(uri)?.use { output ->
          source.inputStream().use { input -> input.copyTo(output) }
        } ?: throw IllegalStateException("Não foi possível abrir o arquivo em Downloads.")
        val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
        resolver.update(uri, done, null, null)
        return uri.toString()
      } catch (error: Exception) {
        try {
          resolver.delete(uri, null, null)
        } catch (_: Exception) {
          // Rollback best-effort.
        }
        throw error
      }
    }

    val directory = File(
      context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: context.filesDir,
      "Cais",
    )
    if (!directory.exists()) directory.mkdirs()
    val destination = File(directory, name)
    source.inputStream().use { input ->
      destination.outputStream().use { output -> input.copyTo(output) }
    }
    return Uri.fromFile(destination).toString()
  }

  private fun sanitizeName(raw: String): String {
    val base = raw.substringAfterLast('/').substringAfterLast('\\').trim()
    val cleaned = base.filter { !it.isISOControl() && it != '\u0000' }.trim('.', ' ')
    return if (cleaned.isEmpty()) "arquivo" else cleaned.take(180)
  }

  private fun uriToPath(raw: String): String {
    if (!raw.startsWith("file://")) return raw
    return Uri.parse(raw).path ?: raw.removePrefix("file://")
  }

  companion object {
    private const val TAG = "CaisTransferModule"
    private var current: WeakReference<CaisTransferModule>? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    fun emitTransferEvent(payload: Map<String, Any?>) {
      val module = current?.get() ?: return
      mainHandler.post {
        try {
          module.sendEvent("onTransferEvent", payload)
        } catch (_: Exception) {
          // O runtime JS pode ter sido encerrado; a fila continua nativa.
        }
      }
    }
  }
}
