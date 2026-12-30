package com.ferforastieri.cais.transfer

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** Um arquivo na fila persistente de envio em segundo plano. */
data class TransferJob(
  val id: String,
  val serverUrl: String,
  val token: String,
  val deviceId: String,
  val targetUserId: Long,
  val username: String = "",
  val targetName: String,
  val filePath: String,
  val fileName: String,
  val mimeType: String,
  val size: Long,
  val bytesSent: Long,
  val status: String,
  val error: String?,
  val createdAt: Long,
  val updatedAt: Long,
  val completedAt: Long?,
  val accessClientId: String = "",
  val accessClientSecret: String = "",
) {
  fun transferAccess(): TransferAccess? {
    if (accessClientId.isBlank() || accessClientSecret.isBlank()) return null
    return TransferAccess(accessClientId, accessClientSecret)
  }

  fun toJson(includeSecrets: Boolean): JSONObject {
    val json = JSONObject()
    json.put("id", id)
    json.put("serverUrl", serverUrl)
    if (includeSecrets) {
      json.put("token", token)
      json.put("deviceId", deviceId)
      if (accessClientId.isNotBlank() && accessClientSecret.isNotBlank()) {
        val encryptedId = SecretBox.encrypt(accessClientId)
        val encryptedSecret = SecretBox.encrypt(accessClientSecret)
        if (encryptedId.isNotBlank()) json.put("accessClientIdEnc", encryptedId)
        if (encryptedSecret.isNotBlank()) json.put("accessClientSecretEnc", encryptedSecret)
      }
    }
    json.put("targetUserId", targetUserId)
    json.put("username", username)
    json.put("targetName", targetName)
    json.put("filePath", filePath)
    json.put("fileName", fileName)
    json.put("mimeType", mimeType)
    json.put("size", size)
    json.put("bytesSent", bytesSent)
    json.put("status", status)
    json.put("error", error ?: JSONObject.NULL)
    json.put("createdAt", createdAt)
    json.put("updatedAt", updatedAt)
    json.put("completedAt", completedAt ?: JSONObject.NULL)
    return json
  }

  companion object {
    fun fromJson(json: JSONObject): TransferJob {
      return TransferJob(
        id = json.getString("id"),
        serverUrl = json.optString("serverUrl"),
        token = json.optString("token"),
        deviceId = json.optString("deviceId"),
        targetUserId = json.optLong("targetUserId"),
        username = json.optString("username"),
        targetName = json.optString("targetName"),
        filePath = json.optString("filePath"),
        fileName = json.optString("fileName"),
        mimeType = json.optString("mimeType", "application/octet-stream"),
        size = json.optLong("size"),
        bytesSent = json.optLong("bytesSent"),
        status = json.optString("status", "queued"),
        error = if (json.isNull("error")) null else json.optString("error"),
        createdAt = json.optLong("createdAt"),
        updatedAt = json.optLong("updatedAt"),
        completedAt = if (json.isNull("completedAt")) null else json.optLong("completedAt"),
        accessClientId = SecretBox.decrypt(json.optString("accessClientIdEnc")),
        accessClientSecret = SecretBox.decrypt(json.optString("accessClientSecretEnc")),
      )
    }
  }
}

/** Fila persistida em SharedPreferences; sobrevive a fechar o app e a morte do processo. */
object JobStore {
  private const val PREFS = "cais_transfer_jobs"
  private const val KEY = "jobs"
  private val lock = Any()

  private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  fun all(context: Context): MutableList<TransferJob> = synchronized(lock) {
    val raw = prefs(context).getString(KEY, "[]") ?: "[]"
    val list = mutableListOf<TransferJob>()
    try {
      val array = JSONArray(raw)
      for (index in 0 until array.length()) {
        val item = array.optJSONObject(index) ?: continue
        try {
          list.add(TransferJob.fromJson(item))
        } catch (_: Exception) {
          // Item corrompido não bloqueia a fila.
        }
      }
    } catch (_: Exception) {
      // Preferência corrompida recomeça vazia.
    }
    list
  }

  private fun save(context: Context, jobs: List<TransferJob>) {
    val array = JSONArray()
    val retained = if (jobs.size > 100) jobs.takeLast(100) else jobs
    for (job in retained) {
      array.put(job.toJson(includeSecrets = true))
    }
    prefs(context).edit().putString(KEY, array.toString()).commit()
  }

  fun find(context: Context, id: String): TransferJob? = synchronized(lock) {
    all(context).firstOrNull { it.id == id }
  }

  fun enqueue(context: Context, job: TransferJob) = synchronized(lock) {
    val jobs = all(context).filter { it.id != job.id }.toMutableList()
    jobs.add(job)
    save(context, jobs)
  }

  fun update(context: Context, id: String, transform: (TransferJob) -> TransferJob): TransferJob? = synchronized(lock) {
    val jobs = all(context)
    val index = jobs.indexOfFirst { it.id == id }
    if (index < 0) return@synchronized null
    val updated = transform(jobs[index])
    jobs[index] = updated
    save(context, jobs)
    updated
  }

  fun pending(context: Context): List<TransferJob> = all(context).filter {
    it.status == "queued" || it.status == "uploading" || it.status == "waiting"
  }

  fun publicJson(context: Context): String = synchronized(lock) {
    val array = JSONArray()
    for (job in all(context)) {
      array.put(job.toJson(includeSecrets = false))
    }
    array.toString()
  }
}
