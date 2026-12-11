import * as React from 'react';
import { getIsInteractive } from '../../bootstrap/state.js';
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

/** densable `Oit` */
export const ULTRACODE_DESCRIPTION = 'dynamic workflows on every task';

export type EffortCommandResult = {
  message: string;
  effortUpdate?: {
    value?: EffortValue | undefined;
    /** densable: session ultracode orchestration flag */
    ultracode?: boolean;
  };
};

function validEffortArgsForModel(model: string): string {
  const levels = getSupportedEffortLevels(model);
  const base = levels.length > 0 ? levels.join(', ') : 'low, medium, high, xhigh, max';
  const ultra = isUltracodeOfferable(model) ? ', ultracode [on|off]' : '';
  return `${base}, auto${ultra}`;
}

function getLockedEffortRejection(model: string): EffortCommandResult | null {
  // Official 2.1.340 (#124): Managed `lockedEffortLevel` prevents changing effort
  // (including `/effort ultracode`).
  const lockedLevel = getLockedEffortLevel(model || undefined);
  if (lockedLevel === null) {
    return null;
  }
  const effectiveLocked = model.length > 0 ? (resolveAppliedEffort(model, lockedLevel) ?? lockedLevel) : lockedLevel;
  return {
    message: `Effort level is locked to ${effectiveLocked} by your organization's managed settings (lockedEffortLevel).`,
  };
}

function setEffortValue(
  effortValue: EffortValue,
  opts?: {
    ultracode?: boolean;
    /**
     * densable oLy/QLr `t` (interactive). Default getIsInteractive().
     * - interactive: persist settings (non-ultracode) + N9 unpin
     * - non-interactive: session-only AppState; no settings write; no N9
     */
    interactive?: boolean;
    /**
     * densable EffortSlider `s` / persistAsDefault. Default true.
     * false = session-only (like /model s): write AppState, N9, no settings.
     */
    persistAsDefault?: boolean;
    /** Model for densable oLy launch-pin gate. */
    model?: string;
    /**
     * densable N9 override. sLy passes interactive so non-interactive skips
     * unpin; default follows `interactive`.
     */
    unpin?: boolean;
    /**
     * densable oLy: user-requested level before org clamp (wve). When set and
     * different from applied effortValue, surface org-limit message (not for
     * capability max/xhigh→high clamps).
     */
    orgClampedFrom?: EffortLevel;
  },
): EffortCommandResult {
  const interactive = opts?.interactive ?? getIsInteractive();
  const persistAsDefault = opts?.persistAsDefault ?? true;
  const model = opts?.model ?? '';
  const ultracode = opts?.ultracode === true;

  const lockedRejection = getLockedEffortRejection(model);
  if (lockedRejection) {
    return lockedRejection;
  }
  // densable QLr: if (t) N9(); sLy non-interactive pin rejects earlier.
  // Session-only `s` still unpins when writing session effort (N9 on write).
  const shouldUnpin = opts?.unpin ?? interactive;

  // densable 2.1.289: normal effort writes no longer clear ultracode — the
  // flag stays on at any effort. Only ultracode off / explicit false clears.
  // densable QLr: only persist when interactive (t) and value is f4e-able.
  // persistAsDefault=false (EffortSlider s) is session-only like /model s.
  // Persist before env/pin messaging so interactive writes still land when
  // env will override the session (densable QLr then env then pin).
  const persistable =
    ultracode || !interactive || persistAsDefault === false ? undefined : toPersistableEffort(effortValue);
  if (persistable !== undefined) {
    const patch = model.length > 0 ? effortModelSettingsPatch(model, persistable) : { effortLevel: persistable };
    const result = updateSettingsForSource('userSettings', patch);
    if (result.error) {
      return {
        message: `Failed to set effort level: ${result.error.message}`,
      };
    }
  }

  // densable QLr: if (t) N9() — after successful settings write path.
  // Non-interactive pin path must NOT unpin (oLy / sLy).
  if (shouldUnpin) {
    unpinAllEffortLaunchPins();
  }

  logEvent('tengu_effort_command', {
    effort: (ultracode ? 'ultracode' : effortValue) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  });

  // densable oLy order: env check before launch-pin messaging.
  const envOverride = getEffortEnvOverride();
  if (envOverride !== undefined && envOverride !== effortValue) {
    const envRaw = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    if (ultracode || persistable === undefined) {
      return {
        message: ultracode
          ? `CLAUDE_CODE_EFFORT_LEVEL=${envRaw} overrides effort this session — clear it and ultracode takes over`
          : `Not applied: CLAUDE_CODE_EFFORT_LEVEL=${envRaw} overrides effort this session, and ${effortValue} is session-only (nothing saved)`,
        effortUpdate: { value: effortValue, ...(ultracode ? { ultracode: true } : {}) },
      };
    }
    return {
      message: `CLAUDE_CODE_EFFORT_LEVEL=${envRaw} overrides this session — clear it and ${effortValue} takes over`,
      effortUpdate: { value: effortValue },
    };
  }

  if (ultracode) {
    return {
      message: `Ultracode on (this session only): effort stays ${effortValue}`,
      effortUpdate: { value: effortValue, ultracode: true },
    };
  }

  const description = getEffortValueDescription(effortValue);
  // densable 2.1.289 `V` @200201150: swn(model) org-override saved note when
  // persistable write succeeded; else saved-default or session-only.
  const orgStartupLevel = persistable !== undefined && model ? getOrgOverrideStartupEffort(model) : null;
  const suffix =
    persistable !== undefined
      ? orgStartupLevel !== null
        ? ` (saved, though your organization starts new sessions on ${model} at ${orgStartupLevel} effort)`
        : ' (saved as your default for new sessions)'
      : ' (this session only)';
  // densable oLy: i = wve(e) !== e → org exceed message (not capability clamp).
  if (opts?.orgClampedFrom !== undefined && opts.orgClampedFrom !== effortValue && typeof effortValue === 'string') {
    return {
      message: `Effort '${opts.orgClampedFrom}' exceeds the cap for ${model} set by your settings or organization; set to '${effortValue}' instead${suffix}: ${description}`,
      effortUpdate: { value: effortValue },
    };
  }
  return {
    message: `Set effort level to ${effortValue}${suffix}: ${description}`,
    effortUpdate: { value: effortValue },
  };
}

/**
 * densable 2.1.289 D(true, ...): session flag only — does not force wire
 * effort to catalog top / xhigh and does NOT release launch pins or touch
 * sessionEffort (kAe leaves sessionEffort untouched when ultracode !== undefined).
 */
export function setUltracodeEffort(
  model: string,
  _interactive: boolean = getIsInteractive(),
  currentEffort?: EffortValue,
): EffortCommandResult {
  const lockedRejection = getLockedEffortRejection(model);
  if (lockedRejection) {
    return lockedRejection;
  }
  if (!isUltracodeOfferable(model)) {
    const wire = getUltracodeEffortForModel(model);
    if (wire === undefined) {
      return {
        message: `Ultracode isn't available on ${model || 'this model'}. Valid options are: ${validEffortArgsForModel(model)}`,
      };
    }
    return {
      message: `Ultracode needs dynamic workflows enabled (see /config). Valid options are: ${validEffortArgsForModel(model)}`,
    };
  }

  logEvent('tengu_effort_command', {
    effort: 'ultracode' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  });

  const envOverride = getEffortEnvOverride();
  const effectiveEnv = envOverride === null ? undefined : envOverride;
  const stayed = effectiveEnv ?? currentEffort ?? resolveAppliedEffort(model, currentEffort) ?? 'auto';

  return {
    message: `Ultracode on (this session only): ${ULTRACODE_DESCRIPTION}. Effort stays ${stayed}.`,
    effortUpdate: { ultracode: true },
  };
}

/** densable 2.1.289 D(false, ...) — clear flag only; effort and pins unchanged. */
export function clearUltracodeFlag(currentEffort: EffortValue | undefined, model = ''): EffortCommandResult {
  logEvent('tengu_effort_command', {
    effort: 'ultracode_off' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  });
  const envOverride = getEffortEnvOverride();
  const effectiveEnv = envOverride === null ? undefined : envOverride;
  const stayed =
    effectiveEnv ?? currentEffort ?? (model ? (resolveAppliedEffort(model, currentEffort) ?? 'auto') : 'auto');
  return {
    message: `Ultracode off. Effort stays ${stayed}.`,
    effortUpdate: { ultracode: false },
  };
}

/** densable 2.1.289 `hPt` — current effort + org default note + ultracode suffix. */
export function showCurrentEffort(
  appStateEffort: EffortValue | undefined,
  model: string,
  ultracodeFlag?: boolean,
): EffortCommandResult {
  const ultracodeSuffix = isUltracodeModeActive(model, appStateEffort, ultracodeFlag) ? ' · Ultracode on' : '';
  const envOverride = getEffortEnvOverride();
  const effectiveValue = envOverride === null ? undefined : (envOverride ?? appStateEffort);
  if (effectiveValue === undefined) {
    const level = resolveAppliedEffort(model, appStateEffort);
    if (level === undefined) {
      return { message: `Effort level: auto${ultracodeSuffix}` };
    }
    const orgNote =
      getOrgDefaultEffort(model) !== null && getEffortEnvOverride() !== null ? ', set by your organization' : '';
    return { message: `Effort level: auto (currently ${level}${orgNote})${ultracodeSuffix}` };
  }
  const description = getEffortValueDescription(effectiveValue);
  return {
    message: `Current effort level: ${effectiveValue} (${description})${ultracodeSuffix}`,
  };
}

function unsetEffortLevel(interactive: boolean = getIsInteractive(), model = ''): EffortCommandResult {
  const lockedRejection = getLockedEffortRejection(model);
  if (lockedRejection) {
    return lockedRejection;
  }
  // densable QLr(undefined, t): persist + N9 only when interactive.
  // densable 2.1.289: clearing effort does NOT clear ultracode.
  if (interactive) {
    unpinAllEffortLaunchPins();
    const patch = model.length > 0 ? effortModelClearPatch(model) : { effortLevel: undefined };
    const result = updateSettingsForSource('userSettings', patch);
    if (result.error) {
      return {
        message: `Failed to set effort level: ${result.error.message}`,
      };
    }
  }
  logEvent('tengu_effort_command', {
    effort: 'auto' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  });
  const envOverride = getEffortEnvOverride();
  if (envOverride !== undefined && envOverride !== null) {
    const envRaw = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    const prefix = interactive ? 'Cleared effort from settings, but' : 'Effort set to auto for this session, but';
    return {
      message: `${prefix} CLAUDE_CODE_EFFORT_LEVEL=${envRaw} still controls this session`,
      effortUpdate: { value: undefined },
    };
  }
  return {
    message: interactive ? 'Effort level set to auto' : 'Effort level set to auto (this session only)',
    effortUpdate: { value: undefined },
  };
}

function parseUltracodeSubcommand(normalized: string): boolean | undefined {
  const [head, sub, ...rest] = normalized.split(/\s+/);
  if (head !== 'ultracode' || rest.length > 0) return undefined;
  if (sub === undefined || sub === 'on') return true;
  return sub === 'off' ? false : undefined;
}

export type ParsedEffortCommand =
  | { kind: 'auto' }
  | { kind: 'ultracode'; enabled: boolean }
  | { kind: 'level'; level: EffortLevel; orgClampedFrom?: EffortLevel }
  | { kind: 'invalid'; message: string };

/**
 * Official 2.1.328 (chunk@319736883.js @1032600): pure parser/validator for
 * `/effort <arg>` with zero side effects (no settings write, no pin unpin, no
 * telemetry) so cache-miss confirmation can run before committing anything.
 */
export function parseEffortCommand(args: string, model = ''): ParsedEffortCommand {
  const normalized = args.toLowerCase().trim();
  if (normalized === 'auto' || normalized === 'unset') {
    return { kind: 'auto' };
  }

  const ultracodeSub = parseUltracodeSubcommand(normalized);
  if (ultracodeSub !== undefined) {
    if (ultracodeSub && !isUltracodeOfferable(model)) {
      const wire = getUltracodeEffortForModel(model);
      if (wire === undefined) {
        return {
          kind: 'invalid',
          message: `Ultracode isn't available on ${model || 'this model'}. Valid options are: ${validEffortArgsForModel(model)}`,
        };
      }
      return {
        kind: 'invalid',
        message: `Ultracode needs dynamic workflows enabled (see /config). Valid options are: ${validEffortArgsForModel(model)}`,
      };
    }
    return { kind: 'ultracode', enabled: ultracodeSub };
  }

  if (!isEffortLevel(normalized)) {
    return {
      kind: 'invalid',
      message: `Invalid argument: ${args}. Valid options are: ${validEffortArgsForModel(model)}`,
    };
  }

  // Clamp unsupported levels to the model ladder when model is known
  // (e.g. /effort xhigh on grok-4.5 → high). densable 2.1.289: does NOT clear ultracode.
  // densable oLy uses wve (org-only) for the exceed flag; capability clamp
  // is separate and must not trigger the org-limit message.
  let level: EffortLevel = normalized;
  let orgClampedFrom: EffortLevel | undefined;
  if (model) {
    const { clampEffortToOrgLimit } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../utils/model/effortCatalog.js') as typeof import('../../utils/model/effortCatalog.js');
    const afterOrg = clampEffortToOrgLimit(level, model);
    if (afterOrg !== level) {
      orgClampedFrom = level;
    }
    const clamped = clampEffortForModel(afterOrg, model);
    if (typeof clamped === 'string') {
      level = clamped;
    }
  }

  return { kind: 'level', level, orgClampedFrom };
}

function commitParsedEffort(
  parsed: ParsedEffortCommand,
  opts: {
    model?: string;
    interactive?: boolean;
    persistAsDefault?: boolean;
    currentEffort?: EffortValue;
  } = {},
): EffortCommandResult {
  const model = opts.model ?? '';
  const interactive = opts.interactive ?? getIsInteractive();
  const persistAsDefault = opts.persistAsDefault ?? true;

  switch (parsed.kind) {
    case 'invalid':
      return { message: parsed.message };
    case 'auto':
      return unsetEffortLevel(interactive, model);
    case 'ultracode':
      return parsed.enabled
        ? setUltracodeEffort(model, interactive, opts.currentEffort)
        : clearUltracodeFlag(opts.currentEffort, model);
    case 'level':
      return setEffortValue(parsed.level, {
        interactive,
        model,
        orgClampedFrom: parsed.orgClampedFrom,
        persistAsDefault,
      });
  }
}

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
 * densable T / kAe — /effort + 2.1.289 ultracode [on|off].
 * @param args command args
 * @param model current main-loop model (required for ultracode catalog clamp + pin)
 * @param interactive densable oLy/sLy `t` — default getIsInteractive()
 * @param persistAsDefault EffortSlider s
 * @param currentEffort session effort for ultracode on/off "stays" copy
 */
export function executeEffort(
  args: string,
  model = '',
  interactive: boolean = getIsInteractive(),
  persistAsDefault = true,
  currentEffort?: EffortValue,
): EffortCommandResult {
  const parsed = parseEffortCommand(args, model);
  return commitParsedEffort(parsed, {
    model,
    interactive,
    persistAsDefault,
    currentEffort,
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
