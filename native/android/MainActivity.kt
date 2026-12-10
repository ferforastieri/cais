package com.ferforastieri.cais

import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.enableEdgeToEdge
import java.io.File
import java.util.UUID

class MainActivity : TauriActivity() {
  private val main = Handler(Looper.getMainLooper())
  private var webView: WebView? = null
  private var lastRoot: String? = null
  private var lastPath: String = ""
  private var lastReadOnly = false
  private var lastOrigin: String? = null
  private var pendingShare: SharedFile? = null
  private var asking = false

  private data class SharedFile(val name: String, val file: File)

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    intent?.let(::handleShare)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleShare(intent)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    this.webView = webView
    // A página remota é o próprio Cais; a ponte só informa a pasta ativa e
    // nunca lê cookies ou conteúdo da página.
    webView.addJavascriptInterface(Bridge(), "CaisAndroid")
  }

  inner class Bridge {
    @JavascriptInterface
    fun setLocation(root: String, path: String, readOnly: Boolean, origin: String) {
      if (!isAllowedOrigin(origin)) {
        return
      }
      lastRoot = root
      lastPath = path.trim('/')
      lastReadOnly = readOnly
      lastOrigin = origin.trimEnd('/')
      if (pendingShare != null) {
        main.post { maybeAskShare() }
      }
    }
  }

  private fun isAllowedOrigin(origin: String): Boolean {
    return origin.startsWith("https://") ||
      origin.startsWith("http://localhost") ||
      origin.startsWith("http://127.0.0.1")
  }

  @Suppress("DEPRECATION")
  private fun handleShare(intent: Intent) {
    if (intent.action != Intent.ACTION_SEND) {
      return
    }
    if (pendingShare != null) {
      Toast.makeText(this, "Já existe um arquivo aguardando envio.", Toast.LENGTH_SHORT).show()
      return
    }

    val uri = intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
      ?: intent.clipData?.getItemAt(0)?.uri
      ?: intent.data
      ?: return

    val shared = copySharedFile(uri) ?: run {
      Toast.makeText(this, "Não foi possível ler o arquivo compartilhado.", Toast.LENGTH_LONG).show()
      return
    }

    pendingShare = shared
    maybeAskShare()
  }

  private fun copySharedFile(uri: Uri): SharedFile? {
    val name = displayName(uri) ?: "arquivo"
    val safeName = name.replace(Regex("[^A-Za-z0-9._-]"), "_").take(100).ifEmpty { "arquivo" }
    val target = File(cacheDir, "share-${UUID.randomUUID()}-$safeName")

    return try {
      val input = contentResolver.openInputStream(uri) ?: return null
      input.use { source ->
        target.outputStream().use { sink -> source.copyTo(sink) }
      }
      SharedFile(name, target)
    } catch (_: Exception) {
      target.delete()
      null
    }
  }

  private fun displayName(uri: Uri): String? {
    val projection = arrayOf(OpenableColumns.DISPLAY_NAME)
    contentResolver.query(uri, projection, null, null, null)?.use { cursor ->
      val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
      if (index >= 0 && cursor.moveToFirst()) {
        return cursor.getString(index)
      }
    }
    return uri.lastPathSegment
  }

  private fun maybeAskShare() {
    if (asking) {
      return
    }
    val share = pendingShare ?: return
    val root = lastRoot ?: return
    val origin = lastOrigin ?: return

    if (lastReadOnly) {
      pendingShare = null
      share.file.delete()
      Toast.makeText(this, "A pasta aberta é somente leitura; abra outra pasta.", Toast.LENGTH_LONG).show()
      return
    }

    asking = true
    val targetPath = if (lastPath.isEmpty()) root else "$root/$lastPath"
    AlertDialog.Builder(this)
      .setTitle("Enviar para o Cais?")
      .setMessage("${share.name}\n→ $targetPath")
      .setPositiveButton("Enviar") { _, _ ->
        asking = false
        upload(share, origin, root, lastPath)
      }
      .setNegativeButton("Cancelar") { _, _ ->
        asking = false
        pendingShare = null
        share.file.delete()
      }
      .setOnCancelListener {
        asking = false
        pendingShare = null
        share.file.delete()
      }
      .show()
  }

  private fun upload(share: SharedFile, origin: String, root: String, path: String) {
    Toast.makeText(this, "Enviando ${share.name}…", Toast.LENGTH_SHORT).show()
    Thread {
      try {
        ShareUploader(origin, root, path, share.file, share.name).upload()
        main.post {
          pendingShare = null
          share.file.delete()
          Toast.makeText(this, "Enviado: ${share.name}", Toast.LENGTH_LONG).show()
          webView?.evaluateJavascript(
            "window.dispatchEvent(new Event('cais:native-refresh'));",
            null,
          )
        }
      } catch (error: Exception) {
        main.post {
          pendingShare = null
          share.file.delete()
          AlertDialog.Builder(this)
            .setTitle("Não foi possível enviar")
            .setMessage(error.message ?: "O servidor recusou o arquivo.")
            .setPositiveButton("OK", null)
            .show()
        }
      }
    }.start()
  }
}
