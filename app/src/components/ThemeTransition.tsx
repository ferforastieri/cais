import { useEffect, useRef } from 'react'
import { Animated, Easing, Platform, StyleSheet, useWindowDimensions, View } from 'react-native'

const USE_NATIVE_DRIVER = Platform.OS !== 'web'
const OFF_MS = 320
const ON_MS = 430
const FINISH_MS = 480
const VEIL_COLOR = '#050d18'

/**
 * Transição de tema a partir do ponto clicado: uma onda escura fecha as luzes
 * pela tela inteira, o tema troca no escuro e um clarão devolve a luz ao tema novo.
 */
export function ThemeTransition({
  origin,
  onSwitch,
  onDone,
}: {
  origin: { x: number; y: number }
  onSwitch: () => void
  onDone: () => void
}) {
  const { width, height } = useWindowDimensions()
  const grow = useRef(new Animated.Value(0)).current
  const veil = useRef(new Animated.Value(1)).current
  const flashScale = useRef(new Animated.Value(0.0001)).current
  const flash = useRef(new Animated.Value(0)).current
  const switchRef = useRef(onSwitch)
  const doneRef = useRef(onDone)
  switchRef.current = onSwitch
  doneRef.current = onDone

  const radius =
    Math.ceil(
      Math.max(
        Math.hypot(origin.x, origin.y),
        Math.hypot(width - origin.x, origin.y),
        Math.hypot(origin.x, height - origin.y),
        Math.hypot(width - origin.x, height - origin.y),
      ),
    ) + 28

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const animations: Array<{ stop: () => void }> = []

    const wave = Animated.timing(grow, {
      toValue: 1,
      duration: OFF_MS,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: USE_NATIVE_DRIVER,
    })
    animations.push(wave)
    wave.start()

    timer = setTimeout(() => {
      if (cancelled) return
      switchRef.current()

      const reveal = Animated.parallel([
        Animated.timing(veil, {
          toValue: 0,
          duration: 370,
          delay: 30,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: USE_NATIVE_DRIVER,
        }),
        Animated.timing(flashScale, {
          toValue: 1,
          duration: ON_MS,
          delay: 20,
          easing: Easing.out(Easing.quad),
          useNativeDriver: USE_NATIVE_DRIVER,
        }),
        Animated.sequence([
          Animated.timing(flash, {
            toValue: 1,
            duration: 90,
            delay: 20,
            easing: Easing.out(Easing.quad),
            useNativeDriver: USE_NATIVE_DRIVER,
          }),
          Animated.timing(flash, {
            toValue: 0,
            duration: 320,
            easing: Easing.out(Easing.quad),
            useNativeDriver: USE_NATIVE_DRIVER,
          }),
        ]),
      ])
      animations.push(reveal)
      reveal.start()

      timer = setTimeout(() => {
        if (!cancelled) doneRef.current()
      }, FINISH_MS)
    }, OFF_MS)

    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      animations.forEach((animation) => animation.stop())
    }
  }, [flash, flashScale, grow, veil])

  const mainScale = grow.interpolate({ inputRange: [0, 1], outputRange: [0.0001, 1] })
  const softScale = grow.interpolate({ inputRange: [0, 1], outputRange: [0.0001, 1.07] })
  const rimScale = grow.interpolate({ inputRange: [0, 1], outputRange: [0.0001, 1.14] })
  const flashSoftScale = flashScale.interpolate({
    inputRange: [0, 1],
    outputRange: [0.0001, 1.14],
  })

  const circle = {
    position: 'absolute' as const,
    left: origin.x - radius,
    top: origin.y - radius,
    width: radius * 2,
    height: radius * 2,
    borderRadius: radius,
  }

  return (
    <View pointerEvents="none" testID="theme-transition" style={styles.root}>
      <Animated.View style={[StyleSheet.absoluteFill, { opacity: veil }]}>
        <Animated.View
          style={[circle, styles.rim, { transform: [{ scale: rimScale }] }]}
        />
        <Animated.View
          style={[circle, styles.soft, { transform: [{ scale: softScale }] }]}
        />
        <Animated.View
          testID="theme-transition-wave"
          style={[
            circle,
            styles.veil,
            { transform: [{ scale: mainScale }] },
          ]}
        />
      </Animated.View>
      <Animated.View style={[StyleSheet.absoluteFill, { opacity: flash }]}>
        <Animated.View
          style={[
            circle,
            styles.flashSoft,
            { transform: [{ scale: flashSoftScale }] },
          ]}
        />
        <Animated.View
          style={[
            circle,
            styles.flashCore,
            { transform: [{ scale: flashScale }] },
          ]}
        />
      </Animated.View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    overflow: 'hidden',
  },
  veil: { backgroundColor: VEIL_COLOR },
  soft: { backgroundColor: 'rgba(5, 13, 24, 0.55)' },
  rim: { backgroundColor: 'rgba(5, 13, 24, 0.22)' },
  flashCore: { backgroundColor: 'rgba(220, 238, 255, 0.42)' },
  flashSoft: { backgroundColor: 'rgba(220, 238, 255, 0.14)' },
})
