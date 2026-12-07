import React from 'react';
import type { CommandResultDisplay } from '../../commands.js';
import { DesktopHandoff } from '../../components/DesktopHandoff.js';
import type { LocalJSXCommandContext } from '../../types/command.js';

export async function call(
  onDone: (result?: string, options?: { display?: CommandResultDisplay }) => void,
  context?: LocalJSXCommandContext,
): Promise<React.ReactNode> {
  const messages = context?.messages;
  const hasConversationMessages =
    messages === undefined ? true : messages.some(m => m.type === 'user' || m.type === 'assistant');
  return <DesktopHandoff onDone={onDone} hasConversationMessages={hasConversationMessages} />;
}
