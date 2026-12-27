import { createElement } from 'react'
import { StyleSheet, View } from 'react-native'

export function EmbedFrame({ uri, title }: { uri: string; title: string }) {
  return (
    <View testID="pdf-embed-frame" style={styles.root}>
      {createElement('iframe', {
        src: uri,
        title,
        style: { border: '0', width: '100%', height: '100%', background: '#fff' },
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 420, borderRadius: 12, overflow: 'hidden' },
})
