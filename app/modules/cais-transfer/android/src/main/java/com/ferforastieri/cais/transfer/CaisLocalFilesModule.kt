package com.ferforastieri.cais.transfer

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.provider.Settings
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.nio.file.Files

class CaisLocalFilesModule : Module() {
  private val mutationLock = Any()
  private val trashName = ".Cais-Lixeira"

  override fun definition() = ModuleDefinition {
    Name("CaisLocalFiles")
    AsyncFunction("watchGallery") { active: Boolean -> GalleryWorker.configure(requireNotNull(appContext.reactContext), active) }
    Function("consumeChange") { GalleryWorker.consume(requireNotNull(appContext.reactContext)) }

    Function("supported") { Build.VERSION.SDK_INT >= Build.VERSION_CODES.O }
    Function("authorized") { authorized() }

    Function("shouldExplainAccess") {
      val context = appContext.reactContext ?: return@Function false
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || authorized()) return@Function false
      val prefs = context.getSharedPreferences("cais-local-files", 0)
      if (prefs.getBoolean("intro-shown", false)) return@Function false
      prefs.edit().putBoolean("intro-shown", true).apply()
      true
    }

    AsyncFunction("requestAccess") {
      val activity = appContext.currentActivity
        ?: throw IllegalStateException("Tela do app indisponível.")
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !authorized()) {
        try {
          activity.startActivity(Intent(
            Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
            Uri.fromParts("package", activity.packageName, null),
          ))
        } catch (_: ActivityNotFoundException) {
          activity.startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
        }
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("volume") {
      if (!authorized()) return@AsyncFunction null
      val stats = StatFs(root().path)
      mapOf("free" to stats.availableBytes.toDouble(), "total" to stats.totalBytes.toDouble())
    }

    AsyncFunction("list") { relative: String ->
      withLocalError {
        val folder = resolve(relative)
        require(folder.isDirectory) { "A pasta não está disponível." }
        val children = folder.listFiles() ?: error("Não foi possível listar a pasta.")
        children.mapNotNull { child ->
          val path = if (relative.isEmpty()) child.name else "$relative/${child.name}"
          val safe = runCatching { resolve(path) }.getOrNull() ?: return@mapNotNull null
          if (!safe.isFile && !safe.isDirectory) return@mapNotNull null
          mapOf(
            "name" to safe.name,
            "path" to path,
            "directory" to safe.isDirectory,
            "modified_ms" to safe.lastModified().takeIf { it > 0 },
            "size" to safe.length().toDouble(),
            "uri" to Uri.fromFile(safe).toString(),
          )
        }.filter { !(it["name"] as String).startsWith(".cais-copy-") }
      }
    }

    AsyncFunction("mutate") Coroutine { operation: String, source: String?, directory: String, name: String? ->
      withContext(Dispatchers.IO) {
        synchronized(mutationLock) {
          withLocalError {
            val folder = resolve(directory)
            require(folder.isDirectory) { "A pasta de destino não está disponível." }
            when (operation) {
              "mkdir" -> Files.createDirectory(child(directory, name).toPath())
              "rename", "move", "copy", "trash" -> {
                require(!source.isNullOrEmpty()) { "Selecione um arquivo ou uma pasta." }
                val item = resolve(source)
                require(item.exists() && !source.equals(trashName, ignoreCase = true) &&
                  !source.equals("Android", ignoreCase = true)) { "Item indisponível." }
                if (operation == "trash") {
                  require(!source.startsWith("$trashName/", ignoreCase = true)) { "O item já está na lixeira." }
                  val trash = resolve(trashName)
                  if (!trash.exists()) Files.createDirectory(trash.toPath())
                  val slot = Files.createTempDirectory(trash.toPath(), "item-")
                  try {
                    Files.move(item.toPath(), slot.resolve(item.name))
                  } catch (failure: Exception) {
                    runCatching { Files.delete(slot) }
                    throw failure
                  }
                } else {
                  val target = child(directory, name ?: item.name)
                  require(!target.path.startsWith(item.path + File.separator)) {
                    "Escolha uma pasta fora do item selecionado."
                  }
                  require(!target.exists()) { "Já existe um item com esse nome." }
                  if (operation == "copy") copy(item, target)
                  else Files.move(item.toPath(), target.toPath())
                }
              }
              else -> error("Operação inválida.")
            }
          }
        }
        Unit
      }
    }
  }

  private fun authorized(): Boolean = when {
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> Environment.isExternalStorageManager()
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ->
      appContext.reactContext?.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
        PackageManager.PERMISSION_GRANTED
    else -> false
  }

  private fun root() = Environment.getExternalStorageDirectory().canonicalFile

  private fun resolve(relative: String): File {
    check(authorized()) { "Autorize o acesso ao armazenamento nas configurações." }
    val root = root()
    if (relative.isEmpty()) return root
    val parts = relative.split('/')
    require(parts.none { it.isEmpty() || it == "." || it == ".." || '\u0000' in it }) {
      "Caminho inválido."
    }
    require(!parts.first().equals("Android", ignoreCase = true) || parts.size == 1 ||
      parts[1].lowercase() !in setOf("data", "obb", "sandbox")) { "Pasta protegida pelo Android." }
    val path = File(root, relative)
    require(path.canonicalFile == path && path.path.startsWith(root.path + File.separator)) {
      "Caminho fora do armazenamento autorizado."
    }
    return path
  }

  private fun child(directory: String, name: String?): File {
    require(!name.isNullOrBlank() && '/' !in name && '\\' !in name &&
      !name.startsWith(".cais-copy-") && !name.equals(trashName, ignoreCase = true)) { "Nome inválido." }
    return resolve(listOf(directory, name).filter { it.isNotEmpty() }.joinToString("/"))
  }

  private fun copy(source: File, target: File) {
    val staging = Files.createTempDirectory(target.parentFile!!.toPath(), ".cais-copy-").toFile()
    try {
      val output = File(staging, "item")
      copyTree(source, output)
      Files.move(output.toPath(), target.toPath())
    } finally {
      Files.walk(staging.toPath()).use { paths ->
        paths.sorted(Comparator.reverseOrder()).forEach { Files.deleteIfExists(it) }
      }
    }
  }

  private fun copyTree(source: File, target: File) {
    resolve(source.relativeTo(root()).invariantSeparatorsPath)
    if (source.isDirectory) {
      Files.createDirectory(target.toPath())
      val children = source.listFiles() ?: error("Não foi possível ler a pasta de origem.")
      children.forEach { copyTree(it, File(target, it.name)) }
    } else {
      require(source.isFile) { "Arquivo indisponível." }
      source.inputStream().use { input ->
        target.outputStream().use { output -> input.copyTo(output, 256 * 1024) }
      }
    }
  }

  // Native IO exceptions can include absolute paths. Keep them out of the JS error.
  private fun <T> withLocalError(block: () -> T): T = try {
    block()
  } catch (_: java.nio.file.FileAlreadyExistsException) {
    error("Já existe um item com esse nome.")
  } catch (_: java.io.IOException) {
    error("Não foi possível acessar ou gravar o item.")
  } catch (_: SecurityException) {
    error("Acesso ao armazenamento não autorizado.")
  }
}
