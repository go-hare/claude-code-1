/**
 * Zero-import callback registry for `shouldEnablePromptSuggestion()`.
 *
 * Registered by `src/services/PromptSuggestion/promptSuggestion.ts` at module
 * load so `src/state/AppStateStore.ts` has zero direct or transitive dependency
 * on `src/services/`.
 */
export type PromptSuggestionEnabledChecker = () => boolean

let promptSuggestionEnabledChecker: PromptSuggestionEnabledChecker | undefined

export function registerPromptSuggestionEnabledChecker(
  checker: PromptSuggestionEnabledChecker | undefined,
): void {
  promptSuggestionEnabledChecker = checker
}

export function getPromptSuggestionEnabledChecker():
  | PromptSuggestionEnabledChecker
  | undefined {
  return promptSuggestionEnabledChecker
}
