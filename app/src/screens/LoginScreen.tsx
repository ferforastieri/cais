import { Nuvem } from '../components/Nuvem'
import { Ionicons } from '@expo/vector-icons'
import { useMemo, useState } from 'react'
import { Image, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import { CheckboxRow, Field, Notice, PasswordField, PrimaryButton } from '../components/ui'
import { radii, spacing, fonts, type AppColors } from '../theme'
import { useAppTheme } from '../ThemeProvider'

type Props = {
  busy: boolean
  error: string | null
  initialServerUrl?: string
  onLogin: (serverUrl: string, username: string, password: string, accessToken?: string) => void
  onClearError: () => void
}

export function LoginScreen({ busy, error, initialServerUrl = '', onLogin, onClearError }: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])

  const [serverUrl, setServerUrl] = useState(initialServerUrl)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [useAccess, setUseAccess] = useState(false)
  const [accessToken, setAccessToken] = useState('')
  const showAccess = Platform.OS !== 'web' && useAccess
  const canSubmit = Boolean(serverUrl.trim() && username.trim() && password)

  function submit() {
    if (!canSubmit || busy) return
    onClearError()
    onLogin(serverUrl, username, password, showAccess ? accessToken : undefined)
  }

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : Platform.OS === 'android' ? 'height' : undefined}
    >
      <Nuvem />
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.brand}>
          <Image source={require('../../assets/splash-logo.png')} style={styles.logo} />
          <Text style={styles.title}>Cais</Text>
          <Text style={styles.subtitle}>
            Arquivos, busca, lixeira e transferência entre seus aparelhos, direto do seu servidor.
          </Text>
        </View>

        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Ionicons name="phone-portrait-outline" size={18} color={colors.accent} />
            <Text style={styles.cardTitle}>Entrar no Cais</Text>
          </View>

          <Field
            label="Endereço do servidor"
            placeholder="https://cais.exemplo.com"
            value={serverUrl}
            onChangeText={(value) => {
              setServerUrl(value)
              if (error) onClearError()
            }}
            autoCapitalize="none"
            keyboardType="url"
            textContentType="URL"
            returnKeyType="next"
          />
          {Platform.OS !== 'web' ? (
            <View style={{ gap: 8 }}>
              <CheckboxRow
                checked={useAccess}
                label="O servidor usa Cloudflare Access"
                onChange={(value) => {
                  setUseAccess(value)
                  if (error) onClearError()
                }}
              />
              {showAccess ? (
                <>
                  <Field
                    label="Token do Cloudflare Access"
                    placeholder="CF-Access-Client-Id: ..."
                    value={accessToken}
                    onChangeText={(value) => {
                      setAccessToken(value)
                      if (error) onClearError()
                    }}
                    multiline
                    numberOfLines={3}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    textContentType="password"
                    inputStyle={styles.accessInput}
                  />
                  <Text style={styles.accessHelp}>
                    Opcional. Cole as duas linhas CF-Access-Client-Id e CF-Access-Client-Secret ou o par
                    client-id:client-secret. O valor fica no cofre seguro do aparelho e só é enviado
                    para este servidor.
                  </Text>
                </>
              ) : null}
            </View>
          ) : null}
          <Field
            label="Usuário"
            placeholder="admin"
            value={username}
            onChangeText={(value) => {
              setUsername(value)
              if (error) onClearError()
            }}
            autoCapitalize="none"
            textContentType="username"
            returnKeyType="next"
          />
          <PasswordField
            label="Senha"
            placeholder="Sua senha do Cais"
            value={password}
            onChangeText={(value) => {
              setPassword(value)
              if (error) onClearError()
            }}
            textContentType="password"
            returnKeyType="go"
            onSubmitEditing={submit}
          />

          {error ? <Notice text={error} tone="error" icon="alert-circle-outline" /> : null}

          <PrimaryButton
            title="Entrar no Cais"
            icon="log-in-outline"
            onPress={submit}
            disabled={!canSubmit}
            loading={busy}
          />
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  content: {
    flexGrow: 1,
    width: '100%',
    maxWidth: 490,
    alignSelf: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xl,
    gap: spacing.lg,
  },
  brand: { alignItems: 'center', gap: 8 },
  logo: { width: 76, height: 76, borderRadius: 38, marginBottom: 6 },
  title: { color: 'white', fontSize: 34, fontFamily: fonts.extraBold, letterSpacing: -0.8 },
  subtitle: {
    color: 'white',
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    maxWidth: 300,
  },
  card: {
    backgroundColor: colors.panel,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.line,
    padding: spacing.lg,
    gap: 14,
  },
  cardHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 2 },
  cardTitle: { color: colors.ink, fontSize: 16, fontFamily: fonts.extraBold },
  accessInput: { minHeight: 84 },
  accessHelp: { color: colors.muted, fontSize: 11.5, lineHeight: 16 },
  })
}

