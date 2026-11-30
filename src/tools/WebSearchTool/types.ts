export type { WebSearchProgress } from 'src/types/tools.js'

export type SearchResult = {
  tool_use_id: string
  content: Array<{
    title: string
    url: string
    snippet?: string
  }>
}

export type Output = {
  query: string
  results: Array<SearchResult | string>
  durationSeconds: number
}
