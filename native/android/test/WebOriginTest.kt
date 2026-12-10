package com.ferforastieri.cais

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebOriginTest {
  @Test
  fun comparesSchemeHostAndPortExactly() {
    assertTrue(WebOrigin.sameOrigin("https://cais.example.com", "https://CAIS.example.com:443/"))
    assertTrue(WebOrigin.sameOrigin("http://127.0.0.1:8787", "http://127.0.0.1:8787/pasta"))
    assertFalse(WebOrigin.sameOrigin("https://cais.example.com", "https://cais.example.com:8443"))
    assertFalse(WebOrigin.sameOrigin("https://cais.example.com", "https://evil.example"))
    assertFalse(WebOrigin.sameOrigin("https://cais.example.com", "http://cais.example.com"))
    assertFalse(WebOrigin.sameOrigin("http://127.0.0.1", "http://127.0.0.1.evil.com"))
    assertFalse(WebOrigin.sameOrigin("http://localhost", "http://localhost.evil.com"))
    assertFalse(WebOrigin.sameOrigin("https://evil.example", null))
  }

  @Test
  fun rejectsOriginsThatAreNotHttp() {
    assertNull(WebOrigin.originOf("file:///etc/passwd"))
    assertNull(WebOrigin.originOf("javascript:alert(1)"))
    assertNull(WebOrigin.originOf("https://user:pass@cais.example.com"))
    assertNull(WebOrigin.originOf(""))
  }

  @Test
  fun acceptsOnlyHttpsOrLoopbackHttpFromDebug() {
    assertTrue(WebOrigin.isAllowedServer("https://cais.example.com", false))
    assertTrue(WebOrigin.isAllowedServer("http://127.0.0.1:8787", true))
    assertTrue(WebOrigin.isAllowedServer("http://localhost:8787", true))
    assertFalse(WebOrigin.isAllowedServer("http://127.0.0.1:8787", false))
    assertFalse(WebOrigin.isAllowedServer("http://127.0.0.1.evil.com", true))
    assertFalse(WebOrigin.isAllowedServer("http://evil.example", true))
    assertFalse(WebOrigin.isAllowedServer("https://cais.example.com/subpasta", false))
    assertFalse(WebOrigin.isAllowedServer("https://cais.example.com?x=1", false))
    assertFalse(WebOrigin.isAllowedServer("https://user:pass@cais.example.com", false))
  }

  @Test
  fun recognizesOnlyTheBundledUiAsLocal() {
    assertTrue(WebOrigin.isLocalUi("http://tauri.localhost/"))
    assertTrue(WebOrigin.isLocalUi("https://tauri.localhost/"))
    assertTrue(WebOrigin.isLocalUi("tauri://localhost"))
    assertFalse(WebOrigin.isLocalUi("https://cais.example.com"))
    assertFalse(WebOrigin.isLocalUi("http://localhost:8787"))
    assertFalse(WebOrigin.isLocalUi("http://tauri.localhost:8787/"))
    assertFalse(WebOrigin.isLocalUi("tauri://evil.example"))
    assertFalse(WebOrigin.isLocalUi(null))
  }

  @Test
  fun reducesDisplayNameToASingleSafeComponent() {
    assertEquals("b.txt", WebOrigin.sanitizeFileName("a/b.txt"))
    assertEquals("b.txt", WebOrigin.sanitizeFileName("a\\b.txt"))
    assertEquals("passwd", WebOrigin.sanitizeFileName("../../etc/passwd"))
    assertEquals("arquivo", WebOrigin.sanitizeFileName(".."))
    assertEquals("arquivo", WebOrigin.sanitizeFileName("."))
    assertEquals("arquivo", WebOrigin.sanitizeFileName(""))
    assertEquals("a_b_c_.txt", WebOrigin.sanitizeFileName("a:b?c*.txt"))
    assertEquals("a_b", WebOrigin.sanitizeFileName("a\u0000b"))
    assertEquals(120, WebOrigin.sanitizeFileName("x".repeat(500)).length)
  }

  @Test
  fun rejectsTheAppsOwnProviders() {
    assertTrue(WebOrigin.isOwnAuthority("com.ferforastieri.cais.fileprovider", "com.ferforastieri.cais"))
    assertTrue(WebOrigin.isOwnAuthority("com.ferforastieri.cais", "com.ferforastieri.cais"))
    assertFalse(WebOrigin.isOwnAuthority("com.exemplo.provider", "com.ferforastieri.cais"))
    assertFalse(WebOrigin.isOwnAuthority(null, "com.ferforastieri.cais"))
  }

  @Test
  fun showsHostWithoutTheDefaultPort() {
    assertEquals("cais.example.com", WebOrigin.hostLabel("https://cais.example.com:443"))
    assertEquals("cais.example.com:8443", WebOrigin.hostLabel("https://cais.example.com:8443"))
    assertEquals("127.0.0.1:8787", WebOrigin.hostLabel("http://127.0.0.1:8787"))
  }
}
