import { existsSync, statSync } from 'fs';
import { isAbsolute, relative, resolve } from 'path';
import chalk from 'chalk';
import { Marked, marked, type Token, type Tokens } from 'marked';
import React, { useMemo, useRef, type ReactNode } from 'react';
import { LRUCache } from 'lru-cache';
import { getIsRemoteMode } from '../bootstrap/state.js';
import { useSettings } from '../hooks/useSettings.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useAppStateMaybeOutsideOfProvider } from '../state/AppState.js';
import { Ansi, Box, NoSelect, Text, useTheme, type Theme } from '@anthropic/ink';
import {
  type CliHighlight,
  HIGHLIGHT_MESSAGE_WORK_BUDGET,
  type HighlightWorkBudget,
  peekCliHighlight,
} from '../utils/cliHighlight.js';
import { logForDebugging } from '../utils/debug.js';
import { hashContent } from '../utils/hash.js';
import { logError } from '../utils/log.js';
import {
  CJK_BOLD_OPEN_RE,
  configureMarked,
  endsWithBlankLine,
  formatToken,
  lexMarkdownSafely,
  sliceMarkdownWindowEnd,
  stripLeadingBlankTokensBeforeCode,
  stripRawOsc8Sequences,
  tokenizeCjkEmStrong,
} from '../utils/markdown.js';
import { stripPromptXMLTags } from '../utils/messages.js';
import { isScreenReaderModeEnabled } from '../utils/screenReaderGate.js';
import { getBootstrapSessionHost, HostSlot } from '../utils/sessionHost.js';
import { countCharInString } from '../utils/stringUtils.js';
import type { ThemeName } from '../utils/theme.js';
import { isFullscreenEnvEnabled } from '../utils/fullscreen.js';
import { hasMatchingFunctionHook } from '../utils/plugins/functionHooks/state.js';
import {
  canClickToView,
  diffSidebarHasGitRepo,
  formatClickableFileUrl,
  getClickToViewRoot,
} from '../utils/replDiffTab.js';
import { parseTableCell, parseTableWithHeaderDetection } from '../utils/charts/parseTableCells.js';
import { OSC8_END, OSC8_START } from '../utils/hyperlink.js';
import { getPluginCodeBlockSite } from './markdownCodeBlockSiteRegistry.js';
import { MarkdownTable } from './MarkdownTable.js';

type Props = {
  children: string;
  /** When true, render all text content as dim */
  dimColor?: boolean;
  /** When true, render all text content as italic */
  italic?: boolean;
  /** When true, strip ANSI foreground colors so parent Text color wins */
  monochrome?: boolean;
  /**
   * densable w0l `color` — wrap flushed ANSI in Ink Text with theme color
   * (user-prompt markdown inherits `text` / brief colors).
   */
  color?: keyof Theme;
  /**
   * densable jh `promptMode` — user-prompt markdown: lean lexer (no tables /
   * blockquotes / links), skip stripPromptTags + issue-ref linkify, raw
   * fallback when lexer yields nothing.
   */
  promptMode?: boolean;
  /**
   * densable w0l `stripPromptTags` — default true; forced off under promptMode.
   */
  stripPromptTags?: boolean;
  /**
   * Official 2.1.207: streaming freezes push intermediate source through
   * Markdown without polluting the immutable history token cache.
   */
  skipTokenCache?: boolean;
  /**
   * Official 2.1.296 (#537): bypass the module-level syntax-highlight cache.
   */
  skipHighlightCache?: boolean;
  /**
   * densable Sh tailWrap — Text wrap mode for the last non-table flush
   * (e.g. wrap-stream for incomplete streaming line).
   */
  tailWrap?:
    | 'wrap'
    | 'wrap-trim'
    | 'wrap-stream'
    | 'end'
    | 'middle'
    | 'truncate-end'
    | 'truncate'
    | 'truncate-middle'
    | 'truncate-start';
  /**
   * densable xi capProseWidth — when true, prose (not tables/code) wraps at
   * settings.maxProseWidth. Assistant/streaming paths pass true.
   */
  capProseWidth?: boolean;
  /**
   * densable Or `hint` — append ` · ${hint}` on the last flushed prose/code
   * (Za `"summary"`). If never consumed, a leftover subtle row.
   */
  hint?: string;
  /**
   * Official 2.1.335 (#3) / 2.1.337 (#383): underline and link clickable file
   * paths ONLY when click-to-view is available (`marksPaths: true`).
   */
  marksPaths?: boolean;
  /**
   * Official 2.1.335 (#24): streamed markdown rendering enables CSS/SCSS/Less/
   * Stylus & `css\`` highlight guard so `${` template interpolations don't split.
   */
  streamed?: boolean;
};

type MarkdownHostCaches = {
  // Host-scoped token cache — marked.lexer is the hot cost on virtual-scroll
  // remounts (~3ms per message). useMemo doesn't survive unmount→remount, so
  // scrolling back to a previously-visible message re-parses. Messages are
  // immutable in history; same content → same tokens. Keyed by hash to avoid
  // retaining full content strings (turn50→turn99 RSS regression, #24180).
  tokenCache: LRUCache<string, Token[]>;
  // Official 2.1.296 (#537): syntax-highlighted code cache so ctrl+o
  // transcript toggles don't re-run cliHighlight on every code block.
  highlightCache: LRUCache<string, { variant: string; code: string; highlighted: string }>;
};

const markdownCachesByHost = new HostSlot<MarkdownHostCaches>(() => ({
  tokenCache: new LRUCache<string, Token[]>({ max: 500 }),
  highlightCache: new LRUCache<string, { variant: string; code: string; highlighted: string }>({
    max: 500,
  }),
}));

function getMarkdownHostCaches(): MarkdownHostCaches {
  return markdownCachesByHost.of(getBootstrapSessionHost());
}

// Official 2.1.295 (#398) & 2.1.328 (`Cr` @307762583): cap per-message highlight
// work via the shared `{ left }` budget passed down to highlight.js, and window
// huge markdown inputs (> 1000 lines) so huge messages don't freeze the event loop.
const SYNTAX_HIGHLIGHT_CAP_NOTICE =
  'Syntax highlighting stops here. This message has more code than is highlighted at once.';

const PLAINTEXT_LANGUAGES = new Set(['', 'plaintext', 'plain', 'text', 'txt']);

/**
 * Official 2.1.335/2.1.337 (#24, `chunk-3gka3mxk.js@209617` & `chunk-9k55gewv.js`):
 * highlight all normal streamed code blocks (`ts`, `tsx`, `js`, `python`, `rust`,
 * `go`, `bash`, `json`, `css`, etc.), guarding only incomplete CSS template
 * literals (`css\`` with an unclosed backtick or unclosed `${...}` interpolation)
 * so JS/TS `subLanguage: "css"` does not break mid-stream.
 */
export const STREAMED_HIGHLIGHT_GUARD_RE = /css`|\$\{/;
export const STREAMED_CSS_LANGUAGES = new Set<string | null>([null, '', 'css', 'less', 'scss', 'stylus']);

function hasIncompleteCssTemplateLiteral(code: string): boolean {
  if (!code.includes('css`')) return false;
  const openRe = /\bcss`/g;
  let match = openRe.exec(code);
  while (match !== null) {
    let i = match.index + match[0].length;
    let braceDepth = 0;
    let closed = false;
    while (i < code.length) {
      const ch = code[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '$' && code[i + 1] === '{') {
        braceDepth++;
        i += 2;
        continue;
      }
      if (ch === '}' && braceDepth > 0) {
        braceDepth--;
        i++;
        continue;
      }
      if (ch === '`' && braceDepth === 0) {
        closed = true;
        i++;
        break;
      }
      i++;
    }
    if (!closed || braceDepth > 0) {
      return true;
    }
    openRe.lastIndex = i;
    match = openRe.exec(code);
  }
  return false;
}

export function shouldHighlightStreamedChunk(code: string, language?: string | null): boolean {
  const normalized = language ? language.trim().toLowerCase() : null;
  if (normalized !== null && STREAMED_CSS_LANGUAGES.has(normalized)) {
    return true;
  }
  return !hasIncompleteCssTemplateLiteral(code);
}

/**
 * Official 2.1.335 (#24, `chunk-4fh193js.js` `ht`/`noStrikeUntil`): guard GFM
 * strikethrough (`~` / `~~`) immediately before inline code (`` `...` ``) so an
 * unmatched leading `~` or `~~` before backticks never swallows the opening
 * backtick or corrupts inline-code tokenization. Fenced code blocks (```` ``` ````
 * and `~~~`) are never mutated.
 */
const TILDE_BEFORE_BACKTICK_RE = /(^|[^~\\])(~{1,2})(`[^`\n]+`)/g;
const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

export function guardTildeBeforeInlineCode(source: string): string {
  if (!source.includes('~') || !source.includes('`')) return source;
  const lines = source.split('\n');
  let openFenceChar: '`' | '~' | null = null;
  let openFenceLen = 0;
  let mutated = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (openFenceChar !== null) {
      const closeRe = new RegExp(`^ {0,3}${openFenceChar}{${openFenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      continue;
    }
    const fenceMatch = OPEN_FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2] ?? '';
      // CommonMark: backtick fence info string cannot contain backticks (otherwise it's inline code).
      if (marker[0] === '~' || !info.includes('`')) {
        openFenceChar = marker[0] as '`' | '~';
        openFenceLen = marker.length;
        continue;
      }
    }
    if (!line.includes('~') || !line.includes('`')) continue;
    const nextLine = line.replace(
      TILDE_BEFORE_BACKTICK_RE,
      (full, prefix: string, tildes: string, code: string, offset: number) => {
        const afterStart = offset + full.length;
        const restOfLine = line.slice(afterStart);
        const closeRe = tildes.length === 2 ? /~~(?!~)/ : /(?<!~)~(?!~)/;
        if (closeRe.test(restOfLine)) return full;
        const escapedTildes = tildes.length === 2 ? '\\~\\~' : '\\~';
        return `${prefix}${escapedTildes}${code}`;
      },
    );
    if (nextLine !== line) {
      lines[i] = nextLine;
      mutated = true;
    }
  }

  return mutated ? lines.join('\n') : source;
}

// Official 2.1.335 (#3) / 2.1.337 (#383): ANSI-escape-aware clickable repo file
// path matcher for `marksPaths` conditional underlining. Skips ONLY segments
// already inside an OSC 8 hyperlink while still matching paths wrapped in SGR
// color escapes (e.g. inline code `\x1b[34msrc/screens/REPL.tsx:467\x1b[39m`)
// and scoped directory segments like `packages/@ant/ink/src/core/ink.tsx:4001`.
const CLICKABLE_PATH_TOKEN_RE = /(?:@?[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}(?::(\d+)(?:-\d+)?)?/g;
const CLICKABLE_PATH_BOUNDARY_RE = /^[\s([{"']$/;
// Matches OSC 8 hyperlink open/close (group 1 = URL; empty URL closes link) or
// any other ANSI CSI / OSC escape sequence so SGR codes never break boundaries.
const ANSI_OR_OSC8_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI/OSC escape tokenizer
  /\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)|\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

function isClickablePathBoundary(ch: string): boolean {
  return ch === '' || CLICKABLE_PATH_BOUNDARY_RE.test(ch);
}

function isReadableRepoPath(relPath: string, rootDir: string): boolean {
  const abs = resolve(rootDir, relPath);
  const rel = relative(rootDir, abs);
  if (rel.startsWith('..') || isAbsolute(rel)) return false;
  try {
    return existsSync(abs) && statSync(abs).isFile();
  } catch {
    return false;
  }
}

export function applyClickablePathLinks(ansiText: string, cwd?: string, opts?: { checkExists?: boolean }): string {
  if (!ansiText.includes('/')) return ansiText;
  const rootDir = cwd ?? getClickToViewRoot();
  const shouldVerifyReadable = opts?.checkExists ?? (cwd === undefined || existsSync(rootDir));

  let out = '';
  let lastIndex = 0;
  let inOsc8 = false;
  let prevVisibleChar = '';

  const linkPlainSegment = (segment: string): string => {
    if (segment.length === 0) return '';
    if (inOsc8 || !segment.includes('/')) {
      prevVisibleChar = segment[segment.length - 1] ?? prevVisibleChar;
      return segment;
    }
    const boundaryBeforeSegment = prevVisibleChar;
    const replaced = segment.replace(
      CLICKABLE_PATH_TOKEN_RE,
      (matched: string, lineStr: string | undefined, offset: number) => {
        const beforeChar = offset === 0 ? boundaryBeforeSegment : (segment[offset - 1] ?? '');
        if (!isClickablePathBoundary(beforeChar)) {
          return matched;
        }
        const colonIdx = matched.indexOf(':');
        const relPath = colonIdx >= 0 ? matched.slice(0, colonIdx) : matched;
        if (shouldVerifyReadable && !isReadableRepoPath(relPath, rootDir)) {
          return matched;
        }
        const line = lineStr ? Number(lineStr) : undefined;
        const url = formatClickableFileUrl(relPath, line, rootDir);
        return `${OSC8_START}${url}${OSC8_END}\x1b[4m${matched}\x1b[24m${OSC8_START}${OSC8_END}`;
      },
    );
    prevVisibleChar = segment[segment.length - 1] ?? prevVisibleChar;
    return replaced;
  };

  ANSI_OR_OSC8_RE.lastIndex = 0;
  let match: RegExpExecArray | null = ANSI_OR_OSC8_RE.exec(ansiText);
  while (match !== null) {
    if (match.index > lastIndex) {
      out += linkPlainSegment(ansiText.slice(lastIndex, match.index));
    }
    const seq = match[0];
    const osc8Url = match[1];
    if (osc8Url !== undefined) {
      inOsc8 = osc8Url.length > 0;
    }
    out += seq;
    lastIndex = match.index + seq.length;
    match = ANSI_OR_OSC8_RE.exec(ansiText);
  }
  if (lastIndex < ansiText.length) {
    out += linkPlainSegment(ansiText.slice(lastIndex));
  }
  return out;
}

export function wrapHighlightWithCacheAndBudget(
  rawHighlight: CliHighlight | null,
  theme: ThemeName,
  skipHighlightCache = false,
): CliHighlight | null {
  if (rawHighlight === null) return null;
  const work: HighlightWorkBudget = { left: HIGHLIGHT_MESSAGE_WORK_BUDGET };
  const byFence = new WeakMap<object, string>();
  let capNotified = false;
  return {
    supportsLanguage: rawHighlight.supportsLanguage,
    highlight(code, options) {
      const fenceObj = options?.fence && typeof options.fence === 'object' ? options.fence : undefined;
      const cachedFence = fenceObj ? byFence.get(fenceObj) : undefined;
      const normalizedLang = (options?.language ?? '').trim().toLowerCase();
      // Official 2.1.328 (`Cr` @307762583): skip budget decrement, cache, and
      // cap notices for plaintext blocks (and already-rendered fence tokens).
      if (cachedFence !== undefined || PLAINTEXT_LANGUAGES.has(normalizedLang)) {
        return cachedFence ?? code;
      }
      const variant = `${normalizedLang}\x00${theme}`;
      const cacheKey = skipHighlightCache ? '' : `${code.length}:${hashContent(`${variant}\x00${code}`)}`;
      const { highlightCache } = getMarkdownHostCaches();
      if (!skipHighlightCache) {
        const hit = highlightCache.get(cacheKey);
        if (hit !== undefined && hit.code === code && hit.variant === variant) {
          if (fenceObj) {
            byFence.set(fenceObj, hit.highlighted);
          }
          return hit.highlighted;
        }
      }
      const exhausted = work.left <= 0;
      const highlighted = exhausted ? code : rawHighlight.highlight(code, { ...options, work });
      const out =
        exhausted && !capNotified && chalk.level > 0
          ? `${chalk.dim(SYNTAX_HIGHLIGHT_CAP_NOTICE)}\n${code}`
          : highlighted;
      if (exhausted) {
        capNotified = true;
      } else if (!skipHighlightCache) {
        highlightCache.set(cacheKey, { variant, code, highlighted: out });
      }
      if (fenceObj) {
        byFence.set(fenceObj, out);
      }
      return out;
    },
  };
}

export function _clearHighlightCacheForTest(): void {
  getMarkdownHostCaches().highlightCache.clear();
}

/**
 * Official 2.1.328 `JTs` (@302008315) — return direct nested child tokens of
 * any marked Token (list items, table header/body cells, or `.tokens` arrays).
 */
function childTokensOf(token: Token): Token[] {
  if (token.type === 'list') {
    return (token as Tokens.List).items as unknown as Token[];
  }
  if (token.type === 'table') {
    const table = token as Tokens.Table;
    return [...table.header, ...table.rows.flat()].flatMap(cell => cell.tokens ?? []);
  }
  if ('tokens' in token && Array.isArray((token as { tokens?: Token[] }).tokens)) {
    return (token as { tokens: Token[] }).tokens;
  }
  return [];
}

/**
 * Official 2.1.328 `Ot` (@307751817) — recursively collect all `code` tokens
 * in strict top-to-bottom document order across blockquotes, tables, and lists.
 */
export function collectCodeTokensInDocumentOrder(tokens: readonly Token[]): Tokens.Code[] {
  return tokens.flatMap(token =>
    token.type === 'code' ? [token as Tokens.Code] : collectCodeTokensInDocumentOrder(childTokensOf(token)),
  );
}

/**
 * Official 2.1.328 `qn` (@307751817) — pre-highlight every code fence token in
 * strict document order before child components (MarkdownBlockquote,
 * MarkdownTable) render so `byFence` is populated and budget exhaustion always
 * happens strictly top-to-bottom.
 */
export function prehighlightCodeTokens(
  tokens: readonly Token[],
  theme: ThemeName,
  highlight: CliHighlight | null,
): void {
  if (highlight === null) return;
  for (const codeToken of collectCodeTokensInDocumentOrder(tokens)) {
    formatToken(codeToken, theme, 0, null, null, highlight, { windowed: false });
  }
}

// densable 2.1.289 an: CRLF blank lines, `N)` / `+` lists, setext `=`.
const MD_SYNTAX_RE =
  /[#*`|[>\-_~]|\n[\r\n]|\r\r|\r\n[\r\n]|(?:^|[\r\n]) {0,3}(?:\d+[.)]|\+) |(?:^|[\r\n]) {0,3}=+ *(?:[\r\n]|$)|https?:\/\/|www\./;
const NBSP_ENTITY = '&nbsp;';

/** densable 2.1.246 #9 — first-500 probe helper. */
export function hasMarkdownSyntax(s: string): boolean {
  return MD_SYNTAX_RE.test(s.slice(0, 500));
}

function hasFullMarkdownSyntax(s: string, promptMode = false): boolean {
  return MD_SYNTAX_RE.test(s) || (!promptMode && s.includes(NBSP_ENTITY));
}

const SGR_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional CSI SGR sequence match
  /\x1b\[([0-9;]*)m/g;

function stripForegroundSgr(input: string): string {
  return input.replace(SGR_RE, (full, params: string) => {
    if (params === '') return full;
    const codes = params.split(';').map(Number);
    const kept: number[] = [];
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]!;
      if (code === 38) {
        const mode = codes[i + 1];
        if (mode === 5) {
          i += 2;
        } else if (mode === 2) {
          i += 4;
        }
        continue;
      }
      if ((code >= 30 && code <= 37) || code === 39 || (code >= 90 && code <= 97)) {
        continue;
      }
      kept.push(code);
    }
    return kept.length > 0 ? `\x1b[${kept.join(';')}m` : '';
  });
}

function applyAnsiTextOverrides(text: string, italic?: boolean, monochrome?: boolean): string {
  if (!text) return text;
  let out = monochrome ? stripForegroundSgr(text) : text;
  if (italic) {
    out = `\x1b[3m${out.replace(SGR_RE, match => `${match}\x1b[3m`)}\x1b[23m`;
  }
  return out;
}

// Official 2.1.326 (#146 / #148): user-prompt markdown tokenizer guards (328 `pn`, `fn`, `Ve`, `Je`, `dn`, `gn`, `hn`, `n9i`).
const PROMPT_LIST_SUPPRESS_RE = /^(?: {0,3}(?:\+|- +\*[\s/]|-(?! \S| {3}\S))| \*)/;
const PROMPT_INDENTED_LIST_SUPPRESS_RE = /^ +[-*](?![\s\S]*\n {4,}(?:```|~~~))/;
const PROMPT_STAR_QUOTE_RE = String.raw`(?<=")(?=\*+")|(?<=')(?=\*+')`;
const PROMPT_STAR_NOT_OPEN_RE = String.raw`(?<=[\w/\\.)\]*])|(?=\*+(?:[\s/\\.,;:)\]}|]|$))|${PROMPT_STAR_QUOTE_RE}`;
const PROMPT_STAR_NOT_CLOSE_RE = String.raw`(?<=^|[\s/\\([{])|(?=\*+(?:[\w/\\]|\.\w))|${PROMPT_STAR_QUOTE_RE}`;
const PROMPT_EM_REJECT_OPEN_RE = new RegExp(`^[\\s\\S](?:${PROMPT_STAR_NOT_OPEN_RE})`);
const PROMPT_EM_MASK_STARS_RE = new RegExp(
  `(?<!\\*)(?:${PROMPT_STAR_NOT_OPEN_RE})(?:${PROMPT_STAR_NOT_CLOSE_RE})\\*+`,
  'g',
);

/**
 * densable z6m / 2.1.326 `n9i` — lean Marked for user-prompt mode:
 * - #146: suppress `+` / indented diff-like list markers & preserve 4-space
 *   indentation on indented code blocks (`text: raw`) so pasted code/diffs do
 *   not lose indentation or turn `+` lines into `-` bullets.
 * - #148: keep `*` in globs/math (like `src/a/*.ts`, `2*3*4`) and `_` literal.
 * - Disable tables/blockquotes/hr/links/autolinks/escape/br.
 */
export const promptModeMarked = new Marked({
  tokenizer: {
    emStrong(src, maskedSrc, prevChar = '') {
      if (
        !src.startsWith('*') ||
        (PROMPT_EM_REJECT_OPEN_RE.test((prevChar || ' ') + src) && !CJK_BOLD_OPEN_RE.test(prevChar + src.slice(0, 5)))
      ) {
        return undefined;
      }
      const masked = maskedSrc.replace(PROMPT_EM_MASK_STARS_RE, m => '+'.repeat(m.length));
      return tokenizeCjkEmStrong(this, src, masked, prevChar);
    },
    code(src) {
      const match = this.rules.block.code.exec(src)?.[0];
      if (match === undefined) return undefined;
      const nlAfter = match.indexOf('\n', match.trimEnd().length);
      const raw = nlAfter === -1 ? match : match.slice(0, nlAfter);
      return { type: 'code', raw, text: raw, codeBlockStyle: 'indented' as const };
    },
    list(src) {
      return PROMPT_LIST_SUPPRESS_RE.test(src) || (this.lexer.state.top && PROMPT_INDENTED_LIST_SUPPRESS_RE.test(src))
        ? undefined
        : false;
    },
    // densable j6m.def — disable reference definitions
    def() {
      return undefined;
    },
    table() {
      return undefined;
    },
    blockquote() {
      return undefined;
    },
    hr() {
      return undefined;
    },
    lheading() {
      return undefined;
    },
    link() {
      return undefined;
    },
    autolink() {
      return undefined;
    },
    url() {
      return undefined;
    },
    escape() {
      return undefined;
    },
    br() {
      return undefined;
    },
  },
});

function plainParagraphTokens(content: string): Token[] {
  return [
    {
      type: 'paragraph',
      raw: content,
      text: content,
      tokens: [{ type: 'text', raw: content, text: content }],
    } as Token,
  ];
}

const WINDOW_LINE_LIMIT = 1000;

export function splitMarkdownWindows(content: string): string[] {
  const normalized = content.replace(/\r\n?/g, '\n');
  const windows: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    const end = sliceMarkdownWindowEnd(normalized, start, WINDOW_LINE_LIMIT);
    windows.push(normalized.slice(start, end));
    start = end;
  }
  return windows.length > 0 ? windows : [''];
}

function safeLex(lexer: Marked | typeof marked, content: string): Token[] {
  try {
    return lexMarkdownSafely(lexer, content);
  } catch (err) {
    if (err instanceof RangeError) {
      logForDebugging(`marked.lexer overflow on ${content.length} chars`, { level: 'error' });
    } else {
      logError(err as Error);
    }
    return plainParagraphTokens(content);
  }
}

function lexMarkdown(content: string, useCache: boolean, promptMode = false): Token[] {
  // densable mn: cache lookup first (LRU refresh), then fast path, then safe lex.
  const { tokenCache } = getMarkdownHostCaches();
  const key = useCache ? `${promptMode ? '_' : ''}${content.length}:${hashContent(content)}` : '';
  if (useCache) {
    const hit = tokenCache.get(key);
    if (hit) return hit;
  }
  if (!hasFullMarkdownSyntax(content, promptMode)) {
    return plainParagraphTokens(content);
  }
  const lexer = promptMode ? promptModeMarked : marked;
  const tokens = safeLex(lexer, content);
  if (useCache) {
    tokenCache.set(key, tokens);
  }
  return tokens;
}

const QUOTE_GUTTER_WIDTH = 2;

function tokenContainsFullWidthBlock(root: Token): boolean {
  const stack: Token[] = [root];
  for (let tok = stack.pop(); tok !== undefined; tok = stack.pop()) {
    if (tok.type === 'code' || tok.type === 'table') return true;
    const children: Token[] =
      tok.type === 'list'
        ? ((tok as Tokens.List).items as unknown as Token[])
        : tok.type === 'blockquote' || tok.type === 'list_item'
          ? ((tok as { tokens?: Token[] }).tokens ?? [])
          : [];
    for (const child of children) {
      stack.push(child);
    }
  }
  return false;
}

/**
 * Official 2.1.328 (#600) `We`: render the blockquote bar inside `<NoSelect>`
 * so fullscreen drag-copy does not capture the `│` border glyph.
 */
function QuoteBarGutter(): React.ReactNode {
  return (
    <NoSelect
      flexShrink={0}
      borderStyle="quote"
      borderTop={false}
      borderBottom={false}
      borderRight={false}
      borderDimColor
      paddingLeft={1}
    />
  );
}

function MarkdownBlockquote({
  token,
  theme,
  highlight,
  dimColor,
  isScreenReader,
  maxWidth,
}: {
  token: Tokens.Blockquote;
  theme: ThemeName;
  highlight: CliHighlight | null;
  dimColor?: boolean;
  isScreenReader: boolean;
  maxWidth?: number;
}): React.ReactNode {
  const normalized = stripLeadingBlankTokensBeforeCode(token, highlight);
  const effectiveToken = normalized ?? token;
  const parts = effectiveToken.tokens.map(child => ({
    code: child.type === 'code',
    fullWidth: maxWidth !== undefined && tokenContainsFullWidthBlock(child),
    text: formatToken(child, theme, 0, null, null, highlight, { screenReader: isScreenReader }),
  }));

  // Official 2.1.347 (#572): in screen reader mode, quotes say what they are
  // and omit the visual box-drawing gutter bar.
  if (isScreenReader) {
    const joined = parts.map(p => p.text).join('');
    const body = (normalized ? joined : joined.replace(/^\n+/, '')).trimEnd();
    return (
      <Box flexDirection="column">
        <Ansi dimColor={dimColor}>{body ? `Quote: ${body}` : ''}</Ansi>
      </Box>
    );
  }

  if (maxWidth === undefined || !parts.some(p => p.fullWidth)) {
    const joined = parts.map(p => p.text).join('');
    const body = chalk.italic((normalized ? joined : joined.replace(/^\n+/, '')).trimEnd());
    return (
      <Box flexDirection="row" maxWidth={maxWidth}>
        <QuoteBarGutter />
        <Box flexDirection="column" flexGrow={1}>
          <Ansi dimColor={dimColor}>{body}</Ansi>
        </Box>
      </Box>
    );
  }

  const merged: Array<{ code: boolean; fullWidth: boolean; text: string }> = [];
  for (const part of parts) {
    const prev = merged.at(-1);
    if (prev && !prev.fullWidth && !part.fullWidth) {
      prev.text += part.text;
    } else {
      merged.push({ ...part });
    }
  }

  const rows: React.ReactNode[] = [];
  let pendingNewlines = 0;
  for (const part of merged) {
    const leadingTrimmed =
      part.code || (normalized !== undefined && part === merged[0]) ? part.text : part.text.replace(/^\n+/, '');
    const trimmed = part.code ? leadingTrimmed.replace(/\n$/, '') : leadingTrimmed.trimEnd();
    if (!trimmed) {
      pendingNewlines += countCharInString(part.text, '\n');
      continue;
    }
    pendingNewlines += part.text.length - leadingTrimmed.length;
    rows.push(
      <Box
        key={rows.length}
        marginTop={rows.length > 0 ? Math.max(0, pendingNewlines - 1) : 0}
        maxWidth={part.fullWidth ? undefined : maxWidth - QUOTE_GUTTER_WIDTH}
      >
        <Ansi dimColor={dimColor}>{chalk.italic(trimmed)}</Ansi>
      </Box>,
    );
    pendingNewlines = countCharInString(leadingTrimmed.slice(trimmed.length), '\n');
  }

  return (
    <Box flexDirection="row">
      <QuoteBarGutter />
      <Box flexDirection="column" flexGrow={1}>
        {rows}
      </Box>
    </Box>
  );
}

/**
 * Official 2.1.335 (#17): analyze markdown table grids with `parseTableWithHeaderDetection`
 * and `parseTableCell` so unaligned numeric/currency/duration columns right-align cleanly.
 */
function normalizeMarkdownTableAlignment(token: Tokens.Table): Tokens.Table {
  if (token.rows.length === 0 || token.header.length === 0) return token;
  const grid: string[][] = [token.header.map(cell => cell.text), ...token.rows.map(row => row.map(cell => cell.text))];
  const parsedTable = parseTableWithHeaderDetection(grid, 'markdown table');
  let changed = false;
  const nextAlign = token.align.map((existing, colIdx) => {
    if (existing !== null) return existing;
    let numericCount = 0;
    let textCount = 0;
    for (const row of parsedTable.rows) {
      const cell = parseTableCell(row[colIdx] ?? '');
      if (cell.kind === 'number') numericCount++;
      else if (cell.kind === 'unread') textCount++;
    }
    if (numericCount > 0 && textCount === 0) {
      changed = true;
      return 'right' as const;
    }
    return existing;
  });
  return changed ? { ...token, align: nextAlign } : token;
}

/**
 * Renders markdown content using a hybrid approach:
 * - Tables and blockquotes are rendered as React components with proper flexbox layout
 * - Other content is rendered as ANSI strings via formatToken
 */
export function Markdown(props: Props): React.ReactNode {
  const settings = useSettings();
  // gold oa: gN() is a sync snapshot (null until loaded). Do not Suspense —
  // fallback→highlight remount DualInk leftoverGs-clears the spinner row
  // on the first streaming token. Do not subscribe — gold oa does not
  // re-render markdown when gN later lands.
  const rawHighlight = settings.syntaxHighlightingDisabled ? null : peekCliHighlight();
  return <MarkdownBody {...props} rawHighlight={rawHighlight} />;
}

type BlockKind = 'none' | 'prose' | 'list' | 'code' | 'block';

function MarkdownBody({
  children,
  color,
  dimColor,
  italic,
  monochrome,
  promptMode = false,
  stripPromptTags,
  skipTokenCache,
  skipHighlightCache = false,
  tailWrap,
  capProseWidth,
  hint,
  marksPaths = false,
  streamed,
  rawHighlight,
}: Props & { rawHighlight: CliHighlight | null }): React.ReactNode {
  const [theme] = useTheme();
  const settings = useSettings();
  configureMarked();
  // densable w0l: stripPromptTags defaults true, but promptMode skips stripping.
  const shouldStrip = (stripPromptTags ?? true) && !promptMode;
  const maxProseWidth = capProseWidth ? settings.maxProseWidth : undefined;
  const isScreenReader = isScreenReaderModeEnabled();

  const elements = useMemo(() => {
    const rawSource = shouldStrip ? stripPromptXMLTags(children) : children;
    const strippedOsc8 = stripRawOsc8Sequences(rawSource);
    const source = promptMode ? strippedOsc8 : guardTildeBeforeInlineCode(strippedOsc8);
    const tokens = lexMarkdown(source, skipTokenCache !== true, promptMode);
    // Official 2.1.328 (`Cr`/`qn` @307762583) + 2.1.335 (#24 `kf` streamed CSS guard):
    const effectiveRawHighlight: CliHighlight | null =
      rawHighlight !== null && streamed !== undefined && !isScreenReader
        ? {
            supportsLanguage: rawHighlight.supportsLanguage,
            highlight: (code, opts) =>
              shouldHighlightStreamedChunk(code, opts?.language) ? rawHighlight.highlight(code, opts) : code,
          }
        : rawHighlight;
    const highlight = wrapHighlightWithCacheAndBudget(effectiveRawHighlight, theme, skipHighlightCache);
    prehighlightCodeTokens(tokens, theme, highlight);
    const elements: React.ReactNode[] = [];
    let nonTableContent = '';
    let prevKind: BlockKind = 'none';
    let hadBlankGap = false;
    let leftoverHintConsumed = false;
    const leftoverHint = hint ? `· ${hint}` : undefined;

    function leftoverHintNode(): React.ReactNode {
      if (!leftoverHint || leftoverHintConsumed) return null;
      leftoverHintConsumed = true;
      return <Text dimColor> {leftoverHint}</Text>;
    }

    // densable Or `J(node, marginTop, kind)` — 1-row block rhythm + maxWidth on prose only.
    function pushBlock(node: React.ReactNode, marginTop: number, kind: Exclude<BlockKind, 'none'>): void {
      elements.push(
        <Box key={elements.length} marginTop={marginTop} maxWidth={kind === 'prose' ? maxProseWidth : undefined}>
          {node}
        </Box>,
      );
      prevKind = kind;
      hadBlankGap = false;
    }

    function renderAnsiLeaf(text: string, wrap?: Props['tailWrap']): React.ReactNode {
      const maybeLinked =
        marksPaths && !promptMode ? applyClickablePathLinks(text, undefined, { checkExists: true }) : text;
      return (
        <Ansi dimColor={dimColor} wrap={wrap}>
          {applyAnsiTextOverrides(maybeLinked, italic, monochrome)}
        </Ansi>
      );
    }

    // densable Or `O(wrap, withHint)`
    function flushNonTableContent(wrap?: Props['tailWrap'], withHint = false): void {
      if (!nonTableContent) return;
      const startsWithNewline = nonTableContent.startsWith('\n');
      const blankEnd = endsWithBlankLine(nonTableContent);
      const trimmed = nonTableContent.replace(/^\n+/, '').trimEnd();
      nonTableContent = '';
      if (!trimmed) {
        hadBlankGap = true;
        return;
      }
      const marginTop =
        prevKind === 'none' ? 0 : (prevKind === 'list' || prevKind === 'code') && !startsWithNewline ? 0 : 1;
      const ansi = renderAnsiLeaf(trimmed, wrap);
      const hintNode = withHint ? leftoverHintNode() : null;
      const inner =
        color || hintNode ? (
          <Text color={color} wrap={wrap}>
            {ansi}
            {hintNode}
          </Text>
        ) : (
          ansi
        );
      pushBlock(inner, marginTop, 'prose');
      hadBlankGap = blankEnd;
    }

    // densable Or `N(node, kind)`
    function pushStructuredBlock(node: React.ReactNode, kind: 'block' | 'list' | 'code'): void {
      flushNonTableContent();
      const marginTop = prevKind === 'none' ? 0 : kind === 'block' || prevKind === 'block' || hadBlankGap ? 1 : 0;
      pushBlock(node, marginTop, kind);
    }

    // Official 2.1.292 (#253): render lists via pure-string formatToken path
    // instead of Ink MarkdownList flex layout so long lists stream, resize,
    // and re-open in the transcript much faster.
    const lastNonSpaceIndex = tokens.findLastIndex(t => t.type !== 'space');
    for (const [index, token] of tokens.entries()) {
      if (token.type === 'table') {
        const tableToken = normalizeMarkdownTableAlignment(token as Tokens.Table);
        pushStructuredBlock(<MarkdownTable token={tableToken} highlight={highlight} streamed={streamed} />, 'block');
      } else if (token.type === 'blockquote') {
        pushStructuredBlock(
          <MarkdownBlockquote
            token={token as Tokens.Blockquote}
            theme={theme}
            highlight={highlight}
            dimColor={dimColor}
            isScreenReader={isScreenReader}
            maxWidth={maxProseWidth}
          />,
          'block',
        );
      } else if (
        token.type === 'code' &&
        (maxProseWidth !== undefined || hasMatchingFunctionHook('ui.render', { component: 'CodeBlock' }))
      ) {
        const rendered = formatToken(token, theme, 0, null, null, highlight, promptMode);
        const isLast = index === lastNonSpaceIndex;
        const wrap = isLast ? tailWrap : undefined;
        const hintNode = isLast ? leftoverHintNode() : null;
        const ansi = renderAnsiLeaf(rendered.replace(/\n$/, ''), wrap);
        const codeTok = token as Tokens.Code;
        const hasCodeBlockHook = hasMatchingFunctionHook('ui.render', { component: 'CodeBlock' });
        const CodeBlockSite = hasCodeBlockHook ? getPluginCodeBlockSite() : null;
        const fallbackBlock =
          color || hintNode ? (
            <Box flexDirection="column" minWidth={0}>
              <Text color={color} wrap={wrap}>
                {ansi}
                {hintNode}
              </Text>
            </Box>
          ) : (
            <Box flexDirection="column" minWidth={0}>
              {ansi}
            </Box>
          );
        // Official 2.1.333 (#299): isolate fenced code blocks as structured
        // blocks via PluginCodeBlockSite when a mod hooks `CodeBlock` so
        // subsequent blocks after the code fence never lose the drawing to scrollback.
        pushStructuredBlock(
          CodeBlockSite ? (
            <CodeBlockSite
              requestId={`code-block:${index}:${hashContent(codeTok.text)}`}
              code={codeTok.text}
              language={codeTok.lang || undefined}
            >
              {fallbackBlock}
            </CodeBlockSite>
          ) : (
            fallbackBlock
          ),
          'code',
        );
      } else {
        nonTableContent += formatToken(token, theme, 0, null, null, highlight, {
          promptMode,
          screenReader: isScreenReader,
        });
      }
    }

    flushNonTableContent(tailWrap, true);
    // densable w0l: promptMode empty-render fallback → raw source
    if (promptMode && elements.length === 0 && source.trim()) {
      nonTableContent = source;
      flushNonTableContent(tailWrap, true);
    }
    if (leftoverHint && !leftoverHintConsumed) {
      pushBlock(<Text dimColor>{leftoverHint}</Text>, 0, 'prose');
    }
    return elements;
  }, [
    children,
    color,
    dimColor,
    italic,
    monochrome,
    rawHighlight,
    skipHighlightCache,
    theme,
    isScreenReader,
    skipTokenCache,
    tailWrap,
    promptMode,
    shouldStrip,
    maxProseWidth,
    hint,
    marksPaths,
    streamed,
  ]);

  // gold oa: e(s,{flexDirection:"column",children:P}) — no gap.
  return <Box flexDirection="column">{elements}</Box>;
}

// ─── Official 2.1.207 StreamingMarkdown (ths / isd / dpo / asd) ──────────────
// Freeze completed chunks once the unfrozen tail exceeds FREEZE_CHARS so long
// streamed lists/tables/code no longer re-lex+re-render the entire response
// on every delta (terminal freeze fix).

/** Official ZGr: freeze when unfrozen source exceeds this many chars. */
export const STREAM_MD_FREEZE_CHARS = 4096;
/** Official ssd: soft-split keeps about this many chars in the live tail. */
export const STREAM_MD_SOFT_TAIL_CHARS = 1536;
/** Official lsd: GFM fenced code open/close lines. */
export const STREAM_MD_FENCE_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/gm;
/** #1377 (official Ps / vs / ito): streaming table header + row detection. */
export const STREAM_MD_INCOMPLETE_TABLE_HEADER_RE = /^ {0,3}\|[^\n]*\n[ |:\r-]*$/;
export const STREAM_MD_TABLE_LINE_RE = /^ {0,3}\|/;
/** Official 2.1.326 `As` (#133/#134): incomplete ordered-list number prefix at tail. */
export const STREAM_MD_ORDERED_PREFIX_RE = /^ {0,3}\d{1,9}$/;
const STREAM_MD_TABLE_HEADER_MAX_BYTES = 1024;
const STREAM_MD_TABLE_MAX_COLS = 64;

/** Official 2.1.326 `fo` (#133/#134): whether a blank-line gap belongs between blocks. */
export function needsStreamChunkGap(prevType: string | null, nextType: string | undefined): boolean {
  return (
    prevType !== null &&
    (prevType === 'space' ||
      prevType === 'heading' ||
      prevType === 'table' ||
      prevType === 'blockquote' ||
      nextType === 'table' ||
      nextType === 'blockquote')
  );
}

export function extractTableHeaderPrefix(raw: string): string {
  return raw.slice(0, raw.indexOf('\n', raw.indexOf('\n') + 1) + 1);
}

export type StreamMarkdownState = {
  chunks: ReactNode[];
  frozenSource: string;
  gapAfterChunks: boolean;
  typeBeforeTail: string | null;
  isListCut: boolean;
  stablePrefix: string;
  openFence: string | null;
  openTable: string | null;
};

export function createStreamMarkdownState(): StreamMarkdownState {
  return {
    chunks: [],
    frozenSource: '',
    gapAfterChunks: false,
    typeBeforeTail: null,
    isListCut: false,
    stablePrefix: '',
    openFence: null,
    openTable: null,
  };
}

/** Official csd: does this fence line close the open fence marker? */
export function isClosingFenceLine(openFence: string, marker: string, info: string): boolean {
  const openMarker = openFence.match(/^`+|^~+/)?.[0] ?? '';
  return marker[0] === openMarker[0] && marker.length >= openMarker.length && info.trim() === '';
}

/** Official Puy: track open fence across a source slice. */
export function updateOpenFence(openFence: string | null, source: string): string | null {
  let current = openFence;
  for (const match of source.matchAll(STREAM_MD_FENCE_RE)) {
    const marker = match[1] ?? '';
    const info = match[2] ?? '';
    if (current === null) {
      current = marker + info.trim();
    } else if (isClosingFenceLine(current, marker, info)) {
      current = null;
    }
  }
  return current;
}

/**
 * Official 2.1.326 `Ms` (#134): index just past a closing fence line for
 * `openFence`, or -1. Requires a terminating newline (`source[end] === '\n'`)
 * so a streaming closing fence is not finalized mid-line.
 */
export function findClosingFenceEnd(source: string, openFence: string): number {
  for (const match of source.matchAll(STREAM_MD_FENCE_RE)) {
    const end = (match.index ?? 0) + match[0].length;
    if (source[end] !== '\n') continue;
    if (isClosingFenceLine(openFence, match[1] ?? '', match[2] ?? '')) {
      return end + 1;
    }
  }
  return -1;
}

/**
 * Official asd: soft-split index for an oversize unfrozen tail — prefer a
 * newline, then a space, then a raw cut (with surrogate-pair guard).
 */
export function softSplitIndex(source: string): number {
  let idx = source.lastIndexOf('\n');
  if (idx < STREAM_MD_FREEZE_CHARS / 2) {
    idx = source.lastIndexOf(' ', source.length - STREAM_MD_SOFT_TAIL_CHARS);
  }
  if (idx < STREAM_MD_FREEZE_CHARS / 2) {
    idx = source.length - STREAM_MD_SOFT_TAIL_CHARS;
    const next = source.charCodeAt(idx + 1);
    // Don't split a surrogate pair mid-codepoint.
    if (next >= 0xdc00 && next <= 0xdfff) idx--;
  }
  return idx + 1;
}

type StreamingProps = {
  children: string;
  /**
   * densable aPa hideTrailingLine: when true and the unstable tail does not
   * end with a newline, mark the live markdown tail as wrap-stream (Ink
   * soft-wrap for in-progress source line). Only applies when transformed
   * display is absent (raw path).
   */
  hideTrailingLine?: boolean;
  /** Official 2.1.335 (#3) / 2.1.337 (#383): enable clickable repo path links. */
  marksPaths?: boolean;
};

/**
 * Official 2.1.207 StreamingMarkdown (`ths` / densable `aPa`):
 * - Advance a stablePrefix at completed marked block boundaries.
 * - Freeze stable source into immutable React chunks once it exceeds 4KiB
 *   (or soft-split oversize open fences / live tails).
 * - Track open code fences so mid-fence freezes re-open the fence on the
 *   next chunk and closing fences flush cleanly.
 * - densable: hideTrailingLine → tailWrap wrap-stream on incomplete live line.
 */
export function StreamingMarkdown({ children, hideTrailingLine = false, marksPaths }: StreamingProps): React.ReactNode {
  // Mutates stream state during render (monotonic freeze). Opt out of React
  // Compiler memoization — same contract as the pre-2.1.207 stablePrefix path.
  'use no memo';
  const { columns } = useTerminalSize();
  const viewingAgentTaskId = useAppStateMaybeOutsideOfProvider(s => s.viewingAgentTaskId);
  const effectiveMarksPaths =
    marksPaths ??
    canClickToView({
      fullscreen: isFullscreenEnvEnabled(),
      columns,
      isThinClient: getIsRemoteMode(),
      isMainFocused: !viewingAgentTaskId,
      hasGitRepo: diffSidebarHasGitRepo(),
    });
  configureMarked();

  const stripped = stripPromptXMLTags(children);
  const state = useRef(createStreamMarkdownState()).current;

  if (!stripped.startsWith(state.frozenSource)) {
    Object.assign(state, createStreamMarkdownState());
  }

  let live = stripped.substring(state.frozenSource.length);
  if (!live.startsWith(state.stablePrefix)) {
    state.stablePrefix = '';
    state.typeBeforeTail = state.gapAfterChunks ? 'space' : null;
  }

  const freezeUpTo = (source: string, end: number, gapAfter: boolean): string => {
    const frozenSlice = source.substring(0, end);
    const markdownSource = (state.openFence !== null ? `${state.openFence}\n` : (state.openTable ?? '')) + frozenSlice;
    const skipHighlight = state.openFence !== null || !gapAfter;
    state.chunks = [
      ...state.chunks,
      <Box key={state.chunks.length} marginTop={state.chunks.length > 0 && state.gapAfterChunks ? 1 : 0}>
        <Markdown skipTokenCache skipHighlightCache={skipHighlight} capProseWidth marksPaths={effectiveMarksPaths}>
          {markdownSource}
        </Markdown>
      </Box>,
    ];
    state.openFence = updateOpenFence(state.openFence, frozenSlice);
    state.frozenSource += frozenSlice;
    state.gapAfterChunks = gapAfter;
    state.isListCut = false;
    state.stablePrefix = '';
    if (gapAfter) state.openTable = null;
    else state.typeBeforeTail = null;
    return source.substring(end);
  };

  if (state.openFence !== null) {
    const closeAt = findClosingFenceEnd(live, state.openFence);
    if (closeAt >= 0) {
      live = freezeUpTo(live, closeAt, true);
      state.typeBeforeTail = 'code';
    } else if (live.length > STREAM_MD_FREEZE_CHARS) {
      live = freezeUpTo(live, softSplitIndex(live), false);
    }
  }

  let hasIncompleteTable = false;
  let hasStableContent = false;
  let hasIncompleteOrderedPrefix = false;
  let tailGap = false;
  if (state.openFence === null) {
    const boundary = state.stablePrefix.length;
    const openTable = state.openTable ?? '';
    const combined = openTable + live.substring(boundary);
    const lastNl = combined.lastIndexOf('\n') + 1;
    const tailLine = combined.substring(lastNl);
    hasIncompleteOrderedPrefix = STREAM_MD_ORDERED_PREFIX_RE.test(tailLine);
    const lexSource =
      openTable !== '' || hasIncompleteOrderedPrefix || STREAM_MD_TABLE_LINE_RE.test(tailLine)
        ? combined.substring(0, lastNl)
        : combined;
    configureMarked();
    const tokens = lexMarkdownSafely(marked, lexSource);
    let lastContentIdx = tokens.length - 1;
    while (lastContentIdx >= 0 && tokens[lastContentIdx]!.type === 'space') {
      lastContentIdx--;
    }
    const lastToken = tokens.at(-1);
    const closedTable = lastToken?.type === 'table' && endsWithBlankLine(lexSource);
    let advance = 0;
    if (closedTable) {
      advance = lexSource.length;
    } else {
      for (let i = 0; i < lastContentIdx; i++) {
        advance += tokens[i]!.raw.length;
      }
    }
    const openTableToken = lastToken?.type === 'table' && !closedTable ? (lastToken as Tokens.Table) : null;
    hasIncompleteTable =
      openTableToken !== null ||
      (lastToken?.type === 'paragraph' &&
        STREAM_MD_INCOMPLETE_TABLE_HEADER_RE.test(lastToken.raw + combined.substring(lexSource.length)));
    hasStableContent = advance > 0 || lastContentIdx === 0;
    const firstToken = tokens[0];
    if (firstToken?.type !== 'table') {
      state.openTable = null;
    }
    const firstNonSpace = tokens.find(t => t.type !== 'space');
    if (state.stablePrefix.trim() === '') {
      state.gapAfterChunks =
        !(state.isListCut && (firstNonSpace?.type ?? 'list') === 'list') &&
        needsStreamChunkGap(firstToken?.type === 'space' ? 'space' : state.typeBeforeTail, firstNonSpace?.type);
    }
    const lastFrozenToken = closedTable ? lastToken : tokens[lastContentIdx - 1];
    if (advance > 0 && lastFrozenToken !== undefined) {
      state.typeBeforeTail =
        lastFrozenToken.type === 'html' && endsWithBlankLine(lastFrozenToken.raw) ? 'space' : lastFrozenToken.type;
    }
    tailGap = needsStreamChunkGap(state.typeBeforeTail, (advance > 0 ? tokens[lastContentIdx] : firstNonSpace)?.type);
    if (openTable !== '' && advance >= openTable.length) {
      if (firstToken?.type === 'table' && (firstToken as Tokens.Table).rows.length === 0) {
        state.openTable = null;
        state.gapAfterChunks = true;
      } else {
        live = freezeUpTo(live, advance - openTable.length, true);
        state.gapAfterChunks = tailGap;
      }
    } else if (openTable === '' && advance > 0) {
      state.stablePrefix = live.substring(0, boundary + advance);
    }
    if (state.stablePrefix.length > STREAM_MD_FREEZE_CHARS) {
      live = freezeUpTo(live, state.stablePrefix.length, true);
      state.gapAfterChunks = tailGap;
    }
    if (live.length - state.stablePrefix.length > STREAM_MD_FREEZE_CHARS) {
      const start = state.stablePrefix.length;
      const split = softSplitIndex(live.substring(start));
      const nextOpenTable =
        live[start + split - 1] === '\n' &&
        openTableToken !== null &&
        openTableToken.header.length <= STREAM_MD_TABLE_MAX_COLS
          ? extractTableHeaderPrefix(openTableToken.raw)
          : '';
      live = freezeUpTo(live, start + split, false);
      state.isListCut = tokens[lastContentIdx]?.type === 'list';
      state.openTable =
        nextOpenTable !== '' && nextOpenTable.length <= STREAM_MD_TABLE_HEADER_MAX_BYTES ? nextOpenTable : null;
    }
  }

  const stablePrefix = state.stablePrefix;
  const unstableSuffix = live.substring(stablePrefix.length);
  const hasStable = stablePrefix.trim() !== '';
  const tableOrFencePrefix = state.openFence !== null ? `${state.openFence}\n` : (state.openTable ?? '');
  let unstableForRender = unstableSuffix ? tableOrFencePrefix + unstableSuffix : '';
  if (hideTrailingLine && (hasIncompleteTable || hasIncompleteOrderedPrefix)) {
    unstableForRender = unstableForRender.substring(0, unstableForRender.lastIndexOf('\n') + 1);
    if (hasIncompleteTable && hasStableContent && countCharInString(unstableForRender.trim(), '\n') < 2) {
      unstableForRender = '';
    }
  }
  // densable aPa: hideTrailingLine && !suffix.endsWith('\n') → tailWrap wrap-stream
  const incompleteLiveLine = !unstableForRender.endsWith('\n');
  const tailWrap = hideTrailingLine && incompleteLiveLine ? ('wrap-stream' as const) : undefined;
  const unstableEl = unstableForRender ? (
    <Markdown
      skipTokenCache
      skipHighlightCache
      tailWrap={tailWrap}
      capProseWidth
      marksPaths={effectiveMarksPaths}
      streamed
    >
      {unstableForRender}
    </Markdown>
  ) : unstableSuffix ? (
    <Box />
  ) : null;

  // Official 2.1.326 (#133/#134): gap only when block types require separation
  // so streaming lists/code/prose don't jump a row on freeze or first line.
  const tailMargin = tailGap ? 1 : 0;
  if (state.chunks.length === 0) {
    return (
      <Box flexDirection="column" gap={tailMargin}>
        {hasStable && (
          <Markdown skipTokenCache capProseWidth marksPaths={effectiveMarksPaths}>
            {stablePrefix}
          </Markdown>
        )}
        {unstableEl}
      </Box>
    );
  }

  const gap = state.gapAfterChunks ? 1 : 0;
  return (
    <Box flexDirection="column">
      {state.chunks}
      {hasStable && (
        <Box marginTop={gap}>
          <Markdown skipTokenCache capProseWidth marksPaths={effectiveMarksPaths}>
            {stablePrefix}
          </Markdown>
        </Box>
      )}
      {unstableEl && <Box marginTop={hasStable ? tailMargin : gap}>{unstableEl}</Box>}
    </Box>
  );
}
