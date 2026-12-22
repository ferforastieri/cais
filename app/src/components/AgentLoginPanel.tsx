import * as Clipboard from 'expo-clipboard'
import { Ionicons } from '@expo/vector-icons'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import {
  finishAgentOAuth,
  friendlyError,
  loginAgentApiKey,
  startAgentOAuth,
  type AgentAuthMethod,
  type AgentAuthPrompt,
  type AgentAuthState,
  type AgentOAuthStart,
} from '../api'
import { useAppTheme } from '../ThemeProvider'
import { radii, fonts, type AppColors } from '../theme'
import { Card, GhostButton, Notice, PrimaryButton } from './ui'

type IconName = keyof typeof Ionicons.glyphMap

const DEFAULT_METHODS: AgentAuthMethod[] = [
  { type: 'api', label: 'Chave de API', prompts: [] },
]

const CURATED_PROVIDERS: Array<{ id: string; label: string; icon: IconName }> = [
  { id: 'openai', label: 'OpenAI / ChatGPT', icon: 'sparkles-outline' },
  { id: 'anthropic', label: 'Anthropic / Claude', icon: 'chatbubble-ellipses-outline' },
  { id: 'google', label: 'Google Gemini', icon: 'logo-google' },
  { id: 'openrouter', label: 'OpenRouter', icon: 'git-network-outline' },
  { id: 'deepseek', label: 'DeepSeek', icon: 'hardware-chip-outline' },
  { id: 'xai', label: 'xAI / Grok', icon: 'planet-outline' },
  { id: 'opencode', label: 'OpenCode', icon: 'terminal-outline' },
]

const PROVIDER_NAMES: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  openrouter: 'OpenRouter',
  deepseek: 'DeepSeek',
  xai: 'xAI',
  opencode: 'OpenCode',
  'github-copilot': 'GitHub Copilot',
  gitlab: 'GitLab',
  poe: 'Poe',
  azure: 'Azure',
  digitalocean: 'DigitalOcean',
  'cloudflare-workers-ai': 'Cloudflare Workers AI',
  'cloudflare-ai-gateway': 'Cloudflare AI Gateway',
  'snowflake-cortex': 'Snowflake Cortex',
}

const METHOD_LABELS: Record<string, string> = {
  'ChatGPT Pro/Plus (browser)': 'ChatGPT Pro/Plus (navegador)',
  'ChatGPT Pro/Plus (headless)': 'ChatGPT Pro/Plus (código no site)',
  'Manually enter API Key': 'Inserir chave de API',
  'Login with GitHub Copilot': 'Entrar com GitHub Copilot',
  'Login with Poe (browser)': 'Entrar com Poe (navegador)',
  'Login with DigitalOcean': 'Entrar com DigitalOcean',
  'Paste Model Access Key': 'Colar chave de acesso',
  'GitLab Personal Access Token': 'Token pessoal do GitLab',
  'SuperGrok Subscription': 'Assinatura SuperGrok',
  'API key': 'Chave de API',
}

function providerLabel(id: string): string {
  return PROVIDER_NAMES[id] ?? id
}

function methodLabel(method: AgentAuthMethod): string {
  return METHOD_LABELS[method.label] ?? method.label
}

function promptVisible(prompt: AgentAuthPrompt, inputs: Record<string, string>): boolean {
  if (!prompt.when) return true
  const current = inputs[prompt.when.key] ?? ''
  return prompt.when.op === 'neq' ? current !== prompt.when.value : current === prompt.when.value
}

function openLink(url: string): void {
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer')
    return
  }
  void Linking.openURL(url).catch(() => undefined)
}

function loginError(error: unknown, fallback: string): string {
  const message = friendlyError(error, fallback)
  if (
    /\bHTTP\s*\d{3}\b|https?:\/\/|econn|fetch failed|timeout|socket|harness|opencode|payload|stream|sse|\b(?:400|401|403|404|500|502|503|504)\b/i.test(
      message,
    )
  ) {
    if (/\b401\b|\b403\b|unauthor|forbidden/i.test(message)) {
      return 'Não foi possível autenticar. Confira os dados e tente novamente.'
    }
    return fallback
  }
  return message
}

export function AgentLoginPanel({
  auth,
  onAuthenticated,
}: {
  auth: AgentAuthState
  onAuthenticated: () => void | Promise<void>
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [selectedProvider, setSelectedProvider] = useState('openai')
  const [customProvider, setCustomProvider] = useState('')
  const [methodIndex, setMethodIndex] = useState(0)
  const [inputs, setInputs] = useState<Record<string, string>>({})
  const [apiKey, setApiKey] = useState('')
  const [oauth, setOauth] = useState<AgentOAuthStart>(null)
  const [oauthCode, setOauthCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const providerOptions = useMemo<Array<{ id: string; label: string; icon: IconName }>>(() => {
    const extra = Object.keys(auth.methods ?? {})
      .filter((id) => !CURATED_PROVIDERS.some((provider) => provider.id === id))
      .map((id) => ({ id, label: providerLabel(id), icon: 'key-outline' as IconName }))
    return [
      ...CURATED_PROVIDERS,
      ...extra,
      { id: '__other__', label: 'Outro provedor', icon: 'add-circle-outline' as IconName },
    ]
  }, [auth.methods])

  const effectiveProvider =
    selectedProvider === '__other__' ? customProvider.trim().toLowerCase() : selectedProvider

  const methods = useMemo<AgentAuthMethod[]>(() => {
    if (!effectiveProvider) return DEFAULT_METHODS
    const list = auth.methods?.[effectiveProvider]
    return Array.isArray(list) && list.length > 0 ? list : DEFAULT_METHODS
  }, [auth.methods, effectiveProvider])

  useEffect(() => {
    const preferred = methods.findIndex((method) => method.type === 'api')
    setMethodIndex(preferred >= 0 ? preferred : 0)
    setInputs({})
    setOauth(null)
    setOauthCode('')
    setApiKey('')
    setCopied(false)
    setFailure(null)
  }, [effectiveProvider, methods])

  const selectedMethod = methods[methodIndex] ?? methods[0] ?? DEFAULT_METHODS[0]
  const prompts = (selectedMethod?.prompts ?? []).filter((prompt) => promptVisible(prompt, inputs))

  const effectiveInputs = useCallback((): Record<string, string> => {
    const output: Record<string, string> = {}
    for (const prompt of prompts) {
      const value = (inputs[prompt.key] ?? '').trim()
      if (value) output[prompt.key] = value
    }
    return output
  }, [inputs, prompts])

  async function submitApiKey() {
    if (busy) return
    if (!effectiveProvider) {
      setFailure('escolha um provedor')
      return
    }
    if (!apiKey.trim()) {
      setFailure('informe a chave de API')
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      await loginAgentApiKey(effectiveProvider, apiKey.trim(), effectiveInputs())
      setApiKey('')
      await onAuthenticated()
    } catch (error) {
      setFailure(loginError(error, 'Não foi possível salvar a credencial. Tente novamente.'))
    } finally {
      setBusy(false)
    }
  }

  async function beginOAuth() {
    if (busy) return
    if (!effectiveProvider) {
      setFailure('escolha um provedor')
      return
    }
    setBusy(true)
    setFailure(null)
    setOauth(null)
    setOauthCode('')
    try {
      const started = await startAgentOAuth(effectiveProvider, methodIndex, effectiveInputs())
      if (!started) {
        setFailure('Não foi possível iniciar o login. Escolha outra forma de entrar.')
        return
      }
      setOauth(started)
    } catch (error) {
      setFailure(loginError(error, 'Não foi possível iniciar o login. Tente novamente.'))
    } finally {
      setBusy(false)
    }
  }

  async function completeOAuth() {
    if (busy || !oauth) return
    if (oauth.method === 'code' && !oauthCode.trim()) {
      setFailure('informe o código de autorização')
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      await finishAgentOAuth(
        effectiveProvider,
        methodIndex,
        oauth.method === 'code' ? oauthCode.trim() : undefined,
      )
      setOauth(null)
      setOauthCode('')
      await onAuthenticated()
    } catch (error) {
      setFailure(loginError(error, 'Não foi possível concluir o login. Tente novamente.'))
    } finally {
      setBusy(false)
    }
  }

  async function copyLink() {
    if (!oauth) return
    await Clipboard.setStringAsync(oauth.url)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <View style={{ gap: 14 }}>
      {auth.credentials.length > 0 ? (
        <Notice
          tone="success"
          icon="checkmark-circle-outline"
          text={`Conectado: ${auth.credentials.map(providerLabel).join(', ')}`}
        />
      ) : (
        <Text style={styles.help}>
          Escolha um provedor e entre para o agente poder conversar e usar as ferramentas. A
          credencial fica guardada no servidor do Cais.
        </Text>
      )}

      <View style={{ gap: 6 }}>
        <Text style={styles.label}>Provedor</Text>
        <View style={styles.providerGrid}>
          {providerOptions.map((provider) => {
            const active = selectedProvider === provider.id
            return (
              <Pressable
                key={provider.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setSelectedProvider(provider.id)}
                style={[
                  styles.providerButton,
                  {
                    backgroundColor: active ? colors.accentSoft : colors.panel2,
                    borderColor: active ? colors.accent : colors.line,
                  },
                ]}
              >
                <Ionicons
                  name={provider.icon}
                  size={17}
                  color={active ? colors.accent : colors.muted}
                />
                <Text
                  style={[styles.providerText, { color: active ? colors.ink : colors.muted }]}
                  numberOfLines={1}
                >
                  {provider.label}
                </Text>
              </Pressable>
            )
          })}
        </View>
      </View>

      {selectedProvider === '__other__' ? (
        <View style={{ gap: 5 }}>
          <Text style={styles.label}>Identificador do provedor</Text>
          <TextInput
            value={customProvider}
            onChangeText={setCustomProvider}
            placeholder="Ex.: mistral, groq, together"
            placeholderTextColor={colors.faint}
            autoCapitalize="none"
            autoCorrect={false}
            style={[
              styles.input,
              { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink },
            ]}
          />
        </View>
      ) : null}

      {methods.length > 1 ? (
        <View style={{ gap: 6 }}>
          <Text style={styles.label}>Forma de login</Text>
          <View style={styles.methodRow}>
            {methods.map((method, index) => {
              const active = index === methodIndex
              return (
                <GhostButton
                  key={`${method.type}-${method.label}-${index}`}
                  title={methodLabel(method)}
                  compact
                  tone={active ? 'accent' : 'neutral'}
                  onPress={() => setMethodIndex(index)}
                />
              )
            })}
          </View>
        </View>
      ) : null}

      {prompts.map((prompt) => (
        <View key={prompt.key} style={{ gap: 5 }}>
          <Text style={styles.label}>{prompt.message}</Text>
          {prompt.type === 'select' && prompt.options?.length ? (
            <View style={styles.methodRow}>
              {prompt.options.map((option) => {
                const active = (inputs[prompt.key] ?? '') === option.value
                return (
                  <GhostButton
                    key={option.value}
                    title={option.label}
                    compact
                    tone={active ? 'accent' : 'neutral'}
                    onPress={() =>
                      setInputs((previous) => ({ ...previous, [prompt.key]: option.value }))
                    }
                  />
                )
              })}
            </View>
          ) : (
            <TextInput
              value={inputs[prompt.key] ?? ''}
              onChangeText={(value) =>
                setInputs((previous) => ({ ...previous, [prompt.key]: value }))
              }
              placeholder={prompt.placeholder || prompt.message}
              placeholderTextColor={colors.faint}
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.input,
                { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink },
              ]}
            />
          )}
        </View>
      ))}

      {selectedMethod?.type === 'oauth' ? (
        oauth ? (
          <Card style={{ gap: 10 }}>
            {oauth.instructions ? (
              <Text style={[styles.oauthInstructions, { color: colors.ink }]} selectable>
                {oauth.instructions}
              </Text>
            ) : null}
            <Text style={[styles.url, { color: colors.muted }]} selectable>
              {oauth.url}
            </Text>
            <View style={styles.oauthActions}>
              <GhostButton
                title="Abrir link"
                icon="open-outline"
                tone="accent"
                compact
                onPress={() => openLink(oauth.url)}
              />
              <GhostButton
                title={copied ? 'Copiado' : 'Copiar link'}
                icon="copy-outline"
                compact
                onPress={() => void copyLink()}
              />
              <GhostButton
                title="Recomeçar"
                icon="arrow-undo-outline"
                compact
                disabled={busy}
                onPress={() => {
                  setOauth(null)
                  setOauthCode('')
                  setFailure(null)
                }}
              />
            </View>
            {oauth.method === 'code' ? (
              <>
                <Text style={styles.label}>Código de autorização</Text>
                <TextInput
                  value={oauthCode}
                  onChangeText={setOauthCode}
                  placeholder="Cole aqui o código mostrado no site"
                  placeholderTextColor={colors.faint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink },
                  ]}
                />
                <PrimaryButton
                  title={busy ? 'Concluindo…' : 'Concluir login'}
                  icon="log-in-outline"
                  onPress={() => void completeOAuth()}
                  loading={busy}
                  disabled={!oauthCode.trim()}
                />
              </>
            ) : (
              <>
                <Text style={styles.help}>
                  Abra o link, conclua a autorização e depois confirme aqui.
                </Text>
                <PrimaryButton
                  title={busy ? 'Aguardando autorização…' : 'Já autorizei — concluir'}
                  icon="log-in-outline"
                  onPress={() => void completeOAuth()}
                  loading={busy}
                />
              </>
            )}
          </Card>
        ) : (
          <PrimaryButton
            title="Iniciar login"
            icon="log-in-outline"
            onPress={() => void beginOAuth()}
            loading={busy}
            disabled={!effectiveProvider}
          />
        )
      ) : (
        <>
          <View style={{ gap: 5 }}>
            <Text style={styles.label}>Chave de API</Text>
            <TextInput
              value={apiKey}
              onChangeText={setApiKey}
              placeholder="Cole a chave do provedor"
              placeholderTextColor={colors.faint}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.input,
                { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink },
              ]}
            />
          </View>
          <PrimaryButton
            title={busy ? 'Salvando…' : 'Entrar com chave'}
            icon="log-in-outline"
            onPress={() => void submitApiKey()}
            loading={busy}
            disabled={!effectiveProvider || !apiKey.trim()}
          />
        </>
      )}

      {failure ? <Notice text={failure} tone="error" /> : null}
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    help: { color: colors.muted, fontSize: 12.5, lineHeight: 18 },
    label: { color: colors.muted, fontSize: 11.5, fontFamily: fonts.bold, letterSpacing: 0.3 },
    input: {
      borderWidth: 1,
      borderRadius: radii.md,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 14,
    },
    providerGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
    providerButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      borderWidth: 1,
      borderRadius: radii.md,
      paddingHorizontal: 10,
      paddingVertical: 8,
    },
    providerText: { fontSize: 12.5, fontFamily: fonts.bold },
    methodRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
    oauthInstructions: { fontSize: 13.5, fontFamily: fonts.bold, lineHeight: 20 },
    url: { fontSize: 11.5, fontFamily: 'monospace', lineHeight: 17 },
    oauthActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
  })
}
