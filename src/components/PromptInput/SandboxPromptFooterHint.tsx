import type { ReactNode } from 'react';

/**
 * Official 2.1.354 (#140): Removed the "Sandbox blocked" line above the input.
 * Blocked sites now show directly under the command that was blocked, and
 * background command ended notices include the blocked-site count.
 */
export function SandboxPromptFooterHint(): ReactNode {
  return null;
}
