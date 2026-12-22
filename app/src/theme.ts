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

export const darkColors: AppColors = {
  bg: '#072722',
  panel: '#0c312c',
  panel2: '#0a2824',
  surface: '#113b35',
  surfaceHigh: '#164840',
  ink: '#eef6f4',
  muted: '#a5c2bc',
  faint: '#789691',
  line: '#1c4a43',
  lineStrong: '#2d665c',
  accent: '#74cfdb',
  accentInk: '#04211f',
  accentSoft: '#12413c',
  coral: '#ffb49a',
  coralInk: '#3b160c',
  success: '#7be0c0',
  successSoft: '#123b32',
  warning: '#f0c97a',
  warningSoft: '#3a3117',
  warningInk: '#f5d99a',
  danger: '#ff9c92',
  dangerInk: '#ffc2bb',
  dangerSoft: '#3a1d1a',
  scrim: '#000000',
  selected: '#174a42',
}

export const lightColors: AppColors = {
  bg: '#e7edf1',
  panel: '#f8fafb',
  panel2: '#eef3f6',
  surface: '#dfe8ed',
  surfaceHigh: '#d2dfe6',
  ink: '#101b23',
  muted: '#4d5e6a',
  faint: '#758894',
  line: '#c5d1d9',
  lineStrong: '#758893',
  accent: '#0d6172',
  accentInk: '#f7fdfe',
  accentSoft: '#d7ebef',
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
  scrim: '#0b151b',
  selected: '#c9e4ea',
}

export const radii = { sm: 10, md: 14, lg: 20, pill: 999 } as const
export const spacing = { xs: 6, sm: 10, md: 16, lg: 22, xl: 30 } as const

export function paletteFor(mode: ThemeMode): AppColors {
  return mode === 'dark' ? darkColors : lightColors
}
