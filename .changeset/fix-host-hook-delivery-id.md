---
"@jpowersdev/effect-agent": patch
---

Attach an optional per-delivery token (`deliveryId`) to `HookRequest` and `HookResponse`, and rotate `HookBridge`'s active hook ID on reassignment to a different client so stale hook answers are ignored for both current and older clients.
