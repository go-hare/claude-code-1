/**
 * @anthropic/ink — Terminal React rendering framework
 *
 * Three-layer architecture:
 *   core/        — Rendering engine (reconciler, layout, terminal I/O, screen buffer)
 *   components/  — UI primitives (Box, Text, ScrollBox, App, hooks)
 *   theme/       — Theme system (ThemeProvider, ThemedBox, ThemedText, design-system)
 */

// ============================================================
// Core API (render/createRoot)
// ============================================================
export {
  default as wrappedRender,
  renderSync,
  createRoot,
} from './core/root.js'
export type { RenderOptions, Instance, Root } from './core/root.js'
export * from './theme/theme-types.js'
// InkCore class
export { default as Ink } from './core/ink.js'

// ============================================================
// Keybindings
// ============================================================
export { useKeybinding, useKeybindings } from './keybindings/useKeybinding.js'
export {
  KeybindingProvider,
  useKeybindingContext,
  useOptionalKeybindingContext,
  useRegisterKeybindingContext,
} from './keybindings/KeybindingContext.js'
export {
  resolveKey,
  resolveKeyWithChordState,
  getBindingDisplayText,
  keystrokesEqual,
  type ResolveResult,
  type ChordResolveResult,
} from './keybindings/resolver.js'
export {
  parseKeystroke,
  parseChord,
  keystrokeToString,
  chordToString,
  keystrokeToDisplayString,
  chordToDisplayString,
  parseBindings,
  splitKeystrokeParts,
  hasLostKeystrokePart,
  stripLostModifierBindings,
} from './keybindings/parser.js'
export {
  formatChords,
  formatShortcutString,
  shortcutFormatPlatform,
  type ShortcutFormat,
  type ShortcutFormatPlatform,
  type ShortcutFormatStyle,
} from './keybindings/formatChord.js'
export {
  getKeyName,
  matchesKeystroke,
  matchesBinding,
} from './keybindings/match.js'
export {
  KeybindingSetup,
  type KeybindingSetupProps,
} from './keybindings/KeybindingSetup.js'
export type {
  ParsedBinding,
  ParsedKeystroke,
  KeybindingContextName,
  KeybindingBlock,
  Chord,
  KeybindingAction,
  KeybindingWarningType,
  KeybindingWarning,
  KeybindingsLoadResult,
} from './keybindings/types.js'

// ============================================================
// Screen-reader park densable
// ============================================================
export type {
  ScreenReaderPark,
  ScreenReaderCursorDeclaration,
  ScreenReaderAnchor,
} from './core/screenReaderPark.js'
export {
  extractScreenReaderOutput,
  extractScreenReaderText,
  findScreenReaderNodeStartIndex,
  sanitizeScreenReaderText,
  type PreserveRange,
  type RowPrefixRange,
  type ScreenReaderAccessibility,
  type ScreenReaderDOMNode,
  type ScreenReaderExtract,
} from './core/screenReaderTree.js'
export {
  announceDeletedText,
  announceForScreenReader,
  clearScreenReaderAnnouncements,
  drainScreenReaderAnnouncements,
  formatDeletedTextAnnouncement,
  peekScreenReaderAnnouncements,
} from './core/screenReaderAnnounce.js'
export {
  MAX_TREE_DEPTH,
  resetTreeDepthWarningsForTests,
  warnTreeDepthExceeded,
} from './core/maxTreeDepth.js'
export {
  AX_STARTUP_QUIET_ENV_KEY,
  endScreenReaderStartupQuiet,
  getScreenReaderStartupQuietRemainingMs,
  markScreenReaderStartupQuietStart,
  resetScreenReaderStartupQuietForTests,
  SR_STARTUP_QUIET_DEFAULT_MS,
  SR_STARTUP_QUIET_MAX_MS,
} from './core/screenReaderStartupQuiet.js'

// ============================================================
// Core types
// ============================================================
export type {
  DOMAccessibility,
  DOMElement,
  TextNode,
  ElementNames,
  DOMNodeAttribute,
} from './core/dom.js'
export { stampFirstFrame } from './core/dom.js'
export type {
  Styles,
  TextStyles,
  Color,
  RGBColor,
  HexColor,
  Ansi256Color,
  AnsiColor,
} from './core/styles.js'
export type { Key } from './core/events/input-event.js'
export type { FlickerReason, FrameEvent } from './core/frame.js'
export type { MatchPosition } from './core/render-to-screen.js'
export type {
  SelectionState,
  SelectionScope,
  FocusMove,
} from './core/selection.js'
export {
  dragFromRangeEnd,
  finishRange,
  keepRangeStart,
  selectRangeTo,
  selectionOwnsScroll,
  selectsOnShiftClick,
} from './core/selection.js'
export { hitTest } from './core/hit-test.js'
export type { Progress } from './core/terminal.js'

// ============================================================
// Core modules
// ============================================================
export {
  ClickEvent,
  EMPTY_CLICK_MODS,
  MOUNT_SETTLE_MS,
  type ClickMods,
  type MouseClickResult,
} from './core/events/click-event.js'
export { EventEmitter } from './core/events/emitter.js'
export { Event } from './core/events/event.js'
export { InputEvent, replayInputEvent } from './core/events/input-event.js'
export {
  KeyHold,
  KEY_HOLD_TIMEOUT_MS,
  type KeyHoldAsker,
  type KeyHoldCallbacks,
  type KeyHoldKey,
  type KeyHoldRoot,
  type KeyHoldTimedEntry,
} from './core/keyHold.js'
export {
  TerminalFocusEvent,
  type TerminalFocusEventType,
} from './core/events/terminal-focus-event.js'
export {
  KeyboardEvent,
  isMultiCharTextEvent,
} from './core/events/keyboard-event.js'
export { reorderLeadingCombiningMarks } from './core/output.js'
export { PasteEvent } from './core/events/paste-event.js'
export { WheelEvent } from './core/events/wheel-event.js'
export { MouseActionEvent } from './core/events/mouse-action-event.js'
export { FocusEvent } from './core/events/focus-event.js'
export { FocusManager, getFocusManager } from './core/focus.js'
export type {
  ParsedKey,
  ParsedInput,
  ParsedMouse,
} from './core/parse-keypress.js'
export { Ansi } from './core/Ansi.js'
export { stringWidth } from './core/stringWidth.js'
export { default as wrapText } from './core/wrap-text.js'
export { default as measureElement } from './core/measure-element.js'
export { supportsTabStatus } from './core/termio/osc.js'
export {
  attacherCaps,
  setClipboard,
  getClipboardPath,
  probeLinuxClipboardTool,
  setClipboardAttacherCapsGetter,
  type ClipboardAttacherCaps,
  type ClipboardPath,
  CLEAR_ITERM2_PROGRESS,
  CLEAR_PROGRAM_STATUS,
  CLEAR_TAB_STATUS,
  CLEAR_TERMINAL_TITLE,
  clearProgramStatusForId,
  programStatus,
  sanitizeProgramStatusId,
  type ProgramStatusOptions,
  type ProgramStatusState,
  wrapForMultiplexer,
  printsUnknownSequences,
  spawnDetachedClipboardCopy,
  setPointerShapeSeq,
  supportsPointerShapes,
  type PointerShape,
} from './core/termio/osc.js'
export { flushNonBlockingStdout } from './core/nonBlockingStdout.js'
export {
  DISABLE_KITTY_KEYBOARD,
  DISABLE_MODIFY_OTHER_KEYS,
  RESET_SCROLL_REGION,
  cursorPosition,
} from './core/termio/csi.js'
export {
  SHOW_CURSOR,
  DBP,
  DFE,
  EFE,
  DISABLE_MOUSE_TRACKING,
  EXIT_ALT_SCREEN,
  exitAltScreenSequence,
  enterAltScreenSequence,
  HIDE_CURSOR,
  ENTER_ALT_SCREEN,
  ENABLE_MOUSE_TRACKING,
  ENABLE_MOUSE_TRACKING_SCROLL,
  enableMouseTracking,
  Yot,
  type MouseTrackingMode,
} from './core/termio/dec.js'
export {
  default as instances,
  Ns,
  getDualInkCurrentBag,
  isDualInkCurrentPresent,
  ensureDualInkCurrent,
} from './core/instances.js'
export {
  registerInkHostAdapter,
  getInkHostAdapter,
  resetInkHostAdapterForTests,
  type InkHostAdapter,
  type InkSessionObject,
  type InkSessionRootAdapter,
} from './core/hostAdapter.js'
export { bindNonBlockingStdoutRemoteFlag } from './core/nonBlockingStdout.js'
export {
  default as renderBorder,
  type BorderTextOptions,
} from './core/render-border.js'
export {
  PROGRAM_STATUS_KEEP_ALL,
  ProgramStatusController,
  getImageProtocol,
  subscribeImageProtocol,
  isIterm2VersionAtLeast35,
  isIterm2VersionAtLeast379,
  type ImageProtocol,
  type ProgramStatusPolicy,
  type ProgramStatusEntry,
} from './core/terminalCapabilities.js'
export {
  encodeIterm2InlineImage,
  iterm2PlaceholderGrid,
} from './core/iterm2Image.js'
export {
  Jk,
  tD,
  isSynchronizedOutputSupported,
  isNativeCursorEnabled,
  isXtermJs,
  isGhosttyXtversion,
  isTmuxSyncRedrawsEverything,
  shouldSkipTmuxSyncForDiff,
  getXtversionName,
  setXtversionName,
  setSynchronizedOutputSupported,
  subscribeKittyGraphicsSupported,
  supportsExtendedKeys,
  writeDiffToTerminal,
  writeContentToTerminal,
  recordSlowestWrite,
  type SlowestWrite,
} from './core/terminal.js'
export {
  stampAttachTime,
  markDetachedSinceLastAttach,
  getAttachStampMs,
  isAttachUnstable,
  waitUntilAttachStable,
  resetAttachStampForTests,
} from './core/attachStamp.js'
export {
  isJediTermEnv,
  isJediTermArrowFloodActive,
  isJediTermBugConfirmed,
  noteJediTermArrowFlood,
  clearJediTermArrowFlood,
  consumeJediTermArrowBurstCount,
  rewriteJediTermInput,
  createJediTermInputState,
  _resetJediTermInputForTesting,
  type JediTermInputState,
} from './core/jediTermInput.js'
export {
  colorize,
  applyColor,
  applyTextStyles,
  type ColorType,
} from './core/colorize.js'
export { wrapAnsi } from './core/wrapAnsi.js'
export { default as styles } from './core/styles.js'
export { clamp } from './core/layout/geometry.js'
export {
  getTerminalFocusGainedAt,
  getTerminalFocusState,
  getTerminalFocused,
  subscribeTerminalFocus,
} from './core/terminal-focus-state.js'
export {
  getForcedHyperlinkSupport,
  isAllowedOsc8HyperlinkUrl,
  mayWriteHyperlinkInSession,
  mayWriteHyperlinksToStdout,
  mayWriteRawUrlHyperlink,
  supportsHyperlinks,
} from './core/supports-hyperlinks.js'

// ============================================================
// Components (Layer 2)
// ============================================================
export { default as BaseBox } from './components/Box.js'
export type { Props as BaseBoxProps } from './components/Box.js'
export { default as BaseText } from './components/Text.js'
export type { Props as BaseTextProps } from './components/Text.js'
export {
  default as Button,
  type ButtonState,
  type Props as ButtonProps,
} from './components/Button.js'
export { default as Link } from './components/Link.js'
export type { Props as LinkProps } from './components/Link.js'
export {
  ClockContext,
  ClockProvider,
  notifyScrollActivity,
  subscribeScrollActivity,
  useClock,
  type Clock,
} from './components/ClockContext.js'
export {
  computeMaxHorizontalScroll,
  detectOsReduceMotion,
  formatHiddenCharacters,
  isDimBehindDialogsEnabled,
  isHorizontalScrollEnabled,
  isKeyboardSelectionStartKey,
  isOpenLinkUnderCursorKey,
  isReduceMotionActive,
  isShowHiddenCharactersEnabled,
  matchEffortAdjustKey,
  resetOsReduceMotionCacheForTests,
  resolveWheelScrollAccelerationEnabled,
  sliceHorizontalViewport,
  stepEffortLevel,
  type EffortAdjustDirection,
  type KeyLike,
  type OsReduceMotionProbeOpts,
} from './core/fullscreenUx.js'
export {
  enterKeyboardSelectionMode,
  exitKeyboardSelectionMode,
  getLinkUrlUnderKeyboardCursor,
  isKeyboardSelectionModeActive,
  moveKeyboardSelectionCursor,
} from './core/selection.js'
export { default as Newline } from './components/Newline.js'
export type { Props as NewlineProps } from './components/Newline.js'
export { default as Spacer } from './components/Spacer.js'
export { NoSelect } from './components/NoSelect.js'
export { RawAnsi } from './components/RawAnsi.js'
export {
  default as ScrollBox,
  type ScrollBoxHandle,
} from './components/ScrollBox.js'
export { AlternateScreen } from './components/AlternateScreen.js'
export { default as AlternateScreenHoverContext } from './components/AlternateScreenHoverContext.js'
export { useHoverTracked } from './hooks/use-hover-tracked.js'
export { MainScreenShell } from './components/MainScreenShell.js'
export { setAppCallbacks } from './components/App.js'
export { default as AccessibilityContext } from './components/AccessibilityContext.js'
export {
  default as InputNowContext,
  DialogIdContext,
  MenuWaitContext,
  useInputNow,
  useWantEveryKey,
  noteResumed,
  getLastResumedAt,
  isInSigcontResumeGrace,
  SIGCONT_RESUME_GRACE_MS,
  _resetSigcontResumeGraceForTesting,
  type InputClock,
} from './components/InputNowContext.js'

// App types
export type { Props as AppProps } from './components/AppContext.js'
export type { Props as StdinProps } from './components/StdinContext.js'
export {
  TerminalSizeContext,
  type TerminalSize,
} from './components/TerminalSizeContext.js'

// ============================================================
// Hooks
// ============================================================
export { default as useApp } from './hooks/use-app.js'
export { default as useInput } from './hooks/use-input.js'
export { useSearchInput } from './hooks/useSearchInput.js'
export {
  Cursor,
  MeasuredText,
  WHITESPACE_REGEX,
  isVimWordChar,
  isVimWhitespace,
  isVimPunctuation,
  getLastKill,
  pushToKillRing,
  recordYank,
  resetKillAccumulation,
  resetYankState,
  updateYankLength,
  yankPop,
} from './core/utils/Cursor.js'
export { useIsFocused } from './hooks/use-is-focused.js'
export { useFocusReclaim } from './hooks/use-focus-reclaim.js'
export { useAnimationFrame } from './hooks/use-animation-frame.js'
export { useAnimationTimer, useInterval } from './hooks/use-interval.js'
export { useSelection, useHasSelection } from './hooks/use-selection.js'
export { default as useStdin } from './hooks/use-stdin.js'
export { useProbeExternalClear } from './hooks/use-probe-external-clear.js'
export {
  ATLAS_RESET_OSC,
  ATLAS_KEY_THRESHOLD,
  ATLAS_RESET_COOLDOWN_MS,
  bootstrapXtermAtlas,
  clearAtlasKeys,
  getAtlasKeyStats,
  getAtlasResetStats,
  isAtlasResetEnabled,
  isAtlasTrackingEnabled,
  setAtlasResetEnabled,
  setAtlasTrackingEnabled,
  trackAtlasKey,
  _resetXtermAtlasForTesting,
} from './core/xtermAtlas.js'
export { useTerminalSize } from './hooks/useTerminalSize.js'
export { useTimeout } from './hooks/useTimeout.js'
export { useMinDisplayTime } from './hooks/useMinDisplayTime.js'
export {
  useDoublePress,
  DOUBLE_PRESS_TIMEOUT_MS,
} from './hooks/useDoublePress.js'
export { useTabStatus, type TabStatusKind } from './hooks/use-tab-status.js'
export { useTerminalFocus } from './hooks/use-terminal-focus.js'
export {
  useTerminalTitle,
  applyTerminalTitle,
  clearTerminalTitle,
} from './hooks/use-terminal-title.js'
export { useTerminalViewport } from './hooks/use-terminal-viewport.js'
export { useSearchHighlight } from './hooks/use-search-highlight.js'
export { useDeclaredCursor } from './hooks/use-declared-cursor.js'
export {
  TerminalWriteContext,
  TerminalWriteProvider,
  useTerminalNotification,
  type TerminalNotification,
} from './hooks/useTerminalNotification.js'

// ============================================================
// Theme (Layer 3)
// ============================================================
export {
  ThemeProvider,
  setThemeConfigCallbacks,
  usePreviewTheme,
  useTheme,
  useThemeSetting,
} from './theme/ThemeProvider.js'
export { default as Box } from './theme/ThemedBox.js'
export { Input, type InputCaret } from './components/Input.js'
export type { Props as BoxProps } from './theme/ThemedBox.js'
export { default as Text, TextHoverColorContext } from './theme/ThemedText.js'
export type { Props as TextProps } from './theme/ThemedText.js'
export { color } from './theme/color.js'
export {
  registerSystemThemeMirror,
  subscribeSystemTheme,
} from './theme/systemTheme.js'

// Theme sub-components
export { SearchBox } from './theme/SearchBox.js'
export {
  Dialog,
  DialogWait,
  formatDialogCtrlCHint,
  type DialogWaitProps,
} from './theme/Dialog.js'
export { Divider } from './theme/Divider.js'
export { FuzzyPicker, type FuzzyPickerHandle } from './theme/FuzzyPicker.js'
export { ListItem } from './theme/ListItem.js'
export { LoadingState } from './theme/LoadingState.js'
export { setSpinnerReducedMotionGetter } from './theme/Spinner.js'
export {
  Pane,
  PANE_PADDING_X_INLINE,
  PANE_PADDING_X_MODAL,
  MODAL_LAYOUT_PADDING_X,
} from './theme/Pane.js'
export { ProgressBar } from './theme/ProgressBar.js'
export { Ratchet } from './theme/Ratchet.js'
export {
  StatusIcon,
  getStatusIconMaxWidth,
  type StatusIconStatus,
} from './theme/StatusIcon.js'
export { Tabs, Tab, useTabsWidth, useTabHeaderFocus } from './theme/Tabs.js'
// Single ModalContext instance — FullscreenLayout provides; Pane/Tabs consume.
// Do not re-create this context in app code (double-divider bug).
export { ScrollViewport } from './core/scroll-viewport.js'
export {
  createNewRenderers,
  getTerminalRenderCapabilities,
  TerminalEncoder,
  RowDrawer,
  InlineRenderer,
  CoveringRenderer,
  FullscreenRenderer,
  type NewRendererBundle,
  type TerminalRenderCapabilities,
} from './core/new-renderer.js'
export { LayoutController } from './core/layout-controller.js'
export {
  OverlayController,
  paintLinkTooltip,
} from './core/overlay-controller.js'
export { PointerController } from './core/pointer-controller.js'
export {
  hasInteractiveClickTarget,
  resolveHitSlop,
} from './core/hit-test.js'
export type { HitSlop } from './core/dom.js'
export {
  isImageThumbnailsEnvEnabled,
  resolveTranscriptImageThumbnailProtocol,
  computeThumbnailDimensions,
  isLinkHoverTooltipEnabled,
  formatLinkTooltipText,
  computeLinkTooltipPosition,
  shouldEnableHandPointer,
  type TranscriptThumbnailEligibilityInput,
} from './core/fullscreenUx.js'
export { FrameScheduler } from './core/frame-scheduler.js'
export {
  ModalContext,
  useIsInsideModal,
  useModalOrTerminalSize,
  useModalScrollViewport,
  useModalClaimScrollBox,
} from './theme/modalContext.js'
export { sliceWithoutPartialAnsi } from './core/utils/sliceAnsi.js'
export { Byline } from './theme/Byline.js'
export { KeyboardShortcutHint } from './theme/KeyboardShortcutHint.js'
