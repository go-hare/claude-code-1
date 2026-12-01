/**
 * Pure cloud-plugin forwarding opt-out check extracted from
 * `src/cli/cloudPluginForward.ts` so `src/commands/` callers do not invert
 * into `src/cli/`.
 */

/**
 * gold `ln` optedOut seam:
 * `()=>Boolean(a.CLAUDE_CODE_DISABLE_PLUGIN_FORWARDING)`
 */
export function isCloudPluginForwardingOptedOut(): boolean {
  return Boolean(process.env.CLAUDE_CODE_DISABLE_PLUGIN_FORWARDING)
}
