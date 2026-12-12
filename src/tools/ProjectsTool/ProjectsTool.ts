/**
 * Official 2.1.337 ProjectsTool (`chunk-gesw1ds7.js` & `tools-external.d.ts`).
 *
 * Read and write access to the session's attached claude.ai Project
 * (`project_info`, `project_read`, `project_search`, `project_write`,
 * `project_delete`, `project_memory_list`, `project_memory_read`) delegated
 * through an injectable per-`SessionHost` provider so diskless and
 * multi-tenant hosts never touch local disk unexpectedly.
 */

import { z } from 'zod/v4'
import {
  buildTool,
  type ToolDef,
  type ToolDeps,
  type ToolResultBlockParam,
} from 'src/Tool.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import { getBootstrapSessionHost, HostSlot } from 'src/utils/sessionHost.js'

export const PROJECTS_TOOL_NAME = 'Projects'

export const PROJECTS_METHODS = [
  'project_info',
  'project_read',
  'project_search',
  'project_write',
  'project_delete',
  'project_memory_list',
  'project_memory_read',
] as const

export type ProjectsToolMethod = (typeof PROJECTS_METHODS)[number]

const PROJECTS_TOOL_DESCRIPTION =
  "Read, search, write, and manage documents and memory in the session's attached claude.ai Project."

const PROJECTS_TOOL_PROMPT = [
  "Use this tool to interact with the session's attached claude.ai Project.",
  '- `method: "project_info"`: read project metadata, instructions, docs, and knowledge quota.',
  '- `method: "project_read"`: read a project document by `path`.',
  '- `method: "project_search"`: search project knowledge using `query` (optional `n` hits, 1-15, default 5).',
  '- `method: "project_write"`: write a project document at `path` with either `content` or `local_path` (mutually exclusive; optional `present_to_user`).',
  '- `method: "project_delete"`: delete a project document at `path`.',
  '- `method: "project_memory_list"`: list project memory files.',
  '- `method: "project_memory_read"`: read a project memory file by `path`.',
].join('\n')

const REQUIRED_FIELDS_BY_METHOD: Record<
  ProjectsToolMethod,
  readonly ('path' | 'query')[]
> = {
  project_info: [],
  project_read: ['path'],
  project_search: ['query'],
  project_write: ['path'],
  project_delete: ['path'],
  project_memory_list: [],
  project_memory_read: ['path'],
}

export function isReadOnlyProjectMethod(
  method: ProjectsToolMethod | undefined,
): boolean {
  return (
    method === 'project_info' ||
    method === 'project_read' ||
    method === 'project_search' ||
    method === 'project_memory_list' ||
    method === 'project_memory_read'
  )
}

function describeProjectsCall(input?: Partial<ProjectsToolInput>): string {
  switch (input?.method) {
    case 'project_info':
      return 'Read project info'
    case 'project_read':
      return input.path ? `Read ${input.path}` : 'Read project doc'
    case 'project_search':
      return input.query ? `Search "${input.query}"` : 'Search project'
    case 'project_write': {
      const target = input.path ?? '?'
      const source = input.local_path ? ` from ${input.local_path}` : ''
      return `Write ${target}${source}`
    }
    case 'project_delete':
      return input.path ? `Delete ${input.path}` : 'Delete project doc'
    case 'project_memory_list':
      return 'List project memory'
    case 'project_memory_read':
      return input.path
        ? `Read memory ${input.path}`
        : 'Read project memory file'
    default:
      return 'Project'
  }
}

const inputSchema = lazySchema(() =>
  z.strictObject({
    method: z.enum(PROJECTS_METHODS),
    path: z
      .string()
      .min(1)
      .optional()
      .describe(
        'project_read/project_write/project_delete: doc path. project_write: an existing path is replaced in place; a new bare filename (no "/") is namespaced to "claude/<name>". project_memory_read: memory file path as listed by project_memory_list.',
      ),
    content: z
      .string()
      .optional()
      .describe(
        'project_write: inline doc text. Mutually exclusive with local_path.',
      ),
    local_path: z
      .string()
      .min(1)
      .optional()
      .describe(
        'project_write: file path to upload directly. Mutually exclusive with content.',
      ),
    present_to_user: z
      .boolean()
      .optional()
      .describe(
        'project_write: true marks this doc as the file the user needs to see — the deliverable they asked for or must act on. Defaults to false; leave it unset for routine saves, notes, and bulk writes.',
      ),
    query: z
      .string()
      .min(1)
      .optional()
      .describe('project_search: knowledge-base query'),
    n: z
      .number()
      .int()
      .min(1)
      .max(15)
      .optional()
      .describe('project_search: number of hits (default 5)'),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>
export type ProjectsToolInput = z.infer<InputSchema>

const projectKnowledgeSchema = lazySchema(() =>
  z.object({
    knowledge_size: z.number(),
    max_knowledge_size: z.number(),
  }),
)

const projectSearchHitSchema = lazySchema(() =>
  z.object({
    name: z.string().optional(),
    doc_uuid: z.string().optional(),
    text: z.string().optional(),
    image_attached: z.boolean().optional(),
    page: z.number().optional(),
  }),
)

const projectSearchImageSchema = lazySchema(() =>
  z.object({
    content_id: z.string(),
    page: z.number().int().optional(),
    media_type: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
    data: z.string().min(1),
  }),
)

const outputSchema = lazySchema(() =>
  z.discriminatedUnion('method', [
    z.object({
      method: z.literal('project_info'),
      notice: z.string().optional(),
      name: z.string(),
      description: z.string(),
      instructions: z.string(),
      docs: z.array(
        z.object({
          path: z.string(),
          created_at: z.string().nullable(),
        }),
      ),
      files: z
        .array(
          z.object({
            path: z.string(),
            file_kind: z.string(),
            created_at: z.string().nullable(),
          }),
        )
        .optional(),
      sync_sources: z
        .array(
          z.object({
            type: z.string().nullable(),
            config: z.record(z.string(), z.unknown()),
          }),
        )
        .optional(),
      knowledge: projectKnowledgeSchema(),
    }),
    z.object({
      method: z.literal('project_read'),
      notice: z.string().optional(),
      path: z.string(),
      version: z.string().optional(),
      file_kind: z.string().optional(),
      content: z.string().optional(),
      local_file: z.string().optional(),
      size_bytes: z.number().optional(),
      created_at: z.string().nullable(),
    }),
    z.object({
      method: z.literal('project_search'),
      notice: z.string().optional(),
      rag: z.boolean(),
      hits: z.array(projectSearchHitSchema()).optional(),
      images: z.array(projectSearchImageSchema()).optional(),
      docs: z.array(z.string()).optional(),
    }),
    z.object({
      method: z.literal('project_write'),
      notice: z.string().optional(),
      path: z.string(),
      doc_uuid: z.string(),
      version: z.string().optional(),
      replaced: z.boolean(),
      present_to_user: z.boolean().optional(),
      local_path: z.string().optional(),
    }),
    z.object({
      method: z.literal('project_delete'),
      notice: z.string().optional(),
      path: z.string(),
      deleted: z.boolean(),
    }),
    z.object({
      method: z.literal('project_memory_list'),
      notice: z.string().optional(),
      files: z.array(
        z.object({
          path: z.string(),
          size_bytes: z.number(),
          updated_at: z.string().nullable(),
          truncated: z.boolean(),
        }),
      ),
      truncated: z.boolean(),
    }),
    z.object({
      method: z.literal('project_memory_read'),
      notice: z.string().optional(),
      path: z.string(),
      content: z.string().optional(),
      local_file: z.string().optional(),
      size_bytes: z.number(),
      updated_at: z.string().nullable(),
      truncated: z.boolean(),
    }),
  ]),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type ProjectsToolHit = z.infer<ReturnType<typeof projectSearchHitSchema>>
export type ProjectsToolOutput = z.infer<OutputSchema>

function emptyProjectsOutputForMethod(
  input: ProjectsToolInput,
): ProjectsToolOutput {
  switch (input.method) {
    case 'project_info':
      return {
        method: 'project_info',
        name: '',
        description: '',
        instructions: '',
        docs: [],
        knowledge: { knowledge_size: 0, max_knowledge_size: 0 },
      }
    case 'project_read':
      return {
        method: 'project_read',
        path: input.path ?? '',
        created_at: null,
      }
    case 'project_search':
      return {
        method: 'project_search',
        rag: false,
        hits: [],
      }
    case 'project_write':
      return {
        method: 'project_write',
        path: input.path ?? '',
        doc_uuid: '',
        replaced: false,
      }
    case 'project_delete':
      return {
        method: 'project_delete',
        path: input.path ?? '',
        deleted: false,
      }
    case 'project_memory_list':
      return {
        method: 'project_memory_list',
        files: [],
        truncated: false,
      }
    case 'project_memory_read':
      return {
        method: 'project_memory_read',
        path: input.path ?? '',
        size_bytes: 0,
        updated_at: null,
        truncated: false,
      }
  }
}

export type ProjectsToolProvider = (
  input: ProjectsToolInput,
  options: { signal: AbortSignal },
) => Promise<ProjectsToolOutput> | ProjectsToolOutput

const projectsToolProviderByHost = new HostSlot<{
  provider: ProjectsToolProvider | undefined
}>(() => ({ provider: undefined }))

export function registerProjectsToolProvider(
  provider: ProjectsToolProvider | undefined,
  host: object = getBootstrapSessionHost(),
): () => void {
  const slot = projectsToolProviderByHost.of(host)
  slot.provider = provider
  return () => {
    const current = projectsToolProviderByHost.peek(host)
    if (current && current.provider === provider) {
      current.provider = undefined
    }
  }
}

export function getProjectsToolProvider(
  host: object = getBootstrapSessionHost(),
): ProjectsToolProvider | undefined {
  return projectsToolProviderByHost.peek(host)?.provider
}

export function hasProjectsToolProvider(
  host: object = getBootstrapSessionHost(),
): boolean {
  return getProjectsToolProvider(host) !== undefined
}

export const ProjectsTool = buildTool({
  name: PROJECTS_TOOL_NAME,
  searchHint: "read and write the session's attached claude.ai project",
  backgrounding: 'never',
  maxResultSizeChars: 300_000,
  shouldDefer: false,

  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },

  async description(_input?: ProjectsToolInput, _options?: unknown) {
    return PROJECTS_TOOL_DESCRIPTION
  },
  async prompt(_options?: unknown) {
    return PROJECTS_TOOL_PROMPT
  },

  userFacingName(input?: Partial<ProjectsToolInput>) {
    return input?.method
      ? `Project: ${describeProjectsCall(input)}`
      : PROJECTS_TOOL_NAME
  },

  isEnabled() {
    return (
      isEnvTruthy(process.env.CLAUDE_CODE_PROJECTS_SESSION) ||
      Boolean(process.env.CLAUDE_PROJECT_UUID) ||
      hasProjectsToolProvider()
    )
  },

  isReadOnly(input?: ProjectsToolInput) {
    return isReadOnlyProjectMethod(input?.method)
  },
  isDestructive(input?: ProjectsToolInput) {
    return (
      input?.method === 'project_write' || input?.method === 'project_delete'
    )
  },
  isConcurrencySafe(_input?: ProjectsToolInput) {
    return false
  },

  toAutoClassifierInput(input: ProjectsToolInput) {
    return describeProjectsCall(input)
  },

  renderToolUseMessage(input: Partial<ProjectsToolInput>) {
    return describeProjectsCall(input)
  },

  mapToolResultToToolResultBlockParam(
    output: ProjectsToolOutput,
    toolUseID: string,
  ): ToolResultBlockParam {
    return {
      type: 'tool_result',
      tool_use_id: toolUseID,
      content: JSON.stringify(output),
    }
  },

  create(deps: ToolDeps) {
    return {
      async validateInput(input: ProjectsToolInput) {
        const missing = REQUIRED_FIELDS_BY_METHOD[input.method].filter(
          field => {
            const value = input[field]
            return value === undefined || value.trim() === ''
          },
        )
        if (missing.length > 0) {
          return {
            result: false as const,
            message: `${input.method} requires: ${missing.join(', ')}.`,
            errorCode: 1,
          }
        }
        if (input.method === 'project_write') {
          const sources = [input.content, input.local_path].filter(
            v => v !== undefined,
          )
          if (sources.length !== 1) {
            return {
              result: false as const,
              message:
                'project_write requires exactly one of "content" or "local_path".',
              errorCode: 1,
            }
          }
        }
        return { result: true as const }
      },

      async checkPermissions(input: ProjectsToolInput) {
        return {
          behavior: 'allow' as const,
          updatedInput: input,
        }
      },

      async call(input: ProjectsToolInput, callCtx) {
        const providerHost = deps.session?.host ?? getBootstrapSessionHost()
        const provider = getProjectsToolProvider(providerHost)
        if (!provider) {
          throw new Error(
            'Projects tool is unavailable: no Projects provider is registered for this session.',
          )
        }
        const rawResult = await provider(input, {
          signal: callCtx.signal,
        })
        if (!rawResult || typeof rawResult !== 'object') {
          return {
            data: emptyProjectsOutputForMethod(input),
          }
        }
        if (
          rawResult.method === 'project_search' &&
          input.n !== undefined &&
          Array.isArray(rawResult.hits)
        ) {
          return {
            data: {
              ...rawResult,
              hits: rawResult.hits.slice(0, input.n),
            },
          }
        }
        return {
          data: rawResult,
        }
      },
    }
  },
} satisfies ToolDef<InputSchema, ProjectsToolOutput>)
