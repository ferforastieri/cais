import { Image } from 'expo-image'
import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { useAppTheme } from '../ThemeProvider'

const DEFAULT_WALLPAPER = require('../../assets/nuvem.jpg')

export function Nuvem() {
  const { wallpaper } = useAppTheme()
  const [failed, setFailed] = useState<string | null>(null)

  useEffect(() => {
    setFailed(null)
  }, [wallpaper])

  const custom = wallpaper && failed !== wallpaper
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: '#17162b' }]}>
      <Image
        testID="app-background"
        source={custom ? { uri: wallpaper } : DEFAULT_WALLPAPER}
        style={StyleSheet.absoluteFill}
        contentFit="cover"
        onError={() => {
          if (wallpaper) setFailed(wallpaper)
        }}
      />
      <View style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(18, 15, 45, 0.54)' }]} />
    </View>
  )
}
