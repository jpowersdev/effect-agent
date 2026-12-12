/**
 * `AntigravityAgent.AntigravityPricing`, kept apart from `AntigravityAgent` so
 * `DetachedAgent` can read it without loading the Antigravity provider.
 *
 * @internal
 */
import { Context } from "effect"
import type { PriceTable } from "../Pricing.ts"
import { prices } from "./AntigravityPrices.ts"

/** @internal */
export const AntigravityPricing: Context.Reference<PriceTable> = Context.Reference<PriceTable>(
  "@jpowersdev/effect-agent/antigravity/AntigravityPricing",
  {
    defaultValue: () => prices,
  },
)
