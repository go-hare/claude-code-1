import * as React from 'react';
import { use } from 'react';
import { Box, StatusIcon, Text } from '@anthropic/ink';
import type { AgentDefinitionsResult } from 'src/tools/AgentTool/loadAgentsDir.js';
import { useSettings } from '../hooks/useSettings.js';
import { useAppStateMaybeOutsideOfProvider } from '../state/AppState.js';
import { getMemoryFiles } from '../utils/claudemd.js';
import { getGlobalConfig } from '../utils/config.js';
import { isEnvTruthy } from '../utils/envUtils.js';
import { getSettingsForSource } from '../utils/settings/settings.js';
import {
  getActiveNotices,
  selectNoticesForDisplay,
  type StatusNoticeContext,
} from '../utils/statusNoticeDefinitions.js';
import { plural } from '../utils/stringUtils.js';
import { OffscreenFreeze } from './OffscreenFreeze.js';

type Props = {
  agentDefinitions?: AgentDefinitionsResult;
  /** Official 2.1.326 #6: when Ctrl+O transcript/verbose view is open, expand all hidden startup notices. */
  showAllNotices?: boolean;
};

export type PluginInstallFailureNoticeItem = {
  name: string;
  error?: string;
  isManaged: boolean;
};

const INSTALL_FAILURE_ERROR_TYPES = new Set([
  'marketplace-not-found',
  'plugin-not-found',
  'plugin-not-installed',
  'generic-error',
]);

/**
 * Official 2.1.340 (#126): collect managed/org and background plugin install
 * failures so StatusNotices surfaces them visibly instead of failing silently.
 */
export function collectPluginInstallFailures(
  plugins:
    | {
        errors?: ReadonlyArray<{
          type: string;
          source: string;
          plugin?: string;
          error?: string;
          reason?: string;
        }>;
        installationStatus?: {
          marketplaces: ReadonlyArray<{
            name: string;
            status: string;
            error?: string;
          }>;
          plugins: ReadonlyArray<{
            id: string;
            name: string;
            status: string;
            error?: string;
          }>;
        };
      }
    | undefined,
  managedSettings?: {
    enabledPlugins?: Record<string, unknown>;
    extraKnownMarketplaces?: Record<string, unknown>;
  } | null,
): PluginInstallFailureNoticeItem[] {
  if (!plugins) return [];
  const managedPlugins = managedSettings?.enabledPlugins ?? {};
  const managedMarketplaces = managedSettings?.extraKnownMarketplaces ?? {};
  const isManagedPluginEnabled = (key: string | undefined): boolean =>
    key !== undefined && Object.hasOwn(managedPlugins, key) && managedPlugins[key] === true;
  const isManagedMarketplace = (name: string | undefined): boolean =>
    name !== undefined && Object.hasOwn(managedMarketplaces, name) && Boolean(managedMarketplaces[name]);
  const marketplaceFromId = (id: string | undefined): string | undefined =>
    id !== undefined && id.includes('@') ? id.split('@')[1] : undefined;
  const failures: PluginInstallFailureNoticeItem[] = [];
  const seen = new Set<string>();

  for (const m of plugins.installationStatus?.marketplaces ?? []) {
    if (m.status !== 'failed' || seen.has(m.name)) continue;
    seen.add(m.name);
    failures.push({
      name: m.name,
      error: m.error,
      isManaged: isManagedMarketplace(m.name),
    });
  }

  for (const p of plugins.installationStatus?.plugins ?? []) {
    if (p.status !== 'failed') continue;
    const key = p.id || p.name;
    if (seen.has(key)) continue;
    seen.add(key);
    failures.push({
      name: p.name || p.id,
      error: p.error,
      isManaged:
        isManagedPluginEnabled(p.id) ||
        isManagedPluginEnabled(p.name) ||
        isManagedMarketplace(marketplaceFromId(p.id)) ||
        isManagedMarketplace(marketplaceFromId(p.name)),
    });
  }

  for (const err of plugins.errors ?? []) {
    if (!INSTALL_FAILURE_ERROR_TYPES.has(err.type)) continue;
    const marketplaceName = marketplaceFromId(err.source);
    const isManaged =
      isManagedPluginEnabled(err.source) ||
      isManagedPluginEnabled(err.plugin) ||
      isManagedMarketplace(marketplaceName) ||
      isManagedMarketplace(err.source);
    if (!isManaged) continue;
    const key = err.source || err.plugin || err.type;
    if (seen.has(key)) continue;
    seen.add(key);
    failures.push({
      name: err.plugin || err.source,
      error: err.error ?? err.reason,
      isManaged: true,
    });
  }

  return failures;
}

const SLOT_ACCENT_INDENT = 1;
const SLOT_PLAIN_INDENT = 2;

/**
 * StatusNotices contains the information displayed to users at startup. We have
 * moved neutral or positive status to src/components/Status.tsx instead, which
 * users can access through /status.
 */
export function StatusNotices({ agentDefinitions, showAllNotices = false }: Props = {}): React.ReactNode {
  useSettings();
  const pluginErrors = useAppStateMaybeOutsideOfProvider(s => s.plugins?.errors);
  const pluginInstallationStatus = useAppStateMaybeOutsideOfProvider(s => s.plugins?.installationStatus);
  const policySettings = getSettingsForSource('policySettings');
  const pluginInstallFailures = React.useMemo(
    () =>
      collectPluginInstallFailures(
        pluginErrors === undefined && pluginInstallationStatus === undefined
          ? undefined
          : { errors: pluginErrors, installationStatus: pluginInstallationStatus },
        policySettings,
      ),
    [pluginErrors, pluginInstallationStatus, policySettings],
  );
  const context: StatusNoticeContext = {
    config: getGlobalConfig(),
    agentDefinitions,
    memoryFiles: use(getMemoryFiles()),
  };
  const activeNotices = getActiveNotices(context);
  const suppressPromos = Boolean(process.env.IS_DEMO) || isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE);
  const { warnings, slot, slotOverflowCount } = selectNoticesForDisplay(activeNotices, { suppressPromos });
  const hiddenSlotNotices =
    showAllNotices && slot !== null && slotOverflowCount > 0
      ? activeNotices.filter(n => !warnings.includes(n) && n !== slot && (!suppressPromos || n.type === 'warning'))
      : [];

  const hasPluginInstallFailures = pluginInstallFailures.length > 0;
  const hasWarnings = warnings.length > 0 || hasPluginInstallFailures;
  const hasSlot = slot !== null;
  if (!hasWarnings && !hasSlot) {
    return null;
  }

  const showAccentBar = slot?.showAccentBar?.() ?? true;
  const slotIndent = showAccentBar ? SLOT_ACCENT_INDENT : SLOT_PLAIN_INDENT;
  const slotTier = slot?.tier ?? (slot?.type === 'warning' ? 'warning' : 'info');
  const hasManagedFailure = pluginInstallFailures.some(f => f.isManaged);
  const failedCount = pluginInstallFailures.length;
  const failedPreview = pluginInstallFailures
    .slice(0, 3)
    .map(f => f.name)
    .join(', ');
  const failedHeadline = hasManagedFailure
    ? failedCount === 1
      ? `Organization plugin failed to install (${failedPreview})`
      : `${failedCount} organization plugins failed to install (${failedPreview}${failedCount > 3 ? ', …' : ''})`
    : `${failedCount} ${plural(failedCount, 'plugin')} failed to install (${failedPreview}${failedCount > 3 ? ', …' : ''})`;

  // densable 2.1.248 #34 / 2.1.289 ka + 2.1.326 #6 — warnings column is flexDirection:"column"
  // with no outer paddingLeft; single announcement/info slot uses quote border;
  // Ctrl+O (`showAllNotices`) expands hidden startup notices.
  return (
    <OffscreenFreeze>
      <Box flexDirection="column">
        {warnings.map(notice => (
          <React.Fragment key={notice.id}>{notice.render(context)}</React.Fragment>
        ))}
        {hasPluginInstallFailures && (
          <Box flexDirection="row">
            <Box width={2} flexShrink={0}>
              <StatusIcon status="warning" />
            </Box>
            <Box flexGrow={1} flexShrink={1}>
              <Text color="warning">
                {failedHeadline}
                <Text dimColor> · /plugin for details</Text>
              </Text>
            </Box>
          </Box>
        )}
        {slot !== null && (
          <Box flexDirection="column" marginTop={hasWarnings ? 1 : 0}>
            <Box
              flexDirection="column"
              paddingLeft={slotIndent}
              borderStyle={showAccentBar ? 'quote' : undefined}
              borderTop={false}
              borderBottom={false}
              borderRight={false}
              borderColor={slotTier === 'announcement' ? 'claude' : undefined}
              borderDimColor={slotTier !== 'announcement'}
            >
              {slot.render(context)}
            </Box>
            {showAllNotices && hiddenSlotNotices.length > 0 ? (
              hiddenSlotNotices.map(notice => (
                <Box key={notice.id} flexDirection="column" marginTop={1} paddingLeft={SLOT_PLAIN_INDENT}>
                  {notice.render(context)}
                </Box>
              ))
            ) : slotOverflowCount > 0 ? (
              <Box paddingLeft={SLOT_PLAIN_INDENT}>
                <Box>
                  <Text dimColor>
                    {slotOverflowCount} more {plural(slotOverflowCount, 'notice')} hidden · ctrl+o to show
                  </Text>
                </Box>
              </Box>
            ) : null}
          </Box>
        )}
      </Box>
    </OffscreenFreeze>
  );
}
