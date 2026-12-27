export type AppColors = {
  bg: string
  panel: string
  panel2: string
  surface: string
  surfaceHigh: string
  ink: string
  muted: string
  faint: string
  line: string
  lineStrong: string
  accent: string
  accentInk: string
  accentSoft: string
  coral: string
  coralInk: string
  success: string
  successSoft: string
  warning: string
  warningSoft: string
  warningInk: string
  danger: string
  dangerInk: string
  dangerSoft: string
  scrim: string
  selected: string
}

export const fonts = {
  regular: 'Sora_400Regular',
  medium: 'Sora_500Medium',
  semiBold: 'Sora_600SemiBold',
  bold: 'Sora_700Bold',
  extraBold: 'Sora_800ExtraBold',
} as const

export const lightColors: AppColors = {
  bg: '#eef4fb',
  panel: '#ffffff',
  panel2: '#e9f0f8',
  surface: '#dce8f5',
  surfaceHigh: '#cbdcf0',
  ink: '#0e1b2c',
  muted: '#4c5f77',
  faint: '#7387a0',
  line: '#c8d8e8',
  lineStrong: '#7891ad',
  accent: '#1668c9',
  accentInk: '#ffffff',
  accentSoft: '#dcebff',
  coral: '#b24a2e',
  coralInk: '#fff7f4',
  success: '#0b6b53',
  successSoft: '#d5efe5',
  warning: '#7a5a12',
  warningSoft: '#f4ead0',
  warningInk: '#5c430c',
  danger: '#9c2f27',
  dangerInk: '#6d1d18',
  dangerSoft: '#f7e3e0',
  scrim: '#08111f',
  selected: '#cfe2fb',
}

export const radii = { sm: 10, md: 14, lg: 24, pill: 999 } as const
/** Azul fixo da marca para texto e ícones sobre a navegação branca. */
export const brandBlue = '#1668c9'
export const spacing = { xs: 6, sm: 10, md: 16, lg: 22, xl: 30 } as const
/**
 * Medida única dos controles (input, botão, ícone, select e data) em qualquer
 * tela: exatamente a altura e o raio do card de navegação do desktop.
 */
export const control = { height: 36, radius: 18, paddingHorizontal: 12 } as const
