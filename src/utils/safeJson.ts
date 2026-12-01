/**
 * Pure zero-dependency JSON helpers extracted from `slowOperations.ts` so
 * lower-level logging modules (`debug.ts`, `log.ts`) can serialize/parse JSON
 * without pulling in `slowOperations.ts` or creating an import cycle.
 */

/**
 * Safe `JSON.stringify` that escapes DEL (`\u007f`), C1 controls
 * (`\u0080-\u009f`), U+2028/U+2029, and Unicode format characters (`\p{Cf}`)
 * as `\uXXXX` so JSON/stream-json output never emits raw control/format
 * characters while parsed values remain identical.
 */
export function jsonStringify(
  value: unknown,
  replacer?: (this: unknown, key: string, value: unknown) => unknown,
  space?: string | number,
): string
export function jsonStringify(
  value: unknown,
  replacer?: (number | string)[] | null,
  space?: string | number,
): string
export function jsonStringify(
  value: unknown,
  replacer?:
    | ((this: unknown, key: string, value: unknown) => unknown)
    | (number | string)[]
    | null,
  space?: string | number,
): string {
  const result = JSON.stringify(
    value,
    replacer as Parameters<typeof JSON.stringify>[1],
    space,
  )
  return result?.replace(/[\u007F-\u009F\u2028\u2029\p{Cf}]/gu, ch =>
    ch
      .split('')
      .map(c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
      .join(''),
  )
}

/**
 * Fast-path `JSON.parse` wrapper. Branches explicitly on `reviver` because V8
 * de-opts `JSON.parse` when a second argument is passed, even if `undefined`.
 */
export const jsonParse: typeof JSON.parse = (text, reviver) => {
  return typeof reviver === 'undefined'
    ? JSON.parse(text)
    : JSON.parse(text, reviver)
}
