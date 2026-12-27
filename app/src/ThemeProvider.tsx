import AsyncStorage from '@react-native-async-storage/async-storage'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Platform } from 'react-native'
import { lightColors, type AppColors } from './theme'
import { discardWallpaperImage } from './wallpaper'

const WALLPAPER_KEY = 'cais.wallpaper.v1'

type ThemeContextValue = {
  colors: AppColors
  wallpaper: string | null
  setWallpaper: (uri: string | null) => Promise<void>
}

const ThemeContext = createContext<ThemeContextValue>({
  colors: lightColors,
  wallpaper: null,
  setWallpaper: async () => undefined,
})

/**
 * O Cais usa sempre o tema claro. Não há troca manual nem leitura do tema do
 * sistema; apenas a imagem de fundo é uma preferência local do usuário.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [wallpaper, setWallpaperState] = useState<string | null>(null)
  const wallpaperRef = useRef<string | null>(null)

  useEffect(() => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      document.documentElement.style.colorScheme = 'light'
      document.documentElement.dataset.theme = 'light'
    }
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
      colors: lightColors,
      wallpaper,
      setWallpaper,
    }),
    [wallpaper, setWallpaper],
  )

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useAppTheme(): ThemeContextValue {
  return useContext(ThemeContext)
}
