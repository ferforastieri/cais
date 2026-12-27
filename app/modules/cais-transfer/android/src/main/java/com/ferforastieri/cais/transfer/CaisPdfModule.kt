package com.ferforastieri.cais.transfer

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.UUID

/**
 * Renderiza páginas de PDF localmente no Android usando o PdfRenderer do
 * sistema, sem abrir outro aplicativo nem enviar o arquivo para fora.
 */
class CaisPdfModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CaisPdf")

    AsyncFunction("renderPdf") { filePath: String, maxPages: Int ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("Contexto do app indisponível.")
      val cleanPath = filePath.removePrefix("file://")
      val source = File(cleanPath)
      if (!source.isFile) throw IllegalArgumentException("Arquivo PDF não encontrado.")
      val limit = if (maxPages <= 0) 50 else maxPages.coerceAtMost(100)
      val outputDir = File(context.cacheDir, "pdf-pages/${UUID.randomUUID()}")
      outputDir.mkdirs()
      val pages = JSONArray()
      var pageCount = 0
      try {
        ParcelFileDescriptor.open(source, ParcelFileDescriptor.MODE_READ_ONLY).use { descriptor ->
          PdfRenderer(descriptor).use { renderer ->
            pageCount = renderer.pageCount
            val total = minOf(pageCount, limit)
            for (index in 0 until total) {
              renderer.openPage(index).use { page ->
                val targetWidth = 1190
                val ratio = page.height.toFloat() / page.width.toFloat().coerceAtLeast(1f)
                val targetHeight = (targetWidth * ratio).toInt().coerceAtLeast(1)
                val bitmap = Bitmap.createBitmap(targetWidth, targetHeight, Bitmap.Config.ARGB_8888)
                bitmap.eraseColor(Color.WHITE)
                page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                val output = File(outputDir, "page-${index + 1}.png")
                FileOutputStream(output).use { stream ->
                  bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream)
                }
                bitmap.recycle()
                val pageInfo = JSONObject()
                pageInfo.put("uri", "file://${output.absolutePath}")
                pageInfo.put("width", targetWidth)
                pageInfo.put("height", targetHeight)
                pages.put(pageInfo)
              }
            }
          }
        }
      } catch (error: Exception) {
        outputDir.deleteRecursively()
        throw error
      }
      val result = JSONObject()
      result.put("pages", pages)
      result.put("pageCount", pageCount)
      result.toString()
    }
  }
}
