import type { ToolPermissionContext } from '../../Tool.js'
import type {
  PermissionRule,
  PermissionRuleValue,
  PermissionBehavior,
} from './PermissionRule.js'
import {
  applyPermissionUpdate,
  applyPermissionUpdates,
} from './PermissionUpdate.js'
import type {
  PermissionUpdateDestination,
  PermissionUpdate,
} from './PermissionUpdateSchema.js'
import {
  deletePermissionRuleFromSettings,
  type PermissionRuleFromEditableSettings,
} from './permissionsLoader.js'

type EditPermissionRuleArgs = {
  initialContext: ToolPermissionContext
  setToolPermissionContext: (updatedContext: ToolPermissionContext) => void
}

/**
 * Delete a permission rule from the appropriate destination
 */
export async function deletePermissionRule({
  rule,
  initialContext,
  setToolPermissionContext,
}: EditPermissionRuleArgs & { rule: PermissionRule }): Promise<void> {
  if (
    rule.source === 'policySettings' ||
    rule.source === 'flagSettings' ||
    rule.source === 'command'
  ) {
    throw new Error('Cannot delete permission rules from read-only settings')
  }

  const updatedContext = applyPermissionUpdate(initialContext, {
    type: 'removeRules',
    rules: [rule.ruleValue],
    behavior: rule.ruleBehavior,
    destination: rule.source as PermissionUpdateDestination,
  })

  // Per-destination logic to delete the rule from settings
  const destination = rule.source
  switch (destination) {
    case 'localSettings':
    case 'userSettings':
    case 'projectSettings': {
      // Note: Typescript doesn't know that rule conforms to `PermissionRuleFromEditableSettings` even when we switch on `rule.source`
      deletePermissionRuleFromSettings(
        rule as PermissionRuleFromEditableSettings,
      )
      break
    }
    case 'cliArg':
    case 'session':
    case 'toolsNarrowing':
    case 'hostCredential': {
      // No action needed for in-memory sources - not persisted to disk
      break
    }
  }

  // Update React state with updated context
  setToolPermissionContext(updatedContext)

  // Official 2.1.353 (#247): deleting a sandbox site's "always allow" rule
  // (`WebFetch(domain:<host>)`) in `/permissions` ends access immediately
  // without restarting, in foreground sessions.
  if (
    rule.ruleBehavior === 'allow' &&
    rule.ruleValue.toolName === 'WebFetch' &&
    typeof rule.ruleValue.ruleContent === 'string' &&
    rule.ruleValue.ruleContent.startsWith('domain:')
  ) {
    const { SandboxManager } = await import('../sandbox/sandbox-adapter.js')
    const domain = rule.ruleValue.ruleContent.slice('domain:'.length).trim()
    if (domain) {
      SandboxManager.removeSessionAllowedHost(domain)
    } else {
      SandboxManager.refreshConfig()
    }
  }
}

/**
 * Helper to convert PermissionRule array to PermissionUpdate array
 */
export function convertRulesToUpdates(
  rules: PermissionRule[],
  updateType: 'addRules' | 'replaceRules',
): PermissionUpdate[] {
  // Group rules by source and behavior
  const grouped = new Map<string, PermissionRuleValue[]>()

  for (const rule of rules) {
    const key = `${rule.source}:${rule.ruleBehavior}`
    if (!grouped.has(key)) {
      grouped.set(key, [])
    }
    grouped.get(key)!.push(rule.ruleValue)
  }

  // Convert to PermissionUpdate array
  const updates: PermissionUpdate[] = []
  for (const [key, ruleValues] of grouped) {
    const [source, behavior] = key.split(':')
    updates.push({
      type: updateType,
      rules: ruleValues,
      behavior: behavior as PermissionBehavior,
      destination: source as PermissionUpdateDestination,
    })
  }

  return updates
}

/**
 * Apply permission rules to context (additive - for initial setup)
 */
export function applyPermissionRulesToPermissionContext(
  toolPermissionContext: ToolPermissionContext,
  rules: PermissionRule[],
): ToolPermissionContext {
  const updates = convertRulesToUpdates(rules, 'addRules')
  return applyPermissionUpdates(toolPermissionContext, updates)
}
