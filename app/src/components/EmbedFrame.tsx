import { Linking, StyleSheet, Text, View } from 'react-native'
import { GhostButton } from './ui'
import { useAppTheme } from '../ThemeProvider'
import { fonts } from '../theme'

export function EmbedFrame({ uri, title }: { uri: string; title: string }) {
  const { colors } = useAppTheme()
  return (
    <View style={[styles.root, { borderColor: colors.line, backgroundColor: colors.panel2 }]}>
      <Text style={{ color: colors.ink, fontSize: 14, fontFamily: fonts.bold, textAlign: 'center' }}>
        {title}
      </Text>
      <Text style={{ color: colors.muted, fontSize: 12, textAlign: 'center' }}>
        Visualização embutida de PDF no aparelho usa o visualizador do sistema.
      </Text>
      <GhostButton title="Abrir arquivo" icon="open-outline" tone="accent" onPress={() => void Linking.openURL(uri)} />
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    minHeight: 260,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
    gap: 8,
  },
})
