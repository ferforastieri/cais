import AsyncStorage from '@react-native-async-storage/async-storage'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Platform, useColorScheme } from 'react-native'
import { paletteFor, type AppColors, type ThemeMode } from './theme'
import { discardWallpaperImage } from './wallpaper'

const STORAGE_KEY = 'cais.theme.v1'
const WALLPAPER_KEY = 'cais.wallpaper.v1'

type ThemeContextValue = {
  colors: AppColors
  mode: ThemeMode
  isDark: boolean
  toggleTheme: () => void
  wallpaper: string | null
  setWallpaper: (uri: string | null) => Promise<void>
}

const ThemeContext = createContext<ThemeContextValue>({
  colors: paletteFor('dark'),
  mode: 'dark',
  isDark: true,
  toggleTheme: () => undefined,
  wallpaper: null,
  setWallpaper: async () => undefined,
})

export function ThemeProvider({ children }: { children: ReactNode }) {
  const system = useColorScheme()
  const [mode, setMode] = useState<ThemeMode>(system === 'light' ? 'light' : 'dark')
  const [wallpaper, setWallpaperState] = useState<string | null>(null)
  const wallpaperRef = useRef<string | null>(null)

  useEffect(() => {
    let active = true
    AsyncStorage.getItem(STORAGE_KEY)
      .then((stored) => {
        if (!active) return
        if (stored === 'light' || stored === 'dark') {
          setMode(stored)
        }
      })
      .catch(() => undefined)
    AsyncStorage.getItem(WALLPAPER_KEY)
      .then((stored) => {
        if (!active || !stored) return
        if (!stored.startsWith('data:image/') && !stored.startsWith('file://')) return
        wallpaperRef.current = stored
        setWallpaperState(stored)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      document.documentElement.style.colorScheme = mode
      document.documentElement.dataset.theme = mode
    }
  }, [mode])

  const toggleTheme = useCallback(() => {
    setMode((current) => {
      const next: ThemeMode = current === 'dark' ? 'light' : 'dark'
      AsyncStorage.setItem(STORAGE_KEY, next).catch(() => undefined)
      return next
    })
  }, [])

  const setWallpaper = useCallback(async (uri: string | null) => {
    if (uri) await AsyncStorage.setItem(WALLPAPER_KEY, uri)
    else await AsyncStorage.removeItem(WALLPAPER_KEY)
    const previous = wallpaperRef.current
    wallpaperRef.current = uri
    setWallpaperState(uri)
    if (previous && previous !== uri) {
      void discardWallpaperImage(previous)
    }
  }, [])

  const value = useMemo<ThemeContextValue>(
    () => ({
      colors: paletteFor(mode),
      mode,
      isDark: mode === 'dark',
      toggleTheme,
      wallpaper,
      setWallpaper,
    }),
    [mode, toggleTheme, wallpaper, setWallpaper],
  )

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useAppTheme(): ThemeContextValue {
  return useContext(ThemeContext)
}
