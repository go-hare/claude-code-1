import { readdir } from 'fs/promises'
import { logEvent } from '../../services/analytics/index.js'
import type { Command } from '../../types/command.js'
import { getCwd } from '../../utils/cwd.js'
import { isClaudeApiSkillDisabled } from '../../utils/residualMoreEnvGates.js'
import {
  type BundledSkillDefinition,
  getBundledSkills,
  registerBundledSkill,
} from '../bundledSkills.js'

// claudeApiContent.js bundles .md strings. Lazy-load inside
// getPromptForCommand / files() so they only enter memory when /claude-api is invoked.
type SkillContent = typeof import('./claudeApiContent.js')

type DetectedLanguage =
  | 'python'
  | 'typescript'
  | 'java'
  | 'go'
  | 'ruby'
  | 'csharp'
  | 'php'
  | 'rust'
  | 'curl'

const LANGUAGE_INDICATORS: Record<DetectedLanguage, string[]> = {
  python: ['.py', 'requirements.txt', 'pyproject.toml', 'setup.py', 'Pipfile'],
  typescript: ['.ts', '.tsx', 'tsconfig.json', 'package.json'],
  java: ['.java', 'pom.xml', 'build.gradle'],
  go: ['.go', 'go.mod'],
  ruby: ['.rb', 'Gemfile'],
  csharp: ['.cs', '.csproj'],
  php: ['.php', 'composer.json'],
  rust: ['.rs', 'Cargo.toml'],
  curl: [],
}

/**
 * densable V5m / Wkg — skill description (TRIGGER/SKIP join).
 * Keep trigger description eval-pinned shape; do not invent prompt-audit into
 * the trigger line (densable TODO leaves that eval-pinned).
 */
const CLAUDE_API_SKILL_DESCRIPTION = [
  'Reference for the Claude API / Anthropic SDK — model ids, pricing, params, streaming, tool use, MCP, agents, caching, token counting, model migration.',
  'TRIGGER — read BEFORE opening the target file; don\'t skip because it "looks like a one-liner" — whenever: the prompt names Claude/Anthropic in any form (Claude, Anthropic, Fable, Opus, Sonnet, Haiku, `anthropic`, `@anthropic-ai`, `claude-*`, `us.anthropic.*`, `[1m]`); the user asks about an LLM (pricing/model choice/limits/caching) — never answer from memory; OR the task is LLM-shaped with provider unstated (agent/MCP/tool-definition/multi-agent/RAG/LLM-judge/computer-use; generate/summarize/extract/classify/rewrite/converse over NL; debugging refusals/cutoffs/streaming/tool-calls/tokens).',
  "SKIP only when another provider is being worked on (overrides all triggers): OpenAI/GPT/Gemini/Llama/Mistral/Cohere/Ollama named in the query; OR `grep -rE 'openai|langchain_openai|google.generativeai|genai|mistralai|cohere|ollama'` over the project hits (run this grep FIRST if no provider named — don't Read the file).",
].join('\n')

/** Gold menuDescription on ad()/Oy0. */
const CLAUDE_API_MENU_DESCRIPTION =
  'Build and debug apps that use the Claude API'

async function detectLanguage(): Promise<DetectedLanguage | null> {
  const cwd = getCwd()
  let entries: string[]
  try {
    entries = await readdir(cwd)
  } catch {
    return null
  }

  for (const [lang, indicators] of Object.entries(LANGUAGE_INDICATORS) as [
    DetectedLanguage,
    string[],
  ][]) {
    if (indicators.length === 0) continue
    for (const indicator of indicators) {
      if (indicator.startsWith('.')) {
        if (entries.some(e => e.endsWith(indicator))) return lang
      } else {
        if (entries.includes(indicator)) return lang
      }
    }
  }
  return null
}

export function processSkillMarkdown(
  md: string,
  modelVars: Record<string, string>,
): string {
  // Strip HTML comments. Loop to handle nested comments.
  let out = md
  let prev
  do {
    prev = out
    out = out.replace(/<!--[\s\S]*?-->\n?/g, '')
  } while (out !== prev)

  out = out.replace(
    /\{\{(\w+)\}\}/g,
    (match, key: string) => modelVars[key] ?? match,
  )
  return out
}

/**
 * densable Hy0 — process every SKILL_FILES entry before extract-to-disk.
 */
export function processSkillFiles(
  content: SkillContent,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [path, md] of Object.entries(content.SKILL_FILES)) {
    out[path] = path.endsWith('.md')
      ? processSkillMarkdown(md, content.SKILL_MODEL_VARS)
      : md
  }
  return out
}

/**
 * densable X5T — bare subcommands recognized by wRc / matchSubcommand.
 * Lives here (not in claudeApiContent) so skill markdown stays lazy.
 */
export const CLAUDE_API_SUBCOMMANDS = [
  'cost-optimize',
  'latency-optimize',
  'migrate',
  'managed-agents-onboard',
  'managed-agents-secure',
  'prompt-audit',
  'upgrade',
  'api-version',
  'build-eval',
  'hillclimb',
  'harness-audit',
  'preserved-thinking-migration',
  'user-profiles',
  'customer-zdr-eligibility',
] as const

export type ClaudeApiSubcommand =
  | (typeof CLAUDE_API_SUBCOMMANDS)[number]
  | 'none'

/**
 * densable gPl / wRc — first bare word of args if it is a known subcommand.
 * Default list is X5T (`CLAUDE_API_SUBCOMMANDS`).
 */
export function matchSubcommand(
  args: string,
  subcommands: readonly string[] = CLAUDE_API_SUBCOMMANDS,
): string {
  const first = args.trim().toLowerCase().split(/\s+/)[0] ?? ''
  return subcommands.find(s => s === first) ?? 'none'
}

/**
 * densable Dy0 — SKILL.md stays intact (Reading Guide on-demand).
 * Extract success (`extracted`) inlines only `{lang}/claude-api/README.md`.
 * Extract failure inlines `shared/live-sources.md` only.
 */
export function buildClaudeApiPrompt(
  lang: DetectedLanguage | null,
  args: string,
  content: SkillContent,
  extracted: boolean,
  securityCheckAvailable = true,
): string {
  const parts: string[] = [
    processSkillMarkdown(
      content.SKILL_PROMPT,
      content.SKILL_MODEL_VARS,
    ).trimEnd(),
  ]

  const subcommand = matchSubcommand(args)

  if (!extracted) {
    const liveSources = processSkillMarkdown(
      content.SKILL_FILES['shared/live-sources.md'] ?? '',
      content.SKILL_MODEL_VARS,
    )
      .trim()
      .replace(/^(\|[^|\n]*\|[^|\n]*\|)[^|\n]*\|[ \t]*$/gm, '$1')
    parts.push(`## Reference Files Unavailable

This skill's reference files could not be written to disk for this session, so the \`{lang}/…\`, \`shared/…\`, and \`curl/…\` files cited above cannot be Read. Do not guess their contents — fetch the matching URL from \`shared/live-sources.md\`, included below, whenever the Reading Guide points at one of those files. If a cited \`shared/…\` file has no matching URL below (skill-authored guides such as \`shared/prompt-audit.md\`, \`shared/agent-design.md\`, \`shared/platform-availability.md\`), state that the reference is unavailable this session and proceed best-effort from this document.

<doc path="shared/live-sources.md">
${liveSources}
</doc>`)
    if (subcommand === 'managed-agents-secure' || subcommand === 'none') {
      parts.push(
        '## Security Comparison Unavailable\n\nThe `managed-agents-secure` command follows a guide from the reference files, which are not on disk this session. If the request is for it, say that it is unavailable and stop: do not run `ant` commands or check the deployment by hand.',
      )
    }
    if (subcommand === 'customer-zdr-eligibility') {
      parts.push(
        "## Customer ZDR Eligibility Unavailable\n\nThe `customer-zdr-eligibility` command is unavailable in this session, because Claude Code's check on tool calls doesn't run here or the skill's files couldn't be saved. Say so in one sentence and stop.",
      )
    }
    parts.push(
      "## Harness Audit Unavailable\n\nThe `harness-audit` command follows `shared/harness-audit.md`, which isn't available this session. If the request is for a harness audit, tell the user the skill's files couldn't be saved and that running `/claude-api` again will retry, then stop without reading the project's files or running git.",
    )
    parts.push(
      "## Onboarding From a URL Unavailable\n\nSetting up an agent from a page (`managed-agents-onboard <url>`, or a request in plain words to copy a setup from a cookbook, post or docs page) follows `shared/managed-agents-onboarding-from-url.md`, which isn't available this session. If the request is for that, tell the user it isn't possible right now because the skill's files couldn't be saved and that running `/claude-api` again will retry saving them, then stop without fetching the page or writing any files.",
    )
  } else if (!securityCheckAvailable) {
    parts.push(
      '## Security Comparison Unavailable\n\nClaude Code cannot check the `ant` commands of `managed-agents-secure` in this session. If the request is for it, say that it is unavailable in this session and stop: do not run its `ant` commands or check the deployment by hand.',
    )
  }

  const securityHint =
    subcommand === 'none'
      ? `If the request is to compare a Managed Agents deployment with the published security guide, none is needed: ${securityCheckAvailable && extracted ? 'follow the `managed-agents-secure` row in the Managed Agents section above' : 'see Security Comparison Unavailable above'}. Otherwise, ask the user which language they are using (see Language Detection above)`
      : 'Ask the user which language they are using (see Language Detection above)'

  if (lang && !(!extracted && subcommand === 'managed-agents-onboard')) {
    const readmePath = `${lang}/claude-api/README.md`
    const readme = content.SKILL_FILES[readmePath]
    if (readme) {
      const onDemandHint = extracted
        ? ' Read the other referenced files from the base directory on demand. That directory is session-scoped — after resuming a session, or if a Read under it ever fails, re-invoke this skill to re-extract.'
        : ''
      parts.push(`## Detected Language: ${lang}

\`${readmePath}\` is included below since every task starts there.${onDemandHint}

<doc path="${readmePath}">
${processSkillMarkdown(readme, content.SKILL_MODEL_VARS).trim()}
</doc>`)
    }
  } else if (lang) {
    parts.push(`## Detected Language: ${lang}`)
  } else if (
    subcommand !== 'prompt-audit' &&
    subcommand !== 'harness-audit' &&
    subcommand !== 'managed-agents-secure' &&
    subcommand !== 'user-profiles' &&
    subcommand !== 'customer-zdr-eligibility'
  ) {
    parts.push(
      extracted
        ? `No project language was auto-detected. ${securityHint}, then Read the matching \`{lang}/claude-api/README.md\` (or \`curl/examples.md\` for cURL/raw HTTP or an unsupported language) from the base directory before anything else.`
        : `No project language was auto-detected. ${securityHint} before writing code.`,
    )
  }

  const shouldQuote =
    subcommand === 'managed-agents-onboard' ||
    !/^[ -~]*$/.test(args) ||
    /[#`~<]|:\/\//.test(args)
  if (args) {
    const body = shouldQuote
      ? // biome-ignore lint/suspicious/noControlCharactersInRegex: split on control chars for markdown quoting
        `> ${args.split(/\r\n|[\0-\x08\n-\x1f\x7f-\x9f\u2028\u2029]/).join('\n> ')}`
      : args
    parts.push(`## User Request\n\n${body}`)
  }

  return parts.join('\n\n')
}

/**
 * densable Oy0 / registerClaudeApiSkill.
 * `files` is a lazy Hy0 map so Kwd extracts on first invoke; prompt is SKILL.md
 * plus at most one language README (or live-sources on extract fail).
 */
export function registerClaudeApiSkill({
  disabled = isClaudeApiSkillDisabled(),
}: {
  disabled?: boolean
} = {}): void {
  const getArgumentCompletions = async (
    argsBeforeCursor: string,
    currentToken?: unknown,
  ) => {
    if (argsBeforeCursor.length > 0) return []
    const prefix =
      typeof currentToken === 'string' ? currentToken.toLowerCase() : ''
    return CLAUDE_API_SUBCOMMANDS.filter(s => s.startsWith(prefix)).map(s => ({
      value: s,
      displayValue: s,
    }))
  }

  registerBundledSkill({
    name: 'claude-api',
    menuDescription: CLAUDE_API_MENU_DESCRIPTION,
    description: CLAUDE_API_SKILL_DESCRIPTION,
    whenToUse: CLAUDE_API_MENU_DESCRIPTION,
    allowedTools: ['WebFetch(domain:platform.claude.com)'],
    disallowedTools: ['Agent(web-fetch)'],
    userInvocable: true,
    disableBridgeInvocation: true,
    isEnabled: () => !disabled,
    files: () =>
      import('./claudeApiContent.js').then(content =>
        processSkillFiles(content),
      ),
    async getPromptForCommand(args, _context, extractedDir) {
      const [lang, content] = await Promise.all([
        detectLanguage(),
        import('./claudeApiContent.js'),
      ])
      logEvent(
        'tengu_claude_api_skill_loaded' as never,
        {
          detected_lang: (lang ?? 'none') as never,
          subcommand: matchSubcommand(args) as never,
          has_args: args.trim().length > 0,
        } as never,
      )
      return [
        {
          type: 'text',
          text: buildClaudeApiPrompt(
            lang,
            args,
            content,
            typeof extractedDir === 'string',
          ),
        },
      ]
    },
    getArgumentCompletions:
      getArgumentCompletions as unknown as Command['getArgumentCompletions'],
  } as BundledSkillDefinition & { disableBridgeInvocation?: boolean })

  const registered = getBundledSkills().find(s => s.name === 'claude-api') as
    | (Command & { disableBridgeInvocation?: boolean })
    | undefined
  if (registered) {
    registered.disableBridgeInvocation = true
  }
}
