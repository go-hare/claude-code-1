import { DialogIdContext } from '@anthropic/ink'

/**
 * Official 2.1.328 `Nfe` (@307400470): alias to `@anthropic/ink`'s shared
 * `DialogIdContext` so `useWantEveryKey` (`DD`) and nested `<DialogWait />`
 * (inside `<Dialog>` / `<PermissionDialog>`) see the active DialogHost id
 * and avoid double-gating.
 */
export const CurrentDialogIdContext = DialogIdContext
