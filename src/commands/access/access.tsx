import axios from 'axios';
import React, { useEffect, useState } from 'react';
import { z } from 'zod/v4';
import { Box, Text, useInput } from '@anthropic/ink';
import { getIsRemoteMode } from '../../bootstrap/state.js';
import { getOauthConfig } from '../../constants/oauth.js';
import type { LocalJSXCommandContext, LocalJSXCommandOnDone } from '../../types/command.js';
import { getOauthAccountInfo, isClaudeAISubscriber } from '../../utils/auth.js';
import { logForDebugging } from '../../utils/debug.js';
import { lazySchema } from '../../utils/lazySchema.js';
import { getBootstrapSessionHost, HostSlot } from '../../utils/sessionHost.js';
import { getOAuthHeaders, prepareApiRequest } from '../../utils/teleport/api.js';
import {
  getCurrentProgramUseCaseId,
  getEnvLockedProgramUseCaseId,
  getProgramUseCaseChoiceMode,
  getProgramUseCaseChoices,
} from '../use-case/useCaseStore.js';

export type MemberProgramLine = {
  text: string;
  variant: 'neutral' | 'muted' | 'warning';
  aside?: string;
};

export type MemberProgramSection = {
  name: string;
  lines: MemberProgramLine[];
};

export type ServedProgramsResult = MemberProgramSection[] | 'unavailable' | 'failed';

const MAX_PROGRAM_SECTIONS = 4;
const MAX_PROGRAM_LINES = 8;
const MAX_PROGRAM_NAME_LEN = 80;
const MAX_PROGRAM_TEXT_LEN = 300;
const MEMBER_PROGRAMS_TIMEOUT_MS = 5000;

function sanitizeSingleLine(raw: string): string {
  let out = '';
  let inControl = false;
  for (let i = 0; i < raw.length; i++) {
    const cp = raw.charCodeAt(i);
    if (cp <= 0x1f || cp === 0x7f) {
      if (!inControl) {
        out += ' ';
        inControl = true;
      }
    } else {
      out += raw[i]!;
      inControl = false;
    }
  }
  return out.trim();
}

/**
 * Official 2.1.335 (#12) `V` in `chunk-1kjcfcx3.js`: Zod schema validating
 * `member_programs` from the `?programs=1` catalog response.
 */
const memberProgramsResponseSchema = lazySchema(() =>
  z.object({
    member_programs: z
      .array(
        z.object({
          name: z.string().transform(sanitizeSingleLine).pipe(z.string().min(1).max(MAX_PROGRAM_NAME_LEN)),
          lines: z
            .array(
              z.object({
                text: z.string().transform(sanitizeSingleLine).pipe(z.string().min(1).max(MAX_PROGRAM_TEXT_LEN)),
                variant: z.enum(['neutral', 'muted']).catch('neutral'),
              }),
            )
            .min(1)
            .max(MAX_PROGRAM_LINES),
        }),
      )
      .max(MAX_PROGRAM_SECTIONS),
  }),
);

export function parseMemberProgramsResponse(data: unknown): MemberProgramSection[] | null {
  const parsed = memberProgramsResponseSchema().safeParse(data);
  return parsed.success ? parsed.data.member_programs : null;
}

/**
 * Official 2.1.335 (#12) `LUd()` in `chunk-r9zbbyn5.js`: build the Life Sciences
 * Verification Program section when the account has Life Sciences use-case choices.
 */
export function getLifeSciencesProgramSection(): MemberProgramSection | undefined {
  const choices = getProgramUseCaseChoices();
  if (choices.length === 0) return undefined;
  const choiceMode = getProgramUseCaseChoiceMode();
  const currentId = getCurrentProgramUseCaseId();
  const currentChoice = currentId ? choices.find(c => c.id === currentId) : undefined;
  const displayName = currentChoice?.name ?? currentId;
  const isAuto = currentId === null && choiceMode === 'per_grant';
  const canChange = choiceMode !== 'per_grant' && choices.length > 1 && getEnvLockedProgramUseCaseId() === null;
  return {
    name: 'Life Sciences Verification Program',
    lines: [
      {
        text: isAuto
          ? 'Use cases apply automatically'
          : `Use case: ${displayName === null ? 'none' : displayName || 'on'}`,
        variant: 'neutral',
        ...(canChange && { aside: 'change with /use-case' }),
      },
    ],
  };
}

const accessHostSlot = new HostSlot<{
  programFetcherOverride: (() => Promise<ServedProgramsResult>) | null;
}>(() => ({
  programFetcherOverride: null,
}));

export function setMemberProgramsFetcherForTesting(fetcher: (() => Promise<ServedProgramsResult>) | null): void {
  accessHostSlot.of(getBootstrapSessionHost()).programFetcherOverride = fetcher;
}

/**
 * Official 2.1.335 (#12) `z()` in `chunk-1kjcfcx3.js`: fetch served verification
 * programs via `${path}?programs=1` with 5s timeout, 404 fallback from
 * account/org endpoint to token endpoint, and strict Zod validation.
 */
export async function fetchMemberPrograms(): Promise<ServedProgramsResult> {
  const programFetcherOverride = accessHostSlot.of(getBootstrapSessionHost()).programFetcherOverride;
  if (programFetcherOverride) {
    return programFetcherOverride();
  }
  if (!isClaudeAISubscriber() || getIsRemoteMode()) {
    return 'unavailable';
  }
  const baseUrl = getOauthConfig().BASE_API_URL;
  try {
    const { accessToken, orgUUID } = await prepareApiRequest();
    const headers: Record<string, string> = {
      ...getOAuthHeaders(accessToken),
      ...(orgUUID ? { 'x-organization-uuid': orgUUID } : {}),
    };
    const accountOrgId = orgUUID || getOauthAccountInfo()?.organizationUuid;
    const primaryUrl = accountOrgId
      ? `${baseUrl}/api/organizations/${encodeURIComponent(accountOrgId)}/model_selector/cc?programs=1`
      : `${baseUrl}/api/model_selector/cc?programs=1`;

    let response = await axios.get(primaryUrl, {
      headers,
      timeout: MEMBER_PROGRAMS_TIMEOUT_MS,
      validateStatus: () => true,
    });
    // Official 2.1.335 (#12): fall back on 404 from account endpoint to org/token endpoint.
    if (response.status === 404 && accountOrgId) {
      response = await axios.get(`${baseUrl}/api/model_selector/cc?programs=1`, {
        headers,
        timeout: MEMBER_PROGRAMS_TIMEOUT_MS,
        validateStatus: () => true,
      });
    }
    if (response.status >= 500 || response.status === 408 || response.status === 429) {
      return 'failed';
    }
    if (response.status !== 200) {
      return 'unavailable';
    }
    return parseMemberProgramsResponse(response.data) ?? 'unavailable';
  } catch {
    logForDebugging('[servedCatalog] member programs: the request failed');
    return 'failed';
  }
}

function AccessProgramsDialog({ onClose }: { onClose: () => void }): React.ReactNode {
  const [status, setStatus] = useState<'loading' | ServedProgramsResult>('loading');
  const lifeSciences = getLifeSciencesProgramSection();

  useEffect(() => {
    let cancelled = false;
    void fetchMemberPrograms()
      .catch((): ServedProgramsResult => 'failed')
      .then(result => {
        if (!cancelled) setStatus(result);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useInput((_input, key) => {
    if (key.escape || key.return) {
      onClose();
    }
  });

  const servedSections = Array.isArray(status) ? status : [];
  const sections = [...(lifeSciences ? [lifeSciences] : []), ...servedSections];

  return (
    <Box flexDirection="column" borderStyle="round" paddingX={1} marginY={1}>
      <Text bold>Your programs</Text>
      <Box flexDirection="column" marginTop={1}>
        {status === 'loading' && <Text dimColor>Checking your programs…</Text>}
        {sections.map((section, idx) => (
          <Box key={`${section.name}-${idx}`} flexDirection="column" marginBottom={1}>
            <Text dimColor>{section.name}</Text>
            {section.lines.map((line, lIdx) => (
              <Text
                key={`${section.name}-${lIdx}`}
                color={line.variant === 'warning' ? 'warning' : undefined}
                dimColor={line.variant === 'muted'}
              >
                {line.text}
                {line.aside ? ` (${line.aside})` : ''}
              </Text>
            ))}
          </Box>
        ))}
        {status === 'failed' && (
          <Text color="warning">
            {lifeSciences ? "Couldn't check for other programs" : "Couldn't check your programs"} — try again later
          </Text>
        )}
        {status === 'unavailable' && (
          <Box flexDirection="column">
            <Text>{lifeSciences ? 'Other' : 'Your'} programs can&apos;t be shown in this session</Text>
            <Text dimColor>If you expected a program, ask your admin.</Text>
          </Box>
        )}
        {Array.isArray(status) && sections.length === 0 && (
          <Box flexDirection="column">
            <Text>No programs to show</Text>
            <Text dimColor>If you expected a program, ask your admin.</Text>
          </Box>
        )}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>Esc or Enter to close</Text>
      </Box>
    </Box>
  );
}

/**
 * Official 2.1.331 `chunk-bhe5b8pk.js` — `/access` modal dialog.
 */
export async function call(onDone: LocalJSXCommandOnDone, _context: LocalJSXCommandContext): Promise<React.ReactNode> {
  return <AccessProgramsDialog onClose={() => onDone(undefined, { display: 'skip' })} />;
}
