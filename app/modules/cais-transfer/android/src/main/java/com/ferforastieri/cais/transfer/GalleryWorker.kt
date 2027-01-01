package com.ferforastieri.cais.transfer

import android.content.Context
import android.os.Build
import android.provider.MediaStore
import androidx.work.*
import java.util.concurrent.TimeUnit

class GalleryWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  companion object {
    private const val NAME = "cais-gallery"
    private const val SYNC = "$NAME-sync"

    private fun store(context: Context) = context.getSharedPreferences(NAME, Context.MODE_PRIVATE)

    private fun allowed(context: Context): Boolean {
      fun granted(permission: String) = context.checkSelfPermission("android.permission.$permission") == 0
      return if (Build.VERSION.SDK_INT < 33) granted("READ_EXTERNAL_STORAGE")
      else (granted("READ_MEDIA_IMAGES") && granted("READ_MEDIA_VIDEO")) ||
        (Build.VERSION.SDK_INT >= 34 && granted("READ_MEDIA_VISUAL_USER_SELECTED"))
    }

    @Synchronized
    fun configure(context: Context, active: Boolean) {
      if (Build.VERSION.SDK_INT < 24) return
      val prefs = store(context)
      if (!active || !allowed(context)) {
        prefs.edit().clear().apply()
        val manager = WorkManager.getInstance(context)
        listOf(NAME, "$NAME-0", "$NAME-1", SYNC).forEach { manager.cancelUniqueWork(it) }
        return
      }
      prefs.edit().putBoolean("active", true).apply()
      arm(context, prefs.getInt("slot", 0))
    }

    @Synchronized
    fun consume(context: Context): Boolean {
      val prefs = store(context)
      val changed = prefs.getLong("changed", 0)
      prefs.edit().remove("changed").apply()
      return changed > 0 && prefs.getBoolean("active", false)
    }

    // Alternate two unique names so the successor can listen before this worker exits.
    private fun arm(context: Context, slot: Int) {
      val constraints = Constraints.Builder()
      listOf(MediaStore.Images.Media.INTERNAL_CONTENT_URI, MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
        MediaStore.Video.Media.INTERNAL_CONTENT_URI, MediaStore.Video.Media.EXTERNAL_CONTENT_URI)
        .forEach { constraints.addContentUriTrigger(it, true) }
      constraints.setTriggerContentUpdateDelay(3, TimeUnit.SECONDS)
        .setTriggerContentMaxDelay(15, TimeUnit.SECONDS)
      val request = OneTimeWorkRequest.Builder(GalleryWorker::class.java)
        .setInputData(workDataOf("slot" to slot)).setConstraints(constraints.build()).build()
      WorkManager.getInstance(context).enqueueUniqueWork("$NAME-$slot", ExistingWorkPolicy.KEEP, request)
    }

    @Synchronized
    private fun trigger(context: Context, slot: Int) {
      val prefs = store(context)
      if (!prefs.getBoolean("active", false) || prefs.getInt("slot", 0) != slot) return
      if (!allowed(context)) return configure(context, false)
      prefs.edit().putLong("changed", System.currentTimeMillis()).putInt("slot", 1-slot).apply()
      arm(context, 1-slot)
      val manager = WorkManager.getInstance(context)
      // Coalesce bursts into at most one waiting successor behind the active Expo runner.
      val jobs = manager.getWorkInfosForUniqueWork(SYNC).get()
      if (jobs.any { it.state == WorkInfo.State.BLOCKED || it.state == WorkInfo.State.ENQUEUED }) return
      val runner = Class.forName("expo.modules.backgroundtask.BackgroundTaskWork").asSubclass(ListenableWorker::class.java)
      val request = OneTimeWorkRequest.Builder(runner)
        .setInputData(workDataOf("appScopeKey" to context.packageName))
        .setInitialDelay(2, TimeUnit.SECONDS).build()
      val policy = if (jobs.any { it.state == WorkInfo.State.RUNNING }) ExistingWorkPolicy.APPEND_OR_REPLACE else ExistingWorkPolicy.KEEP
      manager.enqueueUniqueWork(SYNC, policy, request).result.get()
    }
  }

  override fun doWork(): Result {
    if (!isStopped) trigger(applicationContext, inputData.getInt("slot", -1))
    return Result.success()
  }
}
