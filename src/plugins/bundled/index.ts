/**
 * Built-in Plugin Initialization
 *
 * densable wCe: sec-default / agents-md / telemetry always; plugin-authoring /
 * mods-guide / you-should-know skip local-agent; tips / mermaid / responsive /
 * diff / claude-test skip local-agent and Sno() (remote*).
 */

import {
  isBuiltinPluginsInitialized,
  markBuiltinPluginsInitialized,
  registerBuiltinPluginModule,
} from '../builtinPlugins.js'
import {
  AGENTS_MD_PLUGIN_NAME,
  registerAgentsMdBuiltinPlugin,
} from './agentsMd.js'
import {
  CLAUDE_TEST_PLUGIN_NAME,
  registerClaudeTestBuiltinPlugin,
} from './claudeTest.js'
import { DIFF_PLUGIN_NAME, registerDiffBuiltinPlugin } from './diff.js'
import {
  EXAMPLE_PROMPTS_PLUGIN_NAME,
  registerExamplePromptsBuiltinPlugin,
} from './examplePrompts.js'
import {
  HIPAA_DEFAULT_PLUGIN_NAME,
  registerHipaaDefaultBuiltinPlugin,
} from './hipaaDefault.js'
import {
  KEEP_AWAKE_PLUGIN_NAME,
  registerKeepAwakeBuiltinPlugin,
} from './keepAwake.js'
import { MERMAID_PLUGIN_NAME, registerMermaidBuiltinPlugin } from './mermaid.js'
import {
  MODS_GUIDE_PLUGIN_NAME,
  registerModsGuideBuiltinPlugin,
} from './modsGuide.js'
import {
  PLUGIN_AUTHORING_PLUGIN_NAME,
  registerPluginAuthoringBuiltinPlugin,
} from './pluginAuthoring.js'
import { PRIVACY_PLUGIN_NAME, registerPrivacyBuiltinPlugin } from './privacy.js'
import { PROMOS_PLUGIN_NAME, registerPromosBuiltinPlugin } from './promos.js'
import {
  RESPONSIVE_MODE_PLUGIN_NAME,
  registerResponsiveModeBuiltinPlugin,
} from './responsiveMode.js'
import {
  SEC_DEFAULT_PLUGIN_NAME,
  registerSecDefaultBuiltinPlugin,
} from './secDefault.js'
import {
  TELEMETRY_PLUGIN_NAME,
  registerTelemetryBuiltinPlugin,
} from './telemetry.js'
import {
  TERMINAL_PROGRESS_PLUGIN_NAME,
  registerTerminalProgressBuiltinPlugin,
} from './terminalProgress.js'
import { TIPS_PLUGIN_NAME, registerTipsBuiltinPlugin } from './tips.js'
import {
  TITLE_MARK_PLUGIN_NAME,
  registerTitleMarkBuiltinPlugin,
} from './titleMark.js'
import {
  isVerbsPluginAvailable,
  registerVerbsBuiltinPlugin,
  VERBS_PLUGIN_NAME,
} from './verbs.js'
import { registerWeixinBuiltinPlugin } from './weixin.js'
import {
  YOU_SHOULD_KNOW_PLUGIN_NAME,
  registerYouShouldKnowBuiltinPlugin,
} from './youShouldKnow.js'

/** densable Sno — ENTRYPOINT starts with remote. Never export minify `Sno`. */
function leftoverSno(): boolean {
  return process.env.CLAUDE_CODE_ENTRYPOINT?.startsWith('remote') === true
}

/**
 * Initialize built-in plugins (`wCe` + `yfe`). Called during CLI startup.
 */
export function initBuiltinPlugins(): void {
  if (isBuiltinPluginsInitialized()) return
  markBuiltinPluginsInitialized()
  registerBuiltinPluginModule(SEC_DEFAULT_PLUGIN_NAME, () => ({
    registerPlugin: registerSecDefaultBuiltinPlugin,
  }))
  registerBuiltinPluginModule(AGENTS_MD_PLUGIN_NAME, () => ({
    registerPlugin: registerAgentsMdBuiltinPlugin,
  }))
  registerBuiltinPluginModule(TELEMETRY_PLUGIN_NAME, () => ({
    registerPlugin: registerTelemetryBuiltinPlugin,
  }))
  registerBuiltinPluginModule(PRIVACY_PLUGIN_NAME, () => ({
    registerPlugin: registerPrivacyBuiltinPlugin,
  }))
  registerBuiltinPluginModule(HIPAA_DEFAULT_PLUGIN_NAME, () => ({
    registerPlugin: registerHipaaDefaultBuiltinPlugin,
  }))
  registerWeixinBuiltinPlugin()
  if (process.env.CLAUDE_CODE_ENTRYPOINT === 'local-agent') return
  registerBuiltinPluginModule(PLUGIN_AUTHORING_PLUGIN_NAME, () => ({
    registerPlugin: registerPluginAuthoringBuiltinPlugin,
  }))
  registerBuiltinPluginModule(MODS_GUIDE_PLUGIN_NAME, () => ({
    registerPlugin: registerModsGuideBuiltinPlugin,
  }))
  const offerRemoteOff = !leftoverSno()
  if (offerRemoteOff) {
    registerBuiltinPluginModule(TIPS_PLUGIN_NAME, () => ({
      registerPlugin: registerTipsBuiltinPlugin,
    }))
    registerBuiltinPluginModule(MERMAID_PLUGIN_NAME, () => ({
      registerPlugin: registerMermaidBuiltinPlugin,
    }))
  }
  if (offerRemoteOff) {
    registerBuiltinPluginModule(RESPONSIVE_MODE_PLUGIN_NAME, () => ({
      registerPlugin: registerResponsiveModeBuiltinPlugin,
    }))
    registerBuiltinPluginModule(DIFF_PLUGIN_NAME, () => ({
      registerPlugin: registerDiffBuiltinPlugin,
    }))
    registerBuiltinPluginModule(PROMOS_PLUGIN_NAME, () => ({
      registerPlugin: registerPromosBuiltinPlugin,
    }))
    registerBuiltinPluginModule(TITLE_MARK_PLUGIN_NAME, () => ({
      registerPlugin: registerTitleMarkBuiltinPlugin,
    }))
    registerBuiltinPluginModule(TERMINAL_PROGRESS_PLUGIN_NAME, () => ({
      registerPlugin: registerTerminalProgressBuiltinPlugin,
    }))
    registerBuiltinPluginModule(EXAMPLE_PROMPTS_PLUGIN_NAME, () => ({
      registerPlugin: registerExamplePromptsBuiltinPlugin,
    }))
    registerBuiltinPluginModule(KEEP_AWAKE_PLUGIN_NAME, () => ({
      registerPlugin: registerKeepAwakeBuiltinPlugin,
    }))
  }
  if (offerRemoteOff || isVerbsPluginAvailable()) {
    registerBuiltinPluginModule(VERBS_PLUGIN_NAME, () => ({
      registerPlugin: registerVerbsBuiltinPlugin,
    }))
  }
  registerBuiltinPluginModule(YOU_SHOULD_KNOW_PLUGIN_NAME, () => ({
    registerPlugin: registerYouShouldKnowBuiltinPlugin,
  }))
  if (offerRemoteOff) {
    registerBuiltinPluginModule(CLAUDE_TEST_PLUGIN_NAME, () => ({
      registerPlugin: registerClaudeTestBuiltinPlugin,
    }))
  }
}
