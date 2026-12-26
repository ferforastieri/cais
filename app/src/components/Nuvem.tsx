import { Image } from 'expo-image'
import { StyleSheet, View } from 'react-native'

export function Nuvem() {
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: '#17162b' }]}>
      <Image source={require('../../assets/nuvem.jpg')} style={StyleSheet.absoluteFill} contentFit="cover" />
      <View style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(18, 15, 45, 0.54)' }]} />
    </View>
  )
}
