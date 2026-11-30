import type { UseAgentViewActionsParams } from './types.js';
import { useAgentViewDispatch } from './useAgentViewDispatch.js';
import { useAgentViewRowActions } from './useAgentViewRowActions.js';

export function useAgentViewActions(p: UseAgentViewActionsParams) {
  const dispatch = useAgentViewDispatch(p);
  const rowActions = useAgentViewRowActions(p);
  return {
    ...dispatch,
    ...rowActions,
  };
}
