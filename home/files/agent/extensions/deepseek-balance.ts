import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_THROTTLE_MS,
  NO_API_KEY_REASON,
  PEAK_TICK_MS,
  formatCommandReport,
  formatFooter,
  intervalMsFromEnv,
  isDeepseekProvider,
  isKillSwitchEnabled,
  parseBalanceResponse,
  shouldThrottle,
  type BalanceResult,
} from "./lib/deepseek-balance.ts";

/**
 * deepseek-balance: footer balance while a DeepSeek model is active, plus
 * `/balance`. Env: DEEPSEEK_BALANCE=off disables; DEEPSEEK_BALANCE_INTERVAL_MS
 * sets refresh interval (default 300000, min 30000).
 */

const BALANCE_URL = "https://api.deepseek.com/user/balance";
const FETCH_TIMEOUT_MS = 10_000;
const STATUS_KEY = "deepseek-balance";
const DEEPSEEK_PROVIDER = "deepseek";

export interface FetchResponseLike {
  ok?: boolean;
  status?: number;
  json(): Promise<unknown>;
}

export type FetchImpl = (url: string, init: RequestInit) => Promise<FetchResponseLike>;
export type BalanceFetcher = (apiKey: string | undefined) => Promise<BalanceResult>;

export interface FetchBalanceOptions {
  fetchImpl?: FetchImpl;
  timeoutMs?: number;
}

export interface DeepseekBalanceDeps {
  fetchBalance?: BalanceFetcher;
  fetcher?: BalanceFetcher;
  fetchImpl?: FetchImpl;
  timeoutMs?: number;
  now?: () => number;
  clock?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

async function readBalanceResponse(response: FetchResponseLike): Promise<BalanceResult> {
  const status = typeof response?.status === "number" ? response.status : undefined;
  const ok =
    typeof response?.ok === "boolean"
      ? response.ok
      : status !== undefined && status >= 200 && status < 300;
  if (!ok) return { ok: false, reason: status !== undefined ? `HTTP ${status}` : "network error" };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, reason: "invalid JSON" };
  }
  return parseBalanceResponse(body);
}

export async function fetchDeepseekBalance(
  apiKey: string | undefined,
  options: FetchBalanceOptions = {},
): Promise<BalanceResult> {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    return { ok: false, reason: NO_API_KEY_REASON };
  }
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchImpl | undefined);
  if (typeof fetchImpl !== "function") return { ok: false, reason: "network error" };
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let signal: AbortSignal | undefined;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    signal = AbortSignal.timeout(timeoutMs);
  } else if (typeof AbortController === "function") {
    const controller = new AbortController();
    timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    signal = controller.signal;
  }
  let response: FetchResponseLike;
  try {
    response = await fetchImpl(BALANCE_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
      signal,
    });
  } catch (err) {
    return { ok: false, reason: isTimeoutError(err) ? "timeout" : "network error" };
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
  try {
    return await readBalanceResponse(response);
  } catch {
    return { ok: false, reason: "invalid response" };
  }
}

function unrefTimer(handle: unknown): void {
  if (!handle || typeof handle !== "object" || !("unref" in handle)) return;
  const unref = (handle as { unref?: unknown }).unref;
  if (typeof unref === "function") unref.call(handle);
}

function redactText(text: string, secret: string): string {
  return secret ? text.split(secret).join("[REDACTED]") : text;
}

function redactResult(result: BalanceResult, secret: string | undefined): BalanceResult {
  if (!secret) return result;
  if (!result.ok) return { ok: false, reason: redactText(result.reason, secret) };
  return {
    ok: true,
    isAvailable: result.isAvailable,
    balances: result.balances.map((entry) => ({
      ...entry,
      currency: redactText(entry.currency, secret),
    })),
  };
}

export function createDeepseekBalanceExtension(
  pi: ExtensionAPI,
  deps: DeepseekBalanceDeps = {},
): void {
  const env = deps.env ?? process.env;
  if (isKillSwitchEnabled(env)) return;

  const now = deps.now ?? deps.clock ?? (() => Date.now());
  const intervalMs = intervalMsFromEnv(env);
  const fetchBalance: BalanceFetcher =
    deps.fetchBalance ??
    deps.fetcher ??
    ((apiKey) => fetchDeepseekBalance(apiKey, { fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs }));
  const setIntervalFn =
    deps.setInterval ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
  const clearIntervalFn =
    deps.clearInterval ??
    ((handle: unknown) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>));
  const log = deps.log ?? ((message: string) => console.error(message));

  let currentProvider: string | undefined;
  let latestCtx: ExtensionContext | undefined;
  let intervalHandle: unknown;
  let intervalActive = false;
  let peakTickerHandle: unknown;
  let peakTickerActive = false;
  let lastResult: BalanceResult | undefined;
  let lastFetchAt: number | undefined;
  let inFlight: Promise<BalanceResult | undefined> | undefined;
  let lastLoggedError: string | undefined;
  let shutDown = false;

  function setFooter(ctx: ExtensionContext | undefined, text: string | undefined): void {
    const ui = ctx?.ui as { setStatus?: (key: string, value: string | undefined) => void } | undefined;
    if (!ui || typeof ui.setStatus !== "function") return;
    ui.setStatus(STATUS_KEY, text);
  }

  function stopInterval(): void {
    if (!intervalActive) return;
    intervalActive = false;
    const handle = intervalHandle;
    intervalHandle = undefined;
    if (handle !== undefined) clearIntervalFn(handle);
  }

  function startInterval(): void {
    if (intervalActive) return;
    intervalActive = true;
    const handle = setIntervalFn(() => {
      if (shutDown || !isDeepseekProvider(currentProvider)) return;
      const ctx = latestCtx;
      if (!ctx) return;
      void refresh(ctx, 0);
    }, intervalMs);
    intervalHandle = handle;
    unrefTimer(handle);
  }

  function stopPeakTicker(): void {
    if (!peakTickerActive) return;
    peakTickerActive = false;
    const handle = peakTickerHandle;
    peakTickerHandle = undefined;
    if (handle !== undefined) clearIntervalFn(handle);
  }

  function startPeakTicker(): void {
    if (peakTickerActive) return;
    peakTickerActive = true;
    const handle = setIntervalFn(() => {
      if (shutDown || !isDeepseekProvider(currentProvider)) return;
      const ctx = latestCtx;
      if (!ctx || lastResult === undefined) return;
      setFooter(ctx, formatFooter(lastResult, new Date(now())));
    }, PEAK_TICK_MS);
    peakTickerHandle = handle;
    unrefTimer(handle);
  }

  function logFailureOnce(result: BalanceResult): void {
    if (result.ok) {
      lastLoggedError = undefined;
      return;
    }
    if (result.reason === lastLoggedError) return;
    lastLoggedError = result.reason;
    log(`[deepseek-balance] ${formatFooter(result)}`);
  }

  async function resolveApiKey(ctx: ExtensionContext): Promise<string | undefined> {
    const registry = ctx.modelRegistry as
      | { getApiKeyForProvider?: (provider: string) => Promise<string | undefined> }
      | undefined;
    if (!registry || typeof registry.getApiKeyForProvider !== "function") return undefined;
    return registry.getApiKeyForProvider(DEEPSEEK_PROVIDER);
  }

  async function refresh(ctx: ExtensionContext, throttleMs: number): Promise<BalanceResult | undefined> {
    if (shutDown) return undefined;
    if (throttleMs > 0 && shouldThrottle(lastFetchAt, now(), throttleMs)) return undefined;
    if (inFlight) return undefined;
    lastFetchAt = now();

    const task = (async (): Promise<BalanceResult> => {
      let result: BalanceResult;
      try {
        const apiKey = await resolveApiKey(ctx);
        if (typeof apiKey !== "string" || !apiKey.trim()) {
          result = { ok: false, reason: NO_API_KEY_REASON };
        } else {
          try {
            result = await fetchBalance(apiKey);
          } catch {
            result = { ok: false, reason: "network error" };
          }
          result = redactResult(result, apiKey);
        }
      } catch {
        result = { ok: false, reason: "API key lookup failed" };
      }

      if (!shutDown && isDeepseekProvider(currentProvider)) {
        lastResult = result;
        setFooter(latestCtx ?? ctx, formatFooter(result, new Date(now())));
      }
      logFailureOnce(result);
      return result;
    })().catch((): BalanceResult => {
      const result: BalanceResult = { ok: false, reason: "internal error" };
      logFailureOnce(result);
      return result;
    });

    inFlight = task;
    try {
      return await task;
    } finally {
      if (inFlight === task) inFlight = undefined;
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    latestCtx = ctx;
    shutDown = false;
    lastFetchAt = undefined;
    lastLoggedError = undefined;
    lastResult = undefined;
    const provider = ctx.model?.provider;
    currentProvider = provider;
    if (isDeepseekProvider(provider)) {
      startInterval();
      startPeakTicker();
      void refresh(ctx, 0);
    } else {
      stopInterval();
      stopPeakTicker();
      setFooter(ctx, undefined);
    }
  });

  pi.on("model_select", async (event, ctx) => {
    latestCtx = ctx;
    const provider = event?.model?.provider ?? ctx.model?.provider;
    const wasDeepseek = isDeepseekProvider(currentProvider);
    currentProvider = provider;
    if (isDeepseekProvider(provider)) {
      startInterval();
      startPeakTicker();
      if (!wasDeepseek) void refresh(ctx, 0);
    } else {
      stopInterval();
      stopPeakTicker();
      lastResult = undefined;
      setFooter(ctx, undefined);
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    latestCtx = ctx;
    const provider = ctx.model?.provider ?? currentProvider;
    const providerChanged = provider !== currentProvider;
    if (providerChanged) {
      const wasDeepseek = isDeepseekProvider(currentProvider);
      currentProvider = provider;
      if (!isDeepseekProvider(provider)) {
        if (wasDeepseek) {
          stopInterval();
          stopPeakTicker();
          lastResult = undefined;
          setFooter(ctx, undefined);
        }
        return;
      }
      startInterval();
      startPeakTicker();
    }
    if (!isDeepseekProvider(currentProvider)) return;
    void refresh(ctx, providerChanged ? 0 : DEFAULT_THROTTLE_MS);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    shutDown = true;
    stopInterval();
    stopPeakTicker();
    lastResult = undefined;
    setFooter(ctx ?? latestCtx, undefined);
  });

  pi.registerCommand("balance", {
    description: "Show DeepSeek API balance",
    handler: async (_args, ctx) => {
      latestCtx = ctx;
      if (inFlight) await inFlight;
      const result = await refresh(ctx, 0);
      const finalResult: BalanceResult = result ?? { ok: false, reason: "balance request skipped" };
      const report = formatCommandReport(finalResult, new Date(now()));
      const ui = ctx?.ui as
        | { notify?: (message: string, level?: "info" | "warning" | "error") => void }
        | undefined;
      if (ui && typeof ui.notify === "function") {
        const level = !finalResult.ok
          ? "error"
          : finalResult.isAvailable
            ? "info"
            : "warning";
        ui.notify(report, level);
      } else {
        console.log(report);
      }
    },
  });
}

export const registerDeepseekBalance = createDeepseekBalanceExtension;

export default function deepseekBalanceExtension(
  pi: ExtensionAPI,
  deps: DeepseekBalanceDeps = {},
): void {
  createDeepseekBalanceExtension(pi, deps);
}
