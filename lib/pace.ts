// Pace math shared by the card (app.tsx) and the CLI (server.ts).
//
// Providers report only usedPercent and resetsAt per window. The window length
// comes from its kind (5h / 1d / 7d), else from its label ("monthly", "5h",
// "weekly", …), else from a sibling window that resets at the same moment
// (e.g. a per-model "Fable" window that shares the weekly reset).

export interface PaceWindowInput {
  kind: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  model?: string | null;
}

export interface Pace {
  /** Window length in ms; null when unknown. */
  lengthMs: number | null;
  /** ms until reset; null when no reset is known. */
  remainingMs: number | null;
  /** 0–100 share of the window's time already elapsed; null when unknown. */
  elapsedPercent: number | null;
  /** usedPercent − elapsedPercent, in points. Positive = ahead of (faster than) even pace. */
  delta: number | null;
  /** delta expressed as time: how far ahead/behind of even pace usage is. */
  deltaMs: number | null;
  /** First 5% of the window: too little data for a projection. */
  tooEarly: boolean;
  /** When the quota hits 100% at the current rate, if that is before the reset. */
  runsOutAt: number | null;
  /** Time spent without quota between running out and the reset. */
  withoutQuotaMs: number | null;
  /** Rate that lasts exactly until the reset (percent per day, or per hour for short windows). */
  budget: { percent: number; per: "day" | "hour" } | null;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const KIND_LENGTH: Record<string, number> = {
  "five-hour": 5 * HOUR,
  daily: DAY,
  weekly: 7 * DAY,
};
const TOO_EARLY_PERCENT = 5;

function lengthFromLabel(label: string, resetsAt: number | null): number | null {
  const text = label.toLowerCase();
  if (/\bmonth/.test(text)) {
    if (resetsAt === null) return 30 * DAY;
    const start = new Date(resetsAt);
    start.setMonth(start.getMonth() - 1);
    return resetsAt - start.getTime();
  }
  if (/\bweek|\b7\s*d\b/.test(text)) return 7 * DAY;
  if (/\bdai|\b(1|24)\s*(d|h)\b|\bday\b/.test(text)) return DAY;
  if (/\b5\s*-?\s*h|five-hour|session/.test(text)) return 5 * HOUR;
  const hours = text.match(/\b(\d+)\s*h\b/);
  if (hours) return Number(hours[1]) * HOUR;
  const days = text.match(/\b(\d+)\s*d\b/);
  if (days) return Number(days[1]) * DAY;
  return null;
}

function parseReset(iso: string | null): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? at : null;
}

export function windowLengthMs(
  window: PaceWindowInput,
  siblings: readonly PaceWindowInput[] = [],
): number | null {
  const reset = parseReset(window.resetsAt);
  const direct = KIND_LENGTH[window.kind] ?? lengthFromLabel(window.label, reset);
  if (direct !== null) return direct;
  if (reset === null) return null;
  for (const other of siblings) {
    if (other === window) continue;
    const otherReset = parseReset(other.resetsAt);
    // Same reset moment (within a minute) → same window length.
    if (otherReset !== null && Math.abs(otherReset - reset) < 60_000) {
      const length = KIND_LENGTH[other.kind] ?? lengthFromLabel(other.label, otherReset);
      if (length !== null) return length;
    }
  }
  return null;
}

export function computePace(
  window: PaceWindowInput,
  now: number,
  siblings: readonly PaceWindowInput[] = [],
): Pace {
  const lengthMs = windowLengthMs(window, siblings);
  const reset = parseReset(window.resetsAt);
  const remainingMs = reset === null ? null : Math.max(0, reset - now);
  const empty: Pace = {
    lengthMs,
    remainingMs,
    elapsedPercent: null,
    delta: null,
    deltaMs: null,
    tooEarly: false,
    runsOutAt: null,
    withoutQuotaMs: null,
    budget: null,
  };
  if (lengthMs === null || remainingMs === null || reset === null) return empty;

  const elapsedMs = clamp(lengthMs - remainingMs, 0, lengthMs);
  const elapsedPercent = (elapsedMs / lengthMs) * 100;
  const used = window.usedPercent;
  const delta = used - elapsedPercent;
  const deltaMs = (delta / 100) * lengthMs;
  const tooEarly = elapsedPercent < TOO_EARLY_PERCENT;

  let runsOutAt: number | null = null;
  let withoutQuotaMs: number | null = null;
  if (used >= 100) {
    runsOutAt = now;
    withoutQuotaMs = remainingMs;
  } else if (!tooEarly && used > 0 && elapsedMs > 0) {
    const msToFull = ((100 - used) / used) * elapsedMs;
    if (msToFull < remainingMs) {
      runsOutAt = now + msToFull;
      withoutQuotaMs = remainingMs - msToFull;
    }
  }

  let budget: Pace["budget"] = null;
  if (used < 100 && remainingMs > 0) {
    const per = lengthMs < 2 * DAY ? "hour" : "day";
    const unit = per === "hour" ? HOUR : DAY;
    budget = { percent: ((100 - used) / remainingMs) * unit, per };
  }

  return {
    lengthMs,
    remainingMs,
    elapsedPercent,
    delta,
    deltaMs,
    tooEarly,
    runsOutAt,
    withoutQuotaMs,
    budget,
  };
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  const minutes = Math.round(Math.abs(ms) / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function formatWhen(at: number): string {
  return new Date(at).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Note for a disabled Account Pooler account: the pool stops refreshing it,
 * so its numbers are frozen at the last measurement. Null when enabled.
 */
export function describeDisabled(
  account: { disabled?: boolean; observedAt?: number | null },
  now: number,
): string | null {
  if (!account.disabled) return null;
  if (account.observedAt == null) return "Disabled · never updated";
  const at = new Date(account.observedAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return `Disabled · last updated ${at} (${formatDuration(now - account.observedAt)} ago)`;
}

/** Human lines describing pace; shared by the expanded row and the CLI. */
export function describePace(window: PaceWindowInput, pace: Pace): string[] {
  const lines: string[] = [];
  if (pace.elapsedPercent === null) {
    lines.push(
      window.resetsAt === null ? "Window not started yet" : "Window length unknown, no pace",
    );
    return lines;
  }
  if (pace.remainingMs === 0) {
    lines.push("Window has reset · waiting for fresh numbers");
    return lines;
  }
  if (pace.tooEarly) {
    lines.push("Too early to judge pace");
  } else if (pace.delta !== null && pace.deltaMs !== null) {
    const pts = Math.round(Math.abs(pace.delta));
    lines.push(
      pts === 0
        ? "On even pace"
        : `${pts} pts ${pace.delta > 0 ? "ahead of" : "under"} pace (${formatDuration(pace.deltaMs)})`,
    );
  }
  if (window.usedPercent >= 100) {
    lines.push(`Limit reached · ${formatDuration(pace.withoutQuotaMs)} without quota`);
  } else if (pace.runsOutAt !== null && pace.withoutQuotaMs !== null) {
    lines.push(
      `Runs out ${formatWhen(pace.runsOutAt)} · ${formatDuration(pace.withoutQuotaMs)} without quota`,
    );
  } else if (!pace.tooEarly && pace.budget) {
    lines.push(
      `Lasts until reset · budget ${pace.budget.percent.toFixed(pace.budget.percent < 10 ? 1 : 0)}%/${pace.budget.per}`,
    );
  }
  return lines;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}
