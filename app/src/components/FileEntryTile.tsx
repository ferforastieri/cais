import { Ionicons } from '@expo/vector-icons'
import { Image } from 'expo-image'
import { useEffect, useState } from 'react'
import { Platform, Pressable, StyleSheet, Text, View, type PressableProps } from 'react-native'
import { apiUrl, authHeaders, formatSize, mediaKind, serverFetch, thumbnailUrl, type Entry } from '../api'
import { displayEntryName, formatDate, iconForEntry, kindLabel } from '../fileMeta'
import { useAppTheme } from '../ThemeProvider'
import { fonts, radii } from '../theme'
import type { DownloadFeedback } from '../types'
import { CheckboxMark, DownloadStatus } from './ui'

type RemoteEntry = { root: string; path: string }

export function FileEntryTile({
  item, remote, view, wide, selecting, active, isChecked, testID, feedback,
  onPress, onLongPress, contextProps, disabled,
}: {
  item: Entry
  remote?: RemoteEntry
  view: 'grid' | 'list'
  wide: boolean
  selecting: boolean
  active: boolean
  isChecked: boolean
  testID: string
  feedback?: DownloadFeedback
  onPress: PressableProps['onPress']
  onLongPress?: PressableProps['onLongPress']
  contextProps?: object
  disabled?: boolean
}) {
  const { colors } = useAppTheme()
  const [hovered, setHovered] = useState(false)
  if (view === 'grid') {
    const photo = !!remote && item.kind !== 'directory' && mediaKind('', item.name) === 'image'
    return (
      <Pressable
        {...contextProps}
        testID={testID}
        accessibilityRole={selecting ? 'checkbox' : 'button'}
        accessibilityState={selecting ? { checked: isChecked } : { selected: active }}
        aria-checked={selecting ? isChecked : undefined}
        onPress={onPress}
        disabled={disabled}
        onLongPress={selecting ? undefined : onLongPress}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={[
          styles.gridCard,
          Platform.OS === 'web' ? styles.webPointer : null,
          {
            backgroundColor:
              hovered && !active ? colors.surface : colors.panel,
            borderColor: active ? colors.accent : colors.line,
          },
        ]}
      >
        {selecting ? (
          <View style={styles.gridCheck}>
            <CheckboxMark checked={isChecked} backgroundColor={colors.panel} />
          </View>
        ) : null}
        <FileThumb
          entry={item}
          remote={remote}
          grid
          gridStatus={!!feedback}
        />
        <View style={[styles.caption, photo && styles.photoCaption]}>
          <Text style={[styles.rowName, { color: photo ? 'white' : colors.ink }]} numberOfLines={2}>
            {displayEntryName(item)}
          </Text>
          <Text style={[styles.rowMeta, { color: photo ? 'white' : colors.muted }]} numberOfLines={1}>
            {item.kind === 'directory' ? 'Pasta' : formatSize(item.size)}
          </Text>
        </View>
        <DownloadStatus feedback={feedback} />
      </Pressable>
    )
  }
  return (
    <Pressable
      {...contextProps}
      testID={testID}
      accessibilityRole={selecting ? 'checkbox' : 'button'}
      accessibilityState={selecting ? { checked: isChecked } : { selected: active }}
      aria-checked={selecting ? isChecked : undefined}
      onPress={onPress}
      disabled={disabled}
      onLongPress={selecting ? undefined : onLongPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => [
        styles.fileRow,
        Platform.OS === 'web' ? styles.webPointer : null,
        { borderColor: colors.line },
        hovered && !active && { backgroundColor: colors.surface },
        active && { backgroundColor: colors.selected },
        pressed && { opacity: 0.75 },
      ]}
    >
      <View style={styles.row}>
        {selecting ? <CheckboxMark checked={isChecked} /> : null}
        {wide ? null : <FileThumb entry={item} remote={remote} />}
        <View style={styles.colName}>
          {wide ? <FileThumb entry={item} remote={remote} /> : null}
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={[styles.rowName, { color: colors.ink }]} numberOfLines={1}>
              {displayEntryName(item)}
            </Text>
            <Text style={[styles.rowMeta, { color: colors.muted }]} numberOfLines={1}>
              {item.kind === 'directory' ? 'Pasta' : `${kindLabel(item.name)} · ${formatSize(item.size)}`}
              {!wide && item.modified_ms ? ` · ${formatDate(item.modified_ms)}` : ''}
              {item.unsafe_name ? ' · nome suspeito' : ''}
              {item.hidden ? ' · oculto' : ''}
            </Text>
          </View>
        </View>
        {wide ? (
          <Text style={[styles.colModified, styles.rowMeta, { color: colors.muted }]} numberOfLines={1}>
            {formatDate(item.modified_ms)}
          </Text>
        ) : null}
        {wide ? (
          <Text style={[styles.colSize, styles.rowMeta, { color: colors.muted }]} numberOfLines={1}>
            {item.kind === 'directory' ? '—' : formatSize(item.size)}
          </Text>
        ) : null}
      </View>
      <DownloadStatus feedback={feedback} />
    </Pressable>
  )
}

function FileThumb({
  entry,
  remote,
  grid = false,
  gridStatus = false,
  boxSize = 34,
}: {
  entry: Entry
  remote?: RemoteEntry
  grid?: boolean
  gridStatus?: boolean
  boxSize?: number
}) {
  const { colors } = useAppTheme()
  const { root, path } = remote ?? { root: '', path: '' }
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [root, path, entry.modified_ms])
  const [uri, setUri] = useState('')
  const isImage = !!remote && entry.kind !== 'directory' && mediaKind('', entry.name) === 'image' && !failed
  const thumbnailPath = isImage
    ? thumbnailUrl(root, path, grid ? 320 : Math.max(96, boxSize * 2), entry.modified_ms)
    : ''

  useEffect(() => {
    setUri('')
    if (!isImage || Platform.OS !== 'web') return
    const controller = new AbortController()
    let active = true
    let objectUrl = ''
    serverFetch(apiUrl(thumbnailPath), { headers: authHeaders(), signal: controller.signal })
      .then((response) => (response.ok ? response.blob() : Promise.reject(new Error('falha'))))
      .then((blob) => {
        if (!active) return
        objectUrl = URL.createObjectURL(blob)
        setUri(objectUrl)
      })
      .catch(() => {
        // Imagem sem miniatura (ex.: formato exótico): cai no ícone.
      })
    return () => {
      active = false
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [isImage, thumbnailPath])

  const source =
    Platform.OS === 'web'
      ? uri
      : isImage
        ? { uri: apiUrl(thumbnailPath), headers: authHeaders() }
        : null

  return (
    <View
      style={[
        thumbStyles.box,
        grid
          ? StyleSheet.absoluteFill
          : { width: boxSize, height: boxSize, borderRadius: radii.md },
      ]}
    >
      <Ionicons
        name={iconForEntry(entry)}
        size={grid ? 42 : Math.max(18, Math.round(boxSize * 0.46))}
        style={grid && { marginBottom: gridStatus ? 94 : 46 }}
        color={colors.accent}
      />
      {isImage && source ? (
        <Image
          source={source}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          cachePolicy="memory-disk"
          recyclingKey={`${root}:${path}:${entry.modified_ms ?? 0}`}
          transition={120}
          onError={() => setFailed(true)}
        />
      ) : null}
    </View>
  )
}

const thumbStyles = StyleSheet.create({
  box: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
})

const styles = StyleSheet.create({
  gridCheck: {
    position: 'absolute',
    top: 8,
    left: 8,
    zIndex: 2,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  fileRow: {
    paddingVertical: 9,
    paddingHorizontal: 8,
    borderBottomWidth: 1,
    borderRadius: 8,
  },
  colName: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0 },
  colModified: { width: 150, fontSize: 11.5, textAlign: 'center' },
  colSize: { width: 86, fontSize: 11.5, textAlign: 'center' },
  webPointer: { cursor: 'pointer' } as object,
  rowName: { fontSize: 14, fontFamily: fonts.bold },
  rowMeta: { fontSize: 11.5, marginTop: 2 },
  gridCard: {
    flex: 1,
    minWidth: 0,
    minHeight: 154,
    maxHeight: 230,
    aspectRatio: 1.45,
    justifyContent: 'flex-end',
    borderRadius: radii.lg,
    overflow: 'hidden',
    borderWidth: 2,
  },
  caption: { paddingVertical: 10, paddingHorizontal: 12 },
  photoCaption: { backgroundColor: 'rgba(13, 11, 30, 0.66)' },
})
