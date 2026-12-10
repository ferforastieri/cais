package com.ferforastieri.cais

import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.enableEdgeToEdge
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.ArrayDeque
import java.util.UUID

class MainActivity : TauriActivity() {
  private val main = Handler(Looper.getMainLooper())
  private var webView: WebView? = null
  private var configuredOrigin: String? = null
  private var lastRoot: String? = null
  private var lastPath: String = ""
  private var lastReadOnly = false
  private var pendingShare: SharedFile? = null
  private val queue = ArrayDeque<SharedFile>()
  private var asking = false
  private var copying = false
  private var progressDialog: AlertDialog? = null
  private var activeUploader: ShareUploader? = null
  private var lastProgressStep = -1
  private var askedLocalNetwork = false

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

  override fun onResume() {
    super.onResume()
    requestLocalNetworkOnce()
  }

  override fun onDestroy() {
    progressDialog?.dismiss()
    progressDialog = null
    super.onDestroy()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    this.webView = webView
    // A página remota é o próprio Cais; a ponte só informa a pasta ativa e
    // nunca lê cookies ou conteúdo da página. Toda origem é conferida nativa.
    webView.addJavascriptInterface(Bridge(), "CaisAndroid")
  }

  inner class Bridge {
    @JavascriptInterface
    fun setServer(url: String) {
      main.post {
        // Só a tela local do app pode gravar a origem configurada; a página
        // remota nunca consegue apontar o upload para outro host.
        if (!WebOrigin.isLocalUi(webView?.url)) {
          return@post
        }
        if (!WebOrigin.isAllowedServer(url, BuildConfig.DEBUG)) {
          return@post
        }
        configuredOrigin = WebOrigin.originOf(url)
        clearLocation()
      }
    }

    @JavascriptInterface
    fun isServerConfigured(url: String): Boolean {
      return configuredOrigin != null && WebOrigin.sameOrigin(url, configuredOrigin)
    }

    @JavascriptInterface
    fun setLocation(root: String, path: String, readOnly: Boolean, origin: String) {
      main.post {
        val configured = configuredOrigin ?: return@post
        // Compara a página que está no WebView agora, não um valor do JS.
        if (!WebOrigin.sameOrigin(webView?.url, configured)) {
          clearLocation()
          return@post
        }
        if (!WebOrigin.sameOrigin(origin, configured)) {
          clearLocation()
          return@post
        }
        lastRoot = root.take(256)
        lastPath = path.trim('/').take(4096)
        lastReadOnly = readOnly
        maybeAskShare()
      }
    }
  }

  private fun clearLocation() {
    lastRoot = null
    lastPath = ""
    lastReadOnly = false
  }

  @Suppress("DEPRECATION")
  private fun handleShare(intent: Intent) {
    if (intent.action != Intent.ACTION_SEND) {
      return
    }
    if (copying) {
      Toast.makeText(this, "Aguarde a leitura do arquivo anterior.", Toast.LENGTH_SHORT).show()
      return
    }

    val uri = intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
      ?: intent.clipData?.getItemAt(0)?.uri
      ?: intent.data
      ?: return

    if ((intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION) == 0) {
      Toast.makeText(this, "O app de origem não liberou a leitura do arquivo.", Toast.LENGTH_LONG).show()
      return
    }
    if (!uri.scheme.equals("content", ignoreCase = true)) {
      Toast.makeText(this, "Só é possível compartilhar arquivos de outros apps.", Toast.LENGTH_LONG).show()
      return
    }
    if (WebOrigin.isOwnAuthority(uri.authority, packageName)) {
      Toast.makeText(this, "O Cais não compartilha os próprios arquivos internos.", Toast.LENGTH_LONG).show()
      return
    }

    copying = true
    Toast.makeText(this, "Preparando arquivo…", Toast.LENGTH_SHORT).show()
    Thread {
      val outcome = runCatching { copySharedFile(uri) }
      main.post {
        copying = false
        outcome.onSuccess { shared ->
          if (pendingShare == null && !asking) {
            pendingShare = shared
            maybeAskShare()
          } else {
            queue.addLast(shared)
            Toast.makeText(this, "${shared.name} entrou na fila.", Toast.LENGTH_SHORT).show()
          }
        }.onFailure { error ->
          Toast.makeText(
            this,
            error.message ?: "Não foi possível ler o arquivo compartilhado.",
            Toast.LENGTH_LONG,
          ).show()
        }
      }
    }.start()
  }

  private fun copySharedFile(uri: Uri): SharedFile {
    val maximum = 2L * 1024 * 1024 * 1024
    val name = WebOrigin.sanitizeFileName(displayName(uri) ?: "arquivo")
    val reportedSize = queryLong(uri, OpenableColumns.SIZE)
    if (reportedSize != null && reportedSize > maximum) {
      throw IOException("Arquivo grande demais: o limite é 2 GB.")
    }
    if (reportedSize != null && reportedSize > 0 &&
      cacheDir.usableSpace < reportedSize + 16L * 1024 * 1024
    ) {
      throw IOException("Espaço insuficiente no aparelho para preparar o arquivo.")
    }

    val target = File(cacheDir, "share-${UUID.randomUUID()}-$name")
    try {
      val descriptor = contentResolver.openFileDescriptor(uri, "r")
        ?: throw IOException("O app de origem não liberou a leitura do arquivo.")
      descriptor.use { source ->
        FileInputStream(source.fileDescriptor).use { input ->
          FileOutputStream(target).use { output ->
            val buffer = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
              val read = input.read(buffer)
              if (read < 0) {
                break
              }
              total += read
              if (total > maximum) {
                throw IOException("Arquivo grande demais: o limite é 2 GB.")
              }
              output.write(buffer, 0, read)
            }
          }
        }
      }
      val mtime = queryLong(uri, "last_modified")?.let(::normalizeMtime)
        ?: System.currentTimeMillis()
      target.setLastModified(mtime)
      return SharedFile(name, target)
    } catch (error: Exception) {
      target.delete()
      throw error
    }
  }

  private fun normalizeMtime(raw: Long): Long {
    if (raw <= 0) {
      return System.currentTimeMillis()
    }
    return if (raw < 10_000_000_000L) raw * 1000 else raw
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

  private fun queryLong(uri: Uri, column: String): Long? {
    return try {
      contentResolver.query(uri, arrayOf(column), null, null, null)?.use { cursor ->
        val index = cursor.getColumnIndex(column)
        if (index >= 0 && cursor.moveToFirst() && !cursor.isNull(index)) {
          cursor.getLong(index)
        } else {
          null
        }
      }
    } catch (_: Exception) {
      null
    }
  }

  private fun maybeAskShare() {
    if (asking) {
      return
    }
    val share = pendingShare ?: return
    val origin = configuredOrigin ?: return
    val root = lastRoot ?: return
    if (!WebOrigin.sameOrigin(webView?.url, origin)) {
      return
    }

    if (lastReadOnly) {
      discardShare()
      Toast.makeText(this, "A pasta aberta é somente leitura; abra outra pasta.", Toast.LENGTH_LONG).show()
      return
    }

    asking = true
    val targetRoot = root
    val targetFolder = lastPath
    val targetPath = if (targetFolder.isEmpty()) targetRoot else "$targetRoot/$targetFolder"
    AlertDialog.Builder(this)
      .setTitle("Enviar para o Cais?")
      .setMessage(
        "${share.name}\n→ ${WebOrigin.hostLabel(origin)}\nPasta: $targetPath",
      )
      .setPositiveButton("Enviar") { _, _ ->
        asking = false
        startUpload(share, origin, targetRoot, targetFolder)
      }
      .setNegativeButton("Cancelar") { _, _ ->
        asking = false
        discardShare()
      }
      .setOnCancelListener {
        asking = false
        discardShare()
      }
      .show()
  }

  private fun startUpload(share: SharedFile, origin: String, root: String, path: String) {
    val uploader = ShareUploader(
      origin = origin,
      root = root,
      path = path,
      file = share.file,
      displayName = share.name,
      cookieProvider = { CookieManager.getInstance().getCookie(origin) },
      onProgress = { sent, total -> reportProgress(sent, total) },
    )
    activeUploader = uploader
    lastProgressStep = -1
    showProgress()

    Thread {
      try {
        uploader.upload()
        main.post { finishSuccess(share) }
      } catch (error: Exception) {
        main.post { finishFailure(error) }
      }
    }.start()
  }

  private fun showProgress() {
    progressDialog?.dismiss()
    val dialog = AlertDialog.Builder(this)
      .setTitle("Enviando arquivo")
      .setMessage("0%")
      .setNegativeButton("Cancelar") { _, _ ->
        activeUploader?.cancel()
        progressDialog?.setMessage("Cancelando…")
      }
      .setCancelable(false)
      .create()
    dialog.show()
    progressDialog = dialog
  }

  private fun reportProgress(sent: Long, total: Long) {
    if (total <= 0) {
      return
    }
    val percent = ((sent * 100) / total).toInt().coerceIn(0, 100)
    val step = percent / 5
    main.post {
      if (step != lastProgressStep && progressDialog != null) {
        lastProgressStep = step
        progressDialog?.setMessage("$percent%")
      }
    }
  }

  private fun finishSuccess(share: SharedFile) {
    progressDialog?.dismiss()
    progressDialog = null
    activeUploader = null
    share.file.delete()
    pendingShare = null
    lastProgressStep = -1
    Toast.makeText(this, "Enviado: ${share.name}", Toast.LENGTH_LONG).show()
    webView?.evaluateJavascript(
      "window.dispatchEvent(new Event('cais:native-refresh'));",
      null,
    )
    processQueue()
  }

  private fun finishFailure(error: Exception) {
    progressDialog?.dismiss()
    progressDialog = null
    activeUploader = null
    lastProgressStep = -1
    val cancelled = error.message == "Envio cancelado."
    AlertDialog.Builder(this)
      .setTitle(if (cancelled) "Envio cancelado" else "Não foi possível enviar")
      .setMessage(sanitize(error.message ?: "O servidor recusou o arquivo."))
      .setPositiveButton("Tentar de novo") { _, _ ->
        maybeAskShare()
      }
      .setNegativeButton("Descartar") { _, _ -> discardShare() }
      .setOnCancelListener { maybeAskShare() }
      .show()
  }

  private fun discardShare() {
    pendingShare?.file?.delete()
    pendingShare = null
    processQueue()
  }

  private fun processQueue() {
    if (pendingShare == null && !asking && queue.isNotEmpty()) {
      pendingShare = queue.removeFirst()
      maybeAskShare()
    }
  }

  private fun sanitize(raw: String): String {
    return raw.filter { character ->
      character.code == 0x0a || character.code == 0x09 ||
        (character.code in 0x20..0x7e) ||
        (character.code in 0xc0..0x24f)
    }.take(240)
  }

  private fun requestLocalNetworkOnce() {
    if (askedLocalNetwork) {
      return
    }
    askedLocalNetwork = true
    if (Build.VERSION.SDK_INT < 37 || applicationInfo.targetSdkVersion < 37) {
      return
    }
    // Constante por string: o compileSdk pode ser anterior ao Android 17.
    val permission = "android.permission.ACCESS_LOCAL_NETWORK"
    if (checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(arrayOf(permission), 37)
    }
  }
}
