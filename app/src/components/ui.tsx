import { Ionicons } from '@expo/vector-icons'
import { useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode, type RefObject } from 'react'
import {
  ActivityIndicator,
  Animated,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type TextInputProps,
  type ViewStyle,
} from 'react-native'
import { useAppTheme } from '../ThemeProvider'
import { control, radii, spacing, fonts, type AppColors } from '../theme'

type IconName = keyof typeof Ionicons.glyphMap

export function Card({
  children,
  style,
  testID,
}: {
  children: ReactNode
  style?: ViewStyle | ViewStyle[]
  testID?: string
}) {
  const { colors } = useAppTheme()
  return (
    <View
      testID={testID}
      style={[baseStyles.card, { backgroundColor: colors.panel, borderColor: colors.line }, style]}
    >
      {children}
    </View>
  )
}

export function SectionTitle({
  title,
  right,
  icon,
}: {
  title: string
  right?: ReactNode
  icon?: IconName
}) {
  const { colors } = useAppTheme()
  return (
    <View style={baseStyles.sectionRow}>
      <View style={baseStyles.sectionTitleWrap}>
        {icon ? <Ionicons name={icon} size={14} color={colors.accent} /> : null}
        <Text style={[baseStyles.sectionTitle, { color: colors.muted }]}>{title}</Text>
      </View>
      {right}
    </View>
  )
}

export function Pill({
  label,
  tone = 'neutral',
  icon,
}: {
  label: string
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  icon?: IconName
}) {
  const { colors } = useAppTheme()
  const palette = {
    neutral: { bg: colors.surface, ink: colors.muted },
    accent: { bg: colors.accentSoft, ink: colors.accent },
    success: { bg: colors.successSoft, ink: colors.success },
    warning: { bg: colors.warningSoft, ink: colors.warningInk },
    danger: { bg: colors.dangerSoft, ink: colors.dangerInk },
  }[tone]
  return (
    <View style={[baseStyles.pill, { backgroundColor: palette.bg }]}>
      {icon ? <Ionicons name={icon} size={12} color={palette.ink} /> : null}
      <Text style={[baseStyles.pillText, { color: palette.ink }]}>{label}</Text>
    </View>
  )
}

export function PrimaryButton({
  title,
  onPress,
  disabled,
  loading,
  icon,
  tone = 'accent',
  style,
  compact,
}: {
  title: string
  onPress: () => void
  disabled?: boolean
  loading?: boolean
  icon?: IconName
  tone?: 'accent' | 'coral' | 'danger' | 'success'
  style?: ViewStyle | ViewStyle[]
  compact?: boolean
}) {
  const { colors } = useAppTheme()
  const backgroundColor =
    tone === 'coral'
      ? colors.coral
      : tone === 'danger'
        ? colors.dangerSoft
        : tone === 'success'
          ? colors.success
          : colors.accent
  const textColor =
    tone === 'coral'
      ? colors.coralInk
      : tone === 'danger'
        ? colors.danger
        : tone === 'success'
          ? colors.accentInk
          : colors.accentInk
  const inactive = Boolean(disabled || loading)
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: inactive, busy: Boolean(loading) }}
      onPress={onPress}
      disabled={inactive}
      style={({ pressed }) => [
        baseStyles.primaryButton,
        compact && baseStyles.primaryCompact,
        { backgroundColor, opacity: inactive ? 0.45 : pressed ? 0.8 : 1 },
        style as ViewStyle,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={textColor} />
      ) : icon ? (
        <Ionicons name={icon} size={compact ? 16 : 18} color={textColor} />
      ) : null}
      <Text style={[baseStyles.primaryButtonText, compact && { fontSize: 13 }, { color: textColor }]}>
        {title}
      </Text>
    </Pressable>
  )
}

export function GhostButton({
  title,
  onPress,
  icon,
  tone = 'neutral',
  disabled,
  compact,
  style,
  loading,
  accessibilityLabel,
}: {
  title?: string
  onPress: () => void
  icon?: IconName
  tone?: 'neutral' | 'accent' | 'danger' | 'coral' | 'warning'
  disabled?: boolean
  compact?: boolean
  style?: ViewStyle | ViewStyle[]
  loading?: boolean
  accessibilityLabel?: string
}) {
  const { colors } = useAppTheme()
  const color =
    tone === 'danger'
      ? colors.dangerInk
      : tone === 'coral'
        ? colors.coral
        : tone === 'warning'
          ? colors.warningInk
          : tone === 'accent'
            ? colors.accent
            : colors.ink
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      onPress={onPress}
      disabled={Boolean(disabled || loading)}
      style={({ pressed }) => [
        baseStyles.ghostButton,
        compact && baseStyles.ghostCompact,
        { opacity: disabled || loading ? 0.38 : pressed ? 0.62 : 1 },
        style as ViewStyle,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={color} />
      ) : icon ? (
        <Ionicons name={icon} size={compact ? 17 : 18} color={color} />
      ) : null}
      {title ? (
        <Text
          numberOfLines={1}
          style={[baseStyles.ghostText, compact && { fontSize: 12 }, { color, flexShrink: 1 }]}
        >
          {title}
        </Text>
      ) : null}
    </Pressable>
  )
}

export function IconButton({
  icon,
  onPress,
  label,
  tone = 'neutral',
  disabled,
  active,
  color: colorOverride,
  compact,
  loading,
}: {
  icon: IconName
  onPress: () => void
  label: string
  tone?: 'neutral' | 'accent' | 'danger' | 'coral'
  disabled?: boolean
  active?: boolean
  color?: string
  compact?: boolean
  loading?: boolean
}) {
  const { colors } = useAppTheme()
  const color =
    colorOverride ??
    (active || tone === 'accent'
      ? colors.accent
      : tone === 'danger'
        ? colors.danger
        : tone === 'coral'
          ? colors.coral
          : colors.ink)
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{
        disabled: Boolean(disabled || loading),
        selected: Boolean(active),
        busy: Boolean(loading),
      }}
      onPress={onPress}
      disabled={Boolean(disabled || loading)}
      style={({ pressed }) => [
        baseStyles.iconButton,
        compact && baseStyles.iconCompact,
        active && { backgroundColor: colors.accentSoft },
        { opacity: disabled || loading ? 0.35 : pressed ? 0.6 : 1 },
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={color} />
      ) : (
        <Ionicons name={icon} size={19} color={color} />
      )}
    </Pressable>
  )
}

export function Field({
  label,
  error,
  multiline,
  style,
  inputStyle,
  ...props
}: TextInputProps & {
  label: string
  error?: string | null
  style?: ViewStyle
  inputStyle?: ViewStyle
}) {
  const { colors } = useAppTheme()
  return (
    <View style={[{ gap: 6 }, style]}>
      <Text style={[baseStyles.fieldLabel, { color: colors.muted }]}>{label}</Text>
      <TextInput
        placeholderTextColor={colors.faint}
        multiline={multiline}
        style={[
          baseStyles.input,
          multiline ? baseStyles.inputMultiline : baseStyles.inputSingle,
          {
            backgroundColor: colors.panel2,
            borderColor: error ? colors.danger : colors.line,
            color: colors.ink,
          },
          inputStyle,
        ]}
        autoCorrect={false}
        {...props}
      />
      {error ? <Text style={[baseStyles.fieldError, { color: colors.danger }]}>{error}</Text> : null}
    </View>
  )
}

/** Campo de senha com o mesmo tamanho do Field e botão de mostrar/ocultar. */
export function PasswordField({
  label,
  error,
  style,
  inputStyle,
  ...props
}: Omit<TextInputProps, 'secureTextEntry' | 'style'> & {
  label: string
  error?: string | null
  style?: ViewStyle
  inputStyle?: ViewStyle
}) {
  const { colors } = useAppTheme()
  const [visible, setVisible] = useState(false)
  return (
    <View style={[{ gap: 6 }, style]}>
      <Text style={[baseStyles.fieldLabel, { color: colors.muted }]}>{label}</Text>
      <View
        style={[
          baseStyles.passwordWrap,
          {
            backgroundColor: colors.panel2,
            borderColor: error ? colors.danger : colors.line,
          },
        ]}
      >
        <TextInput
          placeholderTextColor={colors.faint}
          secureTextEntry={!visible}
          autoCorrect={false}
          autoCapitalize="none"
          style={[baseStyles.passwordInput, { color: colors.ink }, inputStyle]}
          {...props}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={visible ? 'Ocultar senha' : 'Mostrar senha'}
          onPress={() => setVisible((value) => !value)}
          style={({ pressed }) => [baseStyles.passwordToggle, { opacity: pressed ? 0.6 : 1 }]}
        >
          <Ionicons name={visible ? 'eye-off-outline' : 'eye-outline'} size={19} color={colors.muted} />
        </Pressable>
      </View>
      {error ? <Text style={[baseStyles.fieldError, { color: colors.danger }]}>{error}</Text> : null}
    </View>
  )
}

/** Campo de busca com a mesma altura dos demais controles. */
export function SearchField({
  value,
  onChangeText,
  placeholder,
  onClear,
  inputRef,
  style,
  ...props
}: Omit<TextInputProps, 'style'> & {
  value: string
  onChangeText: (value: string) => void
  placeholder: string
  onClear?: () => void
  inputRef?: RefObject<ComponentRef<typeof TextInput> | null>
  style?: ViewStyle
}) {
  const { colors } = useAppTheme()
  return (
    <View
      style={[
        baseStyles.searchField,
        { backgroundColor: colors.panel2, borderColor: colors.line },
        style,
      ]}
    >
      <View testID="search-leading-icon" style={baseStyles.searchLeadingIcon}>
        <Ionicons name="search-outline" size={18} color={colors.faint} />
      </View>
      <TextInput
        ref={inputRef}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.faint}
        autoCapitalize="none"
        autoCorrect={false}
        style={[baseStyles.searchInput, { color: colors.ink }]}
        {...props}
      />
      {onClear && value ? (
        <Pressable
          testID="search-clear"
          accessibilityRole="button"
          accessibilityLabel="Limpar busca"
          onPress={onClear}
          hitSlop={6}
          style={({ pressed }) => [baseStyles.searchClear, { opacity: pressed ? 0.6 : 1 }]}
        >
          <View testID="search-clear-dot" style={[baseStyles.searchClearDot, { backgroundColor: colors.muted }]}>
            <Ionicons
              name="close"
              size={12}
              color={colors.panel2}
              style={baseStyles.searchClearGlyph}
            />
          </View>
        </Pressable>
      ) : null}
    </View>
  )
}

export type SelectOption<T extends string> = {
  value: T
  label: string
  disabled?: boolean
}

/** Select nativo do Cais: gatilho de 36 px e lista em modal acessível. */
export function Select<T extends string>({
  label,
  value,
  options,
  onChange,
  placeholder = 'Selecione',
  compact,
  disabled,
  error,
  style,
}: {
  label?: string
  value: T | null
  options: Array<SelectOption<T>>
  onChange: (value: T) => void
  placeholder?: string
  compact?: boolean
  disabled?: boolean
  error?: string | null
  style?: ViewStyle | ViewStyle[]
}) {
  const { colors } = useAppTheme()
  const [open, setOpen] = useState(false)
  const selected = options.find((option) => option.value === value) ?? null
  return (
    <View style={[{ gap: 6 }, style]}>
      {label ? <Text style={[baseStyles.fieldLabel, { color: colors.muted }]}>{label}</Text> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label ?? placeholder}
        accessibilityState={{ expanded: open, disabled: Boolean(disabled) }}
        disabled={disabled}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [
          baseStyles.selectTrigger,
          compact && { paddingHorizontal: 6, gap: 4 },
          {
            backgroundColor: colors.panel2,
            borderColor: error ? colors.danger : colors.line,
            opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
          },
        ]}
      >
        <Text
          style={[baseStyles.selectValue, { color: selected ? colors.ink : colors.faint }]}
          numberOfLines={1}
        >
          {selected?.label ?? placeholder}
        </Text>
        <Ionicons name="chevron-down" size={18} color={colors.muted} />
      </Pressable>
      {error ? <Text style={[baseStyles.fieldError, { color: colors.danger }]}>{error}</Text> : null}
      <ModalPanel
        visible={open}
        title={label ?? placeholder}
        onClose={() => setOpen(false)}
        compact
        footer={
          <GhostButton title="Fechar" onPress={() => setOpen(false)} />
        }
      >
        <View style={{ gap: 6 }}>
          {options.map((option) => {
            const active = option.value === value
            return (
              <Pressable
                key={option.value}
                accessibilityRole="radio"
                accessibilityLabel={option.label}
                accessibilityState={{ selected: active, disabled: Boolean(option.disabled) }}
                disabled={option.disabled}
                onPress={() => {
                  onChange(option.value)
                  setOpen(false)
                }}
                style={({ pressed }) => [
                  baseStyles.selectOption,
                  {
                    borderColor: active ? colors.accent : colors.line,
                    backgroundColor: active ? colors.accentSoft : colors.panel2,
                    opacity: option.disabled ? 0.4 : pressed ? 0.7 : 1,
                  },
                ]}
              >
                <Text style={[baseStyles.selectOptionText, { color: colors.ink }]} numberOfLines={1}>
                  {option.label}
                </Text>
                {active ? <Ionicons name="checkmark" size={18} color={colors.accent} /> : null}
              </Pressable>
            )
          })}
        </View>
      </ModalPanel>
    </View>
  )
}

function isoDateToParts(value: string | null): { year: number; month: number; day: number } | null {
  if (!value) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2]) - 1
  const day = Number(match[3])
  const date = new Date(year, month, day)
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) return null
  return { year, month, day }
}

function partsToIso(year: number, month: number, day: number): string {
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function formatBrDate(value: string | null): string | null {
  const parts = isoDateToParts(value)
  if (!parts) return null
  return `${String(parts.day).padStart(2, '0')}/${String(parts.month + 1).padStart(2, '0')}/${parts.year}`
}

/** Seletor de data do Cais, com o gatilho na altura padrão de 36 px. */
export function DatePicker({
  label,
  value,
  onChange,
  placeholder = 'dd/mm/aaaa',
  disabled,
  error,
  style,
}: {
  label?: string
  value: string | null
  onChange: (value: string | null) => void
  placeholder?: string
  disabled?: boolean
  error?: string | null
  style?: ViewStyle | ViewStyle[]
}) {
  const { colors } = useAppTheme()
  const [open, setOpen] = useState(false)
  const now = new Date()
  const initial = isoDateToParts(value) ?? {
    year: now.getFullYear(),
    month: now.getMonth(),
    day: now.getDate(),
  }
  const [viewYear, setViewYear] = useState(initial.year)
  const [viewMonth, setViewMonth] = useState(initial.month)

  const days = useMemo(() => {
    const firstWeekday = new Date(viewYear, viewMonth, 1).getDay()
    const totalDays = new Date(viewYear, viewMonth + 1, 0).getDate()
    const cells: Array<number | null> = []
    for (let index = 0; index < firstWeekday; index += 1) cells.push(null)
    for (let day = 1; day <= totalDays; day += 1) cells.push(day)
    while (cells.length % 7 !== 0) cells.push(null)
    return cells
  }, [viewMonth, viewYear])

  const monthLabel = new Date(viewYear, viewMonth, 1).toLocaleDateString('pt-BR', {
    month: 'long',
    year: 'numeric',
  })

  function openPicker() {
    const parts = isoDateToParts(value)
    const today = new Date()
    setViewYear(parts?.year ?? today.getFullYear())
    setViewMonth(parts?.month ?? today.getMonth())
    setOpen(true)
  }

  function shiftMonth(delta: number) {
    const next = new Date(viewYear, viewMonth + delta, 1)
    setViewYear(next.getFullYear())
    setViewMonth(next.getMonth())
  }

  const todayIso = partsToIso(now.getFullYear(), now.getMonth(), now.getDate())
  const selectedParts = isoDateToParts(value)
  const formatted = formatBrDate(value)

  return (
    <View style={[{ gap: 6 }, style]}>
      {label ? <Text style={[baseStyles.fieldLabel, { color: colors.muted }]}>{label}</Text> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label ?? placeholder}
        accessibilityState={{ expanded: open, disabled: Boolean(disabled) }}
        disabled={disabled}
        onPress={openPicker}
        style={({ pressed }) => [
          baseStyles.selectTrigger,
          {
            backgroundColor: colors.panel2,
            borderColor: error ? colors.danger : colors.line,
            opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
          },
        ]}
      >
        <Text style={[baseStyles.selectValue, { color: formatted ? colors.ink : colors.faint }]}>
          {formatted ?? placeholder}
        </Text>
        <Ionicons name="calendar-outline" size={18} color={colors.muted} />
      </Pressable>
      {error ? <Text style={[baseStyles.fieldError, { color: colors.danger }]}>{error}</Text> : null}
      <ModalPanel
        visible={open}
        title={label ?? 'Escolher data'}
        onClose={() => setOpen(false)}
        compact
        footer={
          <>
            {value ? (
              <GhostButton
                title="Limpar"
                onPress={() => {
                  onChange(null)
                  setOpen(false)
                }}
              />
            ) : null}
            <GhostButton
              title="Hoje"
              tone="accent"
              onPress={() => {
                onChange(todayIso)
                setOpen(false)
              }}
            />
          </>
        }
      >
        <View style={{ gap: 10 }}>
          <View style={baseStyles.calendarHead}>
            <IconButton icon="chevron-back" label="Mês anterior" onPress={() => shiftMonth(-1)} />
            <Text style={[baseStyles.calendarMonth, { color: colors.ink }]}>{monthLabel}</Text>
            <IconButton icon="chevron-forward" label="Próximo mês" onPress={() => shiftMonth(1)} />
          </View>
          <View style={baseStyles.calendarWeek}>
            {['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'].map((weekday) => (
              <Text key={weekday} style={[baseStyles.calendarWeekday, { color: colors.muted }]}>
                {weekday}
              </Text>
            ))}
          </View>
          <View style={baseStyles.calendarGrid}>
            {days.map((day, index) => {
              if (day === null) {
                return <View key={`empty-${index}`} style={baseStyles.calendarCell} />
              }
              const iso = partsToIso(viewYear, viewMonth, day)
              const selected =
                selectedParts?.year === viewYear &&
                selectedParts?.month === viewMonth &&
                selectedParts?.day === day
              const isToday = iso === todayIso
              return (
                <View key={iso} style={baseStyles.calendarCell}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Dia ${day}/${viewMonth + 1}/${viewYear}`}
                    accessibilityState={{ selected }}
                    onPress={() => {
                      onChange(iso)
                      setOpen(false)
                    }}
                    style={({ pressed }) => [
                      baseStyles.calendarDay,
                      {
                        backgroundColor: selected ? colors.accent : 'transparent',
                        borderColor: isToday ? colors.accent : 'transparent',
                        opacity: pressed ? 0.65 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        baseStyles.calendarDayText,
                        { color: selected ? colors.accentInk : colors.ink },
                      ]}
                    >
                      {day}
                    </Text>
                  </Pressable>
                </View>
              )
            })}
          </View>
        </View>
      </ModalPanel>
    </View>
  )
}

export function ProgressBar({ value }: { value: number | null }) {
  const { colors } = useAppTheme()
  const indeterminate = value === null
  const position = useRef(new Animated.Value(0)).current
  useEffect(() => {
    if (!indeterminate) return
    const animation = Animated.loop(Animated.sequence([
      Animated.timing(position, { toValue: 1, duration: 700, useNativeDriver: false, isInteraction: false }),
      Animated.timing(position, { toValue: 0, duration: 700, useNativeDriver: false, isInteraction: false }),
    ]))
    animation.start()
    return () => animation.stop()
  }, [indeterminate, position])
  const measured = value ?? 0
  const clamped = Math.max(0, Math.min(1, Number.isFinite(measured) ? measured : 0))
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityValue={indeterminate ? undefined : { min: 0, max: 100, now: Math.round(clamped * 100) }}
      style={[baseStyles.progressTrack, { backgroundColor: colors.surface }]}
    >
      {indeterminate ? (
        <Animated.View
          style={[baseStyles.progressFill, {
            width: '30%',
            left: position.interpolate({ inputRange: [0, 1], outputRange: ['0%', '70%'] }),
            backgroundColor: colors.accent,
          }]}
        />
      ) : (
        <View
          style={[
            baseStyles.progressFill,
            { width: `${Math.round(clamped * 100)}%`, backgroundColor: colors.accent },
          ]}
        />
      )}
    </View>
  )
}

export function Notice({
  text,
  tone = 'info',
  icon = 'information-circle-outline',
  action,
}: {
  text: string
  tone?: 'info' | 'error' | 'success' | 'warning'
  icon?: IconName
  action?: ReactNode
}) {
  const { colors } = useAppTheme()
  const color =
    tone === 'error'
      ? colors.dangerInk
      : tone === 'success'
        ? colors.success
        : tone === 'warning'
          ? colors.warningInk
          : colors.muted
  const background =
    tone === 'error'
      ? colors.dangerSoft
      : tone === 'success'
        ? colors.successSoft
        : tone === 'warning'
          ? colors.warningSoft
          : colors.panel2
  return (
    <View style={[baseStyles.notice, { backgroundColor: background }]}>
      <Ionicons name={icon} size={16} color={color} style={{ marginTop: 1 }} />
      <Text style={[baseStyles.noticeText, { color }]}>{text}</Text>
      {action}
    </View>
  )
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: IconName
  title: string
  description: string
  action?: ReactNode
}) {
  const { colors } = useAppTheme()
  return (
    <View style={baseStyles.empty}>
      <Ionicons name={icon} size={34} color={colors.accent} />
      <Text style={[baseStyles.emptyTitle, { color: colors.ink }]}>{title}</Text>
      <Text style={[baseStyles.emptyDescription, { color: colors.muted }]}>{description}</Text>
      {action ? <View style={{ marginTop: 8 }}>{action}</View> : null}
    </View>
  )
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T
  options: Array<{ value: T; label: string; badge?: string | number }>
  onChange: (value: T) => void
}) {
  const { colors } = useAppTheme()
  return (
    <View style={[baseStyles.segmented, { backgroundColor: colors.panel2, borderColor: colors.line }]}>
      {options.map((option) => {
        const active = option.value === value
        return (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(option.value)}
            style={[
              baseStyles.segment,
              active && { backgroundColor: colors.accent },
            ]}
          >
            <Text
              style={[
                baseStyles.segmentText,
                { color: active ? colors.accentInk : colors.muted },
              ]}
            >
              {option.label}
              {option.badge !== undefined ? ` ${option.badge}` : ''}
            </Text>
          </Pressable>
        )
      })}
    </View>
  )
}

export function CheckboxMark({
  checked,
  backgroundColor,
}: {
  checked: boolean
  backgroundColor?: string
}) {
  const { colors } = useAppTheme()
  return (
    <View
      style={[
        baseStyles.checkbox,
        {
          borderColor: checked ? colors.accent : colors.lineStrong,
          backgroundColor: checked ? colors.accent : backgroundColor ?? 'transparent',
        },
      ]}
    >
      {checked ? <Ionicons name="checkmark" size={14} color={colors.accentInk} /> : null}
    </View>
  )
}

export function CheckboxRow({
  checked,
  label,
  onChange,
}: {
  checked: boolean
  label: string
  onChange: (checked: boolean) => void
}) {
  const { colors } = useAppTheme()
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      onPress={() => onChange(!checked)}
      style={baseStyles.checkboxRow}
    >
      <CheckboxMark checked={checked} />
      <Text style={[baseStyles.checkboxLabel, { color: colors.ink }]}>{label}</Text>
    </Pressable>
  )
}

export function ModalPanel({
  visible,
  title,
  subtitle,
  onClose,
  children,
  footer,
  headerActions,
  overlay,
  wide,
  compact,
  scroll = true,
  dismissible = true,
}: {
  visible: boolean
  title: string
  subtitle?: string
  onClose: () => void
  children?: ReactNode
  footer?: ReactNode
  headerActions?: ReactNode
  /** Camada visual sobre a tela inteira do modal (ex.: animação de tema). */
  overlay?: ReactNode
  wide?: boolean
  compact?: boolean
  scroll?: boolean
  /** Quando falso, o modal só fecha pela ação do chamador (sem X nem toque fora). */
  dismissible?: boolean
}) {
  const { colors } = useAppTheme()
  const { width } = useWindowDimensions()
  const narrow = width < 720
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={() => {
        if (dismissible) onClose()
      }}
    >
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : Platform.OS === 'android' ? 'height' : undefined}
      >
      <View style={baseStyles.modalBackdrop}>
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim, opacity: 0.66 }]} />
        {dismissible ? (
          <Pressable
            accessibilityLabel="Fechar"
            style={StyleSheet.absoluteFill}
            onPress={onClose}
          />
        ) : null}
        <View
          style={[
            baseStyles.modalCard,
            {
              backgroundColor: colors.panel,
              borderColor: colors.line,
              width: narrow ? '100%' : '92%',
              maxWidth: wide ? 980 : compact ? 440 : 640,
              maxHeight: narrow ? '94%' : '88%',
              borderRadius: narrow ? 18 : 20,
            },
          ]}
        >
          <View style={[baseStyles.modalHeader, { borderBottomColor: colors.line }]}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={[baseStyles.modalTitle, { color: colors.ink }]} numberOfLines={2}>
                {title}
              </Text>
              {subtitle ? (
                <Text style={[baseStyles.modalSubtitle, { color: colors.muted }]} numberOfLines={1}>
                  {subtitle}
                </Text>
              ) : null}
            </View>
            {headerActions ? (
              <View style={baseStyles.modalHeaderActions}>{headerActions}</View>
            ) : null}
            {dismissible ? (
              <IconButton icon="close" onPress={onClose} label="Fechar" />
            ) : null}
          </View>
          {scroll ? (
            <ScrollView
              style={{ flexShrink: 1 }}
              contentContainerStyle={baseStyles.modalBody}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {children}
            </ScrollView>
          ) : (
            <View style={[baseStyles.modalBody, { flexShrink: 1 }]}>{children}</View>
          )}
          {footer ? (
            <View style={[baseStyles.modalFooter, { borderTopColor: colors.line }]}>{footer}</View>
          ) : null}
        </View>
        {overlay ? (
          <View pointerEvents="none" style={baseStyles.modalOverlay}>
            {overlay}
          </View>
        ) : null}
      </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

export function Spinner({ label }: { label?: string }) {
  const { colors } = useAppTheme()
  return (
    <View style={{ alignItems: 'center', justifyContent: 'center', padding: 24, gap: 10 }}>
      <ActivityIndicator size="large" color={colors.accent} />
      {label ? <Text style={{ color: colors.muted, fontSize: 13 }}>{label}</Text> : null}
    </View>
  )
}

export function Divider() {
  const { colors } = useAppTheme()
  return <View style={{ height: 1, backgroundColor: colors.line }} />
}

export type ToastTone = 'success' | 'error' | 'warning' | 'progress'

export function DownloadStatus({ feedback }: { feedback?: import('../types').DownloadFeedback }) {
  const { colors } = useAppTheme()
  if (!feedback) return null
  const color = feedback.tone === 'error' ? colors.dangerInk
    : feedback.tone === 'progress' ? colors.accent : colors.success
  return (
    <View style={{ gap: 4, marginTop: 4, alignSelf: 'stretch' }}>
      <Text
        testID="download-status"
        accessibilityLiveRegion="polite"
        style={{ color, fontSize: 12, flexShrink: 1 }}
      >
        {feedback.text}
      </Text>
      {feedback.tone === 'progress' ? (
        <ProgressBar value={feedback.percent == null ? null : feedback.percent / 100} />
      ) : null}
    </View>
  )
}

export function Toast({
  text,
  tone = 'success',
  action,
}: {
  text: string | null
  tone?: ToastTone
  action?: { label: string; onPress: () => void; loading?: boolean }
}) {
  const { colors } = useAppTheme()
  if (!text) return null
  const palette =
    tone === 'error'
      ? {
          backgroundColor: colors.dangerSoft,
          borderColor: colors.danger,
          color: colors.dangerInk,
          icon: 'alert-circle-outline' as const,
        }
      : tone === 'warning'
        ? {
            backgroundColor: colors.warningSoft,
            borderColor: colors.warning,
            color: colors.warningInk,
            icon: 'warning-outline' as const,
          }
        : tone === 'progress'
          ? {
              backgroundColor: colors.accentSoft,
              borderColor: colors.accent,
              color: colors.accent,
              icon: 'download-outline' as const,
            }
          : {
              backgroundColor: colors.successSoft,
              borderColor: colors.success,
              color: colors.success,
              icon: 'checkmark-circle-outline' as const,
            }
  return (
    <View
      testID="toast"
      pointerEvents={action ? 'box-none' : 'none'}
      style={[
        baseStyles.toast,
        { backgroundColor: palette.backgroundColor, borderColor: palette.borderColor },
      ]}
    >
      <Ionicons name={palette.icon} size={14} color={palette.color} />
      <Text accessibilityLiveRegion="polite" style={[baseStyles.toastText, { color: palette.color }]} numberOfLines={2}>
        {text}
      </Text>
      {action ? <GhostButton
        title={action.label}
        tone="accent"
        compact
        loading={action.loading}
        onPress={action.onPress}
      /> : null}
    </View>
  )
}

export function CodeText({ children, style }: { children: ReactNode; style?: object }) {
  return <Text style={[baseStyles.codeText, style]}>{children}</Text>
}

const baseStyles = StyleSheet.create({
  card: {
    borderRadius: radii.lg,
    borderWidth: 1,
    padding: spacing.md,
  },
  sectionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
    marginTop: spacing.xs,
    gap: 8,
  },
  sectionTitleWrap: { flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 },
  sectionTitle: {
    fontSize: 12,
    fontFamily: fonts.bold,
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radii.pill,
  },
  pillText: { fontSize: 11, fontFamily: fonts.bold },
  primaryButton: {
    height: control.height,
    minHeight: control.height,
    borderRadius: control.radius,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: control.paddingHorizontal,
  },
  primaryCompact: { paddingHorizontal: 10, borderRadius: control.radius },
  primaryButtonText: { fontSize: 14, fontFamily: fonts.extraBold, letterSpacing: 0.2 },
  ghostButton: {
    height: control.height,
    minHeight: control.height,
    paddingHorizontal: control.paddingHorizontal,
    borderRadius: control.radius,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 6,
  },
  ghostCompact: { paddingHorizontal: 8 },
  ghostText: { fontSize: 13, fontFamily: fonts.bold },
  iconButton: {
    width: control.height,
    height: control.height,
    borderRadius: control.radius,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconCompact: { width: control.height, height: control.height, borderRadius: control.radius },
  fieldLabel: { fontSize: 12, fontFamily: fonts.bold, letterSpacing: 0.4 },
  input: {
    borderWidth: 1,
    borderRadius: control.radius,
    fontSize: 14,
    paddingHorizontal: control.paddingHorizontal,
    minHeight: control.height,
  },
  inputSingle: { height: control.height, paddingVertical: 0 },
  inputMultiline: { minHeight: 110, paddingVertical: 10, textAlignVertical: 'top', fontFamily: 'monospace' },
  fieldError: { fontSize: 12 },
  passwordWrap: {
    height: control.height,
    borderWidth: 1,
    borderRadius: control.radius,
    flexDirection: 'row',
    alignItems: 'center',
    overflow: 'hidden',
  },
  passwordInput: {
    flex: 1,
    height: control.height,
    fontSize: 14,
    paddingHorizontal: control.paddingHorizontal,
    paddingVertical: 0,
  },
  passwordToggle: {
    width: control.height,
    height: control.height,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchField: {
    height: control.height,
    borderWidth: 1,
    borderRadius: control.radius,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 14,
    paddingRight: 6,
    gap: 8,
  },
  searchLeadingIcon: {
    width: 18,
    height: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    height: control.height - 2,
    fontSize: 14,
    paddingVertical: 0,
    outlineStyle: 'none',
  } as object,
  searchClear: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchClearDot: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchClearGlyph: {
    includeFontPadding: false,
    height: 12,
    lineHeight: 12,
    textAlign: 'center',
    textAlignVertical: 'center',
  } as object,
  selectTrigger: {
    height: control.height,
    borderWidth: 1,
    borderRadius: control.radius,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: control.paddingHorizontal,
    gap: 8,
  },
  selectValue: { flex: 1, fontSize: 14, fontFamily: fonts.medium },
  selectOption: {
    height: control.height,
    borderWidth: 1,
    borderRadius: control.radius,
    paddingHorizontal: control.paddingHorizontal,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  selectOptionText: { flex: 1, fontSize: 14, fontFamily: fonts.semiBold },
  calendarHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  calendarMonth: { flex: 1, textAlign: 'center', fontSize: 14.5, fontFamily: fonts.extraBold, textTransform: 'capitalize' },
  calendarWeek: { flexDirection: 'row' },
  calendarWeekday: { width: `${100 / 7}%`, textAlign: 'center', fontSize: 11, fontFamily: fonts.bold, textTransform: 'uppercase' },
  calendarGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  calendarCell: { width: `${100 / 7}%`, padding: 2 },
  calendarDay: {
    height: control.height,
    borderRadius: control.radius,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  calendarDayText: { fontSize: 13.5, fontFamily: fonts.semiBold },
  progressTrack: {
    height: 6,
    borderRadius: radii.pill,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: radii.pill,
  },
  notice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 12,
    borderRadius: radii.md,
  },
  noticeText: { flex: 1, fontSize: 12.5, lineHeight: 18 },
  empty: {
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xl,
    gap: 8,
  },
  emptyTitle: { fontSize: 17, fontFamily: fonts.extraBold, textAlign: 'center' },
  emptyDescription: { fontSize: 13, textAlign: 'center', lineHeight: 19 },
  segmented: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    borderRadius: control.radius,
    borderWidth: 1,
    padding: 3,
    gap: 3,
    minHeight: control.height,
  },
  segment: {
    paddingHorizontal: 12,
    paddingVertical: 0,
    height: control.height - 8,
    borderRadius: control.radius - 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentText: { fontSize: 12.5, fontFamily: fonts.bold },
  checkboxRow: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: control.height },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxLabel: { fontSize: 13.5, flex: 1 },
  modalBackdrop: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
  },
  modalOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 20,
    elevation: 20,
  },
  modalCard: {
    borderWidth: 1,
    overflow: 'hidden',
    elevation: 12,
    shadowColor: '#000',
    shadowOpacity: 0.28,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: spacing.md,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  modalTitle: { fontSize: 17, fontFamily: fonts.extraBold },
  modalSubtitle: { fontSize: 12, marginTop: 2 },
  modalHeaderActions: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  modalBody: { padding: spacing.md, gap: 12 },
  modalFooter: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: 8,
    padding: spacing.md,
    borderTopWidth: 1,
  },
  toast: {
    maxWidth: '94%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: radii.pill,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  toastText: { fontSize: 11.5, fontFamily: fonts.semiBold, flexShrink: 1 },
  codeText: { fontFamily: 'monospace', fontSize: 12 },
})
