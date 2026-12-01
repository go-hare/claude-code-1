/**
 * Re-export barrel for `/add-dir` validation helpers.
 * Implementation lives in `src/utils/addDirValidation.ts`.
 */
export {
  type AddDirectoryResult,
  addDirHelpMessage,
  folderToTrustBeforeAdding,
  type UntrustedAddedFolder,
  untrustedAddedFolder,
  validateDirectoryForWorkspace,
  zk,
} from '../../utils/addDirValidation.js'
