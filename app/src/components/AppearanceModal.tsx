import { Ionicons } from '@expo/vector-icons'
import { Image } from 'expo-image'
import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react'
import {
  Animated,
  Dimensions,
  Easing,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
} from 'react-native'
import { friendlyError } from '../api'
import { fonts, type AppColors, type ThemeMode } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import { pickWallpaperImage } from '../wallpaper'
import { ThemeTransition } from './ThemeTransition'
import { Divider, GhostButton, ModalPanel, Notice } from './ui'

const USE_NATIVE_DRIVER = Platform.OS !== 'web'

/** Painel de aparência aberto pelo botão ao lado da busca no topo. */
export function AppearanceModal({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { colors, mode, toggleTheme, wallpaper, setWallpaper } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [wallpaperBusy, setWallpaperBusy] = useState(false)
  const [wallpaperError, setWallpaperError] = useState<string | null>(null)
  const [transition, setTransition] = useState<{
    id: number
    target: ThemeMode
    origin: { x: number; y: number }
  } | null>(null)
  const transitionSeq = useRef(0)
  const themeControlRef = useRef<ComponentRef<typeof Pressable>>(null)
  const lightsOn = mode === 'light'
  const transitioning = Boolean(transition)
  const knob = useRef(new Animated.Value(lightsOn ? 1 : 0)).current

  useEffect(() => {
    Animated.timing(knob, {
      toValue: lightsOn ? 1 : 0,
      duration: 180,
      easing: Easing.out(Easing.quad),
      useNativeDriver: USE_NATIVE_DRIVER,
    }).start()
  }, [knob, lightsOn])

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

  function startTransition(origin: { x: number; y: number }) {
    transitionSeq.current += 1
    setTransition({
      id: transitionSeq.current,
      target: lightsOn ? 'dark' : 'light',
      origin,
    })
  }

  function toggleLights(event: GestureResponderEvent) {
    if (transitioning) return
    const pageX = Number(event.nativeEvent?.pageX)
    const pageY = Number(event.nativeEvent?.pageY)
    if (Number.isFinite(pageX) && Number.isFinite(pageY) && pageX > 0 && pageY > 0) {
      startTransition({ x: pageX, y: pageY })
      return
    }
    let started = false
    let safety: ReturnType<typeof setTimeout> | null = null
    const finish = (x: number, y: number) => {
      if (started) return
      started = true
      if (safety) clearTimeout(safety)
      startTransition({ x, y })
    }
    const center = () => {
      const { width, height } = Dimensions.get('window')
      finish(width / 2, height / 2)
    }
    safety = setTimeout(center, 80)
    themeControlRef.current?.measureInWindow((x, y, width, height) => {
      if (Number.isFinite(x) && Number.isFinite(y) && width > 0 && height > 0) {
        finish(x + width / 2, y + height / 2)
      } else {
        center()
      }
    })
  }

  const knobTranslate = knob.interpolate({ inputRange: [0, 1], outputRange: [0, 20] })

  return (
    <ModalPanel
      visible={visible}
      title="Aparência"
      onClose={onClose}
      compact
      overlay={
        transition ? (
          <ThemeTransition
            key={transition.id}
            origin={transition.origin}
            onSwitch={() => {
              if (mode !== transition.target) toggleTheme()
            }}
            onDone={() => setTransition(null)}
          />
        ) : null
      }
    >
      <View style={styles.themeSection}>
        <Text style={[styles.title, { color: colors.ink }]}>Tema</Text>
        <Pressable
          ref={themeControlRef}
          testID="theme-lamp"
          accessibilityRole="switch"
          accessibilityLabel={lightsOn ? 'Apagar as luzes' : 'Acender as luzes'}
          accessibilityState={{ checked: lightsOn, disabled: transitioning }}
          aria-checked={lightsOn}
          disabled={transitioning}
          onPress={toggleLights}
          style={({ pressed }) => [
            styles.themeRow,
            { opacity: transitioning ? 0.55 : pressed ? 0.72 : 1 },
          ]}
        >
          <View
            style={[
              styles.themeIcon,
              { backgroundColor: lightsOn ? colors.accentSoft : colors.surface },
            ]}
          >
            <Ionicons
              name={lightsOn ? 'bulb' : 'bulb-outline'}
              size={22}
              color={lightsOn ? colors.accent : colors.muted}
            />
          </View>
          <Text style={[styles.themeValue, { color: colors.ink }]}>
            {lightsOn ? 'Claro' : 'Escuro'}
          </Text>
          <View
            testID="theme-switch"
            style={[
              styles.switchTrack,
              { backgroundColor: lightsOn ? colors.accent : colors.surfaceHigh },
            ]}
          >
            <Animated.View
              testID="theme-switch-knob"
              style={[
                styles.switchKnob,
                {
                  backgroundColor: lightsOn ? colors.accentInk : '#ffffff',
                  borderColor: lightsOn ? 'transparent' : colors.line,
                  transform: [{ translateX: knobTranslate }],
                },
              ]}
            />
          </View>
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
    themeSection: { gap: 8 },
    themeRow: {
      minHeight: 48,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingVertical: 2,
    },
    themeIcon: {
      width: 40,
      height: 40,
      borderRadius: 20,
      alignItems: 'center',
      justifyContent: 'center',
    },
    themeValue: { flex: 1, minWidth: 0, fontSize: 15, fontFamily: fonts.bold },
    switchTrack: {
      width: 50,
      height: 30,
      borderRadius: 15,
      padding: 3,
      justifyContent: 'center',
    },
    switchKnob: {
      width: 24,
      height: 24,
      borderRadius: 12,
      borderWidth: 1,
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
