import { Ionicons } from '@expo/vector-icons'
import { useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  entriesUrl,
  friendlyError,
  getJson,
  type DirectoryPage,
  type Entry,
  type RootInfo,
} from '../api'
import { displayEntryName, parentPath, safeDisplayName } from '../fileMeta'
import { useAppTheme } from '../ThemeProvider'
import { control, fonts, radii, spacing, type AppColors } from '../theme'
import { GhostButton, Notice, Select, Spinner } from './ui'

/**
 * Navegador de pastas no estilo do Windows: sem campo de texto, o usuário
 * escolhe a raiz, entra e sobe nas pastas e confirma a pasta atual.
 */
export function FolderPicker({
  roots,
  root,
  path,
  onChange,
  disabled,
}: {
  roots: RootInfo[]
  root: string
  path: string
  onChange: (root: string, path: string) => void
  disabled?: boolean
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [folders, setFolders] = useState<Entry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [truncated, setTruncated] = useState(false)

  useEffect(() => {
    if (!root) return
    const controller = new AbortController()
    let active = true
    setLoading(true)
    setError(null)
    setTruncated(false)
    getJson<DirectoryPage>(
      entriesUrl(root, path, { sort: 'name', order: 'asc', limit: 100 }),
      controller.signal,
    )
      .then((page) => {
        if (!active) return
        const directories = page.entries
          .filter((entry) => entry.kind === 'directory')
          .sort((left, right) =>
            displayEntryName(left).localeCompare(displayEntryName(right), 'pt-BR'),
          )
        setFolders(directories)
        setTruncated(Boolean(page.next_cursor))
      })
      .catch((failure) => {
        if (!active || controller.signal.aborted) return
        setFolders([])
        setError(friendlyError(failure, 'Não foi possível abrir esta pasta.'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [path, root])

  function navigateFolder(name: string) {
    if (disabled) return
    onChange(root, path ? `${path}/${name}` : name)
  }

  function goUp() {
    if (disabled || !path) return
    onChange(root, parentPath(path))
  }

  function changeRoot(next: string) {
    if (disabled || next === root) return
    onChange(next, '')
  }

  const currentLabel = `${safeDisplayName(root)}${path ? ` / ${safeDisplayName(path)}` : ''}`

  return (
    <View testID="folder-picker" style={styles.root}>
      <Select
        label="Raiz"
        value={root}
        options={roots.map((item) => ({ value: item.name, label: item.name }))}
        onChange={changeRoot}
        disabled={disabled || roots.length <= 1}
      />
      <View style={[styles.pathRow, { borderColor: colors.line, backgroundColor: colors.panel2 }]}>
        <GhostButton
          title="Subir"
          icon="arrow-up-outline"
          compact
          disabled={disabled || !path}
          onPress={goUp}
          accessibilityLabel="Subir para a pasta pai"
        />
        <View style={styles.pathTextWrap}>
          <Ionicons name="folder-open-outline" size={17} color={colors.accent} />
          <Text
            testID="folder-picker-current"
            style={[styles.pathText, { color: colors.ink }]}
            numberOfLines={1}
          >
            {currentLabel}
          </Text>
        </View>
      </View>

      {error ? <Notice text={error} tone="error" /> : null}

      <ScrollView
        testID="folder-picker-list"
        style={[styles.list, { borderColor: colors.line, backgroundColor: colors.panel }]}
        contentContainerStyle={styles.listContent}
        keyboardShouldPersistTaps="handled"
      >
        {loading ? (
          <Spinner label="Abrindo pastas…" />
        ) : folders.length === 0 ? (
          <Text style={[styles.empty, { color: colors.muted }]}>
            Nenhuma subpasta aqui. Confirme esta pasta ou suba um nível.
          </Text>
        ) : (
          folders.map((folder) => (
            <Pressable
              key={folder.name}
              testID={`folder-picker-row-${folder.name}`}
              accessibilityRole="button"
              accessibilityLabel={`Abrir pasta ${safeDisplayName(displayEntryName(folder))}`}
              disabled={disabled}
              onPress={() => navigateFolder(folder.name)}
              style={({ pressed }) => [
                styles.row,
                { borderColor: colors.line },
                pressed && { backgroundColor: colors.surface },
              ]}
            >
              <Ionicons name="folder-outline" size={20} color={colors.accent} />
              <Text style={[styles.rowName, { color: colors.ink }]} numberOfLines={1}>
                {safeDisplayName(displayEntryName(folder))}
              </Text>
              <Ionicons name="chevron-forward" size={16} color={colors.muted} />
            </Pressable>
          ))
        )}
        {truncated && !loading ? (
          <Text style={[styles.hint, { color: colors.muted }]}>
            Mostrando as primeiras 100 subpastas desta pasta.
          </Text>
        ) : null}
      </ScrollView>
      <Text style={[styles.hint, { color: colors.muted }]}>
        Entre nas pastas pelos itens acima; o destino será a pasta exibida no caminho.
      </Text>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { gap: 10 },
    pathRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      minHeight: control.height,
      borderWidth: 1,
      borderRadius: control.radius,
      overflow: 'hidden',
    },
    pathTextWrap: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      paddingRight: control.paddingHorizontal,
    },
    pathText: { flex: 1, minWidth: 0, fontSize: 13.5, fontFamily: fonts.bold },
    list: {
      height: 250,
      borderWidth: 1,
      borderRadius: radii.md,
    },
    listContent: { padding: 6, gap: 2 },
    row: {
      height: control.height,
      minHeight: control.height,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: control.paddingHorizontal,
      paddingVertical: 0,
      borderBottomWidth: 1,
      borderRadius: control.radius,
    },
    rowName: { flex: 1, minWidth: 0, fontSize: 14, fontFamily: fonts.semiBold },
    empty: { padding: spacing.md, fontSize: 13, lineHeight: 19, textAlign: 'center' },
    hint: { fontSize: 12, lineHeight: 17 },
  })
}
