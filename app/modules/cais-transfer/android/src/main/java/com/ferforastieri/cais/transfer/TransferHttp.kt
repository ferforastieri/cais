package com.ferforastieri.cais.transfer

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL

/** Erro de HTTP com status e se vale a pena tentar de novo. */
open class TransferHttpException(
  val statusCode: Int,
  message: String,
  val retryable: Boolean,
  val accessBlocked: Boolean = false,
) : IOException(message)

class OffsetMismatchException(val offset: Long) : IOException("offset divergente")

data class TransferAccess(val clientId: String, val clientSecret: String)

data class TransferStatus(
  val status: String,
  val offset: Long,
  val size: Long,
)

/**
 * Cliente HTTP mínimo do serviço em segundo plano, sem dependências além do
 * Android. Usa PUT nos blocos (HttpURLConnection não suporta PATCH de forma
 * confiável) e nunca segue redirecionamento para não vazar o Bearer token ou
 * os cabeçalhos do Cloudflare Access.
 */
object TransferHttp {
  private const val CONNECT_TIMEOUT_MS = 20_000
  private const val READ_TIMEOUT_MS = 120_000
  private const val ACCESS_REJECTED_MESSAGE =
    "O Cloudflare Access recusou o token. Confira o token e a política Service Auth."
  private const val ACCESS_REQUIRED_MESSAGE =
    "O Cloudflare Access bloqueou o acesso. Configure o Token do Cloudflare Access em Perfil › Cloudflare Access."
  private val accessUrlPattern = Regex("cloudflareaccess\\.com|/cdn-cgi/access/", RegexOption.IGNORE_CASE)

  private fun base(serverUrl: String): String = serverUrl.trim().trimEnd('/')

  private fun originOf(raw: String): String? {
    return try {
      val uri = URI(raw.trim())
      val scheme = uri.scheme?.lowercase() ?: return null
      val host = uri.host?.lowercase() ?: return null
      val port = if (uri.port >= 0) ":${uri.port}" else ""
      "$scheme://$host$port"
    } catch (_: Exception) {
      null
    }
  }

  /** O token do Access só pode ir para a mesma origem do servidor da transferência. */
  private fun allowedAccess(serverUrl: String, url: String, access: TransferAccess?): TransferAccess? {
    if (access == null) return null
    val clientId = access.clientId.trim()
    val clientSecret = access.clientSecret.trim()
    if (clientId.isEmpty() || clientSecret.isEmpty()) return null
    val serverOrigin = originOf(base(serverUrl)) ?: return null
    val targetOrigin = originOf(url) ?: return null
    return if (serverOrigin == targetOrigin) TransferAccess(clientId, clientSecret) else null
  }

  private fun open(
    url: String,
    method: String,
    token: String,
    access: TransferAccess?,
  ): HttpURLConnection {
    val connection = URL(url).openConnection() as HttpURLConnection
    connection.requestMethod = method
    connection.instanceFollowRedirects = false
    connection.connectTimeout = CONNECT_TIMEOUT_MS
    connection.readTimeout = READ_TIMEOUT_MS
    connection.setRequestProperty("Authorization", "Bearer $token")
    connection.setRequestProperty("Accept", "application/json")
    if (access != null) {
      connection.setRequestProperty("CF-Access-Client-Id", access.clientId)
      connection.setRequestProperty("CF-Access-Client-Secret", access.clientSecret)
    }
    return connection
  }

  private fun readBody(connection: HttpURLConnection, code: Int): String {
    val stream = try {
      if (code in 200..299) connection.inputStream else connection.errorStream
    } catch (_: IOException) {
      null
    }
    return try {
      stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
    } catch (_: IOException) {
      ""
    }
  }

  private fun blockMessage(sentAccess: Boolean): String =
    if (sentAccess) ACCESS_REJECTED_MESSAGE else ACCESS_REQUIRED_MESSAGE

  private fun isCaisErrorJson(body: String): Boolean {
    return try {
      JSONObject(body).optString("error").isNotBlank()
    } catch (_: Exception) {
      false
    }
  }

  private fun looksLikeAccessHtml(body: String): Boolean =
    body.trimStart().startsWith("<")

  private fun isAccessBlocked(
    code: Int,
    body: String,
    location: String?,
  ): Boolean {
    if (location != null && accessUrlPattern.containsMatchIn(location)) return true
    if (looksLikeAccessHtml(body)) return true
    if ((code == 401 || code == 403) && !isCaisErrorJson(body)) return true
    return false
  }

  private fun checkRedirect(code: Int, location: String?, sentAccess: Boolean) {
    if (code !in 300..399) return
    val blocked = sentAccess || (location != null && accessUrlPattern.containsMatchIn(location))
    if (blocked) {
      throw TransferHttpException(code, blockMessage(sentAccess), retryable = false, accessBlocked = true)
    }
    throw TransferHttpException(
      code,
      "O servidor redirecionou a conexão. Atualize a URL para o endereço final.",
      retryable = false,
    )
  }

  private fun parseJson(body: String, sentAccess: Boolean): JSONObject {
    if (looksLikeAccessHtml(body)) {
      throw TransferHttpException(403, blockMessage(sentAccess), retryable = false, accessBlocked = true)
    }
    return try {
      JSONObject(body)
    } catch (_: Exception) {
      throw TransferHttpException(403, blockMessage(sentAccess), retryable = false, accessBlocked = true)
    }
  }

  private fun errorFrom(
    code: Int,
    body: String,
    location: String?,
    sentAccess: Boolean,
  ): TransferHttpException {
    if (isAccessBlocked(code, body, location)) {
      return TransferHttpException(
        code,
        blockMessage(sentAccess),
        retryable = false,
        accessBlocked = true,
      )
    }
    val message = try {
      JSONObject(body).optString("error").takeIf { it.isNotBlank() }
    } catch (_: Exception) {
      null
    } ?: when (code) {
      400 -> "O servidor recusou os dados da transferência."
      401, 403 -> "Sessão expirada. Entre no Cais novamente."
      404 -> "A transferência não existe mais no servidor."
      409 -> "A transferência está em outro estado no servidor."
      410 -> "A transferência expirou. Envie o arquivo de novo."
      413 -> "O arquivo excede o limite de envio do servidor."
      429 -> "O servidor pediu para aguardar um pouco."
      else -> "O servidor respondeu HTTP $code."
    }
    val retryable = code == 408 || code == 425 || code == 429 || code >= 500
    return TransferHttpException(code, message, retryable)
  }

  fun fetchStatus(
    serverUrl: String,
    token: String,
    transferId: String,
    access: TransferAccess? = null,
  ): TransferStatus {
    val url = "${base(serverUrl)}/api/share/transfers/$transferId"
    val effectiveAccess = allowedAccess(serverUrl, url, access)
    val sentAccess = effectiveAccess != null
    val connection = open(url, "GET", token, effectiveAccess)
    try {
      val code = connection.responseCode
      val body = readBody(connection, code)
      val location = connection.getHeaderField("location")
      if (code in 200..299) {
        val transfer = parseJson(body, sentAccess).getJSONObject("transfer")
        return TransferStatus(
          status = transfer.optString("status", "uploading"),
          offset = transfer.optLong("offset", 0),
          size = transfer.optLong("size", 0),
        )
      }
      checkRedirect(code, location, sentAccess)
      throw errorFrom(code, body, location, sentAccess)
    } finally {
      connection.disconnect()
    }
  }

  fun uploadChunk(
    serverUrl: String,
    token: String,
    transferId: String,
    offset: Long,
    bytes: ByteArray,
    length: Int,
    access: TransferAccess? = null,
  ): Long {
    val url = "${base(serverUrl)}/api/share/transfers/$transferId"
    val effectiveAccess = allowedAccess(serverUrl, url, access)
    val sentAccess = effectiveAccess != null
    val connection = open(url, "PUT", token, effectiveAccess)
    try {
      connection.doOutput = true
      connection.setRequestProperty("Content-Type", "application/octet-stream")
      connection.setRequestProperty("Upload-Offset", offset.toString())
      connection.setFixedLengthStreamingMode(length)
      connection.outputStream.use { output ->
        output.write(bytes, 0, length)
        output.flush()
      }
      val code = connection.responseCode
      val body = readBody(connection, code)
      val location = connection.getHeaderField("location")
      if (code in 200..299) {
        val transfer = parseJson(body, sentAccess).getJSONObject("transfer")
        return transfer.optLong("offset", offset + length)
      }
      if (code == 409) {
        val parsed = try {
          JSONObject(body).optLong("offset", -1)
        } catch (_: Exception) {
          -1
        }
        if (parsed >= 0) {
          throw OffsetMismatchException(parsed)
        }
      }
      checkRedirect(code, location, sentAccess)
      throw errorFrom(code, body, location, sentAccess)
    } finally {
      connection.disconnect()
    }
  }

  fun complete(
    serverUrl: String,
    token: String,
    transferId: String,
    access: TransferAccess? = null,
  ) {
    val url = "${base(serverUrl)}/api/share/transfers/$transferId/complete"
    val effectiveAccess = allowedAccess(serverUrl, url, access)
    val sentAccess = effectiveAccess != null
    val connection = open(url, "POST", token, effectiveAccess)
    try {
      connection.doOutput = false
      val code = connection.responseCode
      val body = readBody(connection, code)
      val location = connection.getHeaderField("location")
      if (code in 200..299) {
        if (looksLikeAccessHtml(body)) {
          throw TransferHttpException(403, blockMessage(sentAccess), retryable = false, accessBlocked = true)
        }
        return
      }
      checkRedirect(code, location, sentAccess)
      throw errorFrom(code, body, location, sentAccess)
    } finally {
      connection.disconnect()
    }
  }
}
