import AsyncStorage from '@react-native-async-storage/async-storage'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Platform, useColorScheme } from 'react-native'
import { paletteFor, type AppColors, type ThemeMode } from './theme'
import { discardWallpaperImage } from './wallpaper'

const WALLPAPER_KEY = 'cais.wallpaper.v1'

type ThemeContextValue = {
  colors: AppColors
  wallpaper: string | null
  setWallpaper: (uri: string | null) => Promise<void>
}

const ThemeContext = createContext<ThemeContextValue>({
  colors: paletteFor('dark'),
  wallpaper: null,
  setWallpaper: async () => undefined,
})

export function ThemeProvider({ children }: { children: ReactNode }) {
  const system = useColorScheme()
  const mode: ThemeMode = system === 'light' ? 'light' : 'dark'
  const [wallpaper, setWallpaperState] = useState<string | null>(null)
  const wallpaperRef = useRef<string | null>(null)

  useEffect(() => {
    let active = true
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
      wallpaper,
      setWallpaper,
    }),
    [mode, wallpaper, setWallpaper],
  )

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useAppTheme(): ThemeContextValue {
  return useContext(ThemeContext)
}
