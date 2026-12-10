package com.ferforastieri.cais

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
 * aberta no WebView. A origem vem da página configurada, nunca de um argumento
 * do JavaScript. Usa o cookie de sessão do WebView e o protocolo de blocos da
 * interface web.
 *
 * Sem imports Android para poder ser testado na JVM com um servidor falso.
 */
class ShareUploader(
  private val origin: String,
  private val root: String,
  private val path: String,
  private val file: File,
  private val displayName: String,
  private val cookieProvider: () -> String?,
  private val onProgress: (sent: Long, total: Long) -> Unit = { _, _ -> },
) {
  private val chunkBytes = 4 * 1024 * 1024
  private val maxRetries = 3
  private val client = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(120, TimeUnit.SECONDS)
    .build()

  @Volatile
  private var stopped = false

  fun cancel() {
    stopped = true
  }

  fun upload(): String {
    checkCancelled()
    val cookie = cookieProvider()?.takeIf { it.isNotBlank() }
      ?: throw IOException("Sessão não encontrada. Entre no Cais e tente de novo.")
    val csrf = fetchCsrf(cookie)
    renew(cookie, csrf)

    val target = if (path.isEmpty()) displayName else "$path/$displayName"
    val created = createUpload(cookie, csrf, target)
    var offset = created.offset
    val total = file.length()
    var lastRenew = System.currentTimeMillis()

    RandomAccessFile(file, "r").use { source ->
      var attempt = 0
      while (offset < total) {
        checkCancelled()
        // Upload longo pode passar do TTL mínimo de 1 h; renova no meio sem
        // trocar o token nem o CSRF.
        if (System.currentTimeMillis() - lastRenew >= RENEW_INTERVAL_MS) {
          renew(cookie, csrf)
          lastRenew = System.currentTimeMillis()
        }
        source.seek(offset)
        val length = minOf(chunkBytes.toLong(), total - offset).toInt()
        val chunk = ByteArray(length)
        source.readFully(chunk)

        val response = try {
          request(
            method = "PATCH",
            url = "$origin/api/uploads/${encodeSegment(created.id)}",
            cookie = cookie,
            csrf = csrf,
            body = chunk,
            contentType = "application/octet-stream",
            uploadOffset = offset,
          )
        } catch (error: IOException) {
          if (error.message == SESSION_EXPIRED || attempt >= maxRetries) {
            throw error
          }
          attempt += 1
          offset = uploadStatus(cookie, created.id).offset
          pause(attempt)
          continue
        }

        when {
          response.status == 401 || response.status == 403 -> throw sessionExpired()
          response.status == 409 -> {
            if (attempt >= maxRetries) {
              throw IOException("O servidor não aceitou o offset do envio.")
            }
            attempt += 1
            offset = uploadStatus(cookie, created.id).offset
            pause(attempt)
            continue
          }
          response.status in 500..599 -> {
            if (attempt >= maxRetries) {
              throw IOException(errorMessage(response))
            }
            attempt += 1
            offset = uploadStatus(cookie, created.id).offset
            pause(attempt)
            continue
          }
          response.status !in 200..299 -> throw IOException(errorMessage(response))
        }

        offset = JSONObject(response.body).optLong("offset", offset + length)
        attempt = 0
        onProgress(offset, total)
      }
    }

    complete(cookie, csrf, created.id)
    return target
  }

  private data class Upload(val id: String, val offset: Long)

  private fun fetchCsrf(cookie: String): String {
    val response = withRetries {
      request("GET", "$origin/api/auth/csrf", cookie)
    }
    if (response.status == 401) {
      throw sessionExpired()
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

  private fun renew(cookie: String, csrf: String) {
    val response = withRetries {
      request("POST", "$origin/api/auth/renew", cookie, csrf)
    }
    if (response.status == 401 || response.status == 403) {
      throw sessionExpired()
    }
    // Falha temporária no renew não impede o upload; o TTL ainda cobre a sessão.
  }

  private fun createUpload(cookie: String, csrf: String, target: String): Upload {
    val body = JSONObject()
      .put("path", target)
      .put("size", file.length())
      .put("on_conflict", "rename")
      .put("mtime_ms", file.lastModified())
      .toString()
      .toByteArray(Charsets.UTF_8)
    val response = withRetries {
      request(
        method = "POST",
        url = "$origin/api/roots/${encodeSegment(root)}/uploads",
        cookie = cookie,
        csrf = csrf,
        body = body,
        contentType = "application/json",
      )
    }
    if (response.status == 401) {
      throw sessionExpired()
    }
    if (response.status !in 200..299) {
      throw IOException(errorMessage(response))
    }
    val json = JSONObject(response.body)
    return Upload(
      id = json.getString("upload_id"),
      offset = json.optLong("offset", 0L),
    )
  }

  private fun complete(cookie: String, csrf: String, id: String) {
    val response = withRetries {
      request(
        method = "POST",
        url = "$origin/api/uploads/${encodeSegment(id)}/complete",
        cookie = cookie,
        csrf = csrf,
      )
    }
    if (response.status == 401 || response.status == 403) {
      throw sessionExpired()
    }
    if (response.status !in 200..299) {
      throw IOException(errorMessage(response))
    }
  }

  private fun uploadStatus(cookie: String, id: String): Upload {
    val response = withRetries {
      request("GET", "$origin/api/uploads/${encodeSegment(id)}", cookie)
    }
    if (response.status == 401) {
      throw sessionExpired()
    }
    if (response.status == 404) {
      throw IOException("O envio expirou. Tente compartilhar o arquivo de novo.")
    }
    if (response.status !in 200..299) {
      throw IOException(errorMessage(response))
    }
    val json = JSONObject(response.body)
    return Upload(id, json.optLong("offset", 0L))
  }

  private data class Response(val status: Int, val body: String)

  private fun withRetries(send: () -> Response): Response {
    var attempt = 0
    while (true) {
      try {
        val response = send()
        if (response.status in 500..599 && attempt < maxRetries) {
          attempt += 1
          pause(attempt)
          continue
        }
        return response
      } catch (error: IOException) {
        if (attempt >= maxRetries) {
          throw error
        }
        attempt += 1
        pause(attempt)
      }
    }
  }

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

    // OkHttp 4 recusa POST/PATCH/PUT sem corpo; o complete do Cais é POST vazio.
    val payload = body ?: if (method in BODY_METHODS) ByteArray(0) else null
    val request = builder
      .method(method, payload?.toRequestBody(contentType?.toMediaTypeOrNull()))
      .build()
    client.newCall(request).execute().use { response ->
      return Response(
        status = response.code,
        body = response.body?.string().orEmpty(),
      )
    }
  }

  private fun errorMessage(response: Response): String {
    val fallback = "O servidor respondeu HTTP ${response.status}."
    val raw = try {
      JSONObject(response.body).optString("error", fallback).ifEmpty { fallback }
    } catch (_: Exception) {
      fallback
    }
    return sanitize(raw)
  }

  private fun sanitize(raw: String): String {
    return raw.filter { character ->
      character.code == 0x0a || character.code == 0x09 ||
        (character.code in 0x20..0x7e) ||
        (character.code in 0xc0..0x24f)
    }.take(240)
  }

  private fun sessionExpired(): IOException = IOException(SESSION_EXPIRED)

  private fun checkCancelled() {
    if (stopped) {
      throw IOException("Envio cancelado.")
    }
  }

  private fun pause(attempt: Int) {
    try {
      Thread.sleep(400L * attempt)
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      throw IOException("Envio cancelado.")
    }
  }

  private fun encodeSegment(value: String): String {
    val bytes = value.toByteArray(Charsets.UTF_8)
    val out = StringBuilder(bytes.size)
    for (byte in bytes) {
      val code = byte.toInt() and 0xff
      if (
        code in 0x41..0x5a || code in 0x61..0x7a || code in 0x30..0x39 ||
        code == '-'.code || code == '_'.code || code == '.'.code || code == '~'.code
      ) {
        out.append(code.toChar())
      } else {
        out.append('%')
        out.append(HEX[code shr 4])
        out.append(HEX[code and 0x0f])
      }
    }
    return out.toString()
  }

  private companion object {
    const val SESSION_EXPIRED = "Sessão expirada. Entre de novo no Cais."
    const val RENEW_INTERVAL_MS = 30L * 60L * 1000L
    val BODY_METHODS = setOf("POST", "PATCH", "PUT")
    val HEX = "0123456789ABCDEF".toCharArray()
  }
}
