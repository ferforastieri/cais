package com.ferforastieri.cais.transfer

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/** Erro de HTTP com status e se vale a pena tentar de novo. */
open class TransferHttpException(
  val statusCode: Int,
  message: String,
  val retryable: Boolean,
) : IOException(message)

class OffsetMismatchException(val offset: Long) : IOException("offset divergente")

data class TransferStatus(
  val status: String,
  val offset: Long,
  val size: Long,
)

/**
 * Cliente HTTP mínimo do serviço em segundo plano, sem dependências além do
 * Android. Usa PUT nos blocos (HttpURLConnection não suporta PATCH de forma
 * confiável) e nunca segue redirecionamento para não vazar o Bearer token.
 */
object TransferHttp {
  private const val CONNECT_TIMEOUT_MS = 20_000
  private const val READ_TIMEOUT_MS = 120_000

  private fun base(serverUrl: String): String = serverUrl.trim().trimEnd('/')

  private fun open(url: String, method: String, token: String): HttpURLConnection {
    val connection = URL(url).openConnection() as HttpURLConnection
    connection.requestMethod = method
    connection.instanceFollowRedirects = false
    connection.connectTimeout = CONNECT_TIMEOUT_MS
    connection.readTimeout = READ_TIMEOUT_MS
    connection.setRequestProperty("Authorization", "Bearer $token")
    connection.setRequestProperty("Accept", "application/json")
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

  private fun errorFrom(code: Int, body: String): TransferHttpException {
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

  private fun checkRedirect(code: Int) {
    if (code in 300..399) {
      throw TransferHttpException(
        code,
        "O servidor redirecionou a conexão. Atualize a URL para o endereço final.",
        retryable = false,
      )
    }
  }

  fun fetchStatus(serverUrl: String, token: String, transferId: String): TransferStatus {
    val connection = open("${base(serverUrl)}/api/share/transfers/$transferId", "GET", token)
    try {
      val code = connection.responseCode
      val body = readBody(connection, code)
      if (code in 200..299) {
        val transfer = JSONObject(body).getJSONObject("transfer")
        return TransferStatus(
          status = transfer.optString("status", "uploading"),
          offset = transfer.optLong("offset", 0),
          size = transfer.optLong("size", 0),
        )
      }
      checkRedirect(code)
      throw errorFrom(code, body)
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
  ): Long {
    val connection = open("${base(serverUrl)}/api/share/transfers/$transferId", "PUT", token)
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
      if (code in 200..299) {
        val transfer = JSONObject(body).getJSONObject("transfer")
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
      checkRedirect(code)
      throw errorFrom(code, body)
    } finally {
      connection.disconnect()
    }
  }

  fun complete(serverUrl: String, token: String, transferId: String) {
    val connection = open("${base(serverUrl)}/api/share/transfers/$transferId/complete", "POST", token)
    try {
      connection.doOutput = false
      val code = connection.responseCode
      val body = readBody(connection, code)
      if (code in 200..299) {
        return
      }
      checkRedirect(code)
      throw errorFrom(code, body)
    } finally {
      connection.disconnect()
    }
  }
}
