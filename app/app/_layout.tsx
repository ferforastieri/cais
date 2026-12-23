import '../src/background'
import { useFonts, Sora_400Regular, Sora_500Medium, Sora_600SemiBold, Sora_700Bold, Sora_800ExtraBold } from '@expo-google-fonts/sora'
import { Stack } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { View } from 'react-native'
import { useEffect } from 'react'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { setNetworkErrorHandler } from '../src/api'
import { PwaStatus } from '../src/components/PwaStatus'
import { installNotificationHandler } from '../src/notifications'
import { notifyNetworkError, registerPwa } from '../src/pwa'
import { ThemeProvider, useAppTheme } from '../src/ThemeProvider'

installNotificationHandler()
setNetworkErrorHandler(notifyNetworkError)

function RootStack() {
  const { colors, isDark } = useAppTheme()

  useEffect(() => {
    registerPwa()
  }, [])

  return (
    <>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <PwaStatus />
        <Stack
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: colors.bg },
          }}
        />
      </View>
    </>
  )
}

export default function RootLayout() {
  const [loaded, error] = useFonts({
    Sora_400Regular,
    Sora_500Medium,
    Sora_600SemiBold,
    Sora_700Bold,
    Sora_800ExtraBold,
  })
  if (!loaded && !error) {
    return <View style={{ flex: 1, backgroundColor: '#081221' }} />
  }
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <RootStack />
      </ThemeProvider>
    </SafeAreaProvider>
  )
}
