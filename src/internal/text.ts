/**
 * Single-line display text normalization shared across providers.
 *
 * @internal
 */
import { Number as Num, Option, pipe, String as Str } from "effect"

const codeAt = (text: string, index: number): number => Option.getOrElse(Str.charCodeAt(index)(text), () => -1)

const isCsiFinal = Num.between({ minimum: 0x40, maximum: 0x7e })

const stripTerminalControls = (text: string): string => {
  let out = ""
  for (let i = 0; i < text.length; i++) {
    const code = codeAt(text, i)
    // ANSI CSI escape sequence: ESC [ ... final byte 0x40..0x7e
    if (code === 0x1b && codeAt(text, i + 1) === 0x5b) {
      i += 2
      while (i < text.length) {
        if (isCsiFinal(codeAt(text, i))) break
        i++
      }
      continue
    }
    if (code === 0x0d) {
      if (codeAt(text, i + 1) === 0x0a) i++
      out += "\n"
      continue
    }
    if (code === 0x0a) {
      out += "\n"
      continue
    }
    if (code === 0x09) {
      out += " "
      continue
    }
    if (code < 0x20 || code === 0x7f) continue
    out += text[i]
  }
  return out
}

/**
 * Normalize display text (such as `ToolCall.summary`) to a single clean line
 * free of line breaks and terminal control characters.
 *
 * @internal
 */
export const oneLine = (text: string, max = 200): string => {
  const line = pipe(stripTerminalControls(text), Str.trim, Str.split("\n"))[0] ?? ""
  const trimmed = Str.trim(line)
  return trimmed.length > max ? `${Str.slice(0, max - 1)(trimmed)}…` : trimmed
}
