package com.ferforastieri.cais

import android.net.Uri
import android.webkit.CookieManager
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.concurrent.TimeUnit

/**
 * Envia um arquivo recebido pelo compartilhamento do Android para a pasta
 * aberta no WebView. Usa o cookie de sessão do próprio WebView e o mesmo
 * protocolo de upload em blocos da interface web.
 */
class ShareUploader(
  private val origin: String,
  private val root: String,
  private val path: String,
  private val file: File,
  private val displayName: String,
) {
  private val chunkBytes = 4 * 1024 * 1024
  private val client = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(120, TimeUnit.SECONDS)
    .build()

  fun upload(): String {
    CookieManager.getInstance().flush()
    val cookie = CookieManager.getInstance().getCookie(origin)
      ?: throw IOException("Sessão não encontrada. Entre no Cais e tente de novo.")
    val csrf = fetchCsrf(cookie)
    val target = if (path.isEmpty()) displayName else "$path/$displayName"
    val created = createUpload(cookie, csrf, target)
    var offset = created.offset

    RandomAccessFile(file, "r").use { source ->
      while (offset < file.length()) {
        source.seek(offset)
        val length = minOf(chunkBytes.toLong(), file.length() - offset).toInt()
        val chunk = ByteArray(length)
        source.readFully(chunk)
        val response = request(
          method = "PATCH",
          url = "$origin/api/uploads/${Uri.encode(created.id)}",
          cookie = cookie,
          csrf = csrf,
          body = chunk,
          contentType = "application/octet-stream",
          uploadOffset = offset,
        )
        if (response.status == 409) {
          offset = uploadStatus(cookie, created.id).offset
          continue
        }
        if (response.status !in 200..299) {
          throw IOException(errorMessage(response))
        }
        offset = JSONObject(response.body).optLong("offset", offset + length)
      }
    }

    val complete = request(
      method = "POST",
      url = "$origin/api/uploads/${Uri.encode(created.id)}/complete",
      cookie = cookie,
      csrf = csrf,
    )
    if (complete.status !in 200..299) {
      throw IOException(errorMessage(complete))
    }
    return JSONObject(complete.body).optString("path", target)
  }

  private data class Upload(val id: String, val offset: Long)

  private fun fetchCsrf(cookie: String): String {
    val response = request("GET", "$origin/api/auth/csrf", cookie)
    if (response.status == 401) {
      throw IOException("Sessão expirada. Entre de novo no Cais.")
    }
    if (response.status !in 200..299) {
      throw IOException(errorMessage(response))
    }
    val token = JSONObject(response.body).optString("csrf_token")
    if (token.isEmpty()) {
      throw IOException("O servidor não devolveu o token CSRF.")
    }
    return token
  }

  private fun createUpload(cookie: String, csrf: String, target: String): Upload {
    val body = JSONObject()
      .put("path", target)
      .put("size", file.length())
      .put("on_conflict", "rename")
      .put("mtime_ms", file.lastModified())
      .toString()
      .toByteArray(Charsets.UTF_8)
    val response = request(
      method = "POST",
      url = "$origin/api/roots/${Uri.encode(root)}/uploads",
      cookie = cookie,
      csrf = csrf,
      body = body,
      contentType = "application/json",
    )
    if (response.status !in 200..299) {
      throw IOException(errorMessage(response))
    }
    val json = JSONObject(response.body)
    return Upload(
      id = json.getString("upload_id"),
      offset = json.optLong("offset", 0L),
    )
  }

  private fun uploadStatus(cookie: String, id: String): Upload {
    val response = request("GET", "$origin/api/uploads/${Uri.encode(id)}", cookie)
    if (response.status !in 200..299) {
      throw IOException(errorMessage(response))
    }
    val json = JSONObject(response.body)
    return Upload(id, json.optLong("offset", 0L))
  }

  private data class Response(val status: Int, val body: String)

  private fun request(
    method: String,
    url: String,
    cookie: String,
    csrf: String? = null,
    body: ByteArray? = null,
    contentType: String? = null,
    uploadOffset: Long? = null,
  ): Response {
    val builder = Request.Builder()
      .url(url)
      .header("Cookie", cookie)
      .header("Accept", "application/json")
    csrf?.let { builder.header("x-csrf-token", it) }
    uploadOffset?.let { builder.header("upload-offset", it.toString()) }

    val requestBody = body?.toRequestBody(contentType?.toMediaTypeOrNull())
    val request = builder.method(method, requestBody).build()
    client.newCall(request).execute().use { response ->
      return Response(
        status = response.code,
        body = response.body?.string().orEmpty(),
      )
    }
  }

  private fun errorMessage(response: Response): String {
    val fallback = "O servidor respondeu HTTP ${response.status}."
    return try {
      JSONObject(response.body).optString("error", fallback).ifEmpty { fallback }
    } catch (_: Exception) {
      fallback
    }
  }
}
