import { COMPUTER_USE_MCP_INSTRUCTIONS } from '../../utils/attachments/skillsAndMcp.js'
import { getChicagoEnabled } from '../../utils/computerUse/gates.js'
import {
  getComputerUseRegisteredConfig,
  setComputerUseGuideStandingResolver,
} from '../../utils/computerUse/setup.js'
import { registerBundledSkill } from '../bundledSkills.js'

const COMPUTER_USE_SKILL_NAME = 'computer-use'

export const COMPUTER_USE_SKILL_WHEN_TO_USE =
  'Read this skill before the first step of any task that needs a native Mac app, or checking or testing something on screen, where the shell, code, files and any connected tools cannot do it. It is not for websites, which go through browser tools.'

/**
 * Official 2.1.334 (#82, gold `l()` in chunk-2vsk0wmg.js): whether the
 * `computer-use` skill guide is currently standing (so the MCP instructions
 * attachment can use the short summary until Claude loads this skill).
 */
export function isComputerUseSkillGuideStanding(): boolean {
  return getComputerUseRegisteredConfig() !== undefined && getChicagoEnabled()
}

/**
 * Official 2.1.334 (#82, gold `registerComputerUseSkill` in chunk-2vsk0wmg.js):
 * register the bundled `computer-use` skill that delivers the full computer-use
 * operating guide lazily on first use, reducing initial context overhead.
 */
export function registerComputerUseSkill(): void {
  setComputerUseGuideStandingResolver(isComputerUseSkillGuideStanding)
  registerBundledSkill({
    name: COMPUTER_USE_SKILL_NAME,
    menuDescription: 'Let Claude work in the apps on your Mac',
    description:
      "Works in native Mac apps by taking screenshots and using the mouse and keyboard, with the user's approval for each app.",
    whenToUse: COMPUTER_USE_SKILL_WHEN_TO_USE,
    allowedTools: [],
    userInvocable: true,
    isEnabled: isComputerUseSkillGuideStanding,
    async getPromptForCommand(args) {
      const prompt = args
        ? `${COMPUTER_USE_MCP_INSTRUCTIONS}\n\n## Task\n\n${args}`
        : COMPUTER_USE_MCP_INSTRUCTIONS
      return [{ type: 'text', text: prompt }]
    },
  })
}
