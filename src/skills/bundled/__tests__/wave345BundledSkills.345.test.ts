import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clearBundledSkills, getBundledSkills } from '../../bundledSkills.js'
import {
  buildClaudeApiPrompt,
  CLAUDE_API_SUBCOMMANDS,
  matchSubcommand,
  processSkillFiles,
  processSkillMarkdown,
} from '../claudeApi.js'
import * as claudeApiContent from '../claudeApiContent.js'
import { SKILL_MD as DATAVIZ_SKILL_MD } from '../datavizContent.js'
import {
  registerClaudeApprovalsSkill,
  registerCoworkPluginSkill,
  registerEvalBuilderSkill,
} from '../goldOfficialMissingSkills.js'
import {
  ARTIFACT_DESIGN_MD,
  CLAUDE_APPROVALS_FILES,
  CLAUDE_APPROVALS_MD,
  COWORK_PLUGIN_FILES,
  EVAL_BUILDER_MD,
  PLUGIN_AUTHORING_FILES,
  PLUGIN_AUTHORING_TOOLS_EXTERNAL_DTS,
} from '../goldSkillMarkdown.js'

const REPO_ROOT = join(import.meta.dir, '../../../..')

describe('Wave 1A (2.1.345) bundled skills & assets alignment', () => {
  afterEach(() => {
    clearBundledSkills()
  })

  describe('claude-api 2.1.345 sync & new assets', () => {
    test('wires all 125 official 2.1.345 SKILL_FILES including the 7 new files', () => {
      const keys = Object.keys(claudeApiContent.SKILL_FILES)
      expect(keys.length).toBeGreaterThanOrEqual(125)

      const newFiles = [
        'shared/async-tools.md',
        'shared/customer-zdr-eligibility.md',
        'shared/customer-zdr-eligibility/eligibility.py',
        'shared/customer-zdr-eligibility/handover.py',
        'shared/managed-agents-async-tools.md',
        'shared/user-profiles.md',
        'shared/user-profiles/profile_check.py',
      ]
      for (const rel of newFiles) {
        const text = claudeApiContent.SKILL_FILES[rel]
        expect(text, rel).toBeDefined()
        expect(text!.length, rel).toBeGreaterThan(10_000)
        expect(text!, rel).not.toContain('\u0000')
      }

      expect(claudeApiContent.SKILL_FILES['shared/async-tools.md']).toContain(
        '# Async Tools',
      )
      expect(
        claudeApiContent.SKILL_FILES['shared/managed-agents-async-tools.md'],
      ).toContain('# Managed Agents - Async Tools')
      expect(claudeApiContent.SKILL_FILES['shared/user-profiles.md']).toContain(
        '# User Profiles',
      )
      expect(
        claudeApiContent.SKILL_FILES['shared/user-profiles/profile_check.py'],
      ).toContain('profile_check.py')
      expect(
        claudeApiContent.SKILL_FILES['shared/customer-zdr-eligibility.md'],
      ).toContain('handover.py')
      expect(
        claudeApiContent.SKILL_FILES[
          'shared/customer-zdr-eligibility/eligibility.py'
        ],
      ).toContain('#!/usr/bin/env python3')
      expect(
        claudeApiContent.SKILL_FILES[
          'shared/customer-zdr-eligibility/handover.py'
        ],
      ).toContain('#!/usr/bin/env python3')
    })

    test('resolves 100% of {{VAR}} placeholders across SKILL_PROMPT and all 125 SKILL_FILES', () => {
      const processedPrompt = processSkillMarkdown(
        claudeApiContent.SKILL_PROMPT,
        claudeApiContent.SKILL_MODEL_VARS,
      )
      expect(processedPrompt.match(/\{\{\w+\}\}/g)).toBeNull()

      const processedFiles = processSkillFiles(claudeApiContent)
      for (const [rel, text] of Object.entries(processedFiles)) {
        expect(text, rel).not.toContain('\u0000')
        if (!rel.endsWith('.md')) continue
        expect(
          text.match(/\{\{\w+\}\}/g),
          `unresolved placeholder in ${rel}`,
        ).toBeNull()
      }
    })

    test('recognizes user-profiles and customer-zdr-eligibility subcommands and extraction fallback', () => {
      expect(CLAUDE_API_SUBCOMMANDS).toContain('user-profiles')
      expect(CLAUDE_API_SUBCOMMANDS).toContain('customer-zdr-eligibility')
      expect(matchSubcommand('user-profiles src/')).toBe('user-profiles')
      expect(matchSubcommand('customer-zdr-eligibility')).toBe(
        'customer-zdr-eligibility',
      )

      const userProfilesPrompt = buildClaudeApiPrompt(
        null,
        'user-profiles',
        claudeApiContent,
        true,
      )
      expect(userProfilesPrompt).toContain('shared/user-profiles.md')
      expect(userProfilesPrompt).not.toContain(
        'No project language was auto-detected.',
      )

      const zdrUnextractedPrompt = buildClaudeApiPrompt(
        null,
        'customer-zdr-eligibility',
        claudeApiContent,
        false,
      )
      expect(zdrUnextractedPrompt).toContain(
        '## Customer ZDR Eligibility Unavailable',
      )
      expect(zdrUnextractedPrompt).toContain(
        'The `customer-zdr-eligibility` command is unavailable in this session',
      )
    })
  })

  describe('claude-approvals, eval-builder, and cowork-plugin registrations', () => {
    test('registers claude-approvals with SKILL.md and all 5 reference files (including org.md & resolves.md)', async () => {
      registerClaudeApprovalsSkill()
      const skill = getBundledSkills().find(s => s.name === 'claude-approvals')
      expect(skill).toBeDefined()
      expect(skill?.type).toBe('prompt')
      if (!skill || skill.type !== 'prompt') throw new Error('expected prompt')

      expect(CLAUDE_APPROVALS_MD).toContain('name: claude-approvals')
      for (const rel of [
        'references/classifiers.md',
        'references/explain.md',
        'references/org.md',
        'references/resolves.md',
        'references/tune.md',
      ]) {
        const content = CLAUDE_APPROVALS_FILES[rel]
        expect(content, rel).toBeDefined()
        expect(content!.length, rel).toBeGreaterThan(10_000)
        expect(content!, rel).not.toContain('\u0000')
      }

      const blocks = await skill.getPromptForCommand('', {
        options: {},
      } as never)
      const text = blocks.map(b => (b.type === 'text' ? b.text : '')).join('')
      expect(text).toContain(
        '# Claude Approvals: policy files and custom classifiers',
      )
      expect(text).toContain('references/org.md')
      expect(text).toContain('references/resolves.md')
    })

    test('registers eval-builder and cowork-plugin reference files', async () => {
      registerEvalBuilderSkill()
      registerCoworkPluginSkill()

      const evalBuilder = getBundledSkills().find(
        s => s.name === 'eval-builder',
      )
      expect(evalBuilder).toBeDefined()
      expect(evalBuilder?.type).toBe('prompt')
      expect(EVAL_BUILDER_MD).toContain('name: eval-builder')

      const cowork = getBundledSkills().find(s => s.name === 'cowork-plugin')
      expect(cowork).toBeDefined()
      expect(COWORK_PLUGIN_FILES['references/component-schemas.md']).toContain(
        '# Component Schemas',
      )
    })
  })

  describe('plugin-authoring, artifact-design, dataviz, and permissions_external 2.1.345 sync', () => {
    test('syncs plugin-authoring types, docs, and make-colors.js 2.1.345 hashes', () => {
      const ccDts = PLUGIN_AUTHORING_FILES['types/claude-code.d.ts']!
      expect(ccDts.length).toBeGreaterThan(1_055_000)
      expect(ccDts).toContain('context_window_size: number;')

      const toolsDts = PLUGIN_AUTHORING_FILES['types/tools-external.d.ts']!
      expect(toolsDts).toBe(PLUGIN_AUTHORING_TOOLS_EXTERNAL_DTS)
      expect(toolsDts.length).toBeGreaterThan(136_000)

      const makeColors = readFileSync(
        join(REPO_ROOT, 'src/skills/bundled/plugin-authoring/make-colors.js'),
        'utf8',
      )
      expect(makeColors).toContain(
        '// sources-sha256: 8d34468a76fb73c68017419687c83323168afa61e46261783da6d77bdd267404',
      )
      expect(makeColors).toContain(
        '// body-sha256: bb1407e2bc669aa46afefcdbcdafc09a1d00e87ddbb8c4c39ec80b64ffe0d66f',
      )
    })

    test('syncs artifact-design, dataviz, and yolo permissions_external.txt', () => {
      expect(ARTIFACT_DESIGN_MD).toContain('name: artifact-design')
      expect(ARTIFACT_DESIGN_MD.length).toBeGreaterThan(23_000)
      expect(DATAVIZ_SKILL_MD).toContain('name: Data Visualization')

      const perms = readFileSync(
        join(
          REPO_ROOT,
          'src/utils/permissions/yolo-classifier-prompts/permissions_external.txt',
        ),
        'utf8',
      )
      expect(Buffer.byteLength(perms, 'utf8')).toBe(97_412)
      expect(perms).not.toContain('\u0000')
    })
  })
})
