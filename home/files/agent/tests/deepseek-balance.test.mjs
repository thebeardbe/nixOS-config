// Tests for extensions/lib/deepseek-balance.ts and extensions/deepseek-balance.ts.
//
// Pure parsing/formatting/peak-window helpers are tested directly. Extension
// wiring is driven through a stub pi with injected fetch/clock/timers/env; no
// real network calls or sleeps are used.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(path.join("extensions", "lib", "deepseek-balance.ts"));
const load = (relative) => import(pathToFileURL(path.join(AGENT_ROOT, relative)).href);

const lib = await load("extensions/lib/deepseek-balance.ts");
const ext = await load("extensions/deepseek-balance.ts");

const {
  parseBalanceResponse,
  currencySymbol,
  formatAmount,
  formatCurrencyAmount,
  peakStatus,
  formatPeakFooter,
  formatCountdown,
  formatFooter,
  formatCommandReport,
  buildFooterText,
  formatBalanceFooter,
  buildCommandReport,
  formatBalanceReport,
  shouldThrottle,
  canRefresh,
  parseIntervalMs,
  intervalMsFromEnv,
  isKillSwitchEnabled,
  isDeepseekProvider,
  BUNDLED_HOLIDAY_YEARS,
  NO_API_KEY_REASON,
  NO_API_KEY_FOOTER,
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  DEFAULT_THROTTLE_MS,
  PEAK_TICK_MS,
} = lib;

const { createDeepseekBalanceExtension, fetchDeepseekBalance } = ext;

const at = (iso) => new Date(iso);

function assertInvalid(input) {
  const result = parseBalanceResponse(input);
  assert.equal(result.ok, false, `expected invalid input to fail: ${JSON.stringify(input)}`);
  assert.equal(typeof result.reason, "string");
  assert.ok(result.reason.length > 0, "expected a short non-empty reason");
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function utcTime(date) {
  return `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
}

function localTime(date) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function localDate(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

const UTC_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function utcDate(date) {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function expectedNextChange(date, nextDate) {
  const remaining = Math.max(0, nextDate.getTime() - date.getTime());
  const totalMinutes = Math.ceil(remaining / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const countdown = `${pad2(hours)}:${pad2(minutes)}`;
  return `Next change: in ${countdown} (${UTC_WEEKDAYS[nextDate.getUTCDay()]} ${utcDate(nextDate)} ${utcTime(nextDate)} UTC = ${localDate(nextDate)} ${localTime(nextDate)} local)`;
}

describe("parseBalanceResponse", () => {
  it("parses a valid single-currency response", () => {
    const result = parseBalanceResponse({
      is_available: true,
      balance_infos: [
        {
          currency: "CNY",
          total_balance: "100.00",
          granted_balance: "20.00",
          topped_up_balance: "80.00",
        },
      ],
    });
    assert.deepEqual(result, {
      ok: true,
      isAvailable: true,
      balances: [{ currency: "CNY", total: 100, granted: 20, toppedUp: 80 }],
    });
  });

  it("parses a valid multi-currency response with numbers and numeric strings", () => {
    const result = parseBalanceResponse({
      is_available: true,
      balance_infos: [
        {
          currency: "CNY",
          total_balance: " 12.50 ",
          granted_balance: 2,
          topped_up_balance: "10.5",
        },
        {
          currency: "USD",
          total_balance: 5.5,
          granted_balance: "0",
          topped_up_balance: 5.5,
        },
      ],
    });
    assert.deepEqual(result, {
      ok: true,
      isAvailable: true,
      balances: [
        { currency: "CNY", total: 12.5, granted: 2, toppedUp: 10.5 },
        { currency: "USD", total: 5.5, granted: 0, toppedUp: 5.5 },
      ],
    });
  });

  it("preserves is_available false", () => {
    const result = parseBalanceResponse({
      is_available: false,
      balance_infos: [
        {
          currency: "USD",
          total_balance: "0.00",
          granted_balance: "0.00",
          topped_up_balance: "0.00",
        },
      ],
    });
    assert.deepEqual(result, {
      ok: true,
      isAvailable: false,
      balances: [{ currency: "USD", total: 0, granted: 0, toppedUp: 0 }],
    });
  });

  it("accepts an empty balance_infos array", () => {
    const result = parseBalanceResponse({ is_available: true, balance_infos: [] });
    assert.deepEqual(result, { ok: true, isAvailable: true, balances: [] });
  });

  it("tolerates extra top-level and per-entry fields", () => {
    const result = parseBalanceResponse({
      is_available: true,
      extra: "ignored",
      balance_infos: [
        {
          currency: "CNY",
          total_balance: "1",
          granted_balance: "1",
          topped_up_balance: "0",
          extra_entry_field: { nested: true },
        },
      ],
    });
    assert.deepEqual(result, {
      ok: true,
      isAvailable: true,
      balances: [{ currency: "CNY", total: 1, granted: 1, toppedUp: 0 }],
    });
  });

  it("rejects non-object responses", () => {
    for (const input of [null, undefined, "string", 42, true, []]) {
      assertInvalid(input);
    }
  });

  it("rejects missing or invalid is_available", () => {
    assertInvalid({ balance_infos: [] });
    assertInvalid({ is_available: "true", balance_infos: [] });
    assertInvalid({ is_available: 1, balance_infos: [] });
  });

  it("rejects missing or non-array balance_infos", () => {
    assertInvalid({ is_available: true });
    assertInvalid({ is_available: true, balance_infos: {} });
    assertInvalid({ is_available: true, balance_infos: "none" });
  });

  it("rejects malformed balance entries", () => {
    const base = {
      currency: "CNY",
      total_balance: "1",
      granted_balance: "1",
      topped_up_balance: "0",
    };
    assertInvalid({ is_available: true, balance_infos: [null] });
    assertInvalid({ is_available: true, balance_infos: ["entry"] });
    assertInvalid({ is_available: true, balance_infos: [[]] });
    assertInvalid({ is_available: true, balance_infos: [{ ...base, currency: undefined }] });
    assertInvalid({ is_available: true, balance_infos: [{ ...base, currency: "" }] });
    assertInvalid({ is_available: true, balance_infos: [{ ...base, currency: "   " }] });
    assertInvalid({ is_available: true, balance_infos: [{ ...base, currency: 7 }] });
  });

  it("rejects non-numeric balance values", () => {
    const base = {
      currency: "CNY",
      total_balance: "1",
      granted_balance: "1",
      topped_up_balance: "0",
    };
    for (const field of ["total_balance", "granted_balance", "topped_up_balance"]) {
      for (const bad of ["", "abc", "12px", "NaN", "Infinity", null, undefined, true, NaN, Infinity, "1e999"]) {
        assertInvalid({ is_available: true, balance_infos: [{ ...base, [field]: bad }] });
      }
    }
  });
});

describe("currency and amount formatting", () => {
  it("maps known currencies to symbols, case-insensitively", () => {
    assert.equal(currencySymbol("CNY"), "¥");
    assert.equal(currencySymbol("USD"), "$");
    assert.equal(currencySymbol("cny"), "¥");
    assert.equal(currencySymbol(" usd "), "$");
  });

  it("formats unknown and empty currency codes", () => {
    assert.equal(currencySymbol("EUR"), "EUR ");
    assert.equal(formatCurrencyAmount("EUR", 1.2), "EUR 1.20");
    assert.equal(currencySymbol(""), "");
    assert.equal(formatCurrencyAmount("", 1), "1.00");
  });

  it("formats amounts with two decimals, zero, and rounding", () => {
    assert.equal(formatAmount(0), "0.00");
    assert.equal(formatAmount("0"), "0.00");
    assert.equal(formatAmount(2), "2.00");
    assert.equal(formatAmount(1.2), "1.20");
    assert.equal(formatAmount("3.456"), "3.46");
    assert.equal(formatCurrencyAmount("CNY", 0), "¥0.00");
    assert.equal(formatCurrencyAmount("USD", 5.5), "$5.50");
  });

  it("falls back to 0.00 for non-finite amounts", () => {
    assert.equal(formatAmount(NaN), "0.00");
    assert.equal(formatAmount(Infinity), "0.00");
    assert.equal(formatAmount("not-a-number"), "0.00");
  });
});

describe("peak status windows and calendar rules", () => {
  it("matches exact UTC window boundaries on a normal weekday", () => {
    const cases = [
      ["2026-03-11T00:59:00Z", false],
      ["2026-03-11T00:59:59Z", false],
      ["2026-03-11T01:00:00Z", true],
      ["2026-03-11T03:59:00Z", true],
      ["2026-03-11T03:59:59Z", true],
      ["2026-03-11T04:00:00Z", false],
      ["2026-03-11T05:59:00Z", false],
      ["2026-03-11T06:00:00Z", true],
      ["2026-03-11T09:59:00Z", true],
      ["2026-03-11T10:00:00Z", false],
    ];
    for (const [iso, expectedPeak] of cases) {
      const status = peakStatus(at(iso));
      assert.equal(status.peak, expectedPeak, iso);
      assert.equal(status.reason, expectedPeak ? "peak" : "outside-peak-hours", iso);
      assert.equal(status.holidayYearBundled, true, iso);
    }
  });

  it("marks Saturday and Sunday off with reason weekend", () => {
    for (const iso of ["2026-03-14T02:00:00Z", "2026-03-15T02:00:00Z"]) {
      const status = peakStatus(at(iso));
      assert.equal(status.peak, false, iso);
      assert.equal(status.reason, "weekend", iso);
      assert.equal(status.holidayYearBundled, true, iso);
    }
  });

  it("uses the Beijing calendar day for the weekend reason near UTC midnight", () => {
    // Friday 17:00 UTC is Saturday 01:00 Beijing.
    const beijingSaturday = peakStatus(at("2026-03-13T17:00:00Z"));
    assert.equal(beijingSaturday.peak, false);
    assert.equal(beijingSaturday.reason, "weekend");

    // Sunday 17:00 UTC is Monday 01:00 Beijing, outside peak hours.
    const beijingMonday = peakStatus(at("2026-03-15T17:00:00Z"));
    assert.equal(beijingMonday.peak, false);
    assert.equal(beijingMonday.reason, "outside-peak-hours");

    // Friday 15:59:59 UTC is still Friday 23:59:59 Beijing.
    const fridayEnd = peakStatus(at("2026-03-13T15:59:59Z"));
    assert.equal(fridayEnd.peak, false);
    assert.equal(fridayEnd.reason, "outside-peak-hours");

    // Friday 16:00:00 UTC is Saturday 00:00 Beijing, so the weekend starts.
    const saturdayStart = peakStatus(at("2026-03-13T16:00:00Z"));
    assert.equal(saturdayStart.peak, false);
    assert.equal(saturdayStart.reason, "weekend");
    assert.equal(saturdayStart.nextChange.toISOString(), "2026-03-16T01:00:00.000Z");
    assert.equal(saturdayStart.nextChangeIsPeak, true);

    // Sunday 15:59:59 UTC is still Sunday 23:59:59 Beijing (weekend).
    const sundayEnd = peakStatus(at("2026-03-15T15:59:59Z"));
    assert.equal(sundayEnd.peak, false);
    assert.equal(sundayEnd.reason, "weekend");

    // Sunday 16:00:00 UTC is Monday 00:00 Beijing, a weekday outside peak hours.
    const mondayStart = peakStatus(at("2026-03-15T16:00:00Z"));
    assert.equal(mondayStart.peak, false);
    assert.equal(mondayStart.reason, "outside-peak-hours");
    assert.equal(mondayStart.nextChange.toISOString(), "2026-03-16T01:00:00.000Z");
    assert.equal(mondayStart.nextChangeIsPeak, true);
  });

  it("marks weekdays inside 2026 and 2027 holiday ranges off with reason holiday", () => {
    const holidayDates = [
      "2026-01-01T02:00:00Z", // Thursday, New Year 2026
      "2026-05-04T02:00:00Z", // Monday, May Day 2026 range
      "2026-05-05T02:00:00Z", // Tuesday, last day of May Day range
      "2027-01-01T02:00:00Z", // Friday, New Year 2027
      "2027-02-08T02:00:00Z", // Monday, Spring Festival 2027 range
      "2027-10-04T02:00:00Z", // Monday, National Day 2027 range
    ];
    for (const iso of holidayDates) {
      const status = peakStatus(at(iso));
      assert.equal(status.peak, false, iso);
      assert.equal(status.reason, "holiday", iso);
      assert.equal(status.holidayYearBundled, true, iso);
    }
    // Just outside a holiday range behaves as a normal weekday.
    const after = peakStatus(at("2026-05-06T02:00:00Z"));
    assert.equal(after.peak, true);
    assert.equal(after.reason, "peak");
  });

  it("does not mark a weekday in an unbundled year as a holiday and follows weekday/window rules", () => {
    const inWindow = peakStatus(at("2025-03-12T02:00:00Z")); // Wednesday
    assert.equal(inWindow.peak, true);
    assert.equal(inWindow.reason, "peak");
    assert.equal(inWindow.holidayYearBundled, false);

    const outside = peakStatus(at("2025-03-12T00:59:00Z"));
    assert.equal(outside.peak, false);
    assert.equal(outside.reason, "outside-peak-hours");
    assert.equal(outside.holidayYearBundled, false);

    const weekend = peakStatus(at("2025-03-15T02:00:00Z")); // Saturday
    assert.equal(weekend.peak, false);
    assert.equal(weekend.reason, "weekend");
    assert.equal(weekend.holidayYearBundled, false);
  });

  it("computes nextChange across a window end and nextChangeIsPeak", () => {
    const offBeforePeak = peakStatus(at("2026-03-11T00:30:00Z"));
    assert.equal(offBeforePeak.nextChange.toISOString(), "2026-03-11T01:00:00.000Z");
    assert.equal(offBeforePeak.nextChangeIsPeak, true);

    const peak = peakStatus(at("2026-03-11T03:30:00Z"));
    assert.equal(peak.peak, true);
    assert.equal(peak.nextChange.toISOString(), "2026-03-11T04:00:00.000Z");
    assert.equal(peak.nextChangeIsPeak, false);

    const offAfterWindow = peakStatus(at("2026-03-11T04:00:00Z"));
    assert.equal(offAfterWindow.nextChange.toISOString(), "2026-03-11T06:00:00.000Z");
    assert.equal(offAfterWindow.nextChangeIsPeak, true);
  });

  it("computes nextChange across a weekend to Monday's first peak window", () => {
    const status = peakStatus(at("2026-03-13T10:30:00Z")); // Friday after window
    assert.equal(status.peak, false);
    assert.equal(status.reason, "outside-peak-hours");
    assert.equal(status.nextChange.toISOString(), "2026-03-16T01:00:00.000Z");
    assert.equal(status.nextChangeIsPeak, true);
  });

  it("computes nextChange across a holiday range", () => {
    const status = peakStatus(at("2026-09-30T10:30:00Z")); // Wednesday before National Day
    assert.equal(status.peak, false);
    assert.equal(status.nextChange.toISOString(), "2026-10-08T01:00:00.000Z");
    assert.equal(status.nextChangeIsPeak, true);

    const duringHoliday = peakStatus(at("2026-05-04T02:00:00Z"));
    assert.equal(duringHoliday.reason, "holiday");
    assert.equal(duringHoliday.nextChange.toISOString(), "2026-05-06T01:00:00.000Z");
    assert.equal(duringHoliday.nextChangeIsPeak, true);
  });
});

describe("peak footer indicator and footer text builder", () => {
  it("shows only total credit per currency and joins multiple currencies with comma", () => {
    const date = at("2026-03-11T02:00:00Z");
    const single = formatFooter(
      {
        ok: true,
        isAvailable: true,
        balances: [{ currency: "CNY", total: 10, granted: 2, toppedUp: 8 }],
      },
      date,
    );
    assert.equal(single, "deepseek ¥10.00 | peak (ends in 02:00)");
    assert.ok(!/granted|topped up/i.test(single));

    const multi = formatFooter(
      {
        ok: true,
        isAvailable: true,
        balances: [
          { currency: "USD", total: 5.5, granted: 1.25, toppedUp: 4.25 },
          { currency: "CNY", total: 10, granted: 2, toppedUp: 8 },
        ],
      },
      date,
    );
    assert.equal(multi, "deepseek $5.50, ¥10.00 | peak (ends in 02:00)");
    assert.ok(!/granted|topped up/i.test(multi));
  });

  it("uses unavailable wording for is_available false without a credit split", () => {
    const date = at("2026-03-11T02:00:00Z");
    const footer = formatFooter(
      {
        ok: true,
        isAvailable: false,
        balances: [{ currency: "CNY", total: 10, granted: 2, toppedUp: 8 }],
      },
      date,
    );
    assert.equal(footer, "deepseek ¥0.00 (unavailable) | peak (ends in 02:00)");
    assert.ok(!/granted|topped up/i.test(footer));
  });

  it("formats multi-currency unavailable totals", () => {
    const date = at("2026-03-14T02:00:00Z");
    assert.equal(
      formatFooter(
        {
          ok: true,
          isAvailable: false,
          balances: [
            { currency: "USD", total: 5.5, granted: 1, toppedUp: 4.5 },
            { currency: "CNY", total: 10, granted: 2, toppedUp: 8 },
          ],
        },
        date,
      ),
      "deepseek $0.00 (unavailable), ¥0.00 (unavailable) | off-peak (ends in 47:00)",
    );
  });

  it("renders empty-balance footers", () => {
    const date = at("2026-03-11T02:00:00Z");
    assert.equal(
      formatFooter({ ok: true, isAvailable: true, balances: [] }, date),
      "deepseek no balance info | peak (ends in 02:00)",
    );
    assert.equal(
      formatFooter({ ok: true, isAvailable: false, balances: [] }, date),
      "deepseek unavailable | peak (ends in 02:00)",
    );
  });

  it("renders error wording for HTTP 401, timeout and empty reasons", () => {
    const date = at("2026-03-11T02:00:00Z");
    assert.equal(
      formatFooter({ ok: false, reason: "HTTP 401" }, date),
      "deepseek balance: unavailable (HTTP 401) | peak (ends in 02:00)",
    );
    assert.equal(
      formatFooter({ ok: false, reason: "timeout" }, date),
      "deepseek balance: unavailable (timeout) | peak (ends in 02:00)",
    );
    assert.equal(
      formatFooter({ ok: false, reason: "" }, date),
      "deepseek balance: unavailable (unknown error) | peak (ends in 02:00)",
    );
  });

  it("renders the no-key footer text", () => {
    const date = at("2026-03-11T02:00:00Z");
    const footer = formatFooter({ ok: false, reason: NO_API_KEY_REASON }, date);
    assert.equal(footer, "deepseek: no API key | peak (ends in 02:00)");
    assert.equal(NO_API_KEY_FOOTER, "deepseek: no API key");
  });

  it("formats countdowns with rounded-up minutes and total hours", () => {
    assert.equal(formatCountdown(0), "00:00");
    assert.equal(formatCountdown(-1), "00:00");
    assert.equal(formatCountdown(Number.NaN), "00:00");
    assert.equal(formatCountdown(Number.POSITIVE_INFINITY), "00:00");
    assert.equal(formatCountdown(1), "00:01");
    assert.equal(formatCountdown(59_999), "00:01");
    assert.equal(formatCountdown(60_000), "00:01");
    assert.equal(formatCountdown(60_001), "00:02");
    assert.equal(formatCountdown(44 * 60_000), "00:44");
    assert.equal(formatCountdown(44 * 3_600_000), "44:00");
    assert.equal(formatCountdown(25 * 3_600_000), "25:00");
  });

  it("shows peak indicator with countdown", () => {
    const date = at("2026-03-11T02:00:00Z");
    assert.equal(
      formatPeakFooter(peakStatus(date), date),
      " | peak (ends in 02:00)",
    );
  });

  it("shows off-peak with countdown", () => {
    const date = at("2026-03-11T04:30:00Z");
    const status = peakStatus(date);
    assert.equal(status.nextChange.toISOString(), "2026-03-11T06:00:00.000Z");
    assert.equal(
      formatPeakFooter(status, date),
      " | off-peak (ends in 01:30)",
    );
  });

  it("rounds seconds to one minute and handles a zero countdown", () => {
    const date = at("2026-03-11T00:59:30Z");
    const status = peakStatus(date);
    assert.equal(status.nextChange.toISOString(), "2026-03-11T01:00:00.000Z");
    assert.equal(
      formatPeakFooter(status, date),
      " | off-peak (ends in 00:01)",
    );
    const atChange = { ...status, nextChange: new Date(date.getTime()) };
    assert.equal(
      formatPeakFooter(atChange, date),
      " | off-peak (ends in 00:00)",
    );
  });

  it("uses countdown wording for weekends and holidays without the reason", () => {
    const weekendDate = at("2026-03-14T02:00:00Z");
    const weekendFooter = formatPeakFooter(peakStatus(weekendDate), weekendDate);
    assert.equal(weekendFooter, " | off-peak (ends in 47:00)");
    assert.ok(!/weekend|holiday/i.test(weekendFooter));
    const holidayDate = at("2026-01-01T02:00:00Z");
    const holidayFooter = formatPeakFooter(peakStatus(holidayDate), holidayDate);
    assert.equal(holidayFooter, " | off-peak (ends in 95:00)");
    assert.ok(!/weekend|holiday/i.test(holidayFooter));
  });

  it("appends the unbundled-year note for years without holiday data", () => {
    const date = at("2025-03-12T02:00:00Z");
    const footer = formatPeakFooter(peakStatus(date), date);
    assert.equal(
      footer,
      " | peak (ends in 02:00) [holidays 2025 not bundled]",
    );
  });

  it("appends a peak indicator in every footer state", () => {
    const date = at("2026-03-11T02:00:00Z");
    const indicator = " | peak (ends in 02:00)";
    const results = [
      { ok: false, reason: NO_API_KEY_REASON },
      { ok: false, reason: "HTTP 401" },
      { ok: false, reason: "timeout" },
      { ok: true, isAvailable: true, balances: [] },
      { ok: true, isAvailable: false, balances: [] },
      {
        ok: true,
        isAvailable: true,
        balances: [{ currency: "CNY", total: 1, granted: 1, toppedUp: 0 }],
      },
    ];
    for (const result of results) {
      const footer = formatFooter(result, date);
      assert.ok(footer.endsWith(indicator), `expected peak indicator suffix in: ${footer}`);
    }
  });

  it("exposes footer/report alias exports", () => {
    assert.equal(buildFooterText, formatFooter);
    assert.equal(formatBalanceFooter, formatFooter);
    assert.equal(buildCommandReport, formatCommandReport);
    assert.equal(formatBalanceReport, formatCommandReport);
  });
});

describe("command report builder", () => {
  it("renders available header, per-currency lines, period, next change, schedule and bundled years", () => {
    const date = at("2026-03-11T02:00:00Z");
    const report = formatCommandReport(
      {
        ok: true,
        isAvailable: true,
        balances: [
          { currency: "CNY", total: 10, granted: 2, toppedUp: 8 },
          { currency: "USD", total: 5, granted: 1, toppedUp: 4 },
        ],
      },
      date,
    );
    const next = new Date("2026-03-11T04:00:00.000Z");
    const lines = report.split("\n");
    assert.equal(lines.length, 8);
    assert.deepEqual(lines.slice(0, 6), [
      "DeepSeek balance: available",
      "CNY: total ¥10.00, granted ¥2.00, topped up ¥8.00",
      "USD: total $5.00, granted $1.00, topped up $4.00",
      "",
      "Period: peak (2x rates)",
      `Next change: in 02:00 (Wed 2026-03-11 04:00 UTC = ${localDate(next)} ${localTime(next)} local)`,
    ]);
    assert.equal(
      lines[5],
      expectedNextChange(date, next),
    );
    const schedule = lines[6];
    assert.ok(schedule.startsWith("Schedule: "), `expected a Schedule line, got: ${schedule}`);
    assert.match(schedule, /01:00-04:00/);
    assert.match(schedule, /06:00-10:00/);
    assert.match(schedule, /\bUTC\b/);
    assert.match(schedule, /Beijing Mon-Fri/);
    assert.match(schedule, /09:00-12:00/);
    assert.match(schedule, /14:00-18:00/);
    assert.match(schedule, /\bBeijing\b/);
    assert.match(schedule, /off-peak otherwise/);
    assert.match(schedule, /weekends/);
    assert.match(schedule, /Chinese public holidays/);
    assert.equal(lines[7], "Bundled holiday years: 2026, 2027");
  });

  it("renders unavailable header and per-currency unavailable marker", () => {
    const date = at("2026-03-11T02:00:00Z");
    const report = formatCommandReport(
      {
        ok: true,
        isAvailable: false,
        balances: [{ currency: "CNY", total: 10, granted: 2, toppedUp: 8 }],
      },
      date,
    );
    const lines = report.split("\n");
    assert.equal(lines[0], "DeepSeek balance: unavailable");
    assert.equal(lines[1], "CNY: total ¥10.00, granted ¥2.00, topped up ¥8.00 (unavailable)");
  });

  it("renders empty balance info and error reports", () => {
    const date = at("2026-03-11T02:00:00Z");
    const empty = formatCommandReport({ ok: true, isAvailable: true, balances: [] }, date);
    assert.equal(empty.split("\n")[0], "DeepSeek balance: available");
    assert.equal(empty.split("\n")[1], "No balance info returned.");

    const noKey = formatCommandReport({ ok: false, reason: NO_API_KEY_REASON }, date);
    assert.match(noKey, /^DeepSeek balance: unavailable\nReason: no DeepSeek API key configured for provider "deepseek" \(use \/login to add one\)\n/);

    const timeout = formatCommandReport({ ok: false, reason: "timeout" }, date);
    assert.match(timeout, /^DeepSeek balance: unavailable\nReason: timeout\n/);
  });

  it("renders off-peak period lines with reason wording", () => {
    const weekdayOff = at("2026-03-11T04:30:00Z");
    const weekdayReport = formatCommandReport(
      { ok: true, isAvailable: true, balances: [] },
      weekdayOff,
    );
    assert.ok(weekdayReport.includes("Period: off-peak (0.5x rates)\n"));
    const next = new Date(weekdayOff.getTime());
    next.setUTCHours(6, 0, 0, 0);
    assert.ok(
      weekdayReport.includes(
        `Next change: in 01:30 (Wed 2026-03-11 06:00 UTC = ${localDate(next)} ${localTime(next)} local)`,
      ),
    );
    assert.ok(weekdayReport.includes(expectedNextChange(weekdayOff, next)));

    const weekend = at("2026-03-14T02:00:00Z");
    const weekendReport = formatCommandReport(
      { ok: true, isAvailable: true, balances: [] },
      weekend,
    );
    assert.ok(weekendReport.includes("Period: off-peak (0.5x rates, weekend)\n"));
    const weekendNext = new Date("2026-03-16T01:00:00.000Z");
    assert.ok(
      weekendReport.includes(
        `Next change: in 47:00 (Mon 2026-03-16 01:00 UTC = ${localDate(weekendNext)} ${localTime(weekendNext)} local)`,
      ),
    );

    const holiday = at("2026-01-01T02:00:00Z");
    const holidayReport = formatCommandReport(
      { ok: true, isAvailable: true, balances: [] },
      holiday,
    );
    assert.ok(holidayReport.includes("Period: off-peak (0.5x rates, holiday)\n"));
    const holidayNext = new Date("2026-01-05T01:00:00.000Z");
    assert.ok(
      holidayReport.includes(
        `Next change: in 95:00 (Mon 2026-01-05 01:00 UTC = ${localDate(holidayNext)} ${localTime(holidayNext)} local)`,
      ),
    );
  });

  it("keeps weekend and holiday reasons out of the footer while keeping them in Period", () => {
    for (const date of [at("2026-03-14T02:00:00Z"), at("2026-01-01T02:00:00Z")]) {
      const footer = formatFooter({ ok: true, isAvailable: true, balances: [] }, date);
      const report = formatCommandReport({ ok: true, isAvailable: true, balances: [] }, date);
      assert.ok(!/weekend|holiday/i.test(footer), footer);
      assert.ok(/Period: off-peak \(0\.5x rates, (weekend|holiday)\)/.test(report), report);
    }
  });

  it("keeps the granted and topped-up split in the report but not the footer", () => {
    const date = at("2026-03-11T02:00:00Z");
    const result = {
      ok: true,
      isAvailable: true,
      balances: [{ currency: "CNY", total: 10, granted: 2, toppedUp: 8 }],
    };
    const footer = formatFooter(result, date);
    const report = formatCommandReport(result, date);
    assert.equal(footer, "deepseek ¥10.00 | peak (ends in 02:00)");
    assert.ok(!/granted|topped up/i.test(footer));
    assert.ok(report.includes("CNY: total ¥10.00, granted ¥2.00, topped up ¥8.00"));
  });

  it("lists bundled years and adds an unbundled-year holiday note", () => {
    assert.deepEqual([...BUNDLED_HOLIDAY_YEARS], [2026, 2027]);
    assert.equal(DEFAULT_INTERVAL_MS, 300000);
    assert.equal(MIN_INTERVAL_MS, 30000);
    assert.equal(DEFAULT_THROTTLE_MS, 60000);
    assert.equal(PEAK_TICK_MS, 30000);

    const date = at("2025-03-12T02:00:00Z");
    const report = formatCommandReport(
      { ok: true, isAvailable: true, balances: [] },
      date,
    );
    assert.ok(report.includes("Bundled holiday years: 2026, 2027\n"));
    assert.ok(
      report.includes(
        "Holiday note: 2025 holidays are not bundled; treating holidays as normal weekdays (update the bundled table).",
      ),
    );
    assert.ok(report.includes("Period: peak (2x rates)\n"));
  });
});

describe("throttle, interval and environment helpers", () => {
  it("evaluates throttle windows with the default and custom intervals", () => {
    assert.equal(shouldThrottle(undefined, 1000), false);
    assert.equal(shouldThrottle(1000, 1000), true);
    assert.equal(shouldThrottle(1000, 60999), true);
    assert.equal(shouldThrottle(1000, 61000), false);
    assert.equal(shouldThrottle(1000, 1059, 60), true);
    assert.equal(shouldThrottle(1000, 1060, 60), false);
    assert.equal(shouldThrottle(NaN, 2000), false);
    assert.equal(shouldThrottle(1000, NaN), false);

    assert.equal(canRefresh(undefined, 1000), true);
    assert.equal(canRefresh(1000, 60999), false);
    assert.equal(canRefresh(1000, 61000), true);
  });

  it("parses and clamps interval values from strings and env", () => {
    assert.equal(parseIntervalMs(undefined), DEFAULT_INTERVAL_MS);
    assert.equal(parseIntervalMs(""), DEFAULT_INTERVAL_MS);
    assert.equal(parseIntervalMs("abc"), DEFAULT_INTERVAL_MS);
    assert.equal(parseIntervalMs("0"), DEFAULT_INTERVAL_MS);
    assert.equal(parseIntervalMs("-5"), DEFAULT_INTERVAL_MS);
    assert.equal(parseIntervalMs("1000"), MIN_INTERVAL_MS);
    assert.equal(parseIntervalMs("29999"), MIN_INTERVAL_MS);
    assert.equal(parseIntervalMs("30000"), 30000);
    assert.equal(parseIntervalMs(" 60000 "), 60000);
    assert.equal(parseIntervalMs("\t60000\n"), 60000);
    for (const nonCanonical of [
      "60s",
      "1e6",
      "1.5e3",
      "3.5",
      "+60000",
      "0x10000",
      "1_000",
      "60000ms",
      "NaN",
      "Infinity",
    ]) {
      assert.equal(
        parseIntervalMs(nonCanonical),
        DEFAULT_INTERVAL_MS,
        JSON.stringify(nonCanonical),
      );
    }
    assert.equal(parseIntervalMs("500", 400000, 1000), 1000);
    assert.equal(parseIntervalMs("60s", 12345, 100), 12345);
    assert.equal(parseIntervalMs(undefined, 12345, 100), 12345);

    assert.equal(intervalMsFromEnv({}), DEFAULT_INTERVAL_MS);
    assert.equal(intervalMsFromEnv({ DEEPSEEK_BALANCE_INTERVAL_MS: "45000" }), 45000);
    assert.equal(intervalMsFromEnv({ DEEPSEEK_BALANCE_INTERVAL_MS: "10" }), MIN_INTERVAL_MS);
    assert.equal(intervalMsFromEnv({ DEEPSEEK_BALANCE_INTERVAL_MS: "60s" }), DEFAULT_INTERVAL_MS);
  });

  it("recognizes kill-switch values", () => {
    for (const value of ["off", "OFF", " Off ", "0", "false", "False", " false "]) {
      assert.equal(isKillSwitchEnabled({ DEEPSEEK_BALANCE: value }), true, JSON.stringify(value));
    }
    for (const value of [undefined, "", "on", "1", "true", "yes"]) {
      assert.equal(isKillSwitchEnabled({ DEEPSEEK_BALANCE: value }), false, JSON.stringify(value));
    }
    assert.equal(isKillSwitchEnabled({}), false);
  });

  it("detects deepseek provider prefixes only", () => {
    for (const value of ["deepseek", "DeepSeek", " deepseek-chat ", "DEEPSEEK_REASONER"]) {
      assert.equal(isDeepseekProvider(value), true, JSON.stringify(value));
    }
    for (const value of ["openai", "anthropic", "deep", "my-deepseek", "", undefined, null]) {
      assert.equal(isDeepseekProvider(value), false, String(value));
    }
  });
});

describe("fetchDeepseekBalance with injected fetch", () => {
  it("returns no-key without calling fetch for missing or blank keys", async () => {
    let called = false;
    const fetchImpl = async () => {
      called = true;
      throw new Error("should not be called");
    };
    for (const key of [undefined, "", "   "]) {
      const result = await fetchDeepseekBalance(key, { fetchImpl });
      assert.deepEqual(result, { ok: false, reason: NO_API_KEY_REASON });
    }
    assert.equal(called, false);
  });

  it("calls the balance endpoint with the bearer token and parses a response", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          is_available: true,
          balance_infos: [
            {
              currency: "CNY",
              total_balance: "10",
              granted_balance: "2",
              topped_up_balance: "8",
            },
          ],
        }),
      };
    };
    const result = await fetchDeepseekBalance("sk-test", { fetchImpl });
    assert.deepEqual(result, {
      ok: true,
      isAvailable: true,
      balances: [{ currency: "CNY", total: 10, granted: 2, toppedUp: 8 }],
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.deepseek.com/user/balance");
    assert.equal(calls[0].init.method, "GET");
    assert.equal(calls[0].init.headers.Authorization, "Bearer sk-test");
    assert.ok(calls[0].init.signal instanceof AbortSignal);
  });

  it("falls back to AbortController and clears its timer when AbortSignal.timeout is unavailable", async () => {
    const originalAbortTimeout = AbortSignal.timeout;
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const scheduled = [];
    const cleared = [];
    let capturedSignal;
    try {
      AbortSignal.timeout = undefined;
      globalThis.setTimeout = (fn, ms) => {
        const handle = { id: scheduled.length + 1 };
        scheduled.push({ handle, fn, ms });
        return handle;
      };
      globalThis.clearTimeout = (handle) => {
        cleared.push(handle);
      };

      const result = await fetchDeepseekBalance("sk-test", {
        timeoutMs: 12345,
        fetchImpl: async (_url, init) => {
          capturedSignal = init.signal;
          return {
            ok: true,
            status: 200,
            json: async () => ({ is_available: true, balance_infos: [] }),
          };
        },
      });

      assert.deepEqual(result, { ok: true, isAvailable: true, balances: [] });
      assert.ok(capturedSignal instanceof AbortSignal);
      assert.equal(capturedSignal.aborted, false);
      assert.equal(scheduled.length, 1);
      assert.equal(scheduled[0].ms, 12345);
      assert.deepEqual(cleared, [scheduled[0].handle]);
    } finally {
      AbortSignal.timeout = originalAbortTimeout;
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  it("aborts the fallback AbortController on timeout and maps it to timeout", async () => {
    const originalAbortTimeout = AbortSignal.timeout;
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    let scheduled;
    let capturedSignal;
    let cleared = false;
    try {
      AbortSignal.timeout = undefined;
      globalThis.setTimeout = (fn, ms) => {
        const handle = { fn, ms };
        scheduled = { handle, fn, ms };
        return handle;
      };
      globalThis.clearTimeout = () => {
        cleared = true;
      };

      const pending = fetchDeepseekBalance("sk-test", {
        timeoutMs: 50,
        fetchImpl: async (_url, init) => {
          capturedSignal = init.signal;
          return await new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => {
              const err = new Error("timed out");
              err.name = "AbortError";
              reject(err);
            });
          });
        },
      });

      assert.ok(capturedSignal instanceof AbortSignal);
      assert.equal(capturedSignal.aborted, false);
      assert.ok(scheduled, "expected a fallback timeout to be scheduled");
      assert.equal(scheduled.ms, 50);
      scheduled.fn();
      assert.equal(capturedSignal.aborted, true);
      assert.deepEqual(await pending, { ok: false, reason: "timeout" });
      assert.equal(cleared, true);
    } finally {
      AbortSignal.timeout = originalAbortTimeout;
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  it("maps HTTP, timeout, network and JSON failures to short reasons", async () => {
    assert.deepEqual(
      await fetchDeepseekBalance("sk-test", {
        fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
      }),
      { ok: false, reason: "HTTP 401" },
    );
    assert.deepEqual(
      await fetchDeepseekBalance("sk-test", {
        fetchImpl: async () => ({ status: 500, json: async () => ({}) }),
      }),
      { ok: false, reason: "HTTP 500" },
    );
    assert.deepEqual(
      await fetchDeepseekBalance("sk-test", {
        fetchImpl: async () => {
          const err = new Error("timed out");
          err.name = "TimeoutError";
          throw err;
        },
      }),
      { ok: false, reason: "timeout" },
    );
    assert.deepEqual(
      await fetchDeepseekBalance("sk-test", {
        fetchImpl: async () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        },
      }),
      { ok: false, reason: "timeout" },
    );
    assert.deepEqual(
      await fetchDeepseekBalance("sk-test", {
        fetchImpl: async () => {
          throw new Error("socket closed");
        },
      }),
      { ok: false, reason: "network error" },
    );
    assert.deepEqual(
      await fetchDeepseekBalance("sk-test", {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError("bad json");
          },
        }),
      }),
      { ok: false, reason: "invalid JSON" },
    );
  });
});

// ---------------------------------------------------------------------------
// Extension wiring
// ---------------------------------------------------------------------------

function createPi() {
  const handlers = new Map();
  const commands = new Map();
  return {
    handlers,
    commands,
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    async emit(name, event, ctx) {
      for (const fn of handlers.get(name) ?? []) {
        await fn(event, ctx);
      }
    },
  };
}

function createCtx(options = {}) {
  const provider = options.provider ?? "deepseek";
  const apiKey = "apiKey" in options ? options.apiKey : "sk-test-secret";
  const statuses = [];
  const notifications = [];
  const keyLookups = [];
  const ctx = {
    model: { provider },
    modelRegistry: {
      async getApiKeyForProvider(requestedProvider) {
        keyLookups.push(requestedProvider);
        if (typeof apiKey === "function") return await apiKey(requestedProvider);
        return apiKey;
      },
    },
    ui: {
      setStatus(key, value) {
        statuses.push({ key, value });
      },
      notify(message, level) {
        notifications.push({ message, level });
      },
    },
  };
  return { ctx, statuses, notifications, keyLookups };
}

function createTimers() {
  const timers = [];
  let nextId = 1;
  const setInterval = (fn, ms) => {
    const handle = {
      id: nextId++,
      ms,
      fn,
      cleared: false,
      unrefCalled: false,
      unref() {
        this.unrefCalled = true;
      },
    };
    timers.push(handle);
    return handle;
  };
  const clearInterval = (handle) => {
    if (handle && typeof handle === "object") handle.cleared = true;
  };
  return {
    timers,
    setInterval,
    clearInterval,
    active: () => timers.filter((t) => !t.cleared),
    byMs: (ms) => timers.find((t) => t.ms === ms),
  };
}

async function waitFor(predicate, label = "condition") {
  for (let i = 0; i < 100; i += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function flushAsync() {
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.resolve();
}

function latestStatus(statuses) {
  for (let i = statuses.length - 1; i >= 0; i -= 1) {
    if (statuses[i].key === "deepseek-balance") return statuses[i].value;
  }
  return undefined;
}

function lastStatusEntry(statuses) {
  for (let i = statuses.length - 1; i >= 0; i -= 1) {
    if (statuses[i].key === "deepseek-balance") return statuses[i];
  }
  return undefined;
}

function setup(options = {}) {
  const {
    provider = "deepseek",
    env = {},
    startMs = Date.parse("2026-03-11T02:00:00Z"),
    fetchBalance,
    fetchImpl,
  } = options;
  const apiKey = "apiKey" in options ? options.apiKey : "sk-test-secret";
  const pi = createPi();
  const clock = { now: startMs };
  const timers = createTimers();
  const logs = [];
  const fetches = [];
  const ctxInfo = createCtx({ provider, apiKey });

  const deps = {
    now: () => clock.now,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    env,
    log: (message) => logs.push(message),
  };

  if (fetchImpl) {
    deps.fetchImpl = async (url, init) => {
      fetches.push({ url, init });
      return await fetchImpl(url, init);
    };
  } else {
    deps.fetchBalance = async (key) => {
      fetches.push(key);
      if (fetchBalance) return await fetchBalance(key, clock);
      return {
        ok: true,
        isAvailable: true,
        balances: [{ currency: "CNY", total: 10, granted: 2, toppedUp: 8 }],
      };
    };
  }

  createDeepseekBalanceExtension(pi, deps);
  return {
    pi,
    clock,
    timers,
    logs,
    fetches,
    ...ctxInfo,
    advance(ms) {
      clock.now += ms;
    },
  };
}

describe("extension wiring", () => {
  it("sets a footer with peak indicator for provider deepseek on session_start", async () => {
    const t = setup();
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    await waitFor(
      () => typeof latestStatus(t.statuses) === "string",
      "footer status",
    );

    assert.equal(t.fetches[0], "sk-test-secret");
    assert.deepEqual(t.keyLookups, ["deepseek"]);
    assert.equal(
      latestStatus(t.statuses),
      "deepseek ¥10.00 | peak (ends in 02:00)",
    );
    assert.ok(!/granted|topped up/i.test(latestStatus(t.statuses)));
    assert.equal(t.timers.active().length, 2);
  });

  it("clears the footer and does not fetch for other providers", async () => {
    const t = setup({ provider: "openai" });
    await t.pi.emit("session_start", {}, t.ctx);
    await flushAsync();

    assert.equal(t.fetches.length, 0);
    assert.equal(t.statuses.length, 1);
    assert.deepEqual(lastStatusEntry(t.statuses), {
      key: "deepseek-balance",
      value: undefined,
    });
    assert.equal(t.timers.timers.length, 0);
  });

  it("triggers fetch on session_start and on model_select transitions", async () => {
    const t = setup();
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "session_start fetch");
    await waitFor(
      () => typeof latestStatus(t.statuses) === "string",
      "session_start footer",
    );

    const openai = createCtx({ provider: "openai", apiKey: "sk-test-secret" });
    await t.pi.emit("model_select", { model: { provider: "openai" } }, openai.ctx);
    assert.equal(latestStatus(openai.statuses), undefined);
    assert.equal(t.timers.active().length, 0);
    assert.equal(t.fetches.length, 1);

    const deepseek = createCtx({ provider: "deepseek", apiKey: "sk-test-secret" });
    await t.pi.emit("model_select", { model: { provider: "deepseek" } }, deepseek.ctx);
    await waitFor(() => t.fetches.length === 2, "model_select fetch");
    await waitFor(
      () => typeof latestStatus(deepseek.statuses) === "string",
      "model_select footer",
    );
    assert.equal(
      latestStatus(deepseek.statuses),
      "deepseek ¥10.00 | peak (ends in 02:00)",
    );
    assert.equal(t.timers.active().length, 2);
  });

  it("throttles agent_settled fetches to 60 seconds", async () => {
    const t = setup();
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    await waitFor(
      () => typeof latestStatus(t.statuses) === "string",
      "initial footer",
    );

    t.advance(59_999);
    await t.pi.emit("agent_settled", {}, t.ctx);
    await flushAsync();
    assert.equal(t.fetches.length, 1);

    t.advance(1);
    await t.pi.emit("agent_settled", {}, t.ctx);
    await waitFor(() => t.fetches.length === 2, "throttled fetch after 60s");
  });

  it("refreshes immediately on agent_settled switch-back to deepseek within the throttle window", async () => {
    const t = setup();
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    await waitFor(
      () => typeof latestStatus(t.statuses) === "string",
      "initial footer",
    );

    const openai = createCtx({ provider: "openai", apiKey: "sk-test-secret" });
    await t.pi.emit("model_select", { model: { provider: "openai" } }, openai.ctx);
    assert.equal(t.timers.active().length, 0);
    assert.equal(latestStatus(openai.statuses), undefined);
    assert.equal(t.fetches.length, 1);

    t.advance(1_000);
    const deepseek = createCtx({ provider: "deepseek", apiKey: "sk-test-secret" });
    await t.pi.emit("agent_settled", {}, deepseek.ctx);
    await waitFor(() => t.fetches.length === 2, "immediate switch-back fetch");
    await waitFor(
      () => typeof latestStatus(deepseek.statuses) === "string",
      "switch-back footer",
    );
    assert.equal(
      latestStatus(deepseek.statuses),
      "deepseek ¥10.00 | peak (ends in 02:00)",
    );
    assert.equal(t.timers.active().length, 2);

    t.advance(1_000);
    await t.pi.emit("agent_settled", {}, deepseek.ctx);
    await flushAsync();
    assert.equal(t.fetches.length, 2, "same-provider agent_settled remains throttled");
  });

  it("fires the periodic interval timer and not the peak ticker", async () => {
    const t = setup({ env: { DEEPSEEK_BALANCE_INTERVAL_MS: "120000" } });
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    await waitFor(
      () => typeof latestStatus(t.statuses) === "string",
      "initial footer",
    );

    const balanceTimer = t.timers.byMs(120000);
    const peakTimer = t.timers.byMs(PEAK_TICK_MS);
    assert.ok(balanceTimer, "expected a balance interval timer");
    assert.ok(peakTimer, "expected a peak ticker timer");
    assert.equal(balanceTimer.unrefCalled, true);
    assert.equal(peakTimer.unrefCalled, true);

    balanceTimer.fn();
    await waitFor(() => t.fetches.length === 2, "periodic fetch");

    peakTimer.fn();
    await flushAsync();
    assert.equal(t.fetches.length, 2);
  });

  it("repaints the footer from cache on peak ticks and flips at a boundary", async () => {
    const t = setup({ startMs: Date.parse("2026-03-11T03:59:30Z") });
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(
      () => typeof latestStatus(t.statuses) === "string",
      "initial footer",
    );
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    assert.equal(
      latestStatus(t.statuses),
      "deepseek ¥10.00 | peak (ends in 00:01)",
    );

    const peakTimer = t.timers.byMs(PEAK_TICK_MS);
    assert.ok(peakTimer);
    t.advance(30_000); // 04:00:00Z boundary
    peakTimer.fn();
    await flushAsync();

    assert.equal(t.fetches.length, 1, "peak ticker must not fetch");
    assert.equal(
      latestStatus(t.statuses),
      "deepseek ¥10.00 | off-peak (ends in 02:00)",
    );
  });

  it("reuses cached footer text for same-minute ticks and refreshes on minute rollover", async () => {
    const t = setup({ startMs: Date.parse("2026-03-11T03:58:10Z") });
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    await waitFor(
      () => typeof latestStatus(t.statuses) === "string",
      "initial footer",
    );
    assert.equal(
      latestStatus(t.statuses),
      "deepseek ¥10.00 | peak (ends in 00:02)",
    );

    const peakTimer = t.timers.byMs(PEAK_TICK_MS);
    assert.ok(peakTimer, "expected peak ticker");
    const statusesBefore = t.statuses.length;
    t.advance(40_000); // 03:58:50Z, still the same minute
    peakTimer.fn();
    await flushAsync();
    assert.equal(t.fetches.length, 1, "same-minute tick must not fetch");
    assert.equal(t.statuses.length, statusesBefore + 1, "tick should repaint");
    assert.equal(
      latestStatus(t.statuses),
      "deepseek ¥10.00 | peak (ends in 00:02)",
    );

    t.advance(10_000); // 03:59:00Z, crosses the minute boundary
    peakTimer.fn();
    await flushAsync();
    assert.equal(t.fetches.length, 1, "minute rollover must not fetch");
    assert.equal(
      latestStatus(t.statuses),
      "deepseek ¥10.00 | peak (ends in 00:01)",
    );
  });

  it("refreshes cached footer text when a same-minute fetch returns a new balance", async () => {
    let total = 10;
    const t = setup({
      startMs: Date.parse("2026-03-11T02:00:10Z"),
      fetchBalance: async () => ({
        ok: true,
        isAvailable: true,
        balances: [{ currency: "CNY", total, granted: 0, toppedUp: total }],
      }),
    });
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    await waitFor(
      () => typeof latestStatus(t.statuses) === "string",
      "initial footer",
    );
    assert.equal(
      latestStatus(t.statuses),
      "deepseek ¥10.00 | peak (ends in 02:00)",
    );

    total = 42.5;
    t.advance(5_000); // 02:00:15Z, still the same minute
    const balanceTimer = t.timers.byMs(DEFAULT_INTERVAL_MS);
    assert.ok(balanceTimer, "expected balance interval timer");
    balanceTimer.fn();
    await waitFor(() => t.fetches.length === 2, "same-minute refresh fetch");
    await waitFor(
      () => latestStatus(t.statuses) === "deepseek ¥42.50 | peak (ends in 02:00)",
      "refreshed footer",
    );
    assert.equal(
      latestStatus(t.statuses),
      "deepseek ¥42.50 | peak (ends in 02:00)",
    );
  });

  it("session_start resets inFlight so an immediate refresh starts while a fetch is pending", async () => {
    const resolvers = [];
    const t = setup({
      startMs: Date.parse("2026-03-11T02:00:10Z"),
      fetchBalance: async () =>
        await new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    });

    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "first fetch");
    assert.equal(resolvers.length, 1, "first fetch should remain pending");

    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 2, "second immediate fetch");
    assert.equal(resolvers.length, 2, "second fetch should start before the first settles");

    resolvers[0]({
      ok: true,
      isAvailable: true,
      balances: [{ currency: "CNY", total: 10, granted: 0, toppedUp: 10 }],
    });
    resolvers[1]({
      ok: true,
      isAvailable: true,
      balances: [{ currency: "CNY", total: 20, granted: 0, toppedUp: 20 }],
    });
    await waitFor(
      () => latestStatus(t.statuses) === "deepseek ¥20.00 | peak (ends in 02:00)",
      "footer after both fetches settle",
    );
  });

  it("/balance bypasses the throttle and prints the report", async () => {
    const t = setup();
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");

    await t.pi.commands.get("balance").handler("", t.ctx);
    assert.equal(t.fetches.length, 2);
    assert.equal(t.notifications.length, 1);
    const notification = t.notifications[0];
    assert.equal(notification.level, "info");
    assert.match(notification.message, /^DeepSeek balance: available\n/);
    assert.ok(notification.message.includes("CNY: total ¥10.00, granted ¥2.00, topped up ¥8.00"));
    assert.ok(notification.message.includes("Period: peak (2x rates)"));
    const next = new Date("2026-03-11T04:00:00.000Z");
    assert.ok(
      notification.message.includes(
        `Next change: in 02:00 (Wed 2026-03-11 04:00 UTC = ${localDate(next)} ${localTime(next)} local)`,
      ),
    );
    assert.ok(notification.message.includes("Bundled holiday years: 2026, 2027"));
    assert.ok(!/granted|topped up/i.test(latestStatus(t.statuses)));
  });

  it("/balance works from a non-deepseek provider without setting the footer", async () => {
    const t = setup({ provider: "openai" });
    await t.pi.emit("session_start", {}, t.ctx);
    await flushAsync();
    assert.equal(t.fetches.length, 0);

    await t.pi.commands.get("balance").handler("", t.ctx);
    assert.equal(t.fetches.length, 1);
    assert.equal(t.notifications.length, 1);
    assert.equal(t.notifications[0].level, "info");
    assert.match(t.notifications[0].message, /^DeepSeek balance: available\n/);
    // Only the session_start clear was written; the command does not set a footer.
    assert.equal(t.statuses.length, 1);
    assert.equal(latestStatus(t.statuses), undefined);
  });

  it("handles a missing API key without fetching and reports it", async () => {
    const t = setup({ apiKey: undefined });
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(
      () => typeof latestStatus(t.statuses) === "string",
      "no-key footer",
    );

    assert.equal(t.fetches.length, 0);
    assert.match(
      latestStatus(t.statuses),
      /^deepseek: no API key \| peak \(ends in 02:00\)$/,
    );
    assert.ok(t.logs.some((line) => line.includes("deepseek: no API key")));

    await t.pi.commands.get("balance").handler("", t.ctx);
    assert.equal(t.fetches.length, 0);
    assert.equal(t.notifications.length, 1);
    assert.equal(t.notifications[0].level, "error");
    assert.match(
      t.notifications[0].message,
      /^DeepSeek balance: unavailable\nReason: no DeepSeek API key configured for provider "deepseek" \(use \/login to add one\)\n/,
    );
  });

  it("handles fetch failures from fetchBalance and from fetchImpl", async () => {
    const t1 = setup({
      fetchBalance: async () => {
        throw new Error("socket closed");
      },
    });
    await t1.pi.emit("session_start", {}, t1.ctx);
    await waitFor(
      () => typeof latestStatus(t1.statuses) === "string",
      "network error footer",
    );
    assert.equal(
      latestStatus(t1.statuses),
      "deepseek balance: unavailable (network error) | peak (ends in 02:00)",
    );
    assert.ok(t1.logs.some((line) => line.includes("unavailable (network error)")));

    const t2 = setup({
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        json: async () => ({ error: "unauthorized" }),
      }),
    });
    await t2.pi.emit("session_start", {}, t2.ctx);
    await waitFor(
      () => typeof latestStatus(t2.statuses) === "string",
      "HTTP 401 footer",
    );
    assert.equal(
      latestStatus(t2.statuses),
      "deepseek balance: unavailable (HTTP 401) | peak (ends in 02:00)",
    );
    assert.equal(t2.fetches.length, 1);
    assert.equal(t2.fetches[0].url, "https://api.deepseek.com/user/balance");
  });

  it("handles API key lookup failures", async () => {
    const t = setup({
      apiKey: async () => {
        throw new Error("keychain locked");
      },
    });
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(
      () => typeof latestStatus(t.statuses) === "string",
      "key lookup failure footer",
    );
    assert.equal(
      latestStatus(t.statuses),
      "deepseek balance: unavailable (API key lookup failed) | peak (ends in 02:00)",
    );
    assert.equal(t.fetches.length, 0);
  });

  it("clears all timers, footer and prevents later fetches on session_shutdown", async () => {
    const t = setup();
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    await waitFor(
      () => typeof latestStatus(t.statuses) === "string",
      "footer before shutdown",
    );
    assert.equal(t.timers.timers.length, 2);
    assert.equal(t.timers.active().length, 2);
    const timersBefore = [...t.timers.timers];

    await t.pi.emit("session_shutdown", {}, t.ctx);
    assert.equal(t.timers.active().length, 0);
    for (const handle of timersBefore) {
      assert.equal(handle.cleared, true);
    }
    assert.equal(latestStatus(t.statuses), undefined);

    for (const handle of timersBefore) handle.fn();
    await flushAsync();
    assert.equal(t.fetches.length, 1);
    assert.equal(latestStatus(t.statuses), undefined);
  });

  it("registers nothing when the kill switch is off", async () => {
    const t = setup({ env: { DEEPSEEK_BALANCE: "off" } });
    assert.equal(t.pi.handlers.size, 0);
    assert.equal(t.pi.commands.size, 0);
    assert.equal(t.timers.timers.length, 0);
    assert.equal(t.fetches.length, 0);
  });

  it("never exposes the API key in status, notification or log output", async () => {
    const secret = "sk-very-secret-token-xyz";

    const failing = setup({
      apiKey: secret,
      fetchBalance: async () => ({ ok: false, reason: `HTTP 401 for key ${secret}` }),
    });
    await failing.pi.emit("session_start", {}, failing.ctx);
    await waitFor(
      () => typeof latestStatus(failing.statuses) === "string",
      "redacted failure footer",
    );
    assert.ok(latestStatus(failing.statuses).includes("[REDACTED]"));
    await failing.pi.commands.get("balance").handler("", failing.ctx);

    const success = setup({
      apiKey: secret,
      fetchBalance: async () => ({
        ok: true,
        isAvailable: true,
        balances: [
          {
            currency: `USD${secret}`,
            total: 1,
            granted: 1,
            toppedUp: 0,
          },
        ],
      }),
    });
    await success.pi.emit("session_start", {}, success.ctx);
    await waitFor(
      () => typeof latestStatus(success.statuses) === "string",
      "redacted success footer",
    );
    await success.pi.commands.get("balance").handler("", success.ctx);

    for (const t of [failing, success]) {
      for (const entry of t.statuses) {
        assert.ok(
          !String(entry.value).includes(secret),
          `status leaked secret: ${entry.value}`,
        );
      }
      for (const notification of t.notifications) {
        assert.ok(
          !notification.message.includes(secret),
          `notification leaked secret: ${notification.message}`,
        );
      }
      for (const line of t.logs) {
        assert.ok(!line.includes(secret), `log leaked secret: ${line}`);
      }
    }
  });
});
