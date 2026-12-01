/**
 * densable `zXt` retry row + `Zt`/`bhr` idle chrome.
 * Pure helpers & `leftoverZxt` live in `src/utils/leftoverZxtCore.tsx`.
 */
import * as React from 'react';
import { Box } from '@anthropic/ink';
import {
  DEFAULT_LOW_PRIORITY_WAIT_BANNER,
  LEFTOVER_BHR_CONN_MIN,
  LEFTOVER_BHR_GAP,
  LEFTOVER_BHR_IDLE_MIN,
  LEFTOVER_BHR_PAD_LEFT,
  LEFTOVER_ZXT_API_ERROR,
  leftoverBhrConnLabel,
  leftoverBhrIdleBudget,
  leftoverLowPriorityWaitBanner,
  leftoverZxt,
  leftoverZxtRateLimitLabel,
  leftoverZxtResetsAtSuffix,
  leftoverZxtRetryTitle,
} from '../../utils/leftoverZxtCore.js';

export {
  DEFAULT_LOW_PRIORITY_WAIT_BANNER,
  LEFTOVER_BHR_CONN_MIN,
  LEFTOVER_BHR_GAP,
  LEFTOVER_BHR_IDLE_MIN,
  LEFTOVER_BHR_PAD_LEFT,
  LEFTOVER_ZXT_API_ERROR,
  leftoverBhrConnLabel,
  leftoverBhrIdleBudget,
  leftoverLowPriorityWaitBanner,
  leftoverZxt,
  leftoverZxtRateLimitLabel,
  leftoverZxtResetsAtSuffix,
  leftoverZxtRetryTitle,
};

/**
 * Official 2.1.328 `b2t` (`chunk@307641741.js:17352`) unified retry banner
 * component for spinner and tool-progress (e.g. WebSearch) retry states.
 */
export function RetryBanner({ status, columns }: { status: unknown; columns: number }): React.ReactNode {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const content = leftoverZxt({ status, columns, now });
  if (!content) return null;
  return (
    <Box flexDirection="row" flexWrap="wrap">
      {content}
    </Box>
  );
}
