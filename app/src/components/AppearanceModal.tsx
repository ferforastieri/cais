import { Ionicons } from '@expo/vector-icons'
import { Image } from 'expo-image'
import { useMemo, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { friendlyError } from '../api'
import { fonts, type AppColors, type ThemeMode } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import { pickWallpaperImage } from '../wallpaper'
import { ThemeLights } from './ThemeLights'
import { Divider, GhostButton, ModalPanel, Notice } from './ui'

/** Painel de aparência aberto pelo botão ao lado da busca no topo. */
export function AppearanceModal({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { colors, mode, toggleTheme, wallpaper, setWallpaper } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [wallpaperBusy, setWallpaperBusy] = useState(false)
  const [wallpaperError, setWallpaperError] = useState<string | null>(null)
  const [transition, setTransition] = useState<{ id: number; target: ThemeMode } | null>(null)
  const transitionSeq = useRef(0)
  const lightsOn = mode === 'light'
  const transitioning = Boolean(transition)

  async function changeWallpaper() {
    if (wallpaperBusy) return
    setWallpaperBusy(true)
    setWallpaperError(null)
    try {
      const uri = await pickWallpaperImage()
      if (!uri) return
      await setWallpaper(uri)
    } catch (failure) {
      setWallpaperError(friendlyError(failure, 'Não foi possível usar essa imagem como fundo.'))
    } finally {
      setWallpaperBusy(false)
    }
  }

  async function restoreDefaultWallpaper() {
    if (wallpaperBusy) return
    setWallpaperBusy(true)
    setWallpaperError(null)
    try {
      await setWallpaper(null)
    } catch (failure) {
      setWallpaperError(friendlyError(failure, 'Não foi possível restaurar o fundo padrão.'))
    } finally {
      setWallpaperBusy(false)
    }
  }

  function toggleLights() {
    if (transitioning) return
    transitionSeq.current += 1
    setTransition({
      id: transitionSeq.current,
      target: lightsOn ? 'dark' : 'light',
    })
  }

  return (
    <ModalPanel
      visible={visible}
      title="Aparência"
      onClose={onClose}
      compact
      overlay={
        transition ? (
          <ThemeLights
            key={transition.id}
            onSwitch={() => {
              if (mode !== transition.target) toggleTheme()
            }}
            onDone={() => setTransition(null)}
          />
        ) : null
      }
    >
      <View style={styles.lampRow}>
        <Pressable
          testID="theme-lamp"
          accessibilityRole="button"
          accessibilityLabel={lightsOn ? 'Apagar as luzes' : 'Acender as luzes'}
          accessibilityState={{ disabled: transitioning, checked: lightsOn }}
          disabled={transitioning}
          onPress={toggleLights}
          hitSlop={6}
          style={({ pressed }) => [
            styles.lampButton,
            lightsOn && { backgroundColor: colors.accentSoft },
            { opacity: transitioning ? 0.55 : pressed ? 0.68 : 1 },
          ]}
        >
          <Ionicons
            name={lightsOn ? 'bulb' : 'bulb-outline'}
            size={28}
            color={lightsOn ? colors.accent : colors.muted}
          />
        </Pressable>
      </View>
      <Divider />
      <Text style={[styles.title, { color: colors.ink }]}>Imagem de fundo</Text>
      <View style={styles.wallpaperRow}>
        <Image
          source={wallpaper ? { uri: wallpaper } : require('../../assets/nuvem.jpg')}
          style={[styles.wallpaperThumb, { borderColor: colors.line }]}
          contentFit="cover"
        />
        <View style={{ flex: 1, minWidth: 0, gap: 8 }}>
          <Text style={[styles.wallpaperStatus, { color: colors.ink }]}>
            {wallpaper ? 'Imagem personalizada' : 'Imagem padrão Nuvem'}
          </Text>
          <View style={styles.wallpaperActions}>
            <GhostButton
              title={
                wallpaperBusy ? 'Preparando…' : wallpaper ? 'Trocar imagem' : 'Escolher imagem'
              }
              icon="image-outline"
              tone="accent"
              compact
              loading={wallpaperBusy}
              disabled={wallpaperBusy}
              onPress={() => void changeWallpaper()}
            />
            {wallpaper ? (
              <GhostButton
                title="Usar padrão"
                icon="refresh-outline"
                compact
                disabled={wallpaperBusy}
                onPress={() => void restoreDefaultWallpaper()}
              />
            ) : null}
          </View>
        </View>
      </View>
      {wallpaperError ? (
        <Notice text={wallpaperError} tone="error" icon="alert-circle-outline" />
      ) : null}
    </ModalPanel>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    lampRow: { alignItems: 'center', justifyContent: 'center' },
    lampButton: {
      width: 52,
      height: 52,
      borderRadius: 26,
      alignItems: 'center',
      justifyContent: 'center',
    },
    title: { fontSize: 14, fontFamily: fonts.extraBold },
    wallpaperRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    wallpaperThumb: { width: 92, height: 58, borderRadius: 12, borderWidth: 1 },
    wallpaperStatus: { fontSize: 13, fontFamily: fonts.bold },
    wallpaperActions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 4,
    },
  })
}
