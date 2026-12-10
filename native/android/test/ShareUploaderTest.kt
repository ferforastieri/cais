package com.ferforastieri.cais

import java.io.File
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ShareUploaderTest {
  private lateinit var server: MockWebServer
  private lateinit var origin: String
  private val completeMethod = AtomicReference<String?>(null)
  private val completeLength = AtomicLong(-1)
  private val patchCalls = AtomicInteger(0)
  private val renewCalls = AtomicInteger(0)
  private val uploaded = StringBuilder()
  private var failFirstPatch = false
  private var statusOffset = 0
  private var serverOffset = 0

  @Before
  fun startServer() {
    server = MockWebServer()
    server.dispatcher =
      object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse {
          val path = request.path.orEmpty()
          return when {
            path == "/api/auth/csrf" -> json(200, """{"csrf_token":"token-1"}""")
            path == "/api/auth/renew" -> {
              renewCalls.incrementAndGet()
              json(200, """{"authenticated":true}""")
            }
            path.startsWith("/api/roots/") ->
              json(200, """{"upload_id":"up-1","offset":0}""")
            path == "/api/uploads/up-1/complete" -> {
              completeMethod.set(request.method)
              completeLength.set(request.body.size)
              json(200, """{"path":"root/a.txt"}""")
            }
            path == "/api/uploads/up-1" && request.method == "GET" ->
              json(200, """{"upload_id":"up-1","offset":$statusOffset}""")
            path == "/api/uploads/up-1" -> {
              val call = patchCalls.incrementAndGet()
              if (failFirstPatch && call == 1) {
                statusOffset = 2
                serverOffset = 2
                return json(503, """{"error":"temporario"}""")
              }
              val body = request.body.readByteArray()
              uploaded.append(String(body, StandardCharsets.UTF_8))
              serverOffset += body.size
              json(200, """{"upload_id":"up-1","offset":$serverOffset}""")
            }
            else -> MockResponse().setResponseCode(404)
          }
        }
      }
    server.start()
    origin = server.url("/").toString().trimEnd('/')
  }

  @After
  fun stopServer() {
    server.shutdown()
  }

  @Test
  fun sendsEmptyBodyToCompleteAndRenewsFirst() {
    val file = tempFile("conteudo do arquivo")
    val uploader =
      ShareUploader(
        origin = origin,
        root = "root",
        path = "",
        file = file,
        displayName = "a.txt",
        cookieProvider = { "session=abc" },
      )

    val result = uploader.upload()

    assertEquals("a.txt", result)
    assertEquals("POST", completeMethod.get())
    assertEquals(0L, completeLength.get())
    assertEquals("conteudo do arquivo", uploaded.toString())
    assertEquals(1, renewCalls.get())
    assertTrue(file.delete())
  }

  @Test
  fun retriesTransientChunkFailureKeepingTheOffset() {
    failFirstPatch = true
    val file = tempFile("retry")
    val uploader =
      ShareUploader(
        origin = origin,
        root = "root",
        path = "pasta",
        file = file,
        displayName = "b.txt",
        cookieProvider = { "session=abc" },
      )

    uploader.upload()

    assertEquals(2, patchCalls.get())
    assertEquals("try", uploaded.toString())
    assertTrue(file.delete())
  }

  @Test(expected = IOException::class)
  fun refusesToUploadWithoutSession() {
    val file = tempFile("x")
    try {
      ShareUploader(
        origin = origin,
        root = "root",
        path = "",
        file = file,
        displayName = "x.txt",
        cookieProvider = { null },
      ).upload()
    } finally {
      file.delete()
    }
  }

  private fun tempFile(content: String): File {
    val file = File.createTempFile("cais-share-", ".txt")
    file.writeText(content)
    return file
  }

  private fun json(status: Int, body: String): MockResponse =
    MockResponse()
      .setResponseCode(status)
      .addHeader("Content-Type", "application/json")
      .setBody(body)
}
