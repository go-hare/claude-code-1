import * as React from 'react';
import {
  clearUltracodeFlag,
  commitParsedEffort,
  type EffortCommandResult,
  executeEffort,
  type ParsedEffortCommand,
  parseEffortCommand,
  setUltracodeEffort,
  showCurrentEffort,
  ULTRACODE_DESCRIPTION,
} from './executeEffort.js';
export {
  clearUltracodeFlag,
  type EffortCommandResult,
  executeEffort,
  type ParsedEffortCommand,
  parseEffortCommand,
  setUltracodeEffort,
  showCurrentEffort,
  ULTRACODE_DESCRIPTION,
} from './executeEffort.js';
import { EffortPanel } from '../../components/EffortPanel/EffortPanel.js';
import { useMainLoopModel } from '../../hooks/useMainLoopModel.js';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js';
import { useAppState, useSetAppState } from '../../state/AppState.js';
import type { LocalJSXCommandOnDone } from '../../types/command.js';
import { CacheMissConfirmDialog } from '../model/model.js';
import { getTotalOutputTokens } from '../../cost-tracker.js';
import {
  type EffortLevel,
  type EffortValue,
  clampEffortForModel,
  getEffortEnvOverride,
  getEffortValueDescription,
  getLockedEffortLevel,
  getOrgDefaultEffort,
  getOrgOverrideStartupEffort,
  getSupportedEffortLevels,
  getUltracodeEffortForModel,
  isEffortLevel,
  isUltracodeModeActive,
  isUltracodeOfferable,
  effortModelClearPatch,
  effortModelSettingsPatch,
  explicitSessionEffort,
  pdSessionEffort,
  resolveAppliedEffort,
  shouldWarnEffortCacheMiss,
  teSettingsEffortTable,
  toPersistableEffort,
  unpinAllEffortLaunchPins,
} from '../../utils/effort.js';
import { getDefaultMainLoopModel, parseUserSpecifiedModel } from '../../utils/model/model.js';
import { updateSettingsForSource } from '../../utils/settings/settings.js';

const COMMON_HELP_ARGS = ['help', '-h', '--help'];

function needsEffortCacheConfirm(
  parsed: ParsedEffortCommand,
  opts: {
    currentEffort: EffortValue | undefined;
    model: string;
    permissionMode: string | undefined;
  },
): boolean {
  if (parsed.kind !== 'auto' && parsed.kind !== 'level') {
    return false;
  }
  const targetEffort: EffortValue | undefined = parsed.kind === 'auto' ? undefined : parsed.level;
  const totalOutputTokens = getTotalOutputTokens();
  // Official 2.1.328 `XCe` (chunk@319736883.js @1031608): check across ALL
  // permission modes (not restricted to `plan`).
  return shouldWarnEffortCacheMiss({
    target: targetEffort,
    current: opts.currentEffort,
    mainLoopModel: opts.model,
    permissionMode: opts.permissionMode ?? 'default',
    totalOutputTokens,
    promptCacheMayBeWarm: totalOutputTokens > 0,
  });
}

/**
 * densable lZt — /effort help text (2.1.289 ultracode [on|off] any effort).
 */
function buildEffortHelpText(model: string): string {
  const levels = getSupportedEffortLevels(model);
  const ultra = isUltracodeOfferable(model);
  const desc: Record<string, string> = {
    low: 'Quick, straightforward implementation',
    medium: 'Balanced approach with standard testing',
    high: 'Comprehensive implementation with extensive testing',
    xhigh: 'Extended reasoning with thorough analysis (on supported models)',
    max: 'Maximum capability with deepest reasoning (on supported models)',
  };
  const levelLines = levels.map(n => `- ${n}: ${desc[n] ?? getEffortValueDescription(n)}\n`).join('');
  const usage = `Usage: /effort [${levels.join('|')}|auto${ultra ? '|ultracode [on|off]' : ''}]`;
  return (
    `${usage}\n\nEffort levels:\n` +
    levelLines +
    '- auto: Use the default effort level for your model' +
    (ultra
      ? `\n\nUltracode (any effort level, this session only):\n- ultracode [on|off]: ${ULTRACODE_DESCRIPTION}`
      : '')
  );
}

function EffortHelpText({ onDone }: { onDone: (result: string) => void }): React.ReactNode {
  const model = useMainLoopModel();
  React.useEffect(() => {
    onDone(buildEffortHelpText(model));
  }, [model, onDone]);
  return null;
}

function ShowCurrentEffort({ onDone }: { onDone: (result: string) => void }): React.ReactNode {
  const model = useMainLoopModel();
  const effortValue = useAppState(s => pdSessionEffort(s, model));
  const ultracode = useAppState(s => s.ultracode);
  const { message } = showCurrentEffort(effortValue, model, ultracode);
  onDone(message);
  return null;
}

function ApplyParsedEffortAndClose({
  parsed,
  model,
  currentEffort,
  onDone,
}: {
  parsed: ParsedEffortCommand;
  model: string;
  currentEffort: EffortValue | undefined;
  onDone: (result: string) => void;
}): React.ReactNode {
  const setAppState = useSetAppState();
  const committedRef = React.useRef(false);
  React.useEffect(() => {
    if (committedRef.current) return;
    committedRef.current = true;
    const result = commitParsedEffort(parsed, {
      model,
      interactive: undefined,
      persistAsDefault: true,
      currentEffort,
    });
    const { effortUpdate, message } = result;
    if (effortUpdate) {
      setAppState(prev => ({
        ...prev,
        // densable 2.1.289 kAe: ultracode-only updates leave sessionEffort and
        // effortValue untouched (preserving { kind: 'inherit' }); normal effort
        // updates leave ultracode alone.
        ...(effortUpdate.ultracode === undefined
          ? {
              sessionEffort: explicitSessionEffort(effortUpdate.value),
            }
          : {}),
        settingsEffortTable: teSettingsEffortTable(),
        ...(effortUpdate.ultracode !== undefined ? { ultracode: effortUpdate.ultracode } : {}),
      }));
    }
    onDone(message);
  }, [setAppState, parsed, model, currentEffort, onDone]);
  return null;
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context:
    | {
        getAppState?: () =>
          | ReturnType<typeof useAppState.length extends never ? never : never>
          | {
              mainLoopModel?: string | null;
              mainLoopModelForSession?: string | null;
              sessionEffort?: unknown;
              effortValue?: EffortValue | undefined;
              settingsEffortTable?: unknown;
              ultracode?: boolean;
              toolPermissionContext?: { mode?: string };
            };
        setAppState?: ReturnType<typeof useSetAppState>;
      }
    | unknown,
  args?: string,
): Promise<React.ReactNode> {
  args = args?.trim() || '';
  const ctx = context as {
    getAppState?: () => {
      mainLoopModel: string | null;
      mainLoopModelForSession: string | null;
      sessionEffort: Parameters<typeof pdSessionEffort>[0]['sessionEffort'];
      effortValue: EffortValue | undefined;
      settingsEffortTable: Parameters<typeof pdSessionEffort>[0]['settingsEffortTable'];
      ultracode: boolean;
      toolPermissionContext: { mode: string };
    };
    setAppState?: ReturnType<typeof useSetAppState>;
  } | null;
  const hasStateAccess = typeof ctx?.getAppState === 'function' && typeof ctx?.setAppState === 'function';

  // Official 2.1.326 #139: settle `/effort --help`, `/effort status`, and
  // `/effort <level>` directly (returning null) unless a cache-miss confirmation
  // dialog is required, so REPL never flash-hides the prompt or drops letters.
  if (COMMON_HELP_ARGS.includes(args)) {
    if (hasStateAccess) {
      const appState = ctx.getAppState!();
      const model = parseUserSpecifiedModel(
        appState.mainLoopModelForSession ?? appState.mainLoopModel ?? getDefaultMainLoopModel(),
      );
      onDone(buildEffortHelpText(model));
      return null;
    }
    // densable gSi — model-filtered dash list (SEA help string shape).
    return <EffortHelpText onDone={onDone} />;
  }

  if (!args || args === 'current' || args === 'status') {
    if (args === 'current' || args === 'status') {
      if (hasStateAccess) {
        const appState = ctx.getAppState!();
        const model = parseUserSpecifiedModel(
          appState.mainLoopModelForSession ?? appState.mainLoopModel ?? getDefaultMainLoopModel(),
        );
        const effortValue = pdSessionEffort(appState, model);
        const { message } = showCurrentEffort(effortValue, model, appState.ultracode);
        onDone(message);
        return null;
      }
      return <ShowCurrentEffort onDone={onDone} />;
    }
    return <EffortPanelWrapper onDone={onDone} />;
  }

  if (hasStateAccess) {
    const appState = ctx.getAppState!();
    const model = parseUserSpecifiedModel(
      appState.mainLoopModelForSession ?? appState.mainLoopModel ?? getDefaultMainLoopModel(),
    );
    const currentEffort = pdSessionEffort(appState, model);
    const permissionMode = appState.toolPermissionContext?.mode;
    // Pure parse/validation first — zero settings write / pin unpin / telemetry
    // before cache-miss confirmation is decided.
    const parsed = parseEffortCommand(args, model);
    const needsCacheConfirm = needsEffortCacheConfirm(parsed, {
      currentEffort,
      model,
      permissionMode,
    });
    if (!needsCacheConfirm) {
      const result = commitParsedEffort(parsed, {
        model,
        interactive: undefined,
        persistAsDefault: true,
        currentEffort,
      });
      if (result.effortUpdate) {
        const effortUpdate = result.effortUpdate;
        ctx.setAppState!(prev => ({
          ...prev,
          ...(effortUpdate.ultracode === undefined
            ? {
                sessionEffort: explicitSessionEffort(effortUpdate.value),
              }
            : {}),
          settingsEffortTable: teSettingsEffortTable(),
          ...(effortUpdate.ultracode !== undefined ? { ultracode: effortUpdate.ultracode } : {}),
        }));
      }
      onDone(result.message);
      return null;
    }
  }

  return <ExecuteEffortWithModel args={args} onDone={onDone} />;
}

function ExecuteEffortWithModel({ args, onDone }: { args: string; onDone: (result: string) => void }): React.ReactNode {
  const model = useMainLoopModel();
  const currentEffort = useAppState(s => pdSessionEffort(s, model));
  const permissionMode = useAppState(s => s.toolPermissionContext.mode);
  const [confirmed, setConfirmed] = React.useState(false);
  // Pure parse inside useMemo — never mutates settings/pins/telemetry during render.
  const parsed = React.useMemo(() => parseEffortCommand(args, model), [args, model]);
  const needsCacheConfirm =
    !confirmed &&
    needsEffortCacheConfirm(parsed, {
      currentEffort,
      model,
      permissionMode,
    });
  if (needsCacheConfirm) {
    const targetLabel = parsed.kind === 'level' ? String(parsed.level) : 'auto';
    return (
      <CacheMissConfirmDialog
        kind="effort"
        targetLabel={targetLabel}
        onConfirm={() => setConfirmed(true)}
        onCancel={() => onDone('Effort level unchanged')}
      />
    );
  }
  return <ApplyParsedEffortAndClose parsed={parsed} model={model} currentEffort={currentEffort} onDone={onDone} />;
}

function EffortPanelWrapper({ onDone }: { onDone: (result: string) => void }): React.ReactNode {
  const model = useMainLoopModel();
  const effortValue = useAppState(s => pdSessionEffort(s, model));
  return <EffortPanel appStateEffort={effortValue} onDone={onDone} />;
}
