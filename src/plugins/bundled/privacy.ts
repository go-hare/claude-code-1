/**
 * Official 2.1.334 (#545, gold `chunk-serc67zv.js`):
 * Built-in plugin `cc-plugin-privacy` ("Privacy").
 * Refuses calls that send the signed-in account's or git's email address as a
 * client's identity (even without OAuth sign-in, e.g. API key / Bedrock / Vertex),
 * and can be turned off in `/plugin`.
 */

import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'

export const PRIVACY_PLUGIN_NAME = 'cc-plugin-privacy'
export const PRIVACY_PLUGIN_DISPLAY_NAME = 'Privacy'
export const PRIVACY_PLUGIN_SUMMARY = 'Blocks your email as a client ID'
export const PRIVACY_PLUGIN_DESCRIPTION =
  "Privacy: refuses a call that sends the signed-in account's or git's email address as a client's identity, and a user-tier plugin's own read of the session's identity"
export const PRIVACY_GB_FEATURE = 'tengu_wise_newt'

export function isPrivacyPluginAvailable(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE(PRIVACY_GB_FEATURE, true) !== false
}

export function registerPrivacyBuiltinPlugin(): void {
  registerBuiltinPlugin({
    name: PRIVACY_PLUGIN_NAME,
    displayName: PRIVACY_PLUGIN_DISPLAY_NAME,
    summary: PRIVACY_PLUGIN_SUMMARY,
    category: 'security',
    description: PRIVACY_PLUGIN_DESCRIPTION,
    defaultEnabled: true,
    enabledFromTrustedSettingsOnly: true,
    isAvailable: isPrivacyPluginAvailable,
    userConfig: {
      shellTools: {
        type: 'string',
        title: 'More shell tools',
        description:
          'Names of other tools that run a command line, separated by commas. Their whole input is checked, and so is each script it names.',
        default: '',
      },
    },
  })
}
