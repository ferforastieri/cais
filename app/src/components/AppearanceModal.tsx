import { Image } from 'expo-image'
import { useMemo, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { friendlyError } from '../api'
import { useAppTheme } from '../ThemeProvider'
import { pickWallpaperImage } from '../wallpaper'
import { fonts, type AppColors } from '../theme'
import { Divider, GhostButton, ModalPanel, Notice, SegmentedControl } from './ui'

/** Painel de aparência aberto pelo botão ao lado da busca no topo. */
export function AppearanceModal({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { colors, mode, toggleTheme, wallpaper, setWallpaper } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [wallpaperBusy, setWallpaperBusy] = useState(false)
  const [wallpaperError, setWallpaperError] = useState<string | null>(null)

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

  return (
    <ModalPanel visible={visible} title="Aparência" onClose={onClose} compact>
      <SegmentedControl
        value={mode}
        options={[
          { value: 'light', label: 'Claro' },
          { value: 'dark', label: 'Escuro' },
        ]}
        onChange={(value) => {
          if (value !== mode) toggleTheme()
        }}
      />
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
