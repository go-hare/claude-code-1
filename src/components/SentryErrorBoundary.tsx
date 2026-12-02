import * as React from 'react';
import { Box, Text } from '@anthropic/ink';
import { captureException } from 'src/utils/sentry.js';
import { logError } from 'src/utils/log.js';

interface Props {
  children: React.ReactNode;
  /** Optional label for identifying which component boundary caught the error */
  name?: string;
  /** Official 2.1.334 (#436) `iR`: custom fallback rendered when a child throws. */
  fallback?: React.ReactNode;
  /** Official 2.1.334 (#436) `iR`: reset error state whenever resetKey changes. */
  resetKey?: unknown;
  /** densable toast-stack AX/EX — optional host notify. */
  onError?: (error: Error, info: React.ErrorInfo) => void;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: React.ErrorInfo | null;
  resetKey: unknown;
}

export class SentryErrorBoundary extends React.Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null, errorInfo: null, resetKey: props.resetKey };
  }

  static getDerivedStateFromError(error: Error): Pick<State, 'hasError' | 'error'> {
    return { hasError: true, error };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    if (Object.is(props.resetKey, state.resetKey)) {
      return null;
    }
    return { hasError: false, error: null, errorInfo: null, resetKey: props.resetKey };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    this.setState({ errorInfo });

    // Log to stderr so the diagnostic info is visible even in production builds
    const boundary = this.props.name || 'SentryErrorBoundary';
    const lines = ['', `[ErrorBoundary:${boundary}] React rendering error caught`, `  Message: ${error.message}`];
    if (errorInfo.componentStack) {
      lines.push(`  Component stack:\n${errorInfo.componentStack}`);
    }
    try {
      if (this.props.fallback === undefined) {
        // eslint-disable-next-line no-console -- intentional stderr diagnostic output
        console.error(lines.join('\n'));
      }
      logError(error);
      captureException(error, {
        componentBoundary: boundary,
        componentStack: errorInfo.componentStack,
      });
    } catch {
      // Never allow reporting failures inside componentDidCatch to crash the UI
    }
    try {
      this.props.onError?.(error, errorInfo);
    } catch {
      // Never allow onError hook failures to crash the UI
    }
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback !== undefined) {
        return this.props.fallback;
      }
      const stackLines = this.state.errorInfo?.componentStack
        ?.split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .slice(0, 6);
      return (
        <Box flexDirection="column" paddingX={1} paddingY={1}>
          <Text color="error" bold>
            React Rendering Error
          </Text>
          <Text color="error">{this.state.error?.message}</Text>
          {this.props.name && <Text dimColor>Boundary: {this.props.name}</Text>}
          {stackLines && stackLines.length > 0 && <Text dimColor>{stackLines.join('\n')}</Text>}
        </Box>
      );
    }

    return this.props.children;
  }
}
