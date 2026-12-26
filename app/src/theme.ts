export type ThemeMode = 'light' | 'dark'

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

export const darkColors: AppColors = {
  bg: '#081221',
  panel: '#0f1d33',
  panel2: '#0b1729',
  surface: '#162a47',
  surfaceHigh: '#1e385e',
  ink: '#eef5ff',
  muted: '#a9bfdc',
  faint: '#7d95b5',
  line: '#21395b',
  lineStrong: '#345681',
  accent: '#6bb5ff',
  accentInk: '#06182e',
  accentSoft: '#173253',
  coral: '#ffad85',
  coralInk: '#3a1608',
  success: '#72e0c0',
  successSoft: '#123a32',
  warning: '#f2cd7a',
  warningSoft: '#3a3015',
  warningInk: '#f6dea2',
  danger: '#ff97a3',
  dangerInk: '#ffc5cc',
  dangerSoft: '#3d1a24',
  scrim: '#030913',
  selected: '#1b3d69',
}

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
/** Medida única dos controles de formulário (input, botão, select e data). */
export const control = { height: 44, radius: 22, paddingHorizontal: 12 } as const

export function paletteFor(mode: ThemeMode): AppColors {
  return mode === 'dark' ? darkColors : lightColors
}
