import { NO_API_KEY_REASON, parseBalanceResponse, type BalanceResult } from "./deepseek-balance.ts";

const BALANCE_URL = "https://api.deepseek.com/user/balance";
const FETCH_TIMEOUT_MS = 10_000;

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
