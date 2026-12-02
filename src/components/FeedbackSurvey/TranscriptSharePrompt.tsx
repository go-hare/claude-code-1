import React, { useCallback, useRef, useState } from 'react';
import { BLACK_CIRCLE } from '../../constants/figures.js';
// eslint-disable-next-line custom-rules/prefer-use-keybindings -- raw escape and y-then-Tab confirmation for transcript share prompt (#609, #552)
import { Box, Button, Link, Text, useInput } from '@anthropic/ink';
import { useDebouncedDigitInput } from './useDebouncedDigitInput.js';

export type TranscriptShareResponse = 'yes' | 'no' | 'dont_ask_again';

type Props = {
  onSelect: (option: TranscriptShareResponse) => void;
  inputValue: string;
  setInputValue: (value: string) => void;
};

const PROMPT_MESSAGE = 'Can Anthropic look at your session transcript to help us improve Claude Code?';
const DATA_USAGE_DOCS_URL = 'https://code.claude.com/docs/en/data-usage#session-quality-surveys';

const RESPONSE_KEYS = ['y', 'n', 'd'] as const;
type ResponseKey = (typeof RESPONSE_KEYS)[number];

const KEY_TO_RESPONSE: Record<ResponseKey, TranscriptShareResponse> = {
  y: 'yes',
  n: 'no',
  d: 'dont_ask_again',
} as const;

export const TRANSCRIPT_SHARE_OPTIONS: ReadonlyArray<{
  key: ResponseKey;
  keys?: string;
  label: string;
  width?: number;
}> = [
  { key: 'y', keys: 'y Tab', label: 'Yes', width: 13 },
  { key: 'n', label: 'No', width: 7 },
  { key: 'd', label: "Don't ask again" },
];

export type PendingYesOffer = {
  typed: string;
  at: number;
};

export function isValidTranscriptShareInput(input: string): boolean {
  return (RESPONSE_KEYS as readonly string[]).includes(input.toLowerCase());
}

/**
 * Official 2.1.334 #552 (`qIe`): returns true when a plain Tab press should
 * confirm a previously typed `'y'` transcript-share offer.
 */
export function shouldConfirmPendingTranscriptShareYes(
  offer: PendingYesOffer | null,
  currentInputValue: string,
  key: { tab?: boolean; shift?: boolean; ctrl?: boolean; meta?: boolean },
): boolean {
  if (!offer) return false;
  if (!key.tab || key.shift || key.ctrl || key.meta) return false;
  return offer.typed === currentInputValue;
}

export function TranscriptSharePrompt({ onSelect, inputValue, setInputValue }: Props): React.ReactNode {
  const handleSelect = useCallback(
    (response: TranscriptShareResponse) => {
      setInputValue('');
      onSelect(response);
    },
    [onSelect, setInputValue],
  );

  const [pendingYesOffer, setPendingYesOffer] = useState<PendingYesOffer | null>(null);
  const pendingYesOfferRef = useRef<PendingYesOffer | null>(null);

  const updatePendingYesOffer = useCallback((next: PendingYesOffer | null) => {
    pendingYesOfferRef.current = next;
    setPendingYesOffer(next);
  }, []);

  if (pendingYesOffer !== null && pendingYesOffer.typed !== inputValue) {
    pendingYesOfferRef.current = null;
    setPendingYesOffer(null);
  }

  // Official 2.1.328 (#609) + 2.1.334 (#552): Esc dismisses; plain Tab confirms pending 'y'.
  useInput((_input, key, event) => {
    if (key.escape) {
      event.stopImmediatePropagation();
      updatePendingYesOffer(null);
      handleSelect('no');
      return;
    }
    if (shouldConfirmPendingTranscriptShareYes(pendingYesOfferRef.current, inputValue, key)) {
      event.stopImmediatePropagation();
      updatePendingYesOffer(null);
      handleSelect('yes');
      return;
    }
    if (pendingYesOfferRef.current !== null && !key.tab) {
      updatePendingYesOffer(null);
    }
  });

  useDebouncedDigitInput({
    inputValue,
    setInputValue,
    isValidDigit: (ch): ch is string => isValidTranscriptShareInput(ch),
    onDigit: ch => {
      const normalized = ch.toLowerCase();
      if (!isValidTranscriptShareInput(normalized)) {
        return;
      }
      if (normalized !== 'y') {
        updatePendingYesOffer(null);
        handleSelect(KEY_TO_RESPONSE[normalized as ResponseKey]);
        return;
      }
      // Official 2.1.334 #552: 'y' arms the Yes offer; user must press Tab to confirm.
      updatePendingYesOffer({ typed: inputValue, at: Date.now() });
    },
  });

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box>
        <Text color="ansi:cyan">{BLACK_CIRCLE} </Text>
        <Text bold>{PROMPT_MESSAGE}</Text>
      </Box>

      <Box marginLeft={2}>
        <Text dimColor>
          Learn more: <Link url={DATA_USAGE_DOCS_URL}>{DATA_USAGE_DOCS_URL}</Link>
        </Text>
      </Box>

      <Box marginLeft={2}>
        {TRANSCRIPT_SHARE_OPTIONS.map(({ key, keys, label, width }) => (
          <Box key={key} width={width}>
            <Button tabIndex={-1} onAction={() => handleSelect(KEY_TO_RESPONSE[key])}>
              {({ hovered }) => (
                <Text backgroundColor={hovered ? 'userMessageBackground' : undefined}>
                  <Text color="ansi:cyan">{keys ?? key}</Text>: {label}
                </Text>
              )}
            </Button>
          </Box>
        ))}
      </Box>
      {pendingYesOffer !== null && (
        <Box marginLeft={2}>
          <Text dimColor>Press Tab to share the transcript</Text>
        </Box>
      )}
    </Box>
  );
}
