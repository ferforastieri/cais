import type { ReactNode } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { fonts, spacing } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import { IconButton } from './ui'

type Props = {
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
  desktop,
  local,
  compactSelection,
  selection,
  cancel,
  children,
}: Props) {
  const { colors } = useAppTheme()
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
      {selection !== null ? (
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
            style={[styles.selectionCount, { color: colors.ink }, local && { minWidth: 90 }]}
          >
            {selection} selecionado{selection === 1 ? '' : 's'}
          </Text>
        </>
      ) : null}
      {children}
    </View>
  )
}

const styles = StyleSheet.create({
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
    flexWrap: 'nowrap',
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
