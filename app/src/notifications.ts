import Constants from 'expo-constants'
import * as Notifications from 'expo-notifications'
import { Platform } from 'react-native'
import { updateMe } from './api'
import type { AuthConfig } from './types'

export const ALERTS_CHANNEL_ID = 'cais_transfers_alerts'

export function installNotificationHandler(): void {
  if (Platform.OS === 'web') return
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  })
}

export async function ensureAndroidChannels(): Promise<void> {
  if (Platform.OS !== 'android') return
  try {
    await Notifications.setNotificationChannelAsync(ALERTS_CHANNEL_ID, {
      name: 'Arquivos recebidos',
      description: 'Avisa quando um arquivo chega de outro aparelho com o Cais.',
      importance: Notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 250, 180, 250],
      lightColor: '#b7a4ff',
      sound: 'default',
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    })
  } catch {
    // Canal já existe ou o aparelho não suporta canais.
  }
}

export async function registerPushToken(
  config: AuthConfig,
): Promise<{ token: string | null; error: string | null }> {
  if (Platform.OS === 'web') {
    return { token: null, error: 'Notificações push estão disponíveis no app Android/iOS.' }
  }
  try {
    await ensureAndroidChannels()
    const current = await Notifications.getPermissionsAsync()
    let status = current.status
    if (status !== 'granted') {
      const requested = await Notifications.requestPermissionsAsync()
      status = requested.status
    }
    if (status !== 'granted') {
      return { token: null, error: 'Permissão de notificações não concedida.' }
    }
    const extra = Constants.expoConfig?.extra as
      | { eas?: { projectId?: string } }
      | undefined
    const projectId = extra?.eas?.projectId ?? Constants.easConfig?.projectId
    if (!projectId) {
      return { token: null, error: 'Projeto Expo sem projectId configurado.' }
    }
    const result = await Notifications.getExpoPushTokenAsync({ projectId })
    const token = result.data
    await updateMe(config, { push_token: token })
    return { token, error: null }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (/FCM|Firebase|google-services/i.test(detail)) {
      return {
        token: null,
        error: 'Push indisponível: configure as credenciais FCM no projeto Expo.',
      }
    }
    return { token: null, error: 'Não foi possível registrar as notificações push.' }
  }
}

export async function presentLocalNotification(
  title: string,
  body: string,
  data: Record<string, unknown> = {},
): Promise<void> {
  if (Platform.OS === 'web') return
  try {
    await Notifications.scheduleNotificationAsync({
      content: { title, body, data, sound: 'default' },
      trigger: Platform.OS === 'android' ? { channelId: ALERTS_CHANNEL_ID } : null,
    })
  } catch {
    // Sem permissão ou sem serviço de notificações; a caixa de entrada continua.
  }
}
