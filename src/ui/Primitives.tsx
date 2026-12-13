import type { JSX, StyleProp, TextLayoutLine, TextStyle } from "nsh";
import { effect, signal, View } from "nsh";
import { TooltipBubble } from "./Button";
import { Icon, type IconName } from "./Icon";
import { Text } from "./Text";
import { parseBaseTextMetrics, uiFontSizeDelta } from "./typography";

function fontMetricsFromClass(className?: string): { fontSize: number; weightScale: number } {
  const cls = className ?? "";
  const base = parseBaseTextMetrics(cls).fontSize;
  const fontSize = Math.max(10, base + uiFontSizeDelta());
  const weightScale = /\bfont-(medium|semibold|bold)\b/.test(cls) ? 1.04 : 1.0;
  return { fontSize, weightScale };
}

/**
 * Estimates single-line rendered width (in points) for proportional UI sans-serif text
 * (Segoe UI / SF Pro / Inter + CJK fallback), calibrated conservatively so non-truncated
 * strings do not false-positive when a `<Text>` shrinks to its own intrinsic width.
 */
export function estimateRenderedTextWidth(text: string, className?: string): number {
  if (!text) return 0;
  const { fontSize, weightScale } = fontMetricsFromClass(className);
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x200b && code <= 0x200f) ||
      code === 0x2060 ||
      (code >= 0x0300 && code <= 0x036f) ||
      (code >= 0x064b && code <= 0x065f) ||
      code === 0x0670
    ) {
      continue;
    } else if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      units += 0.96;
    } else if ("ilI1.,:;!|'`()[] ".includes(text[i])) {
      units += 0.27;
    } else if ("fjrt-·".includes(text[i])) {
      units += 0.35;
    } else if ("mwMWQG@%".includes(text[i])) {
      units += 0.78;
    } else if (code >= 65 && code <= 90) {
      units += 0.63;
    } else if (
      (code >= 0x0600 && code <= 0x06ff) ||
      (code >= 0x0750 && code <= 0x077f) ||
      (code >= 0x08a0 && code <= 0x08ff) ||
      (code >= 0xfb50 && code <= 0xfdff) ||
      (code >= 0xfe70 && code <= 0xfeff)
    ) {
      units += 0.66;
    } else {
      units += 0.51;
    }
  }
  return units * fontSize * weightScale;
}

export function isTextLayoutTruncated(
  fullText: string,
  lines: TextLayoutLine[],
  availableWidth: number,
  maxLines = 1,
  className?: string,
): boolean {
  const trimmed = fullText.trim();
  if (!trimmed) return false;
  if (lines.length > maxLines) return true;

  const renderedRaw = lines.map((l) => l.text).join("");
  const expectedCompact = trimmed.replace(/[\s\u2060]+/g, "");
  const renderedCompact = renderedRaw.replace(/[\s\u2060]+/g, "");
  if (renderedCompact && renderedCompact.length < expectedCompact.length) {
    return true;
  }

  const measuredWidth =
    availableWidth > 0
      ? availableWidth
      : lines.reduce((m, l) => Math.max(m, l.bounds.size.width), 0);
  if (measuredWidth <= 0) return false;

  const estimated = estimateRenderedTextWidth(trimmed, className);
  if (maxLines <= 1) {
    return estimated > measuredWidth + 6;
  }
  return estimated > measuredWidth * maxLines * 0.88 + 8;
}

/**
 * Text element that attaches a `TooltipBubble` hover tooltip ONLY when the rendered
 * text actually overflows its laid-out box or line clamp.
 * When `knownWidth` is supplied (e.g. a fixed-width table column), truncation is computed
 * purely from the known width with zero per-row signals, effects, or layout callbacks.
 */
export function TruncatedText(props: {
  text: string;
  tooltipText?: string;
  maxLines?: number;
  knownWidth?: number;
  class?: string;
  style?: StyleProp<TextStyle>;
  disabled?: boolean;
}) {
  if (props.knownWidth !== undefined) {
    const isClipped = () => {
      if (props.disabled) return false;
      const w = props.knownWidth ?? 0;
      if (w <= 0) return false;
      const estimated = estimateRenderedTextWidth(props.text.trim(), props.class);
      const maxL = props.maxLines ?? 1;
      return maxL <= 1 ? estimated > w + 6 : estimated > w * maxL * 0.88 + 8;
    };
    return (
      <Text
        class={props.class}
        style={props.style}
        tooltip={isClipped() ? <TooltipBubble label={props.tooltipText ?? props.text} /> : undefined}
      >
        {props.text}
      </Text>
    );
  }

  const truncated = signal(false);
  let boxWidth = 0;
  let lastLines: TextLayoutLine[] = [];

  const recompute = () => {
    truncated.set(
      isTextLayoutTruncated(
        props.text,
        lastLines,
        boxWidth,
        props.maxLines ?? 1,
        props.class,
      ),
    );
  };

  effect(() => {
    uiFontSizeDelta();
    recompute();
  });

  return (
    <Text
      class={props.class}
      style={props.style}
      tooltip={
        !props.disabled && truncated() ? (
          <TooltipBubble label={props.tooltipText ?? props.text} />
        ) : undefined
      }
      onLayout={(e) => {
        boxWidth = e.bounds.size.width;
        recompute();
      }}
      onTextLayout={(e) => {
        lastLines = e.lines;
        recompute();
      }}
    >
      {props.text}
    </Text>
  );
}

export function Separator(props: { vertical?: boolean; class?: string }) {
  return (
    <View
      class={`${props.vertical ? "h-4 w-px mx-1" : "h-px w-full my-1"} bg-border ${props.class ?? ""}`}
    />
  );
}

export function ProgressBar(props: {
  value: number;
  indeterminate?: boolean;
  tone?: "primary" | "destructive" | "warning";
  class?: string;
}) {
  const pct = () => Math.max(0, Math.min(100, Math.round(props.value * 100)));
  const fillClass = () =>
    props.tone === "destructive"
      ? "bg-destructive"
      : props.tone === "warning"
        ? "bg-warning"
        : "bg-primary";
  const indeterminateFillClass = () =>
    props.tone === "destructive"
      ? "bg-destructive/70"
      : props.tone === "warning"
        ? "bg-warning/70"
        : "bg-primary/70";
  return (
    <View class={`h-1.5 w-full overflow-hidden rounded-full bg-muted ${props.class ?? ""}`}>
      <If
        when={props.indeterminate}
        else={
          <View
            class={`h-full rounded-full ${fillClass()}`}
            style={{ width: `${pct()}%` }}
          />
        }
      >
        <View class={`h-full w-1/3 rounded-full ${indeterminateFillClass()}`} />
      </If>
    </View>
  );
}

export function Badge(props: {
  label: string;
  tone?: "default" | "primary" | "success" | "warning" | "destructive" | "muted";
  class?: string;
}) {
  const boxTone = () =>
    props.tone === "success"
      ? "bg-success/15"
      : props.tone === "primary"
        ? "bg-primary/15"
        : props.tone === "warning"
          ? "bg-warning/15"
          : props.tone === "destructive"
            ? "bg-destructive/15"
            : props.tone === "muted"
              ? "bg-muted"
              : "bg-secondary";
  const textTone = () =>
    props.tone === "success"
      ? "text-success font-medium"
      : props.tone === "primary"
        ? "text-primary font-medium"
        : props.tone === "warning"
          ? "text-warning font-medium"
          : props.tone === "destructive"
            ? "text-destructive font-medium"
            : "text-muted-foreground";
  return (
    <View class={`rounded-sm px-1.5 py-0.5 ${boxTone()} ${props.class ?? ""}`}>
      <Text class={`text-xs ${textTone()}`}>{props.label}</Text>
    </View>
  );
}

export function EmptyState(props: {
  icon: IconName;
  title: string;
  description?: string;
  action?: JSX.Element;
}) {
  return (
    <View class="flex-1 items-center justify-center gap-3 p-8">
      <View class="size-12 items-center justify-center rounded-full bg-muted">
        <Icon name={props.icon} size={22} tone="muted" />
      </View>
      <View class="items-center gap-1">
        <Text class="text-sm font-medium text-foreground">{props.title}</Text>
        <If when={props.description}>
          {(desc) => <Text class="text-xs text-muted-foreground">{desc()}</Text>}
        </If>
      </View>
      <If when={props.action}>{props.action}</If>
    </View>
  );
}
