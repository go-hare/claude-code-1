import React from 'react';
import { Text } from '../index.js';
import type { Theme } from './theme-types.js';

type Props = {
  /**
   * How much progress to display, between 0 and 1 inclusive
   */
  ratio: number; // [0, 1]

  /**
   * How many characters wide to draw the progress bar
   */
  width: number; // how many characters wide

  /**
   * Optional color for the filled portion of the bar
   */
  fillColor?: keyof Theme;

  /**
   * Optional color for the empty portion of the bar
   */
  emptyColor?: keyof Theme;

  /**
   * Visual style of the progress bar.
   * Official 2.1.335 (#71, `chunk-cwj9c9wx.js` `IF`): `pill` omits `aria-label`
   * when adjacent text announces the percentage, while `shade` and `block`
   * emit `aria-label="${pct}%"` unless `aria-hidden` is set.
   */
  variant?: 'block' | 'pill' | 'shade';

  /**
   * Optional marker position in [0, 1] rendered as a vertical tick along the bar.
   */
  mark?: number;

  /**
   * Explicit aria-label override (pass `false` to omit `aria-label` when an
   * adjacent label already announces the percentage for screen readers).
   */
  'aria-label'?: string | false;
};

const BLOCKS = [' ', '▏', '▎', '▍', '▌', '▋', '▊', '▉', '█'];
const PILL_CHARS = { fill: '▰', empty: '▱' };
const PILL_CHARS_FALLBACK = { fill: '█', empty: '░' };
const SHADE_CHARS = { fill: '▓', empty: '░' };
const MARK_CHAR = '│';

function hasGeometricShapesInkBleedBug(): boolean {
  return process.env.TERM === 'xterm-ghostty' || process.env.TERM_PROGRAM === 'ghostty';
}

function getPillChars(): { fill: string; empty: string } {
  return hasGeometricShapesInkBleedBug() ? PILL_CHARS_FALLBACK : PILL_CHARS;
}

export function ProgressBar({
  ratio: inputRatio,
  width,
  fillColor,
  emptyColor,
  variant = 'block',
  mark,
  'aria-label': ariaLabelOverride,
}: Props): React.ReactNode {
  // densable 2.1.229 #8: narrow/zero terminal widths must not feed String.repeat
  // a negative count (RangeError). Clamp width before floor/repeat.
  const barWidth = Math.max(0, Math.floor(width));
  const ratio = Math.min(1, Math.max(0, inputRatio));
  const clampedMark = mark === undefined ? undefined : Math.min(1, Math.max(0, mark));
  const markIndex =
    clampedMark === undefined || !Number.isFinite(barWidth) || barWidth < 1
      ? undefined
      : Math.min(barWidth - 1, Math.floor(clampedMark * barWidth));
  const pastMark = clampedMark !== undefined && (ratio > clampedMark || ratio === 1);

  if (variant !== 'block') {
    const { fill, empty } = variant === 'shade' ? SHADE_CHARS : getPillChars();
    const rounded = Math.round(ratio * barWidth);
    const filled =
      variant === 'shade' && ratio > 0 && ratio < 1
        ? Math.min(Math.max(barWidth - 1, 0), Math.max(1, rounded))
        : rounded;
    const renderRange = (start: number, end: number) => (
      <>
        <Text color={fillColor}>{fill.repeat(Math.max(0, Math.min(filled, end) - start))}</Text>
        <Text color={emptyColor} dimColor={emptyColor === undefined}>
          {empty.repeat(Math.max(0, end - Math.max(filled, start)))}
        </Text>
      </>
    );
    const resolvedAriaLabel =
      ariaLabelOverride === false
        ? undefined
        : (ariaLabelOverride ?? (variant === 'shade' ? `${Math.round(ratio * 100)}%` : undefined));
    if (markIndex === undefined) {
      return (
        <Text aria-label={resolvedAriaLabel}>
          <Text color={fillColor}>{fill.repeat(Math.max(0, filled))}</Text>
          <Text color={emptyColor} dimColor={emptyColor === undefined}>
            {empty.repeat(Math.max(0, barWidth - filled))}
          </Text>
        </Text>
      );
    }
    return (
      <Text aria-label={resolvedAriaLabel}>
        {renderRange(0, markIndex)}
        <Text color={pastMark ? fillColor : undefined}>{MARK_CHAR}</Text>
        {renderRange(markIndex + 1, barWidth)}
      </Text>
    );
  }

  const ariaLabel = ariaLabelOverride === false ? undefined : (ariaLabelOverride ?? `${Math.round(ratio * 100)}%`);
  if (barWidth === 0) {
    return (
      <Text color={fillColor} backgroundColor={emptyColor} aria-label={ariaLabel}>
        {''}
      </Text>
    );
  }
  const whole = Math.floor(ratio * barWidth);
  const segments = [BLOCKS[BLOCKS.length - 1]!.repeat(whole)];
  if (whole < barWidth) {
    const remainder = ratio * barWidth - whole;
    const middle = Math.floor(remainder * (BLOCKS.length - 1));
    segments.push(BLOCKS[middle]!);

    const empty = barWidth - whole - 1;
    if (empty > 0) {
      segments.push(BLOCKS[0]!.repeat(empty));
    }
  }
  const barStr = segments.join('');

  if (markIndex === undefined) {
    return (
      <Text color={fillColor} backgroundColor={emptyColor} aria-label={ariaLabel}>
        {barStr}
      </Text>
    );
  }
  return (
    <Text color={fillColor} backgroundColor={emptyColor} aria-label={ariaLabel}>
      {barStr.slice(0, markIndex)}
      <Text color={pastMark ? 'inverseText' : 'text'} backgroundColor={pastMark ? (fillColor ?? 'text') : emptyColor}>
        {MARK_CHAR}
      </Text>
      {barStr.slice(markIndex + 1)}
    </Text>
  );
}
