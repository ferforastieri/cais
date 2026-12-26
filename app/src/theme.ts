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
  bg: '#17162b',
  panel: '#222135',
  panel2: '#1c1b2d',
  surface: '#323049',
  surfaceHigh: '#444061',
  ink: '#f7f6ff',
  muted: '#c5c1db',
  faint: '#b4b0cb',
  line: '#393651',
  lineStrong: '#575372',
  accent: '#b7a4ff',
  accentInk: '#180e38',
  accentSoft: '#40366c',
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
  selected: '#473879',
}

export const lightColors: AppColors = {
  bg: '#f5f4fa',
  panel: '#ffffff',
  panel2: '#f2f1fa',
  surface: '#eae7f7',
  surfaceHigh: '#dfd9f4',
  ink: '#242236',
  muted: '#605c73',
  faint: '#706a82',
  line: '#e1dfed',
  lineStrong: '#9389ae',
  accent: '#5337d7',
  accentInk: '#ffffff',
  accentSoft: '#eeeaff',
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
  selected: '#e4ddff',
}

export const radii = { sm: 10, md: 14, lg: 24, pill: 999 } as const
export const spacing = { xs: 6, sm: 10, md: 16, lg: 22, xl: 30 } as const
/** Medida única dos controles de formulário (input, botão, select e data). */
export const control = { height: 44, radius: 22, paddingHorizontal: 12 } as const

export function paletteFor(mode: ThemeMode): AppColors {
  return mode === 'dark' ? darkColors : lightColors
}
