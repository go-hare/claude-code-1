import { afterEach, describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import * as React from 'react';
import { Box, Ns, Text, wrappedRender as render } from '../../index.js';
import { calibratedSliceAnsi } from '../output.js';
import { cellAt, type Screen } from '../screen.js';
import { createTerminalEmojiWidthCalibrator, setTerminalEmojiWidthCalibrator, stringWidth } from '../stringWidth.js';
import sliceAnsiFallback from '../utils/sliceAnsi.js';
import wrapText from '../wrap-text.js';

async function renderFirstRow(element: React.ReactElement): Promise<string> {
  const stdout = Object.assign(new PassThrough(), {
    columns: 40,
    rows: 5,
    isTTY: true,
  }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  }) as unknown as NodeJS.ReadStream;
  const inst = await render(element, {
    stdout,
    stdin,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  await new Promise(resolve => setTimeout(resolve, 35));
  const ink = Ns().get(stdout) as unknown as {
    frontFrame?: { screen?: Screen };
  };
  const screen = ink?.frontFrame?.screen;
  let row = '';
  if (screen) {
    for (let x = 0; x < screen.width; x++) {
      row += cellAt(screen, x, 0)?.char ?? '';
    }
  }
  inst.unmount();
  return row.trimEnd();
}

describe('calibratedSliceAnsi, sliceFit budget, and sliceAnsiFallback', () => {
  afterEach(() => {
    setTerminalEmojiWidthCalibrator(undefined);
  });

  test('calibratedSliceAnsi slices standalone Indic spacing vowel signs with zero base width', () => {
    expect(stringWidth('\u093ehello')).toBe(6);
    expect(calibratedSliceAnsi('\u093ehello', 0, 1)).toBe('\u093e');
    expect(calibratedSliceAnsi('\u093ehello', 1, 6)).toBe('hello');
    expect(calibratedSliceAnsi('\u093ehello', 0, 0)).toBe('');
    expect(calibratedSliceAnsi('\x1b[31m\u093e\x1b[39mhello', 0, 1)).toBe('\x1b[31m\u093e\x1b[39m');
    expect(calibratedSliceAnsi('\x1b]8;;https://example.com\x07\u093ehello\x1b]8;;\x07', 0, 1)).toBe(
      '\x1b]8;;https://example.com\x07\u093e\x1b]8;;\x07',
    );
  });

  test('wrapText clips and truncates calibrated wide symbols, Indic vowels, and terminal-calibrated emoji within budget', () => {
    expect(wrapText('✌✌✌hello', 4, 'clip')).toBe('✌✌');
    expect(wrapText('भाभाभाhello', 4, 'clip')).toBe('भाभा');
    expect(wrapText('भाभाभाhello', 5, 'truncate-end')).toBe('भाभा…');
    expect(wrapText('भाभाभाhello', 5, 'truncate-middle')).toBe('भा…lo');
    expect(wrapText('भाभाभाhello', 7, 'truncate-middle')).toBe('भा…ello');

    const vscodeCalibrator = createTerminalEmojiWidthCalibrator({ TERM_PROGRAM: 'vscode' }, undefined, 'darwin');
    setTerminalEmojiWidthCalibrator(vscodeCalibrator);
    expect(wrapText('👨‍👩‍👧‍👦hello', 6, 'truncate-start')).toBe('…hello');
  });

  test('Ink renders calibrated truncation in single-segment Text, multi-segment Text, and Box borderText', async () => {
    const singleSeg = await renderFirstRow(
      <Box width={5}>
        <Text wrap="truncate-end">भाभाभाhello</Text>
      </Box>,
    );
    expect(singleSeg).toBe('भाभा…');

    const multiSeg = await renderFirstRow(
      <Box width={6}>
        <Text wrap="truncate-start">
          <Text color="error">✌✌✌</Text>
          <Text>hello</Text>
        </Text>
      </Box>,
    );
    expect(multiSeg).toBe('…hello');

    const borderRow = await renderFirstRow(
      <Box
        width={6}
        height={3}
        borderStyle="round"
        borderText={{
          content: '✌✌✌hello',
          position: 'top',
          align: 'start',
        }}
      />,
    );
    expect(stringWidth(borderRow)).toBe(6);
    expect(borderRow).toContain('✌✌✌');
  });

  test('sliceAnsiFallback returns empty string without orphan undo codes when no characters fit', () => {
    const sgr = '\x1b[31mhello\x1b[39m';
    const osc8 = '\x1b]8;;https://example.com\x07hello\x1b]8;;\x07';
    const cjk = '\x1b[31m中文\x1b[39m';

    expect(sliceAnsiFallback(sgr, 2, 2)).toBe('');
    expect(sliceAnsiFallback(osc8, 2, 2)).toBe('');
    expect(sliceAnsiFallback(cjk, 1, 2)).toBe('');
    expect(sliceAnsiFallback('\x1b[31mhello', 10, 15)).toBe('');
    expect(sliceAnsiFallback('\x1b[31m\x1b[39m', 0, 1)).toBe('');

    const vscodeCalibrator = createTerminalEmojiWidthCalibrator({ TERM_PROGRAM: 'vscode' }, undefined, 'darwin');
    setTerminalEmojiWidthCalibrator(vscodeCalibrator);
    expect(sliceAnsiFallback('👨‍👩‍👧‍👦hello', 8, 13)).toBe('hello');
  });
});
