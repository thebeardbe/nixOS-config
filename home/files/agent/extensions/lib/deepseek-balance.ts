/**
 * Pure DeepSeek balance parsing and formatting helpers.
 *
 * Not an extension: files under extensions/lib are inert until imported.
 * No pi imports, network, filesystem access, or module-scope env reads.
 */

export interface BalanceEntry {
  currency: string;
  total: number;
  granted: number;
  toppedUp: number;
}

export type BalanceResult =
  | { ok: true; isAvailable: boolean; balances: BalanceEntry[] }
  | { ok: false; reason: string };

export const NO_API_KEY_REASON = "no API key";
export const NO_API_KEY_FOOTER = "deepseek: no API key";
export const DEFAULT_INTERVAL_MS = 300_000;
export const MIN_INTERVAL_MS = 30_000;
export const DEFAULT_THROTTLE_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const NUMERIC_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseAmount(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !NUMERIC_RE.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseBalanceResponse(value: unknown): BalanceResult {
  if (!isRecord(value)) return { ok: false, reason: "invalid response" };
  if (typeof value.is_available !== "boolean") return { ok: false, reason: "invalid response" };
  if (!Array.isArray(value.balance_infos)) return { ok: false, reason: "invalid response" };

  const balances: BalanceEntry[] = [];
  for (const item of value.balance_infos) {
    if (!isRecord(item)) return { ok: false, reason: "invalid response" };
    if (typeof item.currency !== "string" || !item.currency.trim()) {
      return { ok: false, reason: "invalid response" };
    }
    const total = parseAmount(item.total_balance);
    const granted = parseAmount(item.granted_balance);
    const toppedUp = parseAmount(item.topped_up_balance);
    if (total === undefined || granted === undefined || toppedUp === undefined) {
      return { ok: false, reason: "invalid response" };
    }
    balances.push({
      currency: item.currency.trim(),
      total,
      granted,
      toppedUp,
    });
  }
  return { ok: true, isAvailable: value.is_available, balances };
}

export function currencySymbol(currency: string): string {
  const code = String(currency ?? "").trim();
  const upper = code.toUpperCase();
  if (upper === "CNY") return "¥";
  if (upper === "USD") return "$";
  return code ? `${code} ` : "";
}

export function formatAmount(amount: number | string): string {
  const parsed = typeof amount === "number" ? amount : Number(amount);
  if (!Number.isFinite(parsed)) return "0.00";
  return parsed.toFixed(2);
}

export function formatCurrencyAmount(currency: string, amount: number | string): string {
  return `${currencySymbol(currency)}${formatAmount(amount)}`;
}

function formatEntry(entry: BalanceEntry, isAvailable: boolean): string {
  const total = formatCurrencyAmount(entry.currency, isAvailable ? entry.total : 0);
  return isAvailable ? total : `${total} (unavailable)`;
}

// Source: api-docs.deepseek.com Models & Pricing footnote 2; gov.cn State Council holiday notices.
export type HolidayRange = readonly [start: string, end: string];

export const BUNDLED_HOLIDAYS: Readonly<Record<number, readonly HolidayRange[]>> = {
  2026: [
    ["2026-01-01", "2026-01-03"],
    ["2026-02-15", "2026-02-23"],
    ["2026-04-04", "2026-04-06"],
    ["2026-05-01", "2026-05-05"],
    ["2026-06-19", "2026-06-21"],
    ["2026-09-25", "2026-09-27"],
    ["2026-10-01", "2026-10-07"],
  ],
  2027: [
    ["2027-01-01", "2027-01-03"],
    ["2027-02-05", "2027-02-13"],
    ["2027-04-03", "2027-04-05"],
    ["2027-05-01", "2027-05-05"],
    ["2027-06-09", "2027-06-09"],
    ["2027-09-15", "2027-09-15"],
    ["2027-10-01", "2027-10-07"],
  ],
};

export const BUNDLED_HOLIDAY_YEARS: readonly number[] = Object.keys(BUNDLED_HOLIDAYS)
  .map(Number)
  .sort((a, b) => a - b);
export const HOLIDAY_YEARS = BUNDLED_HOLIDAY_YEARS;
export const HOLIDAY_RANGES = BUNDLED_HOLIDAYS;

export const PEAK_TICK_MS = 30_000;
export const MAX_NEXT_CHANGE_DAYS = 21;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;
const PEAK_WINDOWS_UTC_MINUTES: readonly (readonly [number, number])[] = [
  [60, 240],
  [360, 600],
];

export type PeakReason = "peak" | "weekend" | "holiday" | "outside-peak-hours";

export interface PeakStatus {
  peak: boolean;
  reason: PeakReason;
  nextChange: Date;
  nextChangeIsPeak: boolean;
  holidayYearBundled: boolean;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function beijingDateParts(date: Date): { year: number; dateString: string; weekday: number } {
  const shifted = new Date(date.getTime() + BEIJING_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = pad2(shifted.getUTCMonth() + 1);
  const day = pad2(shifted.getUTCDate());
  return { year, dateString: `${year}-${month}-${day}`, weekday: shifted.getUTCDay() };
}

function peakStateAt(date: Date): Pick<PeakStatus, "peak" | "reason" | "holidayYearBundled"> {
  const { year, dateString, weekday } = beijingDateParts(date);
  const holidayYearBundled = Object.prototype.hasOwnProperty.call(BUNDLED_HOLIDAYS, year);
  const ranges = BUNDLED_HOLIDAYS[year];
  const holiday =
    holidayYearBundled && ranges !== undefined
      ? ranges.some(([start, end]) => dateString >= start && dateString <= end)
      : false;
  const weekend = weekday === 0 || weekday === 6;
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  const inWindow = PEAK_WINDOWS_UTC_MINUTES.some(
    ([start, end]) => minutes >= start && minutes < end,
  );
  if (weekend) return { peak: false, reason: "weekend", holidayYearBundled };
  if (holiday) return { peak: false, reason: "holiday", holidayYearBundled };
  if (inWindow) return { peak: true, reason: "peak", holidayYearBundled };
  return { peak: false, reason: "outside-peak-hours", holidayYearBundled };
}

export function peakStatus(date: Date): PeakStatus {
  const current = peakStateAt(date);
  const firstCandidate = Math.floor(date.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const cap = firstCandidate + MAX_NEXT_CHANGE_DAYS * DAY_MS;
  let nextChange = new Date(cap);
  let nextChangeIsPeak = current.peak;
  for (let timestamp = firstCandidate; timestamp <= cap; timestamp += MINUTE_MS) {
    const candidate = new Date(timestamp);
    const state = peakStateAt(candidate);
    if (state.peak !== current.peak) {
      nextChange = candidate;
      nextChangeIsPeak = state.peak;
      break;
    }
  }
  return { ...current, nextChange, nextChangeIsPeak };
}

function formatUtcDate(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatUtcTime(date: Date): string {
  return `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
}

function formatLocalTime(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatCountdown(diffMs: number): string {
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "00:00";
  const totalMinutes = Math.ceil(diffMs / MINUTE_MS);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${pad2(hours)}:${pad2(minutes)}`;
}

const UTC_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function formatUtcWeekday(date: Date): string {
  return UTC_WEEKDAYS[date.getUTCDay()];
}

export function formatPeakFooter(status: PeakStatus, date: Date = new Date()): string {
  const countdown = formatCountdown(
    Math.max(0, status.nextChange.getTime() - date.getTime()),
  );
  const indicator = `${status.peak ? "peak" : "off-peak"} (ends in ${countdown})`;
  const year = beijingDateParts(date).year;
  const warning = status.holidayYearBundled ? "" : ` [holidays ${year} not bundled]`;
  return ` | ${indicator}${warning}`;
}

function formatPeriodLines(status: PeakStatus, date: Date): string[] {
  const reason =
    status.reason === "weekend" || status.reason === "holiday" ? `, ${status.reason}` : "";
  const remaining = Math.max(0, status.nextChange.getTime() - date.getTime());
  const lines = [
    `Period: ${status.peak ? "peak" : "off-peak"} (${status.peak ? "2x rates" : "0.5x rates"}${reason})`,
    `Next change: in ${formatCountdown(remaining)} (${formatUtcWeekday(status.nextChange)} ${formatUtcDate(status.nextChange)} ${formatUtcTime(status.nextChange)} UTC = ${formatLocalDate(status.nextChange)} ${formatLocalTime(status.nextChange)} local)`,
    "Schedule: peak 01:00-04:00 and 06:00-10:00 UTC on Beijing Mon-Fri, i.e. 09:00-12:00 and 14:00-18:00 Beijing; off-peak otherwise, weekends and Chinese public holidays.",
    `Bundled holiday years: ${BUNDLED_HOLIDAY_YEARS.join(", ")}`,
  ];
  if (!status.holidayYearBundled) {
    const year = beijingDateParts(date).year;
    lines.push(
      `Holiday note: ${year} holidays are not bundled; treating holidays as normal weekdays (update the bundled table).`,
    );
  }
  return lines;
}

export function formatFooter(result: BalanceResult, date: Date = new Date()): string {
  let base: string;
  if (!result.ok) {
    base =
      result.reason === NO_API_KEY_REASON
        ? NO_API_KEY_FOOTER
        : `deepseek balance: unavailable (${result.reason || "unknown error"})`;
  } else if (result.balances.length === 0) {
    base = result.isAvailable ? "deepseek no balance info" : "deepseek unavailable";
  } else {
    base = `deepseek ${result.balances.map((entry) => formatEntry(entry, result.isAvailable)).join(", ")}`;
  }
  return `${base}${formatPeakFooter(peakStatus(date), date)}`;
}

export function formatCommandReport(result: BalanceResult, date: Date = new Date()): string {
  const lines: string[] = [];
  if (!result.ok) {
    lines.push("DeepSeek balance: unavailable");
    if (result.reason === NO_API_KEY_REASON) {
      lines.push('Reason: no DeepSeek API key configured for provider "deepseek" (use /login to add one)');
    } else {
      lines.push(`Reason: ${result.reason || "unknown error"}`);
    }
  } else {
    lines.push(`DeepSeek balance: ${result.isAvailable ? "available" : "unavailable"}`);
    if (result.balances.length === 0) {
      lines.push("No balance info returned.");
    } else {
      for (const entry of result.balances) {
        const total = formatCurrencyAmount(entry.currency, entry.total);
        const granted = formatCurrencyAmount(entry.currency, entry.granted);
        const toppedUp = formatCurrencyAmount(entry.currency, entry.toppedUp);
        const unavailable = result.isAvailable ? "" : " (unavailable)";
        lines.push(`${entry.currency}: total ${total}, granted ${granted}, topped up ${toppedUp}${unavailable}`);
      }
    }
  }
  lines.push("");
  lines.push(...formatPeriodLines(peakStatus(date), date));
  return lines.join("\n");
}

export const buildFooterText = formatFooter;
export const formatBalanceFooter = formatFooter;
export const buildCommandReport = formatCommandReport;
export const formatBalanceReport = formatCommandReport;

export function shouldThrottle(
  lastFetchAt: number | undefined,
  now: number,
  minIntervalMs: number = DEFAULT_THROTTLE_MS,
): boolean {
  if (lastFetchAt === undefined) return false;
  if (!Number.isFinite(lastFetchAt) || !Number.isFinite(now)) return false;
  return now - lastFetchAt < minIntervalMs;
}

export function canRefresh(
  lastFetchAt: number | undefined,
  now: number,
  minIntervalMs: number = DEFAULT_THROTTLE_MS,
): boolean {
  return !shouldThrottle(lastFetchAt, now, minIntervalMs);
}

export function parseIntervalMs(
  raw: string | undefined,
  fallback: number = DEFAULT_INTERVAL_MS,
  minimum: number = MIN_INTERVAL_MS,
): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(minimum, parsed);
}

export function intervalMsFromEnv(env: Record<string, string | undefined>): number {
  return parseIntervalMs(env.DEEPSEEK_BALANCE_INTERVAL_MS);
}

export function isKillSwitchEnabled(env: Record<string, string | undefined>): boolean {
  return ["off", "0", "false"].includes((env.DEEPSEEK_BALANCE ?? "").trim().toLowerCase());
}

export function isDeepseekProvider(provider: string | undefined | null): boolean {
  return typeof provider === "string" && provider.trim().toLowerCase().startsWith("deepseek");
}
