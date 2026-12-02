import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, type ToastApi, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  type StyleProp,
  Text,
  type TextStyle,
  View,
  type ViewStyle,
} from "react-native";
import type { Tone } from "../shared/review-format";
import { copy } from "./copy";
import type { StatusView } from "./run-view";

/**
 * The plugin's small UI kit (Paseo 0.15 has no buttons, badges or radio rows outside settings).
 * Colors come only from `theme.colors`; sizes follow the spec's type and spacing tables.
 */

export type Theme = PluginHostProps["theme"];
export type WidthClass = "narrow" | "regular" | "wide";

export interface UiContextValue {
  theme: Theme;
  compact: boolean;
  width: WidthClass;
}

const UiContext = createContext<UiContextValue | null>(null);

export function UiProvider({ value, children }: { value: UiContextValue; children: ReactNode }) {
  return <UiContext.Provider value={value}>{children}</UiContext.Provider>;
}

export function useUi(): UiContextValue {
  const value = useContext(UiContext);
  if (!value) throw new Error("UiProvider is missing.");
  return value;
}

/**
 * A plugin dialog. On phones Paseo renders `Modal` content in a bottom sheet outside the plugin's
 * React tree, so the UI kit's provider is created again inside it, with the value of the
 * component that opens the dialog (this one runs in that tree). With a `footer`, the body
 * scrolls on its own and the footer, the dialog's buttons, stays visible below it.
 */
export function Dialog({
  title,
  open,
  onOpenChange,
  footer,
  children,
}: {
  title: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const ui = useUi();
  return (
    <Modal title={title} open={open} onOpenChange={onOpenChange}>
      {footer ? (
        <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
          <UiProvider value={ui}>
            <ScrollView style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ padding: 24, gap: 16 }}>
              {children}
            </ScrollView>
            <View
              style={{
                borderTopWidth: 1,
                borderTopColor: ui.theme.colors.border,
                paddingHorizontal: 24,
                paddingVertical: 16,
                gap: 12,
              }}
            >
              {footer}
            </View>
          </UiProvider>
        </Modal.Content>
      ) : (
        <Modal.Content>
          <UiProvider value={ui}>{children}</UiProvider>
        </Modal.Content>
      )}
    </Modal>
  );
}

export function widthClass(width: number): WidthClass {
  if (width <= 400) return "narrow";
  if (width < 760) return "regular";
  return "wide";
}

export const MONOSPACE = Platform.OS === "ios" ? "Menlo" : "monospace";

export function toneColor(theme: Theme, tone: Tone | "running" | undefined): string {
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    case "running":
      return theme.colors.accent;
    default:
      return theme.colors.foregroundMuted;
  }
}

/** Text styles from the spec's type table, for the current theme. */
export function useText() {
  const { theme } = useUi();
  return useMemo(() => {
    const tabular: TextStyle = { fontVariant: ["tabular-nums"] };
    return {
      panelTitle: { fontSize: 15, lineHeight: 21, fontWeight: "600", color: theme.colors.foreground } as TextStyle,
      sectionTitle: { fontSize: 14, lineHeight: 20, fontWeight: "600", color: theme.colors.foreground } as TextStyle,
      cardTitle: { fontSize: 13, lineHeight: 18, fontWeight: "600", color: theme.colors.foreground } as TextStyle,
      body: { fontSize: 13, lineHeight: 19, color: theme.colors.foreground } as TextStyle,
      secondary: { fontSize: 12, lineHeight: 18, color: theme.colors.foregroundMuted } as TextStyle,
      meta: { fontSize: 11, lineHeight: 16, color: theme.colors.foregroundMuted } as TextStyle,
      mono: { fontSize: 12, lineHeight: 18, fontFamily: MONOSPACE, color: theme.colors.foreground } as TextStyle,
      monoMuted: { fontSize: 12, lineHeight: 18, fontFamily: MONOSPACE, color: theme.colors.foregroundMuted } as TextStyle,
      danger: { fontSize: 12, lineHeight: 18, color: theme.colors.statusDanger } as TextStyle,
      warning: { fontSize: 12, lineHeight: 18, color: theme.colors.statusWarning } as TextStyle,
      tabular,
    };
  }, [theme]);
}

type ButtonVariant = "primary" | "secondary" | "danger";

export function Button({
  label,
  onPress,
  variant = "secondary",
  icon,
  busy = false,
  busyLabel,
  disabled = false,
  fullWidth = false,
  accessibilityLabel,
  style,
}: {
  label: string;
  onPress(): void;
  variant?: ButtonVariant;
  icon?: string;
  busy?: boolean;
  busyLabel?: string;
  disabled?: boolean;
  fullWidth?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const { theme, compact } = useUi();
  const inactive = disabled || busy;
  // A disabled primary button is drawn muted rather than faded: a faded accent fill still reads as
  // enabled in dark mode. While busy it keeps the accent fill and shows the spinner.
  const mutedPrimary = variant === "primary" && disabled && !busy;
  const fg = mutedPrimary
    ? theme.colors.foregroundMuted
    : variant === "primary"
      ? theme.colors.accentForeground
      : variant === "danger"
        ? theme.colors.statusDanger
        : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: inactive, busy }}
      disabled={inactive}
      onPress={onPress}
      hitSlop={compact ? 4 : 0}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
        {
          height: compact ? 40 : 32,
          borderRadius: 8,
          paddingHorizontal: 12,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          alignSelf: fullWidth ? "stretch" : "flex-start",
          opacity: disabled && !mutedPrimary ? 0.5 : 1,
        },
        mutedPrimary
          ? { borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }
          : variant === "primary"
            ? { backgroundColor: theme.colors.accent }
            : {
                borderWidth: 1,
                borderColor: variant === "danger" ? theme.colors.statusDanger : theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : hovered ? theme.colors.surface1 : "transparent",
              },
        style,
      ]}
    >
      {busy ? (
        <ActivityIndicator size="small" color={fg} style={{ width: 12, height: 12 }} />
      ) : icon ? (
        <Icon name={icon} size={14} color={fg} />
      ) : null}
      <Text style={{ fontSize: 13, fontWeight: "600", color: fg }} numberOfLines={1}>
        {busy && busyLabel ? busyLabel : label}
      </Text>
    </Pressable>
  );
}

export function IconButton({
  icon,
  onPress,
  accessibilityLabel,
  disabled = false,
}: {
  icon: string;
  onPress(): void;
  accessibilityLabel: string;
  disabled?: boolean;
}) {
  const { theme } = useUi();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={10}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
        width: 24,
        height: 24,
        borderRadius: 4,
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.5 : 1,
        backgroundColor: pressed ? theme.colors.border : hovered ? theme.colors.surface1 : "transparent",
      })}
    >
      <Icon name={icon} size={16} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

/** A muted text button with a leading icon, such as "Add an extra prompt". */
export function TextButton({
  label,
  icon,
  onPress,
  disabled = false,
  accessibilityLabel,
}: {
  label: string;
  icon?: string;
  onPress(): void;
  disabled?: boolean;
  /** When the visible label alone does not say where the button goes. */
  accessibilityLabel?: string;
}) {
  const { theme, compact } = useUi();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={compact ? 12 : 6}
      style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", paddingVertical: 2, opacity: disabled ? 0.5 : 1 }}
    >
      {icon ? <Icon name={icon} size={12} color={theme.colors.foregroundMuted} /> : null}
      <Text style={{ fontSize: 12, lineHeight: 18, color: theme.colors.foregroundMuted }}>{label}</Text>
    </Pressable>
  );
}

export function Badge({ label, tone }: { label: string; tone: Tone | "running" }) {
  const { theme } = useUi();
  const color = tone === "neutral" ? theme.colors.foregroundMuted : toneColor(theme, tone);
  const running = tone === "running";
  return (
    <View
      style={{
        borderRadius: 999,
        borderWidth: 1,
        borderColor: tone === "neutral" ? theme.colors.border : color,
        backgroundColor: running ? theme.colors.accent : "transparent",
        paddingHorizontal: 8,
        paddingVertical: 1,
        alignSelf: "flex-start",
      }}
    >
      <Text style={{ fontSize: 11, lineHeight: 16, color: running ? theme.colors.accentForeground : color }}>{label}</Text>
    </View>
  );
}

const STATUS_ICONS: Record<Exclude<StatusView["kind"], "spinner">, string> = {
  check: "CircleCheck",
  alert: "CircleAlert",
  x: "CircleX",
  stop: "CircleStop",
  warning: "TriangleAlert",
  circle: "Circle",
  info: "Info",
};

export function StatusIcon({ status, size = 14 }: { status: StatusView; size?: 12 | 14 }) {
  const { theme } = useUi();
  const color = toneColor(theme, status.tone);
  return (
    <View
      accessible
      accessibilityLabel={status.label}
      style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
    >
      {status.kind === "spinner" ? (
        <ActivityIndicator size="small" color={color} style={{ transform: [{ scale: size / 20 }] }} />
      ) : (
        <Icon name={STATUS_ICONS[status.kind]} size={size} color={color} />
      )}
    </View>
  );
}

export function Card({ tone, children }: { tone?: Tone; children: ReactNode }) {
  const { theme } = useUi();
  return (
    <View
      style={{
        borderWidth: 1,
        borderRadius: 8,
        borderColor: tone && tone !== "neutral" ? toneColor(theme, tone) : theme.colors.border,
        overflow: "hidden",
      }}
    >
      {children}
    </View>
  );
}

export function CardTitle({ icon, title, trailing, tone }: { icon?: string; title: string; trailing?: ReactNode; tone?: Tone }) {
  const { theme } = useUi();
  const text = useText();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 10 }}>
      {icon ? <Icon name={icon} size={14} color={tone ? toneColor(theme, tone) : theme.colors.foregroundMuted} /> : null}
      <Text accessibilityRole="header" style={[text.cardTitle, { flex: 1 }]} numberOfLines={1}>
        {title}
      </Text>
      {trailing}
    </View>
  );
}

/** A row inside a card: padded, separated from the previous one by a border line. */
export function CardRow({ children, first = false, style }: { children: ReactNode; first?: boolean; style?: StyleProp<ViewStyle> }) {
  const { theme } = useUi();
  return (
    <View
      style={[
        { paddingHorizontal: 12, paddingVertical: 10, gap: 4 },
        first ? null : { borderTopWidth: 1, borderTopColor: theme.colors.border },
        style,
      ]}
    >
      {children}
    </View>
  );
}

async function copyWithToast(text: string, toast: ToastApi) {
  try {
    await copyText(text);
    toast.show(copy.copied, { variant: "success" });
  } catch {
    toast.error(copy.copyFailed);
  }
}

export function useCopy() {
  const toast = useToast();
  return (text: string) => void copyWithToast(text, toast);
}

const CLAMP_THRESHOLD = 20;
const CLAMPED_LINES = 12;

/** Monospace, selectable, wrapping text on surface1, with an optional Copy button. */
export function CodeBlock({ text, copyLabel }: { text: string; copyLabel?: string }) {
  const { theme } = useUi();
  const styles = useText();
  const doCopy = useCopy();
  const lines = text.split("\n");
  const [expanded, setExpanded] = useState(false);
  const clamped = !expanded && lines.length > CLAMP_THRESHOLD;
  const shown = clamped ? lines.slice(-CLAMPED_LINES).join("\n") : text;
  return (
    <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 6, padding: 10, gap: 6 }}>
      <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
        <Text selectable style={[styles.mono, { flex: 1 }]}>
          {clamped ? `…\n${shown}` : shown}
        </Text>
        {copyLabel ? <IconButton icon="Copy" accessibilityLabel={copyLabel} onPress={() => doCopy(text)} /> : null}
      </View>
      {lines.length > CLAMP_THRESHOLD ? (
        <TextButton label={expanded ? copy.showLess : copy.showAllLines(lines.length)} onPress={() => setExpanded(!expanded)} />
      ) : null}
    </View>
  );
}

export function Disclosure({
  label,
  count,
  expanded,
  onToggle,
  accessibilityLabel,
  trailing,
}: {
  label: string;
  count?: number;
  expanded: boolean;
  onToggle(): void;
  accessibilityLabel?: string;
  trailing?: ReactNode;
}) {
  const { theme, compact } = useUi();
  const text = useText();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ expanded }}
      onPress={onToggle}
      hitSlop={compact ? 8 : 0}
      style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 2 }}
    >
      <View style={{ transform: [{ rotate: expanded ? "90deg" : "0deg" }] }}>
        <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
      </View>
      <Text style={[text.secondary, { flex: 1 }]}>{count === undefined ? label : `${label} (${count})`}</Text>
      {trailing}
    </Pressable>
  );
}

export function RadioRow({
  checked,
  onPress,
  title,
  detail,
  note,
}: {
  checked: boolean;
  onPress(): void;
  title: string;
  detail?: string;
  note?: string;
}) {
  const { theme, compact } = useUi();
  const text = useText();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked }}
      accessibilityLabel={[title, detail, note].filter(Boolean).join(", ")}
      onPress={onPress}
      style={({ pressed }: { pressed: boolean }) => ({
        flexDirection: "row",
        gap: 10,
        paddingVertical: compact ? 10 : 6,
        paddingHorizontal: 4,
        borderRadius: 6,
        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
      })}
    >
      <View
        style={{
          width: 16,
          height: 16,
          marginTop: 2,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: checked ? theme.colors.accent : theme.colors.border,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {checked ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors.accent }} /> : null}
      </View>
      <View style={{ flex: 1 }}>
        <Text style={text.body}>{title}</Text>
        {detail ? <Text style={text.secondary}>{detail}</Text> : null}
        {note ? <Text style={text.secondary}>{note}</Text> : null}
      </View>
    </Pressable>
  );
}

/** An inline error line, announced to screen readers. */
export function ErrorLine({ message }: { message: string }) {
  const text = useText();
  return (
    <Text accessibilityRole="alert" selectable style={text.danger}>
      {message}
    </Text>
  );
}

/** A problem that leaves something usable on screen (a kept result): warning colour, announced politely. */
export function WarningLine({ message }: { message: string }) {
  const text = useText();
  return (
    <Text accessibilityLiveRegion="polite" selectable style={text.warning}>
      {message}
    </Text>
  );
}

/** A confirmation the person ticks, such as accepting that a send may interrupt an agent. */
export function CheckRow({ checked, onPress, label }: { checked: boolean; onPress(): void; label: string }) {
  const { theme, compact } = useUi();
  const text = useText();
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      accessibilityLabel={label}
      onPress={onPress}
      hitSlop={compact ? 8 : 0}
      style={{ flexDirection: "row", gap: 8, alignItems: "flex-start", paddingVertical: compact ? 8 : 4 }}
    >
      <View
        style={{
          width: 16,
          height: 16,
          marginTop: 2,
          borderRadius: 4,
          borderWidth: 1,
          borderColor: checked ? theme.colors.accent : theme.colors.border,
          backgroundColor: checked ? theme.colors.accent : "transparent",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {checked ? <Icon name="Check" size={12} color={theme.colors.accentForeground} /> : null}
      </View>
      <Text style={[text.body, { flex: 1 }]}>{label}</Text>
    </Pressable>
  );
}
