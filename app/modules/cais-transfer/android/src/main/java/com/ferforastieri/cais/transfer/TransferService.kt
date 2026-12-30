package com.ferforastieri.cais.transfer

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile

/**
 * Serviço em primeiro plano que envia a fila de transferências.
 *
 * Continua rodando com a tela apagada, o app em segundo plano ou a tarefa
 * removida dos recentes (sujeito às restrições de bateria do fabricante).
 * O estado de cada envio fica persistido em SharedPreferences e o servidor
 * informa o offset já confirmado, então um reinício do processo retoma do
 * ponto correto em vez de começar de novo.
 */
class TransferService : Service() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val workers = mutableMapOf<String, Thread>()
  private var latestStartId = 0
  @Volatile private var stopping = false
  private val notificationManager by lazy {
    getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    createChannels()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    latestStartId = startId
    if (workers.isEmpty()) {
      startForegroundWith(progressNotification("Preparando envio…", null, indeterminate = true))
    }
    processQueue()
    return if (workers.isEmpty()) START_NOT_STICKY else START_STICKY
  }

  override fun onDestroy() {
    stopping = true
    workers.values.forEach { it.interrupt() }
    workers.clear()
    super.onDestroy()
  }

  // Only the main thread claims jobs and releases slots.
  private fun processQueue() {
    if (stopping) return
    val pending = JobStore.pending(this)
    for (job in pending) {
      if (workers.size >= MAX_PARALLEL_UPLOADS) break
      if (workers.containsKey(job.id)) continue
      val worker = Thread({
        try {
          uploadJob(job)
        } catch (error: Exception) {
          if (!stopping && !isCancelled(job.id)) {
            Log.e(TAG, "envio interrompido", error)
            failJob(job, "O envio foi interrompido. Tente novamente.")
          }
        } finally {
          mainHandler.post {
            workers.remove(job.id)
            processQueue()
          }
        }
      }, "cais-transfer")
      workers[job.id] = worker
      worker.start()
    }
    if (workers.isEmpty() && stopSelfResult(latestStartId)) stopForegroundCompat()
  }

  private fun uploadJob(initial: TransferJob) {
    val job = JobStore.find(this, initial.id) ?: return
    if (job.status == "cancelled") return
    val now = System.currentTimeMillis()
    val active = JobStore.update(this, job.id) {
      it.copy(status = "uploading", error = null, updatedAt = now)
    } ?: return
    emit(active)
    updateProgress(active, active.bytesSent)

    val file = File(uriToPath(active.filePath))
    if (!file.isFile) {
      failJob(active, "O arquivo original não está mais disponível.")
      return
    }
    if (file.length() != active.size) {
      failJob(active, "O arquivo mudou de tamanho antes do envio.")
      return
    }

    val status = withRetry(active, "Consultando servidor…") {
      TransferHttp.fetchStatus(active.serverUrl, active.token, active.id, active.transferAccess())
    } ?: return
    if (isCancelled(active.id)) return
    if (status.status == "ready" || status.status == "received") {
      completeJob(active)
      return
    }
    if (status.status != "uploading") {
      failJob(active, "A transferência não está mais disponível no servidor.")
      return
    }

    var offset = status.offset.coerceIn(0L, active.size)
    if (offset != active.bytesSent) {
      val aligned = JobStore.update(this, active.id) {
        it.copy(bytesSent = offset, updatedAt = System.currentTimeMillis())
      } ?: return
      emit(aligned)
    }

    var retries = 0
    try {
      RandomAccessFile(file, "r").use { source ->
        while (offset < active.size) {
          if (isCancelled(active.id) || stopping) return
          source.seek(offset)
          val remaining = active.size - offset
          val length = minOf(CHUNK_BYTES.toLong(), remaining).toInt()
          val buffer = ByteArray(length)
          source.readFully(buffer)

          var chunkDone = false
          while (!chunkDone) {
            if (isCancelled(active.id) || stopping) return
            try {
              val serverOffset = TransferHttp.uploadChunk(
                active.serverUrl,
                active.token,
                active.id,
                offset,
                buffer,
                length,
                active.transferAccess(),
              )
              offset = serverOffset.coerceIn(offset, active.size)
              retries = 0
              chunkDone = true
            } catch (mismatch: OffsetMismatchException) {
              offset = mismatch.offset.coerceIn(0L, active.size)
              retries = 0
              chunkDone = true
            } catch (error: TransferHttpException) {
              if (!error.retryable) {
                handleTerminalHttpError(active, error)
                return
              }
              retries += 1
              if (!waitBeforeRetry(active, offset, error.message ?: "Falha temporária", retries)) return
            } catch (error: IOException) {
              retries += 1
              if (!waitBeforeRetry(active, offset, "Sem conexão com o Cais…", retries)) return
            }
          }

          val updated = JobStore.update(this, active.id) {
            it.copy(
              status = "uploading",
              bytesSent = offset,
              error = null,
              updatedAt = System.currentTimeMillis(),
            )
          } ?: return
          emit(updated)
          updateProgress(updated, offset)
        }
      }
    } catch (error: IOException) {
      failJob(active, "Não foi possível ler o arquivo para envio.")
      return
    }

    if (isCancelled(active.id) || stopping) return
    val completed = withRetry(active, "Concluindo envio…") {
      TransferHttp.complete(active.serverUrl, active.token, active.id, active.transferAccess())
      true
    } ?: return
    if (completed) {
      completeJob(active)
    }
  }

  private fun handleTerminalHttpError(job: TransferJob, error: TransferHttpException) {
    if (error.accessBlocked) {
      failJob(job, error.message ?: "O Cloudflare Access bloqueou o acesso.")
      return
    }
    val message = when (error.statusCode) {
      401, 403 -> "Sessão expirada. Entre no Cais novamente."
      410 -> "A transferência expirou. Envie o arquivo de novo."
      else -> error.message ?: "O servidor recusou a transferência."
    }
    failJob(job, message)
  }

  private fun <T> withRetry(job: TransferJob, waitingText: String, action: () -> T): T? {
    var retries = 0
    while (!stopping) {
      if (isCancelled(job.id)) return null
      try {
        return action()
      } catch (error: TransferHttpException) {
        if (!error.retryable) {
          handleTerminalHttpError(job, error)
          return null
        }
        retries += 1
        if (!waitBeforeRetry(job, job.bytesSent, error.message ?: waitingText, retries)) return null
      } catch (error: IOException) {
        retries += 1
        if (!waitBeforeRetry(job, job.bytesSent, "Sem conexão com o Cais…", retries)) return null
      }
    }
    return null
  }

  /** Espera com backoff crescente; devolve false se cancelado ou se o serviço parou. */
  private fun waitBeforeRetry(job: TransferJob, offset: Long, message: String, attempt: Int): Boolean {
    val waiting = JobStore.update(this, job.id) {
      it.copy(
        status = "waiting",
        bytesSent = offset,
        error = message,
        updatedAt = System.currentTimeMillis(),
      )
    }
    if (waiting != null) {
      emit(waiting)
      startForegroundWith(progressNotification(message, waiting.fileName, indeterminate = false, offset = offset, size = waiting.size))
    }
    val exponent = minOf(attempt, 5)
    val delayMs = minOf(30_000L, 1_000L shl exponent)
    var waited = 0L
    while (waited < delayMs) {
      if (isCancelled(job.id) || stopping) return false
      try {
        Thread.sleep(500)
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
        return false
      }
      waited += 500
    }
    if (isCancelled(job.id)) return false
    JobStore.update(this, job.id) {
      it.copy(status = "uploading", updatedAt = System.currentTimeMillis())
    }
    return true
  }

  private fun isCancelled(id: String): Boolean = JobStore.find(this, id)?.status == "cancelled"

  private fun completeJob(job: TransferJob) {
    val now = System.currentTimeMillis()
    val done = JobStore.update(this, job.id) {
      it.copy(
        status = "completed",
        bytesSent = it.size,
        error = null,
        updatedAt = now,
        completedAt = now,
      )
    } ?: return
    if (!stopping) {
      try {
        File(uriToPath(done.filePath)).delete()
      } catch (_: Exception) {
        // Limpeza best-effort do arquivo temporário de envio.
      }
    }
    JobStore.find(this, job.id)?.let { clean ->
      emit(clean)
      postAlertNotification(clean, success = true)
    }
  }

  private fun failJob(job: TransferJob, message: String) {
    val failed = JobStore.update(this, job.id) {
      it.copy(
        status = "failed",
        error = message,
        updatedAt = System.currentTimeMillis(),
      )
    } ?: return
    emit(failed)
    postAlertNotification(failed, success = false)
  }

  private fun emit(job: TransferJob) {
    CaisTransferModule.emitTransferEvent(
      mapOf(
        "id" to job.id,
        "fileName" to job.fileName,
        "targetName" to job.targetName,
        "size" to job.size.toDouble(),
        "bytesSent" to job.bytesSent.toDouble(),
        "status" to job.status,
        "error" to (job.error ?: ""),
        "updatedAt" to job.updatedAt.toDouble(),
      )
    )
  }

  private fun updateProgress(job: TransferJob, offset: Long) {
    if (stopping) return
    val notification = progressNotification(
      job.fileName,
      job.targetName,
      indeterminate = false,
      offset = offset,
      size = job.size,
    )
    startForegroundWith(notification)
  }

  private fun startForegroundWith(notification: Notification) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(
          NOTIFICATION_PROGRESS_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
        )
      } else {
        startForeground(NOTIFICATION_PROGRESS_ID, notification)
      }
    } catch (error: Exception) {
      Log.w(TAG, "não foi possível atualizar a notificação do serviço", error)
    }
  }

  private fun stopForegroundCompat() {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        stopForeground(STOP_FOREGROUND_REMOVE)
      } else {
        @Suppress("DEPRECATION")
        stopForeground(true)
      }
    } catch (_: Exception) {
      // Serviço já encerrado.
    }
  }

  private fun progressNotification(
    text: String,
    fileName: String?,
    indeterminate: Boolean,
    offset: Long = 0,
    size: Long = 0,
  ): Notification {
    val builder = newBuilder(CHANNEL_PROGRESS)
      .setSmallIcon(R.drawable.ic_cais_transfer)
      .setContentTitle("Cais")
      .setContentText(if (fileName != null) "$text $fileName" else text)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setContentIntent(openAppIntent())
    if (indeterminate || size <= 0) {
      builder.setProgress(0, 0, true)
    } else {
      val percent = ((offset.coerceIn(0, size) * 100) / size).toInt()
      builder.setProgress(100, percent, false)
    }
    return builder.build()
  }

  private fun postAlertNotification(job: TransferJob, success: Boolean) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      val granted = checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
        android.content.pm.PackageManager.PERMISSION_GRANTED
      if (!granted) return
    }
    val title = if (success) "Arquivo enviado" else "Falha no envio"
    val body = if (success) {
      "${job.fileName} chegou em ${job.targetName}"
    } else {
      "${job.fileName}: ${job.error ?: "não foi possível enviar"}"
    }
    val builder = newBuilder(CHANNEL_ALERTS)
      .setSmallIcon(R.drawable.ic_cais_transfer)
      .setContentTitle(title)
      .setContentText(body)
      .setAutoCancel(true)
      .setContentIntent(openAppIntent())
    val notification = builder.build()
    val id = NOTIFICATION_ALERT_BASE + (job.id.hashCode() and 0x0FFF)
    try {
      notificationManager.notify(id, notification)
    } catch (error: SecurityException) {
      Log.w(TAG, "notificação de alerta sem permissão", error)
    }
  }

  private fun openAppIntent(): PendingIntent? {
    val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return null
    launch.flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or
      (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
    return PendingIntent.getActivity(this, 0, launch, flags)
  }

  private fun newBuilder(channelId: String): Notification.Builder {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, channelId)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this).setPriority(Notification.PRIORITY_LOW)
    }
  }

  private fun createChannels() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val progress = NotificationChannel(
      CHANNEL_PROGRESS,
      "Progresso de envio",
      NotificationManager.IMPORTANCE_LOW,
    ).apply {
      description = "Mostra os arquivos que o Cais está enviando em segundo plano."
      setShowBadge(false)
    }
    val alerts = NotificationChannel(
      CHANNEL_ALERTS,
      "Arquivos enviados",
      NotificationManager.IMPORTANCE_DEFAULT,
    ).apply {
      description = "Avisa quando um arquivo termina de chegar a outro aparelho."
    }
    notificationManager.createNotificationChannel(progress)
    notificationManager.createNotificationChannel(alerts)
  }

  private fun uriToPath(raw: String): String {
    if (!raw.startsWith("file://")) return raw
    return Uri.parse(raw).path ?: raw.removePrefix("file://")
  }

  companion object {
    private const val MAX_PARALLEL_UPLOADS = 2
    private const val TAG = "CaisTransfer"
    const val CHANNEL_PROGRESS = "cais_transfer_progress"
    const val CHANNEL_ALERTS = "cais_transfer_alerts"
    const val NOTIFICATION_PROGRESS_ID = 9101
    const val NOTIFICATION_ALERT_BASE = 9200
    const val CHUNK_BYTES = 4 * 1024 * 1024

    fun start(context: Context) {
      val intent = Intent(context, TransferService::class.java)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
    }
  }
}
