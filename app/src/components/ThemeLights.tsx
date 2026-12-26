import { useEffect, useMemo, useRef } from 'react'
import {
  Animated,
  Easing,
  Platform,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native'

const USE_NATIVE_DRIVER = Platform.OS !== 'web'
const COVER_COLOR = '#07060f'
const OFF_PHASE_MS = 370
const ON_PHASE_MS = 360
const ON_DONE_MS = 570

/**
 * Transição de tema: as luzes se apagam por toda a tela, o tema troca no escuro
 * e as luzes voltam a acender com uma pequena piscada antes de revelar o novo tema.
 */
export function ThemeLights({
  onSwitch,
  onDone,
}: {
  onSwitch: () => void
  onDone: () => void
}) {
  const { width } = useWindowDimensions()
  const desktop = width >= 1000
  const cols = desktop ? 6 : 4
  const rows = desktop ? 4 : 6
  const halo = desktop ? 180 : 124
  const glow = desktop ? 64 : 48
  const core = desktop ? 14 : 12

  const cells = useMemo(() => {
    const list: Array<{ key: string; x: number; y: number; wave: number }> = []
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        list.push({
          key: `${row}-${col}`,
          x: (col + 0.5) / cols,
          y: (row + 0.5) / rows,
          wave:
            (col / Math.max(cols - 1, 1)) * 0.42 + (row / Math.max(rows - 1, 1)) * 0.58,
        })
      }
    }
    return list
  }, [cols, rows])

  const lights = useMemo(
    () => cells.map((cell) => ({ ...cell, power: new Animated.Value(0) })),
    [cells],
  )
  const cover = useRef(new Animated.Value(0)).current
  const switchRef = useRef(onSwitch)
  const doneRef = useRef(onDone)
  switchRef.current = onSwitch
  doneRef.current = onDone

  useEffect(() => {
    let cancelled = false
    let switched = false
    const timers: Array<ReturnType<typeof setTimeout>> = []
    const animations: Array<{ stop: () => void }> = []
    const later = (ms: number, task: () => void) => {
      timers.push(
        setTimeout(() => {
          if (!cancelled) task()
        }, ms),
      )
    }

    lights.forEach(({ wave, power }) => {
      power.setValue(0.92)
      const animation = Animated.sequence([
        Animated.timing(power, {
          toValue: 0.3,
          duration: 45,
          delay: 10 + Math.round(wave * 150),
          easing: Easing.linear,
          useNativeDriver: USE_NATIVE_DRIVER,
        }),
        Animated.timing(power, {
          toValue: 0.82,
          duration: 45,
          easing: Easing.linear,
          useNativeDriver: USE_NATIVE_DRIVER,
        }),
        Animated.timing(power, {
          toValue: 0,
          duration: 70,
          easing: Easing.out(Easing.quad),
          useNativeDriver: USE_NATIVE_DRIVER,
        }),
      ])
      animations.push(animation)
      animation.start()
    })

    const coverIn = Animated.timing(cover, {
      toValue: 0.95,
      duration: OFF_PHASE_MS,
      easing: Easing.inOut(Easing.quad),
      useNativeDriver: USE_NATIVE_DRIVER,
    })
    animations.push(coverIn)
    coverIn.start()

    later(OFF_PHASE_MS, () => {
      if (switched) return
      switched = true
      switchRef.current()

      lights.forEach(({ wave, power }) => {
        const animation = Animated.sequence([
          Animated.timing(power, {
            toValue: 0.5,
            duration: 60,
            delay: 30 + Math.round(wave * 150),
            easing: Easing.linear,
            useNativeDriver: USE_NATIVE_DRIVER,
          }),
          Animated.timing(power, {
            toValue: 0.12,
            duration: 40,
            easing: Easing.linear,
            useNativeDriver: USE_NATIVE_DRIVER,
          }),
          Animated.timing(power, {
            toValue: 1,
            duration: 100,
            easing: Easing.out(Easing.quad),
            useNativeDriver: USE_NATIVE_DRIVER,
          }),
          Animated.timing(power, {
            toValue: 0,
            duration: 140,
            easing: Easing.in(Easing.quad),
            useNativeDriver: USE_NATIVE_DRIVER,
          }),
        ])
        animations.push(animation)
        animation.start()
      })

      const coverOut = Animated.timing(cover, {
        toValue: 0,
        duration: ON_PHASE_MS,
        delay: 170,
        easing: Easing.inOut(Easing.quad),
        useNativeDriver: USE_NATIVE_DRIVER,
      })
      animations.push(coverOut)
      coverOut.start()
      later(ON_DONE_MS, () => doneRef.current())
    })

    return () => {
      cancelled = true
      timers.forEach(clearTimeout)
      animations.forEach((animation) => animation.stop())
    }
  }, [lights, cover])

  return (
    <View pointerEvents="none" testID="theme-lights" style={styles.root}>
      <Animated.View
        style={[StyleSheet.absoluteFill, styles.cover, { opacity: cover }]}
      />
      {lights.map(({ key, x, y, power }) => {
        const scale = power.interpolate({
          inputRange: [0, 1],
          outputRange: [0.72, 1.08],
        })
        return (
          <Animated.View
            key={key}
            style={[
              styles.light,
              {
                left: `${x * 100}%`,
                top: `${y * 100}%`,
                width: halo,
                height: halo,
                marginLeft: -halo / 2,
                marginTop: -halo / 2,
                opacity: power,
                transform: [{ scale }],
              },
            ]}
          >
            <View
              style={[
                styles.orb,
                { width: halo, height: halo, borderRadius: halo / 2 },
              ]}
            >
              <View
                style={[
                  styles.haloMid,
                  {
                    width: halo * 0.68,
                    height: halo * 0.68,
                    borderRadius: (halo * 0.68) / 2,
                  },
                ]}
              >
                <View
                  style={[
                    styles.haloInner,
                    {
                      width: halo * 0.42,
                      height: halo * 0.42,
                      borderRadius: (halo * 0.42) / 2,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.glow,
                      { width: glow, height: glow, borderRadius: glow / 2 },
                    ]}
                  >
                    <View
                      style={[
                        styles.core,
                        { width: core, height: core, borderRadius: core / 2 },
                      ]}
                    />
                  </View>
                </View>
              </View>
            </View>
          </Animated.View>
        )
      })}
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
  cover: {
    backgroundColor: COVER_COLOR,
  },
  light: {
    position: 'absolute',
    alignItems: 'center',
    justifyContent: 'center',
  },
  orb: {
    backgroundColor: 'rgba(255, 220, 150, 0.055)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  haloMid: {
    backgroundColor: 'rgba(255, 222, 154, 0.07)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  haloInner: {
    backgroundColor: 'rgba(255, 224, 160, 0.10)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  glow: {
    backgroundColor: 'rgba(255, 228, 172, 0.24)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  core: {
    backgroundColor: '#fff6dc',
  },
})
