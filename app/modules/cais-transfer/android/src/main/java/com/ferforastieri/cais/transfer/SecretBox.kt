package com.ferforastieri.cais.transfer

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Cifra os segredos do Cloudflare Access em repouso com uma chave do Android
 * Keystore. O token de serviço nunca fica em texto plano no SharedPreferences
 * da fila de envio em segundo plano.
 */
object SecretBox {
  private const val KEYSTORE = "AndroidKeyStore"
  private const val ALIAS = "cais_transfer_access_v1"
  private const val TRANSFORMATION = "AES/GCM/NoPadding"
  private const val IV_BYTES = 12
  private const val TAG_BITS = 128

  @Synchronized
  private fun key(): SecretKey {
    val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
    val existing = store.getKey(ALIAS, null) as? SecretKey
    if (existing != null) return existing
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
    val spec = KeyGenParameterSpec.Builder(
      ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .build()
    generator.init(spec)
    return generator.generateKey()
  }

  @Synchronized
  fun encrypt(plain: String): String {
    if (plain.isEmpty()) return ""
    return try {
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, key())
      val encrypted = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
      val iv = Base64.encodeToString(cipher.iv, Base64.NO_WRAP)
      val body = Base64.encodeToString(encrypted, Base64.NO_WRAP)
      "$iv:$body"
    } catch (_: Exception) {
      ""
    }
  }

  @Synchronized
  fun decrypt(encoded: String): String {
    if (encoded.isBlank()) return ""
    return try {
      val separator = encoded.indexOf(':')
      if (separator <= 0) return ""
      val iv = Base64.decode(encoded.substring(0, separator), Base64.NO_WRAP)
      val body = Base64.decode(encoded.substring(separator + 1), Base64.NO_WRAP)
      if (iv.size != IV_BYTES) return ""
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, iv))
      String(cipher.doFinal(body), Charsets.UTF_8)
    } catch (_: Exception) {
      ""
    }
  }
}
