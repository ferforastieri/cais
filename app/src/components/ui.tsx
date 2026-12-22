import { Ionicons } from '@expo/vector-icons'
import type { ReactNode } from 'react'
import {
  ActivityIndicator,
  Modal,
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
import { radii, spacing, fonts, type AppColors } from '../theme'

type IconName = keyof typeof Ionicons.glyphMap

export function Card({ children, style }: { children: ReactNode; style?: ViewStyle | ViewStyle[] }) {
  const { colors } = useAppTheme()
  return (
    <View style={[baseStyles.card, { backgroundColor: colors.panel, borderColor: colors.line }, style]}>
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
}: {
  title?: string
  onPress: () => void
  icon?: IconName
  tone?: 'neutral' | 'accent' | 'danger' | 'coral' | 'warning'
  disabled?: boolean
  compact?: boolean
  style?: ViewStyle | ViewStyle[]
  loading?: boolean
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
      accessibilityLabel={title}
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
        <Text style={[baseStyles.ghostText, compact && { fontSize: 12 }, { color }]}>{title}</Text>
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
}: {
  icon: IconName
  onPress: () => void
  label: string
  tone?: 'neutral' | 'accent' | 'danger' | 'coral'
  disabled?: boolean
  active?: boolean
}) {
  const { colors } = useAppTheme()
  const color =
    active || tone === 'accent'
      ? colors.accent
      : tone === 'danger'
        ? colors.danger
        : tone === 'coral'
          ? colors.coral
          : colors.ink
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected: Boolean(active) }}
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        baseStyles.iconButton,
        active && { backgroundColor: colors.accentSoft },
        { opacity: disabled ? 0.35 : pressed ? 0.6 : 1 },
      ]}
    >
      <Ionicons name={icon} size={19} color={color} />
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
          multiline && baseStyles.inputMultiline,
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

export function ProgressBar({ value }: { value: number }) {
  const { colors } = useAppTheme()
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
  return (
    <View style={[baseStyles.progressTrack, { backgroundColor: colors.surface }]}>
      <View
        style={[
          baseStyles.progressFill,
          { width: `${Math.round(clamped * 100)}%`, backgroundColor: colors.accent },
        ]}
      />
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
      <View style={[baseStyles.emptyIcon, { backgroundColor: colors.accentSoft }]}>
        <Ionicons name={icon} size={30} color={colors.accent} />
      </View>
      <Text style={[baseStyles.emptyTitle, { color: colors.ink }]}>{title}</Text>
      <Text style={[baseStyles.emptyDescription, { color: colors.muted }]}>{description}</Text>
      {action ? <View style={{ marginTop: 8 }}>{action}</View> : null}
    </View>
  )
}

export function SectionHeader({
  title,
  subtitle,
  right,
  icon = 'sparkles-outline',
  onTitlePress,
  titleAccessibilityLabel,
}: {
  title: string
  subtitle?: string
  right?: ReactNode
  icon?: IconName
  onTitlePress?: () => void
  titleAccessibilityLabel?: string
}) {
  const { colors } = useAppTheme()
  const titleBlock = (
    <>
      <View
        style={[
          baseStyles.headerIcon,
          { backgroundColor: colors.accentSoft, borderColor: colors.line },
        ]}
      >
        <Ionicons name={icon} size={21} color={colors.accent} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={[baseStyles.headerTitle, { color: colors.ink }]} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={[baseStyles.headerSubtitle, { color: colors.muted }]} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {onTitlePress ? (
        <Ionicons name="chevron-down" size={18} color={colors.muted} />
      ) : null}
    </>
  )
  return (
    <View style={[baseStyles.header, { borderBottomColor: colors.line }]}>
      {onTitlePress ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={titleAccessibilityLabel ?? title}
          onPress={onTitlePress}
          style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 12 }}
        >
          {titleBlock}
        </Pressable>
      ) : (
        <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          {titleBlock}
        </View>
      )}
      {right ? <View style={baseStyles.headerRight}>{right}</View> : null}
    </View>
  )
}

export const ScreenHeader = SectionHeader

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
      <View
        style={[
          baseStyles.checkbox,
          {
            borderColor: checked ? colors.accent : colors.lineStrong,
            backgroundColor: checked ? colors.accent : 'transparent',
          },
        ]}
      >
        {checked ? <Ionicons name="checkmark" size={14} color={colors.accentInk} /> : null}
      </View>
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
  wide,
  scroll = true,
}: {
  visible: boolean
  title: string
  subtitle?: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
  scroll?: boolean
}) {
  const { colors } = useAppTheme()
  const { width } = useWindowDimensions()
  const narrow = width < 720
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={baseStyles.modalBackdrop}>
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim, opacity: 0.66 }]} />
        <Pressable
          accessibilityLabel="Fechar"
          style={StyleSheet.absoluteFill}
          onPress={onClose}
        />
        <View
          style={[
            baseStyles.modalCard,
            {
              backgroundColor: colors.panel,
              borderColor: colors.line,
              width: narrow ? '100%' : '92%',
              maxWidth: wide ? 980 : 640,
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
            <IconButton icon="close" onPress={onClose} label="Fechar" />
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
            <View style={[baseStyles.modalBody, { flex: 1 }]}>{children}</View>
          )}
          {footer ? (
            <View style={[baseStyles.modalFooter, { borderTopColor: colors.line }]}>{footer}</View>
          ) : null}
        </View>
      </View>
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

export function Toast({ text, tone = 'success' }: { text: string | null; tone?: 'success' | 'error' }) {
  const { colors } = useAppTheme()
  if (!text) return null
  return (
    <View
      pointerEvents="none"
      style={[
        baseStyles.toast,
        { backgroundColor: tone === 'error' ? colors.dangerSoft : colors.surfaceHigh, borderColor: colors.lineStrong },
      ]}
    >
      <Ionicons
        name={tone === 'error' ? 'alert-circle-outline' : 'checkmark-circle-outline'}
        size={17}
        color={tone === 'error' ? colors.dangerInk : colors.success}
      />
      <Text style={[baseStyles.toastText, { color: colors.ink }]}>{text}</Text>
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
    minHeight: 50,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: spacing.md,
  },
  primaryCompact: { minHeight: 38, paddingHorizontal: 12, borderRadius: radii.sm },
  primaryButtonText: { fontSize: 15, fontFamily: fonts.extraBold, letterSpacing: 0.2 },
  ghostButton: {
    minHeight: 40,
    paddingHorizontal: 10,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 6,
  },
  ghostCompact: { minHeight: 34, paddingHorizontal: 8 },
  ghostText: { fontSize: 13, fontFamily: fonts.bold },
  iconButton: {
    width: 38,
    height: 38,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fieldLabel: { fontSize: 12, fontFamily: fonts.bold, letterSpacing: 0.4 },
  input: {
    borderWidth: 1,
    borderRadius: radii.md,
    fontSize: 15,
    paddingHorizontal: 14,
    paddingVertical: 12,
    minHeight: 46,
  },
  inputMultiline: { minHeight: 110, textAlignVertical: 'top', fontFamily: 'monospace' },
  fieldError: { fontSize: 12 },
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
  emptyIcon: {
    width: 64,
    height: 64,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  emptyTitle: { fontSize: 17, fontFamily: fonts.extraBold, textAlign: 'center' },
  emptyDescription: { fontSize: 13, textAlign: 'center', lineHeight: 19 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    paddingBottom: spacing.md,
    gap: spacing.sm,
    borderBottomWidth: 1,
  },
  headerIcon: {
    width: 42,
    height: 42,
    borderRadius: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: { fontSize: 25, fontFamily: fonts.extraBold, letterSpacing: -0.4 },
  headerSubtitle: { fontSize: 13, marginTop: 2 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  segmented: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    borderRadius: radii.md,
    borderWidth: 1,
    padding: 3,
    gap: 3,
  },
  segment: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentText: { fontSize: 12.5, fontFamily: fonts.bold },
  checkboxRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 },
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
    position: 'absolute',
    bottom: 82,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderRadius: radii.pill,
    paddingHorizontal: 16,
    paddingVertical: 10,
    zIndex: 60,
  },
  toastText: { fontSize: 13, fontFamily: fonts.bold },
  codeText: { fontFamily: 'monospace', fontSize: 12 },
})
