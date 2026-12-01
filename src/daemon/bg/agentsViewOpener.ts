/**
 * Zero-import callback registry for opening AgentsView after interactive
 * detach in `attachHandler`.
 *
 * Registered by `src/cli/bg.ts` and `src/entrypoints/cli.tsx` so
 * `src/daemon/bgHandlers.ts` does not depend on `src/cli/agents.ts`.
 */
export type AgentsViewOpener = () => Promise<void>

let agentsViewOpener: AgentsViewOpener | undefined

export function registerAgentsViewOpener(
  opener: AgentsViewOpener | undefined,
): void {
  agentsViewOpener = opener
}

export async function openAgentsViewOnDetach(): Promise<void> {
  if (agentsViewOpener) {
    await agentsViewOpener()
  }
}
