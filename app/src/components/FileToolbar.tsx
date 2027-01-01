import type { ReactNode } from 'react'
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { control, fonts, spacing } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import { CheckboxMark, PrimaryButton, GhostButton, IconButton } from './ui'

type Props = {
  source?: (local: boolean) => void
  back: () => void
  nested?: boolean
  busy?: boolean
  visible: boolean
  desktop: boolean
  local?: boolean
  compactSelection?: boolean
  selection: number | null
  cancel: () => void
  children: ReactNode
}

export function FileToolbar({
  visible,
  source,
  back,
  busy,
  nested,
  desktop,
  local,
  compactSelection,
  selection,
  cancel,
  children,
}: Props) {
  const { colors } = useAppTheme()
  const inlineSelection = !!source && !desktop
  const summary =
    selection !== null ? (
      <>
        <IconButton
          compact
          icon="close"
          label={local ? 'Cancelar seleção local' : 'Cancelar seleção'}
          onPress={cancel}
        />
        <Text
          testID={visible ? 'files-selection-count' : undefined}
          numberOfLines={1}
          style={[
            styles.selectionCount,
            { color: colors.ink },
            compactSelection && { minWidth: 88 },
          ]}
        >
          {selection} selecionado{selection === 1 ? '' : 's'}
        </Text>
      </>
    ) : null
  return (
    <View
      testID={visible ? 'files-toolbar' : undefined}
      style={[
        styles.controlsRow,
        !desktop && styles.controlsRowMobile,
        selection !== null && !desktop && compactSelection && { paddingHorizontal: 6 },
        selection !== null && local && { flexWrap: 'wrap' },
      ]}
    >
      {source || desktop || nested ? (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
            ...(!desktop ? { width: '100%' as const } : {}),
          }}
        >
          <IconButton
            compact={!desktop}
            label={local ? 'Pasta anterior' : 'Voltar à pasta anterior'}
            icon="arrow-back"
            disabled={busy}
            onPress={back}
          />
          {source ? (
            <>
              <IconButton
                compact={!desktop}
                label="Servidor"
                icon="server-outline"
                active={!local}
                disabled={busy}
                onPress={() => source(false)}
              />
              <IconButton
                compact={!desktop}
                label="Armazenamento local"
                icon={Platform.OS === 'web' ? 'desktop-outline' : 'phone-portrait-outline'}
                active={local}
                disabled={busy}
                onPress={() => source(true)}
              />
            </>
          ) : null}
          {inlineSelection ? summary : null}
        </View>
      ) : null}
      {!inlineSelection ? summary : null}
      {children}
    </View>
  )
}

const styles = StyleSheet.create({
  selectAllButton: {
    height: control.height,
    borderRadius: control.radius,
    paddingHorizontal: 7,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  selectAllButtonCompact: { width: 22, paddingHorizontal: 0 },
  selectAllLabel: { fontSize: 12.5, fontFamily: fonts.semiBold },
  controlsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: 6,
  },
  controlsRowMobile: {
    flexWrap: 'wrap',
    gap: 2,
    paddingHorizontal: 12,
  },
  selectionCount: {
    flex: 1,
    minWidth: 0,
    fontSize: 12.5,
    fontFamily: fonts.semiBold,
  },
})

export function SelectionActions({
  busy,
  move,
  copy,
  trash,
  rename,
  children,
}: {
  busy: boolean
  move: () => void
  copy: () => void
  trash?: () => void
  rename?: () => void
  children?: ReactNode
}) {
  return (
    <>
      <IconButton
        compact
        icon="arrow-forward-circle-outline"
        label="Mover selecionados"
        disabled={busy}
        onPress={move}
      />
      <IconButton
        compact
        icon="copy-outline"
        label="Copiar selecionados"
        disabled={busy}
        onPress={copy}
      />
      {children}
      {trash ? (
        <IconButton
          compact
          icon="trash-outline"
          tone="danger"
          label="Apagar selecionados"
          disabled={busy}
          onPress={trash}
        />
      ) : null}
      {rename ? (
        <IconButton
          compact
          icon="pencil-outline"
          label="Renomear"
          disabled={busy}
          onPress={rename}
        />
      ) : null}
    </>
  )
}

export function SelectAll({
  desktop,
  visible,
  count,
  allChecked,
  toggle,
}: {
  desktop: boolean
  visible: boolean
  count: number
  allChecked: boolean
  toggle: () => void
}) {
  const { colors } = useAppTheme()
  return (
    <Pressable
      testID={visible ? 'files-select-all' : undefined}
      hitSlop={desktop ? undefined : 7}
      accessibilityRole="checkbox"
      accessibilityLabel={`Selecionar todos (${count})`}
      accessibilityState={{ checked: allChecked }}
      aria-checked={allChecked}
      onPress={toggle}
      style={({ pressed }) => [
        styles.selectAllButton,
        !desktop && styles.selectAllButtonCompact,
        { opacity: pressed ? 0.6 : 1 },
      ]}
    >
      <CheckboxMark checked={allChecked} />
      {desktop ? (
        <Text style={[styles.selectAllLabel, { color: colors.ink }]} numberOfLines={1}>
          Selecionar todos
        </Text>
      ) : null}
    </Pressable>
  )
}

export function FileActions({
  desktop,
  folder,
  choose,
  create,
  select,
  trash,
  paste,
  count,
  children,
  busy,
}: {
  desktop: boolean
  folder: string
  choose: () => void
  create?: () => void
  select: () => void
  trash?: () => void
  paste?: () => void
  count: number
  children: ReactNode
  busy?: boolean
}) {
  return (
    <>
      {desktop ? (
        <IconButton
          disabled={busy}
          icon="folder-open-outline"
          label="Escolher pasta"
          onPress={choose}
        />
      ) : (
        <GhostButton
          disabled={busy}
          title={folder}
          icon="folder-open-outline"
          accessibilityLabel="Escolher pasta"
          compact
          onPress={choose}
          style={{ flex: 1, minWidth: 0, justifyContent: 'flex-start' }}
        />
      )}
      {create ? (
        <PrimaryButton
          disabled={busy}
          title="Novo"
          icon="add-circle-outline"
          compact
          onPress={create}
        />
      ) : null}
      {paste ? (
        desktop ? (
          <GhostButton
            disabled={busy}
            title={count > 1 ? 'Colar (' + count + ')' : 'Colar'}
            icon="clipboard-outline"
            compact
            onPress={paste}
          />
        ) : (
          <IconButton
            disabled={busy}
            compact
            label="Colar"
            icon="clipboard-outline"
            onPress={paste}
          />
        )
      ) : null}
      <IconButton
        disabled={busy}
        compact={!desktop}
        icon="checkmark-circle-outline"
        label="Selecionar itens"
        onPress={select}
      />
      {trash ? (
        desktop ? (
          <GhostButton
            disabled={busy}
            title="Lixeira"
            icon="trash-outline"
            compact
            onPress={trash}
          />
        ) : (
          <IconButton
            disabled={busy}
            compact
            icon="trash-outline"
            label="Abrir lixeira"
            onPress={trash}
          />
        )
      ) : null}
      {children}
    </>
  )
}
