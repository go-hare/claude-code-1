import type { ComponentType, ReactNode } from 'react'

export type PluginCodeBlockSiteProps = {
  requestId: string
  code: string
  language?: string
  children: ReactNode
}

export type PluginAskSiteProps = {
  tool: string
  input: unknown
  toolUseId: string
  reason?: string
}

export type PluginCommandRowSiteProps = {
  command: { name: string; description?: string; source?: string }
  children: ReactNode
}

export type PluginPlaceholderSiteProps = {
  sessionId: string
  defaultText: string | null
  onPlaceholder?: (text: string | null) => void
}

export type PluginNamedRowSiteProps = {
  row: { uuid: string; name: string; text: string; data?: unknown }
}

export type RegisteredPluginUiSites = {
  CodeBlock: ComponentType<PluginCodeBlockSiteProps> | null
  Ask: ComponentType<PluginAskSiteProps> | null
  CommandRow: ComponentType<PluginCommandRowSiteProps> | null
  Placeholder: ComponentType<PluginPlaceholderSiteProps> | null
  NamedRow: ComponentType<PluginNamedRowSiteProps> | null
}

const registry: RegisteredPluginUiSites = {
  CodeBlock: null,
  Ask: null,
  CommandRow: null,
  Placeholder: null,
  NamedRow: null,
}

export function registerPluginUiSites(
  sites: Partial<RegisteredPluginUiSites>,
): void {
  if (sites.CodeBlock !== undefined) registry.CodeBlock = sites.CodeBlock
  if (sites.Ask !== undefined) registry.Ask = sites.Ask
  if (sites.CommandRow !== undefined) registry.CommandRow = sites.CommandRow
  if (sites.Placeholder !== undefined) registry.Placeholder = sites.Placeholder
  if (sites.NamedRow !== undefined) registry.NamedRow = sites.NamedRow
}

export function getPluginCodeBlockSite(): ComponentType<PluginCodeBlockSiteProps> | null {
  return registry.CodeBlock
}

export function getPluginAskSite(): ComponentType<PluginAskSiteProps> | null {
  return registry.Ask
}

export function getPluginCommandRowSite(): ComponentType<PluginCommandRowSiteProps> | null {
  return registry.CommandRow
}

export function getPluginPlaceholderSite(): ComponentType<PluginPlaceholderSiteProps> | null {
  return registry.Placeholder
}

export function getPluginNamedRowSite(): ComponentType<PluginNamedRowSiteProps> | null {
  return registry.NamedRow
}
