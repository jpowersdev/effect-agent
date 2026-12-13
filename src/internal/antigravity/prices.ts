/**
 * Default token price table for Antigravity / Gemini models (USD per million
 * tokens), used to estimate cost and enforce `spendCapUsd` when ACP does not
 * report cost directly. Callers can override with `AntigravityAgent.AntigravityPricing`.
 *
 * @internal
 */
import type { PriceTable } from "../../Pricing.ts"

/** When the prices below last changed. */
export const asOf = "2026-12-12"

/** Keyed by model id, with no `"*"` fallback: an unlisted model is unpriced unless the caller supplies prices. */
export const prices: PriceTable = {
  "gemini-2.5-pro": { input: 1.25, cachedInput: 0.31, output: 10 },
  "gemini-2.5-flash": { input: 0.15, cachedInput: 0.0375, output: 0.6 },
  "gemini-3.1-pro": { input: 2, cachedInput: 0.2, output: 12 },
  "gemini-3.1-pro-low": { input: 2, cachedInput: 0.2, output: 12 },
  "gemini-3.1-pro-high": { input: 2, cachedInput: 0.2, output: 12 },
  "gemini-3.6-flash": { input: 0.5, cachedInput: 0.05, output: 3 },
  "gemini-3.6-flash-low": { input: 0.5, cachedInput: 0.05, output: 3 },
  "gemini-3.6-flash-medium": { input: 0.5, cachedInput: 0.05, output: 3 },
  "gemini-3.6-flash-high": { input: 0.5, cachedInput: 0.05, output: 3 }
}
