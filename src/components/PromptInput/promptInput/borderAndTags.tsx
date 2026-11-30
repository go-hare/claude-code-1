import {
  AccessibilityContext,
  Ansi,
  type BorderTextOptions,
  color,
  stringWidth,
  Text,
  useAnimationFrame,
} from '@anthropic/ink';
import chalk from 'chalk';
import * as React from 'react';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useAppState } from 'src/state/AppState.js';
import {
  convertEffortValueToLevel,
  type EffortLevel,
  type EffortValue,
  getDefaultEffortForModel,
  modelSupportsEffort,
  resolveAppliedEffort,
} from '../../../utils/effort.js';
import { truncateToWidth } from '../../../utils/format.js';
import { resolveThemeSetting } from '../../../utils/systemTheme.js';
import type { Theme } from '../../../utils/theme.js';
import { getThemeSetting } from '../../../utils/themeSetting.js';
import stripAnsi from 'strip-ansi';
import { formatEffortIndicatorText } from '../../EffortIndicator.js';
import { getFastIconString } from '../../FastIcon.js';
import { swarmBannerFillColumns, swarmBannerGradientSegments } from '../useSwarmBanner.js';

const ULTRACODE_TAG_TEXT = 'ultracode';
export const ULTRACODE_SHIMMER_HEX = '#d0b4ff';
export const ULTRACODE_SHIMMER_INTERVAL_MS = 120;
const ULTRACODE_SHIMMER_FRAMES = ULTRACODE_TAG_TEXT.length + 2;

/**
 * Official 2.1.328 `aue` (chunk@319736883.js:193087) — render "ultracode"
 * in `effortUltra`, optionally applying the `#d0b4ff` bold shimmer wave
 * centered on `shimmerIdx`.
 */
export function formatUltracodeTag(active: boolean, shimmerIdx?: number): string | undefined {
  if (!active) return undefined;
  const themeName = resolveThemeSetting(getThemeSetting());
  const paintUltra = color('effortUltra', themeName);
  if (shimmerIdx === undefined) {
    return paintUltra(ULTRACODE_TAG_TEXT);
  }
  return [...ULTRACODE_TAG_TEXT]
    .map((ch, idx) =>
      idx === shimmerIdx
        ? chalk.hex(ULTRACODE_SHIMMER_HEX).bold(ch)
        : idx === shimmerIdx - 1 || idx === shimmerIdx + 1
          ? chalk.bold(paintUltra(ch))
          : paintUltra(ch),
    )
    .join('');
}

/**
 * Official 2.1.328 `lue` (chunk@319736883.js:193280) — 120ms shimmer highlight
 * sweep across "ultracode" on activation (disabled under reduced motion).
 */
export function useUltracodeShimmerIndex(active: boolean): number | undefined {
  const reducedMotion = useAppState(s => Boolean(s.settings.prefersReducedMotion));
  const [animating, setAnimating] = useState(false);
  const startRef = useRef<number | null>(null);
  useEffect(() => {
    if (active && !reducedMotion) {
      startRef.current = null;
      setAnimating(true);
    } else {
      setAnimating(false);
    }
  }, [active, reducedMotion]);
  const [, time] = useAnimationFrame(animating ? ULTRACODE_SHIMMER_INTERVAL_MS : null);
  if (animating && startRef.current === null) {
    startRef.current = time;
  }
  const step =
    animating && startRef.current !== null ? Math.floor((time - startRef.current) / ULTRACODE_SHIMMER_INTERVAL_MS) : 0;
  const done = animating && step >= ULTRACODE_SHIMMER_FRAMES;
  useEffect(() => {
    if (done) setAnimating(false);
  }, [done]);
  if (!animating || done) return undefined;
  return step - 1;
}

/**
 * Official 2.1.328 `NTe` (chunk@319736883.js:1036908) — dimmed top-right
 * effort chip when session effort is stepped off baseline default, suppressed
 * while the `effort-level` toast is visible.
 */
export function useSteppedEffortTag({
  level,
  model,
  isScreenReader,
}: {
  level: EffortLevel | undefined;
  model: string;
  isScreenReader: boolean;
}): string | undefined {
  const sessionEffort = useAppState(s => s.sessionEffort);
  const steppedFrom =
    sessionEffort.kind === 'level' && 'steppedFrom' in sessionEffort
      ? (sessionEffort as { kind: 'level'; value: EffortValue; steppedFrom?: EffortValue }).steppedFrom
      : undefined;
  const rawText = useMemo(() => {
    if (level === undefined || !modelSupportsEffort(model)) return undefined;
    let isSteppedOffBaseline = false;
    if (steppedFrom !== undefined) {
      const baseline = resolveAppliedEffort(model, steppedFrom);
      const baselineLevel = baseline !== undefined ? convertEffortValueToLevel(baseline) : 'high';
      isSteppedOffBaseline = level !== baselineLevel;
    } else if (sessionEffort.kind === 'level') {
      const defaultEffort = getDefaultEffortForModel(model);
      const defaultLevel = defaultEffort !== undefined ? convertEffortValueToLevel(defaultEffort) : 'high';
      isSteppedOffBaseline = level !== defaultLevel;
    }
    return isSteppedOffBaseline ? formatEffortIndicatorText(level, false, isScreenReader) : undefined;
  }, [level, model, sessionEffort, steppedFrom, isScreenReader]);

  const [settledText, setSettledText] = useState(rawText);
  useEffect(() => {
    setSettledText(rawText);
  }, [rawText]);

  const isEffortToastShowing = useAppState(s => {
    const { current } = s.notifications;
    return settledText !== undefined && current?.key === 'effort-level';
  });

  if (level === undefined || settledText === undefined || isEffortToastShowing) {
    return undefined;
  }
  return chalk.reset.dim(settledText);
}

type SwarmBannerBorderProps = {
  banner: {
    text: string;
    bgColor: keyof Theme;
    gradient?: string[];
  };
  columns: number;
  fastModeTag?: string;
  borderOnly?: boolean;
  startLabel?: string;
};

/**
 * Official 2.1.328 `EEt` (chunk@318885035.js:13565) — swarm top/bottom
 * prompt border embedding optional `─── <dim>startLabel</dim> ` while
 * preserving the fork's optional `banner.gradient` support.
 */
export const SwarmBannerBorder = React.memo(function SwarmBannerBorder({
  banner,
  columns,
  fastModeTag,
  borderOnly = false,
  startLabel,
}: SwarmBannerBorderProps): React.ReactNode {
  const isScreenReader = useContext(AccessibilityContext);
  const cleanBannerText = stripAnsi(banner.text).trim();
  const badgeBg =
    (banner.gradient?.at(-1) as keyof Theme | undefined) ??
    (banner.bgColor === 'promptBorder' ? undefined : banner.bgColor);

  if (isScreenReader) {
    if (borderOnly || (!cleanBannerText && !fastModeTag)) return null;
    return (
      <Text color={banner.bgColor}>
        {cleanBannerText ? (
          <Text backgroundColor={badgeBg} color="inverseText">
            {' '}
            {cleanBannerText}{' '}
          </Text>
        ) : null}
        {fastModeTag ? <Ansi>{` ${fastModeTag}`}</Ansi> : null}
      </Text>
    );
  }

  const fastTagWidth = fastModeTag ? stringWidth(fastModeTag) + 2 : 0;
  const rawStartWidth = startLabel ? stringWidth(startLabel) + 5 : 0;
  const startWidth = rawStartWidth + fastTagWidth + 1 <= columns ? rawStartWidth : 0;
  const maxBannerCols = columns - startWidth - fastTagWidth - 3;
  const bannerText = cleanBannerText && maxBannerCols > 0 ? truncateToWidth(cleanBannerText, maxBannerCols) : '';
  const bannerTextWidth = stringWidth(bannerText);
  const bannerChipWidth = bannerTextWidth > 0 ? bannerTextWidth + 2 : 0;
  const trailingDash = fastTagWidth > 0 || bannerChipWidth > 0 ? '─' : '';
  const fill =
    bannerTextWidth > 0
      ? swarmBannerFillColumns(columns - startWidth - fastTagWidth, bannerTextWidth)
      : fastTagWidth > 0
        ? Math.max(0, columns - startWidth - fastTagWidth - 1)
        : swarmBannerFillColumns(columns - startWidth, 0);

  const startPrefix =
    startWidth > 0 ? (
      <>
        {'─── '}
        <Text dimColor>{startLabel}</Text>{' '}
      </>
    ) : null;

  const borderColor = (banner.gradient?.at(-1) as keyof Theme | undefined) ?? banner.bgColor;

  if (borderOnly) {
    const rightDashes = Math.max(0, columns - startWidth);
    return (
      <Text color={banner.bgColor}>
        {startPrefix}
        {'─'.repeat(rightDashes)}
      </Text>
    );
  }

  const fillEl =
    banner.gradient && banner.gradient.length > 0
      ? swarmBannerGradientSegments(fill, banner.gradient).map((seg, i) => (
          <Text key={i} color={seg.color as keyof Theme}>
            {'─'.repeat(seg.dashes)}
          </Text>
        ))
      : '─'.repeat(fill);

  return (
    <Text>
      <Text color={borderColor}>
        {startPrefix}
        {fillEl}
      </Text>
      {fastModeTag ? <Ansi>{` ${fastModeTag} `}</Ansi> : null}
      {bannerText || trailingDash ? (
        <Text color={borderColor}>
          {bannerText ? (
            <Text backgroundColor={badgeBg} color="inverseText">
              {' '}
              {bannerText}{' '}
            </Text>
          ) : null}
          {trailingDash}
        </Text>
      ) : null}
    </Text>
  );
});

/**
 * Official 2.1.328 `cue` (chunk@319736883.js:1074396) — top-right border chip.
 * Ultracode: effortUltra-colored "ultracode" with optional `#d0b4ff` shimmer (`aue`).
 * Fast: lightning / /fast hint.
 * Stepped effort: dimmed effort indicator when stepped off baseline (`NTe`).
 * Present tags are joined by two spaces.
 */
export function buildBorderText(
  showFastIcon: boolean,
  showFastIconHint: boolean,
  fastModeCooldown: boolean,
  ultracodeActive = false,
  options?: {
    ultracodeShimmerIdx?: number;
    steppedEffortTag?: string;
  },
): BorderTextOptions | undefined {
  const parts: string[] = [];
  const ultraTag = formatUltracodeTag(ultracodeActive, options?.ultracodeShimmerIdx);
  if (ultraTag) {
    parts.push(ultraTag);
  }
  if (showFastIcon) {
    parts.push(
      showFastIconHint
        ? `${getFastIconString(true, fastModeCooldown)} ${chalk.dim('/fast')}`
        : getFastIconString(true, fastModeCooldown),
    );
  }
  if (options?.steppedEffortTag) {
    parts.push(options.steppedEffortTag);
  }
  if (parts.length === 0) return undefined;
  return {
    content: ` ${parts.join('  ')} `,
    position: 'top',
    align: 'end',
    offset: 0,
  };
}
