---
"@jpowersdev/effect-agent": patch
---

Update Codex protocol conformance to `codex-cli 0.177.4` and classify its new error kinds (`apiKeySpendLimitExceeded`, `projectSpendLimitExceeded`, and `organizationSpendLimitExceeded` as `SpendCapReached` with `capUsd: null`; `policyCapacityUnavailable` as `Throttled`).
