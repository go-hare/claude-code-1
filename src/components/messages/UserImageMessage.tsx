import * as React from 'react';
import { useEffect, useState } from 'react';
import { pathToFileURL } from 'url';
import type { ImageBlockParam } from '@anthropic-ai/sdk/resources/index.mjs';
import {
  Box,
  computeThumbnailDimensions,
  encodeIterm2InlineImage,
  getXtversionName,
  iterm2PlaceholderGrid,
  Link,
  resolveTranscriptImageThumbnailProtocol,
  subscribeImageProtocol,
  supportsHyperlinks,
  tD,
  Text,
  useApp,
  useTerminalSize,
  type ImageProtocol,
} from '@anthropic/ink';
import { useAppStateMaybeOutsideOfProvider } from '../../state/AppState.js';
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js';
import { getAPIProvider } from '../../utils/model/providers.js';
import { encodeKittyTransmit, kittyImageIdBits, kittyPlaceholderGrid } from '../../utils/plugins/kittyGraphics.js';
import { MessageResponse } from '../MessageResponse.js';

type Props = {
  imageId?: number;
  addMargin?: boolean;
  startsUserTurn?: boolean;
  /** Optional raw image block (base64 PNG source) for inline fullscreen thumbnail rendering. */
  imageParam?: ImageBlockParam;
};

/**
 * Official 2.1.353 (#150) & 2.1.354 (#23): resolve whether this user image
 * should render an inline fullscreen transcript thumbnail (`'kitty'` in Ghostty/
 * kitty, `'iterm'` in iTerm2 3.7.9+ outside tmux; disabled on third-party
 * providers or when `CLAUDE_CODE_IMAGE_THUMBNAILS=0`).
 */
export function resolveUserImageThumbnailProtocol(opts?: {
  isFullscreen?: boolean;
  isFirstParty?: boolean;
  xtversion?: string | null;
  isTmux?: boolean;
  kittyGraphics?: boolean;
  itermImages?: boolean;
  env?: NodeJS.ProcessEnv;
}): ImageProtocol | null {
  const caps = tD();
  const env = opts?.env ?? process.env;
  return resolveTranscriptImageThumbnailProtocol({
    isFullscreen: opts?.isFullscreen ?? isFullscreenEnvEnabled(),
    isFirstParty: opts?.isFirstParty ?? getAPIProvider() === 'firstParty',
    xtversion: (opts?.xtversion !== undefined ? opts.xtversion : getXtversionName()) ?? null,
    isTmux: opts?.isTmux ?? Boolean(env.TMUX),
    kittyGraphics: opts?.kittyGraphics ?? caps.now('kittyGraphics'),
    itermImages: opts?.itermImages ?? caps.now('itermImages'),
    env,
  });
}

function extractPngBase64(imageParam: ImageBlockParam | undefined): string | null {
  if (!imageParam || imageParam.source.type !== 'base64') return null;
  if (imageParam.source.media_type !== 'image/png') return null;
  return imageParam.source.data || null;
}

/**
 * Renders an image attachment in user messages.
 * densable Us: path from AppState.storedImagePaths and optional description from
 * AppState.imageDescriptions. Shows as a clickable link if the image is stored
 * and terminal supports hyperlinks.
 * Official 2.1.353 (#150) & 2.1.354 (#23): in fullscreen mode on first-party
 * providers, renders a clickable thumbnail in Ghostty, kitty, and iTerm2 3.7.9+
 * (outside tmux); click to enlarge, or set `CLAUDE_CODE_IMAGE_THUMBNAILS=0` to disable.
 */
export function UserImageMessage({ imageId, addMargin, startsUserTurn, imageParam }: Props): React.ReactNode {
  const label = imageId ? `[Image #${imageId}]` : '[Image]';
  const { terminalImages } = useApp();
  const { columns: terminalColumns } = useTerminalSize();
  const [enlarged, setEnlarged] = useState(false);
  const [, setProtoTick] = useState(0);
  const [allocatedId, setAllocatedId] = useState<number | null>(null);

  const imagePath =
    useAppStateMaybeOutsideOfProvider(s =>
      imageId !== undefined ? (s.storedImagePaths.get(imageId) ?? null) : null,
    ) ?? null;
  const imageDescription =
    useAppStateMaybeOutsideOfProvider(s => {
      if (imageId === undefined) return null;
      const descriptions = (s as { imageDescriptions?: ReadonlyMap<number, string> }).imageDescriptions;
      return descriptions?.get(imageId) ?? null;
    }) ?? null;

  useEffect(() => {
    return subscribeImageProtocol(() => {
      setProtoTick(n => n + 1);
    });
  }, []);

  const pngBase64 = extractPngBase64(imageParam);
  const thumbnailProtocol = pngBase64 ? resolveUserImageThumbnailProtocol() : null;
  const dims = computeThumbnailDimensions({
    enlarged,
    maxColumns: Math.max(16, terminalColumns - 6),
  });

  useEffect(() => {
    if (!thumbnailProtocol || !pngBase64 || terminalImages === null) {
      setAllocatedId(null);
      return;
    }
    const bits = kittyImageIdBits();
    const id = terminalImages.allocate(
      bits ?? 8,
      undefined,
      thumbnailProtocol,
      imageId !== undefined ? `transcript-thumb:${imageId}:${enlarged ? 'lg' : 'sm'}` : undefined,
    );
    if (id === undefined) {
      setAllocatedId(null);
      return;
    }
    const ok = terminalImages.transmit(
      id,
      imgId =>
        thumbnailProtocol === 'iterm'
          ? encodeIterm2InlineImage({ pngBase64, columns: dims.columns, rows: dims.rows })
          : encodeKittyTransmit(imgId, { png: pngBase64 }, dims.columns, dims.rows),
      { resend: true, box: dims },
    );
    setAllocatedId(ok ? id : null);
    return () => {
      terminalImages.free(id);
    };
  }, [thumbnailProtocol, pngBase64, terminalImages, dims.columns, dims.rows, imageId, enlarged]);

  const labelNode =
    imagePath && supportsHyperlinks() ? (
      <Link url={pathToFileURL(imagePath).href}>
        <Text>{label}</Text>
      </Link>
    ) : (
      <Text>{label}</Text>
    );

  const placeholderGrid =
    allocatedId !== null && thumbnailProtocol !== null
      ? thumbnailProtocol === 'iterm'
        ? iterm2PlaceholderGrid(allocatedId, dims.columns, dims.rows)
        : kittyPlaceholderGrid(allocatedId, dims.columns, dims.rows)
      : null;

  const content = (
    <Box flexDirection="column">
      <Text>
        {labelNode}
        {placeholderGrid !== null ? (
          <Text dimColor>{enlarged ? ' (click to shrink)' : ' (click to enlarge)'}</Text>
        ) : null}
        {imageDescription ? <Text dimColor> {imageDescription}</Text> : null}
      </Text>
      {placeholderGrid !== null ? (
        <Box
          marginTop={0}
          width={dims.columns}
          height={dims.rows}
          onClick={event => {
            event.stopImmediatePropagation();
            setEnlarged(prev => !prev);
          }}
        >
          <Text>{placeholderGrid}</Text>
        </Box>
      ) : null}
    </Box>
  );

  // When this image starts a new user turn (no text before it),
  // show without the connected ⎿ gutter even when a metadata header suppressed addMargin.
  if (startsUserTurn ?? addMargin) {
    return <Box marginTop={addMargin ? 1 : 0}>{content}</Box>;
  }

  return <MessageResponse>{content}</MessageResponse>;
}
