/**
 * Official 2.1.331 `claude plugin tag [path]` handler (`Kid`, `keo`, `Eeo`, `iAn`).
 *
 * Creates a `{name}--v{version}` annotated git tag for a plugin release,
 * validating that `plugin.json` and any enclosing `marketplace.json` agree.
 */
import {
  buildPluginReleaseTag,
  createPluginGitTag,
  formatTagAnnotationMessage,
  type PlanPluginTagResult,
  type PluginTagPlan,
  planPluginTag,
  quoteGitRootForShell,
} from '../../utils/plugins/pluginTag.js'
import { cliError, cliOk } from '../exit.js'

export {
  buildPluginReleaseTag,
  createPluginGitTag,
  formatTagAnnotationMessage,
  type PlanPluginTagResult,
  type PluginTagPlan,
  planPluginTag,
  quoteGitRootForShell,
}

export async function pluginTagHandler(
  targetPath: string | undefined,
  options: {
    push?: boolean
    dryRun?: boolean
    force?: boolean
    message?: string
    remote?: string
  } = {},
): Promise<void> {
  const planned = await planPluginTag(targetPath ?? '.', {
    force: options.force,
  })
  for (const warn of planned.warnings) {
    process.stderr.write(`Warning: ${warn}\n`)
  }
  if (!planned.ok) {
    return cliError(planned.error)
  }

  const { plan } = planned
  const remote = options.remote ?? 'origin'
  const force = options.force === true
  const annotation = formatTagAnnotationMessage(plan, options.message)
  const quotedRoot = quoteGitRootForShell(plan.gitRoot)
  const pushCmd = `git -C ${quotedRoot} push ${force ? '--force ' : ''}${remote} refs/tags/${plan.tag}`

  const lines: string[] = [
    `Plugin:  ${plan.pluginName}`,
    `Version: ${plan.version} (from ${plan.versionFrom})`,
  ]
  if (plan.marketplace) {
    lines.push(
      `Marketplace entry: plugins[${plan.marketplace.entryIndex}] in ${plan.marketplace.path}${plan.marketplace.entryVersion ? ` (version: ${plan.marketplace.entryVersion})` : ''}`,
    )
  }
  lines.push(`Tag:     ${plan.tag}`, '')

  if (options.dryRun) {
    lines.push(
      `Dry run — would create tag ${plan.tag} at HEAD in ${plan.gitRoot}`,
      `  git -C ${quotedRoot} tag ${force ? '-f ' : ''}-a ${plan.tag} -m ${JSON.stringify(annotation)}`,
      `  ${pushCmd}`,
    )
    return cliOk(lines.join('\n'))
  }

  const created = await createPluginGitTag(plan, {
    push: options.push,
    force,
    message: options.message,
    remote,
  })
  if (!created.ok) {
    return cliError(created.error)
  }
  lines.push(`Created tag ${plan.tag}`)
  if (created.pushed) {
    lines.push(`Pushed to ${remote}`)
  } else {
    lines.push(`  Push with: ${pushCmd}`)
  }
  return cliOk(lines.join('\n'))
}
