import starlight from "@astrojs/starlight"
import { defineConfig } from "astro/config"

export default defineConfig({
  site: "https://jpowersdev.github.io",
  base: "/effect-agent",
  integrations: [
    starlight({
      title: "effect-agent",
      description:
        "Effect-native control of Claude Code, Codex, and Antigravity: live sessions, steering, typed endings, reattach.",
      logo: { src: "./src/assets/logo.svg" },
      favicon: "/favicon.svg",
      // What a link to the site shows when it's shared
      head: [
        { tag: "meta", attrs: { property: "og:image", content: "https://jpowersdev.github.io/effect-agent/social-preview.png" } },
        { tag: "meta", attrs: { property: "og:image:width", content: "1280" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "640" } },
        {
          tag: "meta",
          attrs: { property: "og:image:alt", content: "effect-agent: Effect-native control of Claude Code, Codex, and Antigravity" },
        },
        { tag: "meta", attrs: { name: "twitter:image", content: "https://jpowersdev.github.io/effect-agent/social-preview.png" } },
      ],
      customCss: ["./src/styles/custom.css"],
      // Code fits the content column from 1440px up; narrower screens wrap it
      expressiveCode: {
        defaultProps: { wrap: true },
        // Night Owl dims `meta.type.parameters.ts entity.name.type` to slate grey
        // (and omits `entity.name.type.module.ts` where it sets `.tsx`), which
        // splits `Schema.Struct` / `Effect.Effect` / `Agent.Service` into
        // grey.orange. Keep Starlight's theme intact and unify those to its
        // normal type color.
        customizeTheme(theme) {
          const typeColor = theme.type === "dark" ? "#ffcb8b" : "#111111"
          for (const rule of theme.settings) {
            if (rule.name === "TypeScript[React] Entity Name Types as Parameters") {
              rule.settings.foreground = typeColor
            } else if (rule.name === "TypeScript Entity Name Type" && Array.isArray(rule.scope)) {
              rule.scope.push("entity.name.type.module.ts")
            }
          }
        },
      },
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/jpowersdev/effect-agent" }],
      editLink: { baseUrl: "https://github.com/jpowersdev/effect-agent/edit/main/site/" },
      sidebar: [
        { label: "Getting started", slug: "getting-started" },
        { label: "Guides", items: [{ autogenerate: { directory: "guides" } }] },
        {
          label: "API reference",
          items: [
            { label: "effect-agent", items: [{ autogenerate: { directory: "api/core" } }] },
            { label: "effect-agent/antigravity", items: [{ autogenerate: { directory: "api/antigravity" } }] },
            { label: "effect-agent/claude", items: [{ autogenerate: { directory: "api/claude" } }] },
            { label: "effect-agent/codex", items: [{ autogenerate: { directory: "api/codex" } }] },
            { label: "effect-agent/host", items: [{ autogenerate: { directory: "api/host" } }] },
          ],
        },
      ],
    }),
  ],
})
