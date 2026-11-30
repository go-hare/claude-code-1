export type CreateOutput = {
  id: string
  humanSchedule: string
  recurring: boolean
  durable?: boolean
  nextFireAt?: number
}

export type DeleteOutput = {
  id: string
}

export type ListOutput = {
  jobs: Array<{
    id: string
    cron: string
    humanSchedule: string
    prompt: string
    recurring?: boolean
    durable?: boolean
  }>
}
