package com.ferforastieri.cais

import java.net.URI
import java.util.Locale

/**
 * Regras puras de origem e de nome de arquivo.
 *
 * Ficam fora de MainActivity para serem testadas na JVM sem Android: a ponte
 * nativa só aceita a origem configurada e a página que está de fato no WebView.
 */
object WebOrigin {
  private const val LOCAL_UI_HOST = "tauri.localhost"
  private const val MAX_NAME_CHARS = 120

  /** Devolve `esquema://host:porta` normalizado, ou null se não for HTTP(S). */
  fun originOf(raw: String?): String? {
    if (raw.isNullOrBlank()) {
      return null
    }
    val uri = try {
      URI(raw.trim())
    } catch (_: Exception) {
      return null
    }
    val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
    if (scheme != "http" && scheme != "https") {
      return null
    }
    if (!uri.rawUserInfo.isNullOrEmpty()) {
      return null
    }
    val host = uri.host?.lowercase(Locale.ROOT)?.takeIf { it.isNotEmpty() } ?: return null
    val port = if (uri.port == -1) defaultPort(scheme) else uri.port
    if (port !in 1..65535) {
      return null
    }
    return "$scheme://$host:$port"
  }

  /** Compara esquema, host e porta exatos; nunca por prefixo. */
  fun sameOrigin(first: String?, second: String?): Boolean {
    val left = originOf(first) ?: return false
    val right = originOf(second) ?: return false
    return left == right
  }

  /** A página local do app, que pode configurar o servidor. */
  fun isLocalUi(raw: String?): Boolean {
    if (raw.isNullOrBlank()) {
      return false
    }
    val uri = try {
      URI(raw.trim())
    } catch (_: Exception) {
      return false
    }
    return when (uri.scheme?.lowercase(Locale.ROOT)) {
      "tauri" -> uri.host.equals("localhost", ignoreCase = true) ||
        uri.host.equals(LOCAL_UI_HOST, ignoreCase = true)
      "http" -> uri.host.equals(LOCAL_UI_HOST, ignoreCase = true) &&
        (uri.port == -1 || uri.port == 80)
      "https" -> uri.host.equals(LOCAL_UI_HOST, ignoreCase = true) &&
        (uri.port == -1 || uri.port == 443)
      else -> false
    }
  }

  /** URL de servidor aceita: HTTPS ou HTTP só em loopback de desenvolvimento. */
  fun isAllowedServer(raw: String, allowHttpLoopback: Boolean): Boolean {
    val uri = try {
      URI(raw.trim())
    } catch (_: Exception) {
      return false
    }
    if (!uri.rawUserInfo.isNullOrEmpty()) {
      return false
    }
    if (uri.rawQuery != null || uri.rawFragment != null) {
      return false
    }
    val path = uri.path.orEmpty()
    if (path.isNotEmpty() && path != "/") {
      return false
    }
    return when (uri.scheme?.lowercase(Locale.ROOT)) {
      "https" -> true
      "http" -> allowHttpLoopback && isLoopback(uri.host)
      else -> false
    }
  }

  fun isLoopback(host: String?): Boolean {
    val normalized = host?.lowercase(Locale.ROOT) ?: return false
    return normalized == "localhost" ||
      normalized == "127.0.0.1" ||
      normalized == "::1" ||
      normalized == "[::1]"
  }

  /** Host legível para o diálogo de confirmação, com porta só se não for padrão. */
  fun hostLabel(origin: String): String {
    val uri = try {
      URI(origin)
    } catch (_: Exception) {
      return origin
    }
    val host = uri.host ?: origin
    val port = uri.port
    val default = if (uri.scheme.equals("https", ignoreCase = true)) 443 else 80
    return if (port == -1 || port == default) host else "$host:$port"
  }

  /**
   * Reduz o nome exibido pelo provedor a um único componente seguro. O alvo do
   * upload é montado com ele; `/` virando subpasta era um escape de pasta.
   */
  fun sanitizeFileName(raw: String): String {
    val last = raw.substringAfterLast('/').substringAfterLast('\\')
    val cleaned = buildString(last.length) {
      for (character in last) {
        val replaced = character.code < 0x20 ||
          character == '\u007f' ||
          character in "\\/:*?\"<>|"
        append(if (replaced) '_' else character)
      }
    }.trim().take(MAX_NAME_CHARS).trim()
    return if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") {
      "arquivo"
    } else {
      cleaned
    }
  }

  /** Provedor do próprio app (FileProvider ou authority do pacote) nunca é aceito. */
  fun isOwnAuthority(authority: String?, packageName: String): Boolean {
    val normalized = authority?.lowercase(Locale.ROOT) ?: return false
    val pkg = packageName.lowercase(Locale.ROOT)
    return normalized == pkg || normalized.startsWith("$pkg.")
  }

  private fun defaultPort(scheme: String): Int = if (scheme == "https") 443 else 80
}
