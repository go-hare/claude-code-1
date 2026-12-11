import figures from 'figures';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useRegisterOverlay } from '../../context/overlayContext.js';
import { useNotifyAfterTimeout } from '../../hooks/useNotifyAfterTimeout.js';
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
// eslint-disable-next-line custom-rules/prefer-use-keybindings -- raw text input for elicitation form
import {
  AccessibilityContext,
  announceForScreenReader,
  Box,
  stringWidth,
  Text,
  useInput,
  useIsInsideModal,
  useModalOrTerminalSize,
} from '@anthropic/ink';
import { useKeybinding } from '../../keybindings/useKeybinding.js';
import { useSwarmBanner } from '../PromptInput/useSwarmBanner.js';
import { isFullscreenActive } from '../../utils/fullscreen.js';
import { isScreenReaderModeEnabled } from '../../utils/screenReaderGate.js';
import {
  ELICITATION_H_CHROME,
  ELICITATION_LINES_PER_FIELD,
  ELICITATION_MESSAGE_MAX_LINES,
  ELICITATION_MIN_WIDTH,
  clampElicitationText,
  computeElicitationAvailableRows,
  computeElicitationFieldWindow,
  computeElicitationMessageLineBudget,
  computeElicitationOptionWindow,
  elicitationDescriptionWidth,
  elicitationLabelWidth,
  elicitationMaxVisibleFields,
  elicitationOptionLabelWidth,
  elicitationOptionWindowRows,
  elicitationRemainingRows,
  elicitationSubtitlePad,
  elicitationValueWidth,
  formatElicitationTitle,
  needsDateTimeAsyncResolution,
  shouldApplyAsyncDateResolution,
} from './elicitationLayout.js';
export {
  needsDateTimeAsyncResolution,
  shouldApplyAsyncDateResolution,
} from './elicitationLayout.js';
import { truncateToWidth } from '../../utils/truncate.js';
import type { ElicitationRequestEvent } from '../../services/mcp/elicitationHandler.js';
import type {
  ElicitRequestFormParams,
  ElicitRequestURLParams,
  ElicitResult,
  PrimitiveSchemaDefinition,
} from '../../services/mcp/types.js';
import { openBrowser } from '../../utils/browser.js';
import {
  URL_NOT_HTTP_OR_HTTPS,
  URL_WITHHELD_MARKER,
  canOneClickOpen,
  hrefForOpen,
  isExactShowableUrl,
  isHttpOrHttpsUrl,
  knockAcceptIfUnsafe,
  toggleAcceptDecline,
  urlOverflowsScreen,
  urlPromptWarning,
} from './elicitationUrlSafety.js';
import {
  getEnumLabel,
  getEnumValues,
  getMultiSelectLabel,
  getMultiSelectValues,
  isDateTimeSchema,
  isEnumSchema,
  isMultiSelectEnumSchema,
  validateElicitationInput,
  validateElicitationInputAsync,
} from '../../utils/mcp/elicitationValidation.js';
import { plural } from '../../utils/stringUtils.js';
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js';
import { Byline, Dialog, KeyboardShortcutHint } from '@anthropic/ink';
import { PermissionPreviewGutter } from '../permissions/PermissionPreviewGutter.js';
import TextInput from '../TextInput.js';

type Props = {
  event: ElicitationRequestEvent;
  onResponse: (action: ElicitResult['action'], content?: ElicitResult['content']) => unknown;
  /** Called when the phase 2 waiting state is dismissed (URL elicitations only). */
  onWaitingDismiss?: (action: 'dismiss' | 'retry' | 'cancel') => void;
  /** densable Ype `userConfirmsCompletion` — 3-button URL mode ("Open in browser" / "I'm done, continue" / "Decline"). */
  userConfirmsCompletion?: boolean;
  /** densable Host wouldTakeAnswer guard. */
  wouldTakeAnswer?: () => boolean;
  /**
   * Official 2.1.325 #2367 (`escapeAction`): `'answer later'` for background
   * MCP task elicitations (Esc puts the question aside in `/tasks` without
   * cancelling on the server) vs `'cancel'` for foreground elicitations.
   */
  escapeAction?: 'answer later' | 'cancel';
};

const isTextField = (s: PrimitiveSchemaDefinition) => ['string', 'number', 'integer'].includes(s.type);

const RELATED_TASK_META_KEY = 'io.modelcontextprotocol/related-task';

export function parseRelatedTaskMetadata(meta: Record<string, unknown> | undefined): { taskId: string } | null {
  const raw = meta?.[RELATED_TASK_META_KEY] ?? meta?.relatedTask;
  if (raw !== null && typeof raw === 'object' && typeof (raw as { taskId?: unknown }).taskId === 'string') {
    return { taskId: (raw as { taskId: string }).taskId };
  }
  return null;
}

/**
 * Official 2.1.327 (#464): word-wrap long MCP elicitation questions across up
 * to `maxLines` lines instead of truncating single-line paragraphs after 1 row.
 */
export function wrapElicitationMessageMultiline(
  text: string,
  columns: number,
  maxLines = ELICITATION_MESSAGE_MAX_LINES + 1,
): string {
  const width = Math.max(ELICITATION_MIN_WIDTH, columns - ELICITATION_H_CHROME);
  const wrappedLines: string[] = [];

  for (const rawLine of text.split('\n')) {
    if (stringWidth(rawLine) <= width) {
      wrappedLines.push(rawLine);
      continue;
    }
    let remaining = rawLine;
    while (stringWidth(remaining) > width) {
      let splitAt = -1;
      let accWidth = 0;
      for (let i = 0; i < remaining.length; i++) {
        const ch = remaining[i]!;
        const w = stringWidth(ch);
        if (accWidth + w > width) break;
        accWidth += w;
        if (ch === ' ' || ch === '\t') {
          splitAt = i;
        }
      }
      if (splitAt > 0) {
        wrappedLines.push(remaining.slice(0, splitAt).trimEnd());
        remaining = remaining.slice(splitAt + 1).trimStart();
      } else {
        // Hard-break a single long token that exceeds `width`
        let take = 0;
        let tokWidth = 0;
        for (const ch of remaining) {
          const w = stringWidth(ch);
          if (tokWidth + w > width && take > 0) break;
          tokWidth += w;
          take += ch.length;
        }
        wrappedLines.push(remaining.slice(0, take));
        remaining = remaining.slice(take);
      }
    }
    if (remaining.length > 0) {
      wrappedLines.push(remaining);
    }
  }

  if (wrappedLines.length <= maxLines) {
    return wrappedLines.join('\n');
  }
  if (maxLines <= 1) {
    const suffix = ` \u2026 (+${wrappedLines.length - 1} more lines)`;
    return truncateToWidth(wrappedLines[0] ?? '', Math.max(1, width - stringWidth(suffix))) + suffix;
  }
  const keep = maxLines - 1;
  return `${wrappedLines.slice(0, keep).join('\n')}\n\u2026 (+${wrappedLines.length - keep} more lines)`;
}

/** Form property schemas may carry optional `default` (not on every PrimitiveSchema branch). */
type FormPropertySchema = PrimitiveSchemaDefinition & {
  default?: string | number | boolean | string[];
  title?: string;
};

const RESOLVING_SPINNER_CHARS = '\u280B\u2819\u2839\u2838\u283C\u2834\u2826\u2827\u2807\u280F';
const advanceSpinnerFrame = (f: number) => (f + 1) % RESOLVING_SPINNER_CHARS.length;

/** Timer callback for enumTypeaheadRef — module-scope to avoid closure capture. */
function resetTypeahead(ta: { buffer: string; timer: ReturnType<typeof setTimeout> | undefined }): void {
  ta.buffer = '';
  ta.timer = undefined;
}

/**
 * Isolated spinner glyph for a field that is being resolved asynchronously.
 * Owns its own 80ms animation timer so ticks only re-render this tiny leaf,
 * not the entire ElicitationFormDialog (~1200 lines + renderFormFields).
 * Mounted/unmounted by the parent via the `isResolving` condition.
 *
 * Not using the shared <Spinner /> from ../Spinner.js: that one renders in a
 * <Box width={2}> with color="text", which would break the 1-col checkbox
 * column alignment here (other checkbox states are width-1 glyphs).
 */
function ResolvingSpinner(): React.ReactNode {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = setInterval(setFrame, 80, advanceSpinnerFrame);
    return () => clearInterval(timer);
  }, []);
  return <Text color="warning">{RESOLVING_SPINNER_CHARS[frame]}</Text>;
}

/** Format an ISO date/datetime for display, keeping the ISO value for submission. */
function formatDateDisplay(isoValue: string, schema: PrimitiveSchemaDefinition): string {
  try {
    const date = new Date(isoValue);
    if (Number.isNaN(date.getTime())) return isoValue;
    const format = 'format' in schema ? schema.format : undefined;
    if (format === 'date-time') {
      return date.toLocaleDateString('en-US', {
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      });
    }
    // date-only: parse as local date to avoid timezone shift
    const parts = isoValue.split('-');
    if (parts.length === 3) {
      const local = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
      return local.toLocaleDateString('en-US', {
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
    }
    return isoValue;
  } catch {
    return isoValue;
  }
}

/**
 * Official 2.1.345 (#342): format screen-reader announcement for the selected
 * field, accordion option, or action button in MCP elicitation dialogs.
 */
export function formatElicitationSelectionAnnouncement(params: {
  kind: 'field' | 'option' | 'button';
  label: string;
  valueText?: string;
  checked?: boolean;
  index?: number;
  total?: number;
}): string {
  const parts: string[] = [params.label];
  if (params.valueText !== undefined && params.valueText !== '') {
    parts.push(params.valueText);
  }
  if (params.checked === true) {
    parts.push('checked');
  } else if (params.checked === false) {
    parts.push('unchecked');
  }
  if (params.index !== undefined && params.total !== undefined && params.total > 0) {
    parts.push(`${params.index + 1} of ${params.total}`);
  }
  parts.push('selected');
  return parts.join(', ');
}

export function ElicitationDialog({
  event,
  onResponse,
  onWaitingDismiss,
  userConfirmsCompletion,
  wouldTakeAnswer,
  escapeAction,
}: Props): React.ReactNode {
  // Official 2.1.339 (#18): Ctrl+C and Ctrl+D double-press cancels MCP elicitation dialogs.
  const handleCtrlCDCancel = useCallback(() => {
    onResponse('cancel');
  }, [onResponse]);
  useExitOnCtrlCDWithKeybindings(handleCtrlCDCancel);

  const relatedTask = parseRelatedTaskMetadata((event.params as { _meta?: Record<string, unknown> })._meta);
  const resolvedEscapeAction: 'answer later' | 'cancel' = escapeAction ?? (relatedTask ? 'answer later' : 'cancel');

  if (event.params.mode === 'url') {
    return (
      <ElicitationURLDialog
        event={event}
        onResponse={onResponse}
        onWaitingDismiss={onWaitingDismiss}
        userConfirmsCompletion={userConfirmsCompletion}
        wouldTakeAnswer={wouldTakeAnswer}
        escapeAction={resolvedEscapeAction}
      />
    );
  }

  return <ElicitationFormDialog event={event} onResponse={onResponse} escapeAction={resolvedEscapeAction} />;
}

function ElicitationFormDialog({
  event,
  onResponse,
  escapeAction = 'cancel',
}: {
  event: ElicitationRequestEvent;
  onResponse: Props['onResponse'];
  escapeAction?: 'answer later' | 'cancel';
}): React.ReactNode {
  const { serverName, signal } = event;
  const request = event.params as ElicitRequestFormParams & { _meta?: Record<string, unknown> };
  const { message, requestedSchema } = request;
  const relatedTask = parseRelatedTaskMetadata(request._meta);
  const taskSuffix = relatedTask ? ` (task ${relatedTask.taskId.slice(0, 8)})` : '';
  const hasFields = Object.keys(requestedSchema.properties).length > 0;
  const [focusedButton, setFocusedButton] = useState<'accept' | 'decline' | null>(hasFields ? null : 'accept');
  const [formValues, setFormValues] = useState<Record<string, string | number | boolean | string[]>>(() => {
    const initialValues: Record<string, string | number | boolean | string[]> = {};
    if (requestedSchema.properties) {
      for (const [propName, rawSchema] of Object.entries(requestedSchema.properties)) {
        const propSchema = rawSchema as FormPropertySchema;
        if (typeof propSchema === 'object' && propSchema !== null) {
          if (propSchema.default !== undefined) {
            initialValues[propName] = propSchema.default;
          }
        }
      }
    }
    return initialValues;
  });

  const [validationErrors, setValidationErrors] = useState<Record<string, string>>(() => {
    const initialErrors: Record<string, string> = {};
    for (const [propName, rawSchema] of Object.entries(requestedSchema.properties)) {
      const propSchema = rawSchema as FormPropertySchema;
      if (isTextField(propSchema) && propSchema.default !== undefined) {
        const validation = validateElicitationInput(String(propSchema.default), propSchema);
        if (!validation.isValid && validation.error) {
          initialErrors[propName] = validation.error;
        }
      }
    }
    return initialErrors;
  });

  useEffect(() => {
    if (!signal) return;

    const handleAbort = () => {
      onResponse('cancel');
    };

    if (signal.aborted) {
      handleAbort();
      return;
    }

    signal.addEventListener('abort', handleAbort);
    return () => {
      signal.removeEventListener('abort', handleAbort);
    };
  }, [signal, onResponse]);

  const schemaFields = useMemo(() => {
    const requiredFields = requestedSchema.required ?? [];
    return Object.entries(requestedSchema.properties).map(([name, schema]) => ({
      name,
      schema: schema as FormPropertySchema,
      isRequired: requiredFields.includes(name),
    }));
  }, [requestedSchema]);

  const [currentFieldIndex, setCurrentFieldIndex] = useState<number | undefined>(hasFields ? 0 : undefined);
  const currentFieldIndexRef = useRef<number | undefined>(currentFieldIndex);
  currentFieldIndexRef.current = currentFieldIndex;
  const [textInputValue, setTextInputValue] = useState(() => {
    // Initialize from the first field's value if it's a text field
    const firstField = schemaFields[0];
    if (firstField && isTextField(firstField.schema)) {
      const val = formValues[firstField.name];
      if (val === undefined) return '';
      return String(val);
    }
    return '';
  });
  const [textInputCursorOffset, setTextInputCursorOffset] = useState(textInputValue.length);
  const [resolvingFields, setResolvingFields] = useState<Set<string>>(() => new Set());
  // Accordion state (shared by multi-select and single-select enum)
  const [expandedAccordion, setExpandedAccordion] = useState<string | undefined>();
  const [accordionOptionIndex, setAccordionOptionIndex] = useState(0);

  const dateDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resolveAbortRef = useRef<Map<string, AbortController>>(new Map());
  const enumTypeaheadRef = useRef({
    buffer: '',
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
  });

  // Clear pending debounce/typeahead timers and abort in-flight async
  // validations on unmount so they don't fire against an unmounted component
  // (e.g. dialog dismissed mid-debounce or mid-resolve).
  useEffect(
    () => () => {
      if (dateDebounceRef.current !== undefined) {
        clearTimeout(dateDebounceRef.current);
      }
      const ta = enumTypeaheadRef.current;
      if (ta.timer !== undefined) {
        clearTimeout(ta.timer);
      }
      for (const controller of resolveAbortRef.current.values()) {
        controller.abort();
      }
      resolveAbortRef.current.clear();
    },
    [],
  );

  const terminalSize = useTerminalSize();
  const { columns } = terminalSize;
  const { rows } = useModalOrTerminalSize(terminalSize);
  const insideModal = useIsInsideModal();
  const hasSessionChrome = !!useSwarmBanner();
  const clampFieldRows = isFullscreenActive();

  const currentField = currentFieldIndex !== undefined ? schemaFields[currentFieldIndex] : undefined;
  const currentFieldIsText =
    currentField !== undefined && isTextField(currentField.schema) && !isEnumSchema(currentField.schema);

  // Text fields are always in edit mode when focused — no Enter-to-edit step.
  const isEditingTextField = currentFieldIsText && !focusedButton;

  useRegisterOverlay('elicitation');
  useNotifyAfterTimeout('Claude Code needs your input', 'elicitation_dialog');

  // Sync textInputValue when the focused field changes
  const syncTextInput = useCallback(
    (fieldIndex: number | undefined) => {
      if (fieldIndex === undefined) {
        setTextInputValue('');
        setTextInputCursorOffset(0);
        return;
      }
      const field = schemaFields[fieldIndex];
      if (field && isTextField(field.schema) && !isEnumSchema(field.schema)) {
        const val = formValues[field.name];
        const text = val !== undefined ? String(val) : '';
        setTextInputValue(text);
        setTextInputCursorOffset(text.length);
      }
    },
    [schemaFields, formValues],
  );

  function validateMultiSelect(fieldName: string, schema: PrimitiveSchemaDefinition, overrideSelected?: string[]) {
    if (!isMultiSelectEnumSchema(schema)) return;
    const selected = overrideSelected ?? (formValues[fieldName] as string[] | undefined) ?? [];
    const fieldRequired = schemaFields.find(f => f.name === fieldName)?.isRequired ?? false;
    const min = schema.minItems;
    const max = schema.maxItems;
    // Skip minItems check when field is optional and unset
    if (min !== undefined && selected.length < min && (selected.length > 0 || fieldRequired)) {
      updateValidationError(fieldName, `Select at least ${min} ${plural(min, 'item')}`);
    } else if (max !== undefined && selected.length > max) {
      updateValidationError(fieldName, `Select at most ${max} ${plural(max, 'item')}`);
    } else {
      updateValidationError(fieldName);
    }
  }

  function handleNavigation(direction: 'up' | 'down', options?: { skipMultiSelectValidation?: boolean }): void {
    // Collapse accordion and validate on navigate away
    if (currentField && isMultiSelectEnumSchema(currentField.schema)) {
      if (!options?.skipMultiSelectValidation) {
        validateMultiSelect(currentField.name, currentField.schema);
      }
      setExpandedAccordion(undefined);
    } else if (currentField && isEnumSchema(currentField.schema)) {
      setExpandedAccordion(undefined);
    }

    // Commit current text field before navigating away
    if (isEditingTextField && currentField) {
      commitTextField(currentField.name, currentField.schema, textInputValue);

      // Cancel any pending debounce — we're resolving now on navigate-away
      if (dateDebounceRef.current !== undefined) {
        clearTimeout(dateDebounceRef.current);
        dateDebounceRef.current = undefined;
      }

      // For date/datetime fields that failed sync validation, try async NL parsing
      if (
        isDateTimeSchema(currentField.schema) &&
        textInputValue.trim() !== '' &&
        (validationErrors[currentField.name] || needsDateTimeAsyncResolution(currentField.schema, textInputValue))
      ) {
        resolveFieldAsync(currentField.name, currentField.schema, textInputValue);
      }
    }

    // Fields + accept + decline
    const itemCount = schemaFields.length + 2;
    const index =
      currentFieldIndex ??
      (focusedButton === 'accept'
        ? schemaFields.length
        : focusedButton === 'decline'
          ? schemaFields.length + 1
          : undefined);
    const nextIndex = index !== undefined ? (index + (direction === 'up' ? itemCount - 1 : 1)) % itemCount : 0;
    if (nextIndex < schemaFields.length) {
      setCurrentFieldIndex(nextIndex);
      setFocusedButton(null);
      syncTextInput(nextIndex);
    } else {
      setCurrentFieldIndex(undefined);
      setFocusedButton(nextIndex === schemaFields.length ? 'accept' : 'decline');
      setTextInputValue('');
    }
  }

  function setField(fieldName: string, value: number | string | boolean | string[] | undefined) {
    setFormValues(prev => {
      const next = { ...prev };
      if (value === undefined) {
        delete next[fieldName];
      } else {
        next[fieldName] = value;
      }
      return next;
    });
    // Clear "required" error when a value is provided
    if (value !== undefined && validationErrors[fieldName] === 'This field is required') {
      updateValidationError(fieldName);
    }
  }

  function updateValidationError(fieldName: string, error?: string) {
    setValidationErrors(prev => {
      const next = { ...prev };
      if (error) {
        next[fieldName] = error;
      } else {
        delete next[fieldName];
      }
      return next;
    });
  }

  function abortFieldResolution(fieldName: string) {
    const existing = resolveAbortRef.current.get(fieldName);
    if (!existing) return;
    existing.abort();
    resolveAbortRef.current.delete(fieldName);
    setResolvingFields(prev => {
      if (!prev.has(fieldName)) return prev;
      const next = new Set(prev);
      next.delete(fieldName);
      return next;
    });
  }

  function unsetField(fieldName: string) {
    if (!fieldName) return;
    abortFieldResolution(fieldName);
    setField(fieldName, undefined);
    updateValidationError(fieldName);
    setTextInputValue('');
    setTextInputCursorOffset(0);
  }

  function commitTextField(fieldName: string, schema: PrimitiveSchemaDefinition, value: string) {
    // Official 2.1.334 (#483) `or` -> `Zr(ss)`: cancel any in-flight async date
    // resolution whenever the user edits the field so an older answer cannot
    // overwrite a freshly typed date.
    abortFieldResolution(fieldName);
    const trimmedValue = value.trim();

    // Empty input for non-plain-string types means unset
    if (trimmedValue === '' && (schema.type !== 'string' || ('format' in schema && schema.format !== undefined))) {
      unsetField(fieldName);
      return;
    }

    if (trimmedValue === '') {
      // Official 2.1.326 #90 & 2.1.335 #38 (`UWe`/`ur`):
      // - Required string field: unset so it no longer keeps its ✓ tick.
      // - Optional string field: if previously set and schema has minLength,
      //   unset to undefined so empty string doesn't fail minLength on accept;
      //   otherwise keep '' and always clear any stale validation error.
      const isFieldRequired = schemaFields.some(f => f.name === fieldName && f.isRequired);
      if (isFieldRequired) {
        unsetField(fieldName);
      } else {
        if (formValues[fieldName] !== undefined) {
          const hasMinLength = 'minLength' in schema && Boolean(schema.minLength);
          setField(fieldName, hasMinLength ? undefined : '');
        }
        updateValidationError(fieldName);
      }
      return;
    }

    const validation = validateElicitationInput(value, schema);
    setField(fieldName, validation.isValid ? validation.value : value);
    updateValidationError(fieldName, validation.isValid ? undefined : validation.error);
  }

  function finishFieldResolution(fieldName: string, controller: AbortController) {
    if (resolveAbortRef.current.get(fieldName) !== controller) return;
    resolveAbortRef.current.delete(fieldName);
    setResolvingFields(prev => {
      if (!prev.has(fieldName)) return prev;
      const next = new Set(prev);
      next.delete(fieldName);
      return next;
    });
  }

  function resolveFieldAsync(fieldName: string, schema: PrimitiveSchemaDefinition, rawValue: string) {
    // Abort any existing resolution for this field
    abortFieldResolution(fieldName);

    const controller = new AbortController();
    resolveAbortRef.current.set(fieldName, controller);
    const effectiveSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

    setResolvingFields(prev => new Set(prev).add(fieldName));

    void validateElicitationInputAsync(rawValue, schema, effectiveSignal).then(
      result => {
        if (controller.signal.aborted) return;
        finishFieldResolution(fieldName, controller);

        if (result.isValid) {
          setField(fieldName, result.value);
          updateValidationError(fieldName);
          // Update the text input only if still focused on this field AND untouched
          const activeIdx = currentFieldIndexRef.current;
          const activeFieldName = activeIdx !== undefined ? schemaFields[activeIdx]?.name : undefined;
          if (activeFieldName !== fieldName) return;
          const isoText = String(result.value);
          setTextInputValue(prev => {
            if (
              shouldApplyAsyncDateResolution({
                aborted: controller.signal.aborted,
                currentFieldName: activeFieldName,
                targetFieldName: fieldName,
                currentTextValue: prev,
                submittedRawValue: rawValue,
              })
            ) {
              setTextInputCursorOffset(isoText.length);
              return isoText;
            }
            return prev;
          });
        } else {
          // Keep raw text, show validation error
          updateValidationError(fieldName, result.error);
        }
      },
      () => {
        if (!controller.signal.aborted) {
          finishFieldResolution(fieldName, controller);
        }
      },
    );
  }

  function handleTextInputChange(newValue: string) {
    setTextInputValue(newValue);
    // Commit immediately on each keystroke (sync validation)
    if (currentField) {
      commitTextField(currentField.name, currentField.schema, newValue);

      // For date/datetime fields, debounce async NL parsing after 2s of inactivity
      if (dateDebounceRef.current !== undefined) {
        clearTimeout(dateDebounceRef.current);
        dateDebounceRef.current = undefined;
      }
      if (
        isDateTimeSchema(currentField.schema) &&
        newValue.trim() !== '' &&
        (validationErrors[currentField.name] || needsDateTimeAsyncResolution(currentField.schema, newValue))
      ) {
        const fieldName = currentField.name;
        const schema = currentField.schema;
        dateDebounceRef.current = setTimeout(
          (dateDebounceRef, resolveFieldAsync, fieldName, schema, newValue) => {
            dateDebounceRef.current = undefined;
            resolveFieldAsync(fieldName, schema, newValue);
          },
          2000,
          dateDebounceRef,
          resolveFieldAsync,
          fieldName,
          schema,
          newValue,
        );
      }
    }
  }

  function handleTextInputSubmit() {
    handleNavigation('down');
  }

  /**
   * Append a keystroke to the typeahead buffer (reset after 2s idle) and
   * call `onMatch` with the index of the first label that prefix-matches.
   * Shared by boolean y/n, enum accordion, and multi-select accordion.
   */
  function runTypeahead(char: string, labels: string[], onMatch: (index: number) => void) {
    const ta = enumTypeaheadRef.current;
    if (ta.timer !== undefined) clearTimeout(ta.timer);
    ta.buffer += char.toLowerCase();
    ta.timer = setTimeout(resetTypeahead, 2000, ta);
    const match = labels.findIndex(l => l.startsWith(ta.buffer));
    if (match !== -1) onMatch(match);
  }

  // Esc while a field is focused: cancel the dialog.
  // Uses Settings context (escape-only, no 'n' key) since Dialog's
  // Confirmation-context cancel is suppressed when a field is focused.
  useKeybinding(
    'confirm:no',
    () => {
      // For text fields, revert uncommitted changes first
      if (isEditingTextField && currentField) {
        const val = formValues[currentField.name];
        setTextInputValue(val !== undefined ? String(val) : '');
        setTextInputCursorOffset(0);
      }
      onResponse('cancel');
    },
    {
      context: 'Settings',
      isActive: !!currentField && !focusedButton && !expandedAccordion,
    },
  );

  useInput(
    (_input, key) => {
      // Text fields handle their own character input; we only intercept
      // navigation keys (including Tab/Shift+Tab — Official 2.1.326 #90) and
      // backspace-on-empty here.
      if (isEditingTextField && !key.upArrow && !key.downArrow && !key.tab && !key.return && !key.backspace) {
        return;
      }

      // Expanded multi-select accordion
      if (expandedAccordion && currentField && isMultiSelectEnumSchema(currentField.schema)) {
        const msSchema = currentField.schema;
        const msValues = getMultiSelectValues(msSchema);
        const selected = (formValues[currentField.name] as string[]) ?? [];

        if (key.leftArrow || key.escape) {
          setExpandedAccordion(undefined);
          validateMultiSelect(currentField.name, msSchema);
          return;
        }
        if (key.upArrow) {
          if (accordionOptionIndex === 0) {
            setExpandedAccordion(undefined);
            validateMultiSelect(currentField.name, msSchema);
          } else {
            setAccordionOptionIndex(accordionOptionIndex - 1);
          }
          return;
        }
        if (key.downArrow) {
          if (accordionOptionIndex >= msValues.length - 1) {
            setExpandedAccordion(undefined);
            handleNavigation('down');
          } else {
            setAccordionOptionIndex(accordionOptionIndex + 1);
          }
          return;
        }
        if (_input === ' ') {
          const optionValue = msValues[accordionOptionIndex];
          if (optionValue !== undefined) {
            const newSelected = selected.includes(optionValue)
              ? selected.filter(v => v !== optionValue)
              : [...selected, optionValue];
            const newValue = newSelected.length > 0 ? newSelected : undefined;
            setField(currentField.name, newValue);
            const min = msSchema.minItems;
            const max = msSchema.maxItems;
            if (min !== undefined && newSelected.length < min && (newSelected.length > 0 || currentField.isRequired)) {
              updateValidationError(currentField.name, `Select at least ${min} ${plural(min, 'item')}`);
            } else if (max !== undefined && newSelected.length > max) {
              updateValidationError(currentField.name, `Select at most ${max} ${plural(max, 'item')}`);
            } else {
              updateValidationError(currentField.name);
            }
          }
          return;
        }
        if (key.return) {
          // Check (not toggle) the focused item, then collapse and advance
          const optionValue = msValues[accordionOptionIndex];
          const nextSelected =
            optionValue !== undefined && !selected.includes(optionValue) ? [...selected, optionValue] : selected;
          if (nextSelected !== selected) {
            setField(currentField.name, nextSelected);
          }
          // Official 2.1.334 (#483): validate against the newly picked array so
          // handleNavigation doesn't re-validate stale formValues and block Accept.
          validateMultiSelect(currentField.name, msSchema, nextSelected);
          setExpandedAccordion(undefined);
          handleNavigation('down', { skipMultiSelectValidation: true });
          return;
        }
        if (_input) {
          const labels = msValues.map(v => getMultiSelectLabel(msSchema, v).toLowerCase());
          runTypeahead(_input, labels, setAccordionOptionIndex);
          return;
        }
        return;
      }

      // Expanded single-select enum accordion
      if (expandedAccordion && currentField && isEnumSchema(currentField.schema)) {
        const enumSchema = currentField.schema;
        const enumValues = getEnumValues(enumSchema);

        if (key.leftArrow || key.escape) {
          setExpandedAccordion(undefined);
          return;
        }
        if (key.upArrow) {
          if (accordionOptionIndex === 0) {
            setExpandedAccordion(undefined);
          } else {
            setAccordionOptionIndex(accordionOptionIndex - 1);
          }
          return;
        }
        if (key.downArrow) {
          if (accordionOptionIndex >= enumValues.length - 1) {
            setExpandedAccordion(undefined);
            handleNavigation('down');
          } else {
            setAccordionOptionIndex(accordionOptionIndex + 1);
          }
          return;
        }
        // Space: select and collapse
        if (_input === ' ') {
          const optionValue = enumValues[accordionOptionIndex];
          if (optionValue !== undefined) {
            setField(currentField.name, optionValue);
            updateValidationError(currentField.name);
          }
          setExpandedAccordion(undefined);
          return;
        }
        // Enter: select, collapse, and move to next field
        if (key.return) {
          const optionValue = enumValues[accordionOptionIndex];
          if (optionValue !== undefined) {
            setField(currentField.name, optionValue);
            updateValidationError(currentField.name);
          }
          setExpandedAccordion(undefined);
          handleNavigation('down');
          return;
        }
        if (_input) {
          const labels = enumValues.map(v => getEnumLabel(enumSchema, v).toLowerCase());
          runTypeahead(_input, labels, setAccordionOptionIndex);
          return;
        }
        return;
      }

      // Accept / Decline buttons
      if (key.return && focusedButton === 'accept') {
        if (validateRequired() && Object.keys(validationErrors).length === 0) {
          onResponse('accept', formValues);
        } else {
          // Show "required" validation errors on missing fields
          const requiredFields = requestedSchema.required || [];
          for (const fieldName of requiredFields) {
            if (formValues[fieldName] === undefined) {
              updateValidationError(fieldName, 'This field is required');
            }
          }
          const firstBadIndex = schemaFields.findIndex(
            f =>
              (requiredFields.includes(f.name) && formValues[f.name] === undefined) ||
              validationErrors[f.name] !== undefined,
          );
          if (firstBadIndex !== -1) {
            setCurrentFieldIndex(firstBadIndex);
            setFocusedButton(null);
            syncTextInput(firstBadIndex);
          }
        }
        return;
      }

      if (key.return && focusedButton === 'decline') {
        onResponse('decline');
        return;
      }

      // Up/Down and Tab/Shift+Tab navigation (Official 2.1.326 #90)
      if (key.upArrow || key.downArrow || key.tab) {
        // Reset enum typeahead when leaving a field
        const ta = enumTypeaheadRef.current;
        ta.buffer = '';
        if (ta.timer !== undefined) {
          clearTimeout(ta.timer);
          ta.timer = undefined;
        }
        const direction = key.upArrow || (key.tab && key.shift) ? 'up' : 'down';
        handleNavigation(direction);
        return;
      }

      // Left/Right to switch between Accept and Decline buttons
      if (focusedButton && (key.leftArrow || key.rightArrow)) {
        setFocusedButton(focusedButton === 'accept' ? 'decline' : 'accept');
        return;
      }

      if (!currentField) return;
      const { schema, name } = currentField;
      const value = formValues[name];

      // Boolean: Space to toggle, Enter to move on
      if (schema.type === 'boolean') {
        if (_input === ' ') {
          setField(name, value === undefined ? true : !value);
          return;
        }
        if (key.return) {
          handleNavigation('down');
          return;
        }
        if (key.backspace && value !== undefined) {
          unsetField(name);
          return;
        }
        // y/n typeahead
        if (_input && !key.return) {
          runTypeahead(_input, ['yes', 'no'], i => setField(name, i === 0));
          return;
        }
        return;
      }

      // Enum or multi-select (collapsed) — accordion style
      if (isEnumSchema(schema) || isMultiSelectEnumSchema(schema)) {
        if (key.return) {
          handleNavigation('down');
          return;
        }
        if (key.backspace && value !== undefined) {
          unsetField(name);
          return;
        }
        // Compute option labels + initial focus index for rightArrow expand.
        // Single-select focuses on the current value; multi-select starts at 0.
        let labels: string[];
        let startIdx = 0;
        if (isEnumSchema(schema)) {
          const vals = getEnumValues(schema);
          labels = vals.map(v => getEnumLabel(schema, v).toLowerCase());
          if (value !== undefined) {
            startIdx = Math.max(0, vals.indexOf(value as string));
          }
        } else {
          const vals = getMultiSelectValues(schema);
          labels = vals.map(v => getMultiSelectLabel(schema, v).toLowerCase());
        }
        if (key.rightArrow) {
          setExpandedAccordion(name);
          setAccordionOptionIndex(startIdx);
          return;
        }
        // Typeahead: expand and jump to matching option
        if (_input && !key.leftArrow) {
          runTypeahead(_input, labels, i => {
            setExpandedAccordion(name);
            setAccordionOptionIndex(i);
          });
          return;
        }
        return;
      }

      // Backspace: text fields when empty
      if (key.backspace) {
        if (isEditingTextField && textInputValue === '') {
          unsetField(name);
          return;
        }
      }

      // Text field Enter is handled by TextInput's onSubmit
    },
    { isActive: true },
  );

  function validateRequired(): boolean {
    const requiredFields = requestedSchema.required || [];
    for (const fieldName of requiredFields) {
      const value = formValues[fieldName];
      if (value === undefined || value === null || value === '') {
        return false;
      }
      if (Array.isArray(value) && value.length === 0) {
        return false;
      }
    }
    return true;
  }

  // densable 2.1.239 IZg/xZg: fullscreen ($e=uq) clamps labels and windows
  // both fields and the expanded accordion. Non-clamp still uses U-14 / 3.
  const availableRows = computeElicitationAvailableRows(clampFieldRows, insideModal, rows, hasSessionChrome);
  const subtitlePad = elicitationSubtitlePad(clampFieldRows, availableRows);
  const messageLineBudget = computeElicitationMessageLineBudget(
    clampFieldRows,
    availableRows,
    schemaFields.length,
    subtitlePad,
  );
  const wrappedMessage = wrapElicitationMessageMultiline(message, columns, messageLineBudget);
  const subtitle = wrappedMessage ? (subtitlePad ? `\n${wrappedMessage}` : wrappedMessage) : undefined;
  const remainingRows = elicitationRemainingRows(availableRows, subtitlePad, wrappedMessage, schemaFields.length);
  const expandedField =
    expandedAccordion !== undefined ? schemaFields.find(f => f.name === expandedAccordion) : undefined;
  const optionCount = expandedField
    ? isMultiSelectEnumSchema(expandedField.schema)
      ? getMultiSelectValues(expandedField.schema).length
      : isEnumSchema(expandedField.schema)
        ? getEnumValues(expandedField.schema).length
        : 0
    : 0;
  const optionBudget = remainingRows - ELICITATION_LINES_PER_FIELD;
  const optionWindow = useMemo(
    () => computeElicitationOptionWindow(clampFieldRows, optionCount, optionBudget, accordionOptionIndex),
    [clampFieldRows, optionCount, optionBudget, accordionOptionIndex],
  );
  const optionRows = elicitationOptionWindowRows(clampFieldRows, optionCount, optionWindow);
  const maxVisibleFields = elicitationMaxVisibleFields(clampFieldRows, remainingRows, optionRows, rows);
  const scrollWindow = useMemo(
    () => computeElicitationFieldWindow(schemaFields.length, maxVisibleFields, currentFieldIndex),
    [schemaFields.length, maxVisibleFields, currentFieldIndex],
  );

  const hasFieldsAbove = scrollWindow.start > 0;
  const hasFieldsBelow = scrollWindow.end < schemaFields.length;

  const isScreenReader = useContext(AccessibilityContext) || isScreenReaderModeEnabled();
  const lastFormAnnouncementRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isScreenReader) return;
    let announcement: string | null = null;
    if (focusedButton !== null) {
      announcement = formatElicitationSelectionAnnouncement({
        kind: 'button',
        label: focusedButton === 'accept' ? 'Accept' : 'Decline',
      });
    } else if (currentFieldIndex !== undefined && schemaFields[currentFieldIndex]) {
      const field = schemaFields[currentFieldIndex]!;
      const val = formValues[field.name];
      if (expandedAccordion === field.name && isMultiSelectEnumSchema(field.schema)) {
        const msValues = getMultiSelectValues(field.schema);
        const optVal = msValues[accordionOptionIndex];
        if (optVal !== undefined) {
          const selectedVals = (val as string[] | undefined) ?? [];
          announcement = formatElicitationSelectionAnnouncement({
            kind: 'option',
            label: getMultiSelectLabel(field.schema, optVal),
            checked: selectedVals.includes(optVal),
            index: accordionOptionIndex,
            total: msValues.length,
          });
        }
      } else if (expandedAccordion === field.name && isEnumSchema(field.schema)) {
        const enumValues = getEnumValues(field.schema);
        const optVal = enumValues[accordionOptionIndex];
        if (optVal !== undefined) {
          announcement = formatElicitationSelectionAnnouncement({
            kind: 'option',
            label: getEnumLabel(field.schema, optVal),
            checked: val === optVal,
            index: accordionOptionIndex,
            total: enumValues.length,
          });
        }
      } else {
        const valueText =
          val === undefined
            ? 'not set'
            : Array.isArray(val)
              ? val.join(', ')
              : typeof val === 'boolean'
                ? val
                  ? 'checked'
                  : 'unchecked'
                : String(val);
        announcement = formatElicitationSelectionAnnouncement({
          kind: 'field',
          label: field.schema.title || field.name,
          valueText,
          index: currentFieldIndex,
          total: schemaFields.length,
        });
      }
    }
    if (announcement && lastFormAnnouncementRef.current !== announcement) {
      lastFormAnnouncementRef.current = announcement;
      announceForScreenReader(announcement);
    }
  }, [
    isScreenReader,
    focusedButton,
    currentFieldIndex,
    schemaFields,
    expandedAccordion,
    accordionOptionIndex,
    formValues,
  ]);

  function renderFormFields(): React.ReactNode {
    if (!schemaFields.length) return null;

    return (
      <Box flexDirection="column">
        {hasFieldsAbove && (
          <Box marginLeft={2}>
            <Text dimColor>
              {figures.arrowUp} {scrollWindow.start} more above
            </Text>
          </Box>
        )}
        {schemaFields.slice(scrollWindow.start, scrollWindow.end).map((field, visibleIdx) => {
          const index = scrollWindow.start + visibleIdx;
          const { name, schema, isRequired } = field;
          const isActive = index === currentFieldIndex && !focusedButton;
          const value = formValues[name];
          const hasValue =
            value !== undefined &&
            (!Array.isArray(value) || value.length > 0) &&
            !(isRequired && typeof value === 'string' && value.trim() === '');
          const error = validationErrors[name];

          // Checkbox: spinner → ⚠ error → ✔ set → * required → space
          const isResolving = resolvingFields.has(name);
          const checkbox = isResolving ? (
            <ResolvingSpinner />
          ) : error ? (
            <Text color="error">{figures.warning}</Text>
          ) : hasValue ? (
            <Text color="success" dimColor={!isActive}>
              {figures.tick}
            </Text>
          ) : isRequired ? (
            <Text color="error">*</Text>
          ) : (
            <Text> </Text>
          );

          // Selection color matches field status
          const selectionColor = error ? 'error' : hasValue ? 'success' : isRequired ? 'error' : 'suggestion';

          const activeColor = isActive ? selectionColor : undefined;
          const rawLabel = schema.title || name;
          const displayLabel = clampElicitationText(rawLabel, elicitationLabelWidth(columns), clampFieldRows);
          const valueWidth = elicitationValueWidth(columns, displayLabel);
          const optionLabelWidth = elicitationOptionLabelWidth(columns);

          const label = (
            <Text color={activeColor} bold={isActive}>
              {displayLabel}
            </Text>
          );

          // Render the value portion based on field type
          let valueContent: React.ReactNode;
          let accordionContent: React.ReactNode = null;

          if (isMultiSelectEnumSchema(schema)) {
            const msValues = getMultiSelectValues(schema);
            const selected = (value as string[] | undefined) ?? [];
            const isExpanded = expandedAccordion === name && isActive;

            if (isExpanded) {
              valueContent = <Text dimColor>{figures.triangleDownSmall}</Text>;
              const win = optionWindow ?? {
                start: 0,
                end: msValues.length,
                showAbove: false,
                showBelow: false,
              };
              accordionContent = (
                <Box flexDirection="column" marginLeft={6}>
                  {win.showAbove && (
                    <Text dimColor>
                      {figures.arrowUp} {win.start} more above
                    </Text>
                  )}
                  {msValues.slice(win.start, win.end).map((optVal, sliceIdx) => {
                    const optIdx = win.start + sliceIdx;
                    const optLabel = clampElicitationText(
                      getMultiSelectLabel(schema, optVal),
                      optionLabelWidth,
                      clampFieldRows,
                    );
                    const isChecked = selected.includes(optVal);
                    const isFocused = optIdx === accordionOptionIndex;
                    return (
                      <Box
                        key={optVal}
                        gap={1}
                        aria-state={
                          isFocused ? { selected: true, checked: isChecked } : isChecked ? { checked: true } : undefined
                        }
                      >
                        <Text color="suggestion">{isFocused ? figures.pointer : ' '}</Text>
                        <Text color={isChecked ? 'success' : undefined}>
                          {isChecked ? figures.checkboxOn : figures.checkboxOff}
                        </Text>
                        <Text color={isFocused ? 'suggestion' : undefined} bold={isFocused}>
                          {optLabel}
                        </Text>
                      </Box>
                    );
                  })}
                  {win.showBelow && (
                    <Text dimColor>
                      {figures.arrowDown} {msValues.length - win.end} more below
                    </Text>
                  )}
                </Box>
              );
            } else {
              // Collapsed: ▸ arrow then comma-joined selected items
              const arrow = isActive ? <Text dimColor>{figures.triangleRightSmall} </Text> : null;
              if (selected.length > 0) {
                const displayLabels = selected.map(v => getMultiSelectLabel(schema, v)).join(', ');
                valueContent = (
                  <Text>
                    {arrow}
                    <Text color={activeColor} bold={isActive}>
                      {clampElicitationText(displayLabels, valueWidth, clampFieldRows)}
                    </Text>
                  </Text>
                );
              } else {
                valueContent = (
                  <Text>
                    {arrow}
                    <Text dimColor italic>
                      not set
                    </Text>
                  </Text>
                );
              }
            }
          } else if (isEnumSchema(schema)) {
            const enumValues = getEnumValues(schema);
            const isExpanded = expandedAccordion === name && isActive;

            if (isExpanded) {
              valueContent = <Text dimColor>{figures.triangleDownSmall}</Text>;
              const win = optionWindow ?? {
                start: 0,
                end: enumValues.length,
                showAbove: false,
                showBelow: false,
              };
              accordionContent = (
                <Box flexDirection="column" marginLeft={6}>
                  {win.showAbove && (
                    <Text dimColor>
                      {figures.arrowUp} {win.start} more above
                    </Text>
                  )}
                  {enumValues.slice(win.start, win.end).map((optVal, sliceIdx) => {
                    const optIdx = win.start + sliceIdx;
                    const optLabel = clampElicitationText(
                      getEnumLabel(schema, optVal),
                      optionLabelWidth,
                      clampFieldRows,
                    );
                    const isSelected = value === optVal;
                    const isFocused = optIdx === accordionOptionIndex;
                    return (
                      <Box
                        key={optVal}
                        gap={1}
                        aria-state={
                          isFocused
                            ? { selected: true, checked: isSelected }
                            : isSelected
                              ? { checked: true }
                              : undefined
                        }
                      >
                        <Text color="suggestion">{isFocused ? figures.pointer : ' '}</Text>
                        <Text color={isSelected ? 'success' : undefined}>
                          {isSelected ? figures.radioOn : figures.radioOff}
                        </Text>
                        <Text color={isFocused ? 'suggestion' : undefined} bold={isFocused}>
                          {optLabel}
                        </Text>
                      </Box>
                    );
                  })}
                  {win.showBelow && (
                    <Text dimColor>
                      {figures.arrowDown} {enumValues.length - win.end} more below
                    </Text>
                  )}
                </Box>
              );
            } else {
              // Collapsed: ▸ arrow then current value
              const arrow = isActive ? <Text dimColor>{figures.triangleRightSmall} </Text> : null;
              if (hasValue) {
                valueContent = (
                  <Text>
                    {arrow}
                    <Text color={activeColor} bold={isActive}>
                      {clampElicitationText(getEnumLabel(schema, value as string), valueWidth, clampFieldRows)}
                    </Text>
                  </Text>
                );
              } else {
                valueContent = (
                  <Text>
                    {arrow}
                    <Text dimColor italic>
                      not set
                    </Text>
                  </Text>
                );
              }
            }
          } else if (schema.type === 'boolean') {
            if (isActive) {
              valueContent = hasValue ? (
                <Text color={activeColor} bold>
                  {value ? figures.checkboxOn : figures.checkboxOff}
                </Text>
              ) : (
                <Text dimColor>{figures.checkboxOff}</Text>
              );
            } else {
              valueContent = hasValue ? (
                <Text>{value ? figures.checkboxOn : figures.checkboxOff}</Text>
              ) : (
                <Text dimColor italic>
                  not set
                </Text>
              );
            }
          } else if (isTextField(schema)) {
            if (isActive) {
              valueContent = (
                <TextInput
                  value={textInputValue}
                  onChange={handleTextInputChange}
                  onSubmit={handleTextInputSubmit}
                  placeholder={`Type something\u{2026}`}
                  columns={Math.min(clampFieldRows ? valueWidth : columns - 20, 60)}
                  maxVisibleLines={clampFieldRows ? 1 : undefined}
                  cursorOffset={textInputCursorOffset}
                  onChangeCursorOffset={setTextInputCursorOffset}
                  focus
                  showCursor
                />
              );
            } else {
              const displayValue =
                hasValue && isDateTimeSchema(schema) ? formatDateDisplay(String(value), schema) : String(value);
              valueContent = hasValue ? (
                <Text>{clampElicitationText(displayValue, valueWidth, clampFieldRows)}</Text>
              ) : (
                <Text dimColor italic>
                  not set
                </Text>
              );
            }
          } else {
            valueContent = hasValue ? (
              <Text>{clampElicitationText(String(value), valueWidth, clampFieldRows)}</Text>
            ) : (
              <Text dimColor italic>
                not set
              </Text>
            );
          }

          return (
            <Box key={name} flexDirection="column" aria-state={isActive ? { selected: true } : undefined}>
              <Box gap={1}>
                <Text color={selectionColor}>{isActive ? figures.pointer : ' '}</Text>
                {checkbox}
                <Box>
                  {label}
                  <Text color={activeColor}>: </Text>
                  {valueContent}
                </Box>
              </Box>
              {accordionContent}
              {schema.description && (
                <Box marginLeft={6}>
                  {clampFieldRows ? (
                    <Text dimColor>
                      {clampElicitationText(schema.description, elicitationDescriptionWidth(columns), clampFieldRows)}
                    </Text>
                  ) : (
                    <PermissionPreviewGutter multiline={schema.description.includes('\n')}>
                      <Text dimColor>{schema.description}</Text>
                    </PermissionPreviewGutter>
                  )}
                </Box>
              )}
              <Box marginLeft={6} height={1}>
                {error ? (
                  <Text color="error" italic>
                    {clampElicitationText(error, elicitationDescriptionWidth(columns), clampFieldRows)}
                  </Text>
                ) : (
                  <Text> </Text>
                )}
              </Box>
            </Box>
          );
        })}
        {hasFieldsBelow && (
          <Box marginLeft={2}>
            <Text dimColor>
              {figures.arrowDown} {schemaFields.length - scrollWindow.end} more below
            </Text>
          </Box>
        )}
      </Box>
    );
  }

  return (
    <Dialog
      title={formatElicitationTitle(serverName, columns, clampFieldRows, taskSuffix)}
      subtitle={subtitle}
      color="permission"
      onCancel={() => onResponse('cancel')}
      isCancelActive={(!currentField || !!focusedButton) && !expandedAccordion}
      inputGuide={exitState =>
        exitState.pending ? (
          <Text>
            Press {exitState.keyName} again to {escapeAction === 'answer later' ? 'answer later' : 'exit'}
          </Text>
        ) : (
          <Byline>
            <ConfigurableShortcutHint
              action="confirm:no"
              context="Confirmation"
              fallback="Esc"
              description={escapeAction}
            />
            <KeyboardShortcutHint shortcut="↑↓" action="navigate" />
            {currentField && <KeyboardShortcutHint shortcut="Backspace" action="unset" />}
            {currentField && currentField.schema.type === 'boolean' && (
              <KeyboardShortcutHint shortcut="Space" action="toggle" />
            )}
            {currentField &&
              isEnumSchema(currentField.schema) &&
              (expandedAccordion ? (
                <KeyboardShortcutHint shortcut="Space" action="select" />
              ) : (
                <KeyboardShortcutHint shortcut="→" action="expand" />
              ))}
            {currentField &&
              isMultiSelectEnumSchema(currentField.schema) &&
              (expandedAccordion ? (
                <KeyboardShortcutHint shortcut="Space" action="toggle" />
              ) : (
                <KeyboardShortcutHint shortcut="→" action="expand" />
              ))}
          </Byline>
        )
      }
    >
      <Box flexDirection="column">
        {renderFormFields()}
        <Box>
          <Box aria-state={focusedButton === 'accept' ? { selected: true } : undefined}>
            <Text color="success">{focusedButton === 'accept' ? figures.pointer : ' '}</Text>
            <Text
              bold={focusedButton === 'accept'}
              color={focusedButton === 'accept' ? 'success' : undefined}
              dimColor={focusedButton !== 'accept'}
            >
              {' Accept  '}
            </Text>
          </Box>
          <Box aria-state={focusedButton === 'decline' ? { selected: true } : undefined}>
            <Text color="error">{focusedButton === 'decline' ? figures.pointer : ' '}</Text>
            <Text
              bold={focusedButton === 'decline'}
              color={focusedButton === 'decline' ? 'error' : undefined}
              dimColor={focusedButton !== 'decline'}
            >
              {' Decline'}
            </Text>
          </Box>
        </Box>
      </Box>
    </Dialog>
  );
}

function ElicitationURLDialog({
  event,
  onResponse,
  onWaitingDismiss,
  userConfirmsCompletion = false,
  wouldTakeAnswer,
  escapeAction = 'cancel',
}: {
  event: ElicitationRequestEvent;
  onResponse: Props['onResponse'];
  onWaitingDismiss: Props['onWaitingDismiss'];
  userConfirmsCompletion?: boolean;
  wouldTakeAnswer?: () => boolean;
  escapeAction?: 'answer later' | 'cancel';
}): React.ReactNode {
  const { serverName, signal, waitingState } = event;
  const urlParams = event.params as ElicitRequestURLParams;
  const { message, url } = urlParams;
  const { columns, rows } = useTerminalSize();
  const href = hrefForOpen(url);
  const exact = isExactShowableUrl(url, href);
  const oneClick = canOneClickOpen(href, exact);
  const [phase, setPhase] = useState<'prompt' | 'waiting'>(event.startWaiting === true ? 'waiting' : 'prompt');
  const phaseRef = useRef<'prompt' | 'waiting'>(event.startWaiting === true ? 'waiting' : 'prompt');
  const showCancel = waitingState?.showCancel ?? false;

  useNotifyAfterTimeout('Claude Code needs your input', 'elicitation_url_dialog');
  useRegisterOverlay('elicitation-url');

  // Keep refs in sync for use in abort handler (avoids re-registering listener)
  phaseRef.current = phase;
  const onWaitingDismissRef = useRef(onWaitingDismiss);
  onWaitingDismissRef.current = onWaitingDismiss;

  useEffect(() => {
    const handleAbort = () => {
      if (phaseRef.current === 'waiting') {
        onWaitingDismissRef.current?.('cancel');
      } else {
        onResponse('cancel');
      }
    };
    if (signal.aborted) {
      handleAbort();
      return;
    }
    signal.addEventListener('abort', handleAbort);
    return () => signal.removeEventListener('abort', handleAbort);
  }, [signal, onResponse]);

  // densable WBc: split the href (Yz), not the raw elicitation string
  let domainParsed = false;
  let domain = '';
  let urlBeforeDomain = '';
  let urlAfterDomain = '';
  try {
    const parsed = new URL(href);
    domain = parsed.hostname;
    const domainStart = href.indexOf(domain);
    if (domain !== '' && domainStart !== -1) {
      domainParsed = true;
      urlBeforeDomain = href.slice(0, domainStart);
      urlAfterDomain = href.slice(domainStart + domain.length);
    }
  } catch {
    domain = href;
  }

  const isHttpOrHttps = useMemo(() => isHttpOrHttpsUrl(href), [href]);
  const nonHttpWarningLines = isHttpOrHttps
    ? 0
    : Math.ceil(URL_NOT_HTTP_OR_HTTPS.length / Math.max(columns - 6, 1)) + 2;
  const overflows = urlOverflowsScreen(href, columns, rows, nonHttpWarningLines);
  const warning = urlPromptWarning(exact, oneClick, overflows);
  const [focusedButton, setFocusedButton] = useState<'accept' | 'decline' | 'open' | 'action' | 'cancel'>(
    event.startWaiting === true
      ? 'open'
      : oneClick && !overflows
        ? userConfirmsCompletion
          ? 'open'
          : 'accept'
        : 'decline',
  );
  const [openedInBrowser, setOpenedInBrowser] = useState(false);
  const isScreenReader = useContext(AccessibilityContext) || isScreenReaderModeEnabled();
  const lastUrlAnnouncementRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isScreenReader) return;
    const actionLabel = waitingState?.actionLabel ?? 'Continue without waiting';
    const label =
      phase === 'waiting'
        ? focusedButton === 'open'
          ? 'Reopen URL'
          : focusedButton === 'cancel'
            ? 'Cancel'
            : actionLabel
        : focusedButton === 'open'
          ? openedInBrowser
            ? 'Open again'
            : 'Open in browser'
          : focusedButton === 'accept'
            ? userConfirmsCompletion
              ? "I'm done, continue"
              : 'Accept'
            : 'Decline';
    const announcement = formatElicitationSelectionAnnouncement({
      kind: 'button',
      label,
    });
    if (lastUrlAnnouncementRef.current !== announcement) {
      lastUrlAnnouncementRef.current = announcement;
      announceForScreenReader(announcement);
    }
  }, [isScreenReader, phase, focusedButton, openedInBrowser, userConfirmsCompletion, waitingState?.actionLabel]);

  useEffect(() => {
    if (!oneClick || overflows) {
      setFocusedButton(prev => (prev === 'open' && userConfirmsCompletion ? 'decline' : knockAcceptIfUnsafe(prev)));
    }
  }, [oneClick, overflows, userConfirmsCompletion]);

  // Auto-dismiss when the server sends a completion notification (sets completed flag)
  useEffect(() => {
    if (phase === 'waiting' && event.completed) {
      onWaitingDismiss?.(showCancel ? 'retry' : 'dismiss');
    }
  }, [phase, event.completed, onWaitingDismiss, showCancel]);

  const handleOpenInBrowser = useCallback(() => {
    if (!oneClick) return;
    if (wouldTakeAnswer && !wouldTakeAnswer()) return;
    void openBrowser(href);
    setOpenedInBrowser(true);
    setFocusedButton('accept');
  }, [href, oneClick, wouldTakeAnswer]);

  const handleAccept = useCallback(() => {
    if (!oneClick) {
      return;
    }
    if (onResponse('accept') === false) {
      return;
    }
    if (userConfirmsCompletion) {
      return;
    }
    void openBrowser(href);
    setPhase('waiting');
    phaseRef.current = 'waiting';
    setFocusedButton('open');
  }, [href, onResponse, oneClick, userConfirmsCompletion]);

  const urlDisplay = (
    <PermissionPreviewGutter multiline={(oneClick || exact ? href : url).includes('\n')}>
      {oneClick || exact ? (
        domainParsed ? (
          <Text>
            {urlBeforeDomain}
            <Text bold>{domain}</Text>
            {urlAfterDomain}
          </Text>
        ) : (
          <Text>{href}</Text>
        )
      ) : (
        <Text>{URL_WITHHELD_MARKER}</Text>
      )}
    </PermissionPreviewGutter>
  );

  // eslint-disable-next-line custom-rules/prefer-use-keybindings -- raw input for button navigation
  useInput((_input, key) => {
    if (phase === 'prompt') {
      if (key.leftArrow || key.rightArrow) {
        if (oneClick && userConfirmsCompletion) {
          const promptButtons = ['open', 'accept', 'decline'] as const;
          const delta = key.rightArrow ? 1 : -1;
          setFocusedButton(prev => {
            const idx = promptButtons.indexOf(prev as (typeof promptButtons)[number]);
            return promptButtons[(idx + delta + promptButtons.length) % promptButtons.length]!;
          });
        } else if (oneClick) {
          setFocusedButton(prev => (prev === 'accept' || prev === 'decline' ? toggleAcceptDecline(prev) : prev));
        }
        return;
      }
      if (key.return) {
        if (focusedButton === 'open' && userConfirmsCompletion) {
          handleOpenInBrowser();
        } else if (focusedButton === 'accept') {
          handleAccept();
        } else if (focusedButton === 'decline') {
          onResponse('decline');
        }
      }
    } else {
      // waiting phase — cycle through buttons
      type ButtonName = 'accept' | 'decline' | 'open' | 'action' | 'cancel';
      const waitingButtons: readonly ButtonName[] = showCancel ? ['open', 'action', 'cancel'] : ['open', 'action'];
      if (key.leftArrow || key.rightArrow) {
        setFocusedButton(prev => {
          const idx = waitingButtons.indexOf(prev);
          const delta = key.rightArrow ? 1 : -1;
          return waitingButtons[(idx + delta + waitingButtons.length) % waitingButtons.length]!;
        });
        return;
      }
      if (key.return) {
        if (focusedButton === 'open') {
          if (oneClick) {
            void openBrowser(href);
          }
        } else if (focusedButton === 'cancel') {
          onWaitingDismiss?.('cancel');
        } else {
          onWaitingDismiss?.(showCancel ? 'retry' : 'dismiss');
        }
      }
    }
  });

  if (phase === 'waiting') {
    const actionLabel = waitingState?.actionLabel ?? 'Continue without waiting';
    return (
      <Dialog
        title={`MCP server “${serverName}” — waiting for completion`}
        subtitle={`\n${message}`}
        color="permission"
        onCancel={() => onWaitingDismiss?.('cancel')}
        isCancelActive
        inputGuide={exitState =>
          exitState.pending ? (
            <Text>Press {exitState.keyName} again to exit</Text>
          ) : (
            <Byline>
              <ConfigurableShortcutHint
                action="confirm:no"
                context="Confirmation"
                fallback="Esc"
                description="cancel"
              />
              <KeyboardShortcutHint shortcut="←→" action="switch" />
            </Byline>
          )
        }
      >
        <Box flexDirection="column">
          <Box marginBottom={1} flexDirection="column">
            {urlDisplay}
          </Box>
          {oneClick && !isHttpOrHttps && (
            <Box marginBottom={1}>
              <Text color="warning">{URL_NOT_HTTP_OR_HTTPS}</Text>
            </Box>
          )}
          <Box marginBottom={1}>
            <Text dimColor italic>
              Waiting for the server to confirm completion…
            </Text>
          </Box>
          <Box>
            <Text color="success">{focusedButton === 'open' ? figures.pointer : ' '}</Text>
            <Text
              bold={focusedButton === 'open'}
              color={focusedButton === 'open' ? 'success' : undefined}
              dimColor={focusedButton !== 'open'}
            >
              {' Reopen URL  '}
            </Text>
            <Text color="success">{focusedButton === 'action' ? figures.pointer : ' '}</Text>
            <Text
              bold={focusedButton === 'action'}
              color={focusedButton === 'action' ? 'success' : undefined}
              dimColor={focusedButton !== 'action'}
            >
              {` ${actionLabel}`}
            </Text>
            {showCancel && (
              <>
                <Text> </Text>
                <Text color="error">{focusedButton === 'cancel' ? figures.pointer : ' '}</Text>
                <Text
                  bold={focusedButton === 'cancel'}
                  color={focusedButton === 'cancel' ? 'error' : undefined}
                  dimColor={focusedButton !== 'cancel'}
                >
                  {' Cancel'}
                </Text>
              </>
            )}
          </Box>
        </Box>
      </Dialog>
    );
  }

  return (
    <Dialog
      title={`MCP server “${serverName}” wants to open a URL`}
      subtitle={`\n${message}`}
      color="permission"
      onCancel={() => onResponse('cancel')}
      isCancelActive
      inputGuide={exitState =>
        exitState.pending ? (
          <Text>
            Press {exitState.keyName} again to {escapeAction === 'answer later' ? 'answer later' : 'exit'}
          </Text>
        ) : (
          <Byline>
            <ConfigurableShortcutHint
              action="confirm:no"
              context="Confirmation"
              fallback="Esc"
              description={escapeAction}
            />
            <KeyboardShortcutHint shortcut="←→" action="switch" />
          </Byline>
        )
      }
    >
      <Box flexDirection="column">
        <Box marginBottom={1} flexDirection="column">
          {urlDisplay}
        </Box>
        {warning && (
          <Box marginBottom={1}>
            <Text dimColor>{warning}</Text>
          </Box>
        )}
        {oneClick && !isHttpOrHttps && (
          <Box marginBottom={1}>
            <Text color="warning">{URL_NOT_HTTP_OR_HTTPS}</Text>
          </Box>
        )}
        <Box>
          {oneClick && userConfirmsCompletion && (
            <>
              <Text color="success">{focusedButton === 'open' ? figures.pointer : ' '}</Text>
              <Text
                bold={focusedButton === 'open'}
                color={focusedButton === 'open' ? 'success' : undefined}
                dimColor={focusedButton !== 'open'}
              >
                {openedInBrowser ? ' Open again  ' : ' Open in browser  '}
              </Text>
            </>
          )}
          {oneClick && (
            <>
              <Text color="success">{focusedButton === 'accept' ? figures.pointer : ' '}</Text>
              <Text
                bold={focusedButton === 'accept'}
                color={focusedButton === 'accept' ? 'success' : undefined}
                dimColor={focusedButton !== 'accept'}
              >
                {userConfirmsCompletion ? " I'm done, continue  " : ' Accept  '}
              </Text>
            </>
          )}
          <Text color="error">{focusedButton === 'decline' ? figures.pointer : ' '}</Text>
          <Text
            bold={focusedButton === 'decline'}
            color={focusedButton === 'decline' ? 'error' : undefined}
            dimColor={focusedButton !== 'decline'}
          >
            {' Decline'}
          </Text>
        </Box>
      </Box>
    </Dialog>
  );
}
