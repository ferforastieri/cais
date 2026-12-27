package com.ferforastieri.cais.transfer

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Abre o instalador do Android para o APK baixado pelo próprio app.
 * O arquivo vem do FileProvider do expo-file-system e a permissão de
 * instalar apps desconhecidos é conferida antes de abrir o instalador.
 */
class CaisAppUpdateModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CaisAppUpdate")

    AsyncFunction("canInstallPackages") {
      val context = appContext.reactContext ?: return@AsyncFunction false
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.packageManager.canRequestPackageInstalls()
      } else {
        true
      }
    }

    AsyncFunction("openInstallSettings") {
      val context = appContext.reactContext
        ?: throw IllegalStateException("Contexto do app indisponível.")
      val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:${context.packageName}"),
        )
      } else {
        Intent(Settings.ACTION_SECURITY_SETTINGS)
      }
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
      true
    }

    AsyncFunction("installApk") { rawUri: String ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("Contexto do app indisponível.")
      val uri = Uri.parse(rawUri.trim())
      val expectedAuthority = "${context.packageName}.FileSystemFileProvider"
      if (uri.scheme != "content" || uri.authority != expectedAuthority) {
        throw IllegalArgumentException("URI de atualização inválida.")
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
        !context.packageManager.canRequestPackageInstalls()
      ) {
        throw IllegalStateException("Permissão para instalar atualizações não concedida.")
      }
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
      true
    }
  }
}
