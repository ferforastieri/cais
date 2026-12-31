import { useCallback, useEffect, useRef, useState } from 'react'
import { FlatList, Text, View } from 'react-native'
import { useAppTheme } from '../ThemeProvider'
import { friendlyError, type UploadSource } from '../api'
import { localStorageLabel, openLocalStorage } from '../localFiles'
import type { LocalEntry, LocalFolder } from '../localFiles.types'
import { FileEntryTile } from './FileEntryTile'
import { spacing } from '../theme'
import { GhostButton, Notice, PrimaryButton, Spinner } from './ui'

export function LocalFiles({ destination, onClose, onUpload, view, wide, onViewChange }: {
  view: 'grid' | 'list'
  wide: boolean
  onViewChange: (view: 'grid' | 'list') => void
  destination: string | null
  onClose: () => void
  onUpload: (sources: UploadSource[]) => void
}) {
  const { colors } = useAppTheme()
  const [path, setPath] = useState<LocalFolder[]>([])
  const [entries, setEntries] = useState<LocalEntry[]>([])
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const active = useRef(0)
  const navigate = useCallback(async (next: LocalFolder[] | (() => Promise<LocalFolder | null>)) => {
    const request = ++active.current
    setLoading(true)
    setError('')
    try {
      const root = typeof next === 'function' ? await next() : null
      const folders = typeof next === 'function' ? root && [root] : next
      if (!folders) return
      const items = await folders.at(-1)?.load() ?? []
      if (request !== active.current) return
      setEntries(items.sort((left, right) =>
        Number('folder' in right) - Number('folder' in left) || left.name.localeCompare(right.name)))
      setPath(folders)
      setChecked(new Set())
    } catch (failure) {
      if (request !== active.current) return
      setError(friendlyError(failure, 'Não foi possível acessar a pasta.'))
      setEntries([])
      setChecked(new Set())
    } finally {
      if (request === active.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const open = setTimeout(() => void navigate(openLocalStorage), 0)
    return () => {
      clearTimeout(open)
      active.current += 1
    }
  }, [navigate])

  return (
    <View style={{ flex: 1, gap: 8 }} testID="local-files">
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: spacing.md }}>
        <GhostButton title="Servidor" icon="arrow-back-outline" onPress={onClose} />
        <GhostButton title={localStorageLabel ?? 'Dispositivo'} icon="folder-open-outline" disabled={loading}
          onPress={() => void navigate(openLocalStorage)} />
        <GhostButton title={view === 'grid' ? 'Ver em lista' : 'Ver em grade'}
          icon={view === 'grid' ? 'list-outline' : 'grid-outline'}
          onPress={() => onViewChange(view === 'grid' ? 'list' : 'grid')} />
        {path.length > 1 ? (
          <GhostButton title="Pasta anterior" icon="arrow-up-outline" disabled={loading}
            onPress={() => void navigate(path.slice(0, -1))} />
        ) : null}
      </View>
      {error ? <Notice text={error} tone="error" /> : null}
      {loading ? <Spinner /> : null}
      {path.length > 0 ? (
        <Text numberOfLines={1} style={{ color: colors.muted, paddingHorizontal: 12 }}>
          {path.map((folder) => folder.name).join(' / ')}
        </Text>
      ) : null}
      <FlatList
        data={entries}
        key={`local-${view}-${wide}`}
        numColumns={view === 'grid' ? (wide ? 3 : 2) : 1}
        columnWrapperStyle={view === 'grid' ? { gap: 10, paddingTop: 8 } : undefined}
        contentContainerStyle={{ paddingHorizontal: spacing.md, paddingBottom: spacing.md }}
        keyExtractor={(entry) => entry.id}
        renderItem={({ item }) => {
          const directory = 'folder' in item
          const selected = checked.has(item.id)
          return <FileEntryTile
            item={{
              name: item.name,
              kind: directory ? 'directory' : 'file',
              size: directory ? 0 : item.size,
              hidden: false,
              modified_ms: null,
            }}
            view={view}
            wide={false}
            selecting={!directory && destination !== null}
            active={selected}
            isChecked={selected}
            testID={`local-item-${item.name}`}
            disabled={loading || (!directory && destination === null)}
            onPress={() => {
              if ('folder' in item) {
                void navigate([...path, { name: item.name, load: item.folder }])
                return
              }
              setChecked((previous) => {
                const selection = new Set(previous)
                if (!selection.delete(item.id)) selection.add(item.id)
                return selection
              })
            }}
          />
        }}
      />
      {destination && checked.size > 0 ? (
        <PrimaryButton title={`Enviar ${checked.size} para ${destination}`} disabled={loading}
          onPress={() => {
            try {
              onUpload(entries.flatMap((entry) => checked.has(entry.id) && 'source' in entry ? [entry.source()] : []))
            } catch (failure) {
              setError(friendlyError(failure, 'Não foi possível acessar os arquivos selecionados.'))
            }
          }} />
      ) : null}
    </View>
  )
}
