import { Nuvem } from '../components/Nuvem'
import { Ionicons } from '@expo/vector-icons'
import { useMemo, useState } from 'react'
import { Image, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Field, Notice, PasswordField, PrimaryButton } from '../components/ui'
import { radii, spacing, fonts, type AppColors } from '../theme'
import { useAppTheme } from '../ThemeProvider'

type Props = {
  busy: boolean
  error: string | null
  initialServerUrl?: string
  onLogin: (serverUrl: string, username: string, password: string) => void
  onClearError: () => void
}

export function LoginScreen({ busy, error, initialServerUrl = '', onLogin, onClearError }: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])

  const [serverUrl, setServerUrl] = useState(initialServerUrl)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const canSubmit = Boolean(serverUrl.trim() && username.trim() && password)

  function submit() {
    if (!canSubmit || busy) return
    onClearError()
    onLogin(serverUrl, username, password)
  }

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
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

        <View style={styles.footerNote}>
          <Ionicons name="shield-checkmark-outline" size={15} color="white" />
          <Text style={styles.footerText}>
            Um mesmo usuário pode entrar em vários aparelhos ao mesmo tempo. A conexão precisa ser
            HTTPS; HTTP só é aceito em localhost ou na mesma origem do navegador para testes.
          </Text>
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
  footerNote: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'flex-start',
    paddingHorizontal: 6,
  },
  footerText: { flex: 1, color: 'white', fontSize: 12, lineHeight: 17 },
  })
}

