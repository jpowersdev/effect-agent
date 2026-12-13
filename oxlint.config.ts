import preset, { vitestTestOverride } from "@jpowersdev/effect-library-kit/oxlint"
import { defineConfig } from "oxlint"

export default defineConfig({
  extends: [preset, vitestTestOverride],
  plugins: ["typescript", "unicorn", "oxc", "import", "promise", "node"],
  categories: {
    correctness: "error",
    suspicious: "error"
  },
  rules: {
    "no-underscore-dangle": ["error", { allow: ["_tag"] }]
  },
  overrides: [
    {
      // Re-enable once public APIs carry @stability tags.
      files: ["src/**"],
      rules: {
        "effecttsgo/api-stability-leak": "off"
      }
    },
    {
      files: ["test/**"],
      rules: {
        "effecttsgo/prefer-schema-over-json": "off",
        "vitest/no-standalone-expect": [
          "error",
          {
            additionalTestBlockFunctions: [
              "it.effect",
              "it.live",
              "it.scoped",
              "it.scopedLive",
              "it.layer",
              "it.effect.skipIf",
              "it.live.skipIf",
              "layer",
              "liveNode"
            ]
          }
        ]
      }
    },
    {
      files: ["scripts/**"],
      rules: {
        "effecttsgo/async-function": "off",
        "effecttsgo/crypto-random-uuid": "off",
        "effecttsgo/crypto-random-uuid-in-effect": "off",
        "effecttsgo/extends-native-error": "off",
        "effecttsgo/global-console-in-effect": "off",
        "effecttsgo/global-date": "off",
        "effecttsgo/global-date-in-effect": "off",
        "effecttsgo/global-fetch": "off",
        "effecttsgo/global-fetch-in-effect": "off",
        "effecttsgo/global-json": "off",
        "effecttsgo/global-json-in-effect": "off",
        "effecttsgo/global-random": "off",
        "effecttsgo/global-random-in-effect": "off",
        "effecttsgo/global-timers": "off",
        "effecttsgo/global-timers-in-effect": "off",
        "effecttsgo/new-promise": "off",
        "effecttsgo/prefer-effect-array": "off",
        "effecttsgo/prefer-effect-number": "off",
        "effecttsgo/prefer-effect-record": "off",
        "effecttsgo/prefer-effect-string": "off",
        "effecttsgo/prefer-schema-over-json": "off",
        "effecttsgo/process-env-in-effect": "off",
        "effecttsgo/schema-sync": "off",
        "effecttsgo/strict-effect-provide": "off"
      }
    }
  ],
  ignorePatterns: ["dist", "docs", "site"]
})
