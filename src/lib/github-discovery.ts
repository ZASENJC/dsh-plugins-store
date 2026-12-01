import {
  normalizeTopic,
  classifyRepository,
} from './classification'
import type { GitHubRepository } from './catalog'

export type SearchRepository = GitHubRepository

export const DISCOVERY_QUERY = 'topic:dsh-plugin topic:deepseek-harness archived:false fork:false'
export const SEARCH_PAGE_SIZE = 100
export const MAX_RESULTS_PER_QUERY = 1_000

const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_PAGE_CONCURRENCY = 3
const HISTORICAL_DATE_START = '2008-01-01'
const ECOSYSTEM_EPOCH_YEAR = 2026
const RECENT_PARTITION_MONTHS = 2

export interface SearchPartition {
  createdStart?: string
  createdEnd?: string
  starsStart?: number
  starsEnd?: number
}

export interface SearchPage {
  total_count: number
  incomplete_results: boolean
  items: SearchRepository[]
}

export interface SearchRequestOptions {
  sort: 'stars'
  order: 'asc' | 'desc'
}

export type SearchPageFetcher = (
  page: number,
  partition: SearchPartition,
  request: SearchRequestOptions,
) => Promise<SearchPage>

export interface FetchAllSearchOptions {
  maxResultsPerQuery?: number
  pageSize?: number
  maxAttempts?: number
  pageConcurrency?: number
  initialDateStart?: string
  initialDateEnd?: string
}

export interface FetchAllSearchResult {
  repositories: SearchRepository[]
  allRepositories: SearchRepository[]
  reportedByGitHub: number
}

export function buildSearchQuery(
  page: number,
  partition: SearchPartition = {},
  request: SearchRequestOptions = { sort: 'stars', order: 'desc' },
): URLSearchParams {
  const qualifiers = [DISCOVERY_QUERY]
  if (partition.createdStart && partition.createdEnd) {
    qualifiers.push(`created:${partition.createdStart}..${partition.createdEnd}`)
  }
  if (partition.starsStart !== undefined && partition.starsEnd !== undefined) {
    qualifiers.push(`stars:${partition.starsStart}..${partition.starsEnd}`)
  }

  return new URLSearchParams({
    q: qualifiers.join(' '),
    sort: request.sort,
    order: request.order,
    per_page: String(SEARCH_PAGE_SIZE),
    page: String(page),
  })
}

export function filterEligibleRepositories(repositories: SearchRepository[]): SearchRepository[] {
  return repositories.filter((repository) => {
    const topics = new Set(repository.topics.map(normalizeTopic))
    if (!topics.has('dsh-plugin') || !topics.has('deepseek-harness')) return false
    if (repository.archived || repository.fork) return false

    const classification = classifyRepository({
      fullName: repository.full_name,
      name: repository.name,
      description: repository.description ?? '',
      topics: repository.topics,
    })
    return classification.projectType !== 'application'
  })
}

function dateToDay(date: string): number {
  const day = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(day)) throw new Error(`GitHub Search 日期分片无效：${date}`)
  return day
}

function dayToDate(day: number): string {
  return new Date(day).toISOString().slice(0, 10)
}

function nextDay(date: string): string {
  return dayToDate(dateToDay(date) + 24 * 60 * 60 * 1000)
}

function splitDatePartition(partition: SearchPartition): [SearchPartition, SearchPartition] | null {
  if (!partition.createdStart || !partition.createdEnd) return null
  const start = dateToDay(partition.createdStart)
  const end = dateToDay(partition.createdEnd)
  if (start >= end) return null
  const midpoint = start + Math.floor((end - start) / (2 * 24 * 60 * 60 * 1000)) * 24 * 60 * 60 * 1000
  return [
    { ...partition, createdEnd: dayToDate(midpoint) },
    { ...partition, createdStart: nextDay(dayToDate(midpoint)) },
  ]
}

function splitStarsPartition(partition: SearchPartition): [SearchPartition, SearchPartition] | null {
  if (partition.starsStart === undefined || partition.starsEnd === undefined) return null
  if (partition.starsStart >= partition.starsEnd) return null
  const midpoint = Math.floor((partition.starsStart + partition.starsEnd) / 2)
  return [
    { ...partition, starsEnd: midpoint },
    { ...partition, starsStart: midpoint + 1 },
  ]
}

function defaultHistoricalDateEnd(now = new Date()): string {
  const tomorrowUtc = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  )).toISOString().slice(0, 10)
  return tomorrowUtc >= `${ECOSYSTEM_EPOCH_YEAR}-01-01` ? tomorrowUtc : `${ECOSYSTEM_EPOCH_YEAR}-12-31`
}

function monthEndDate(year: number, month: number): string {
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
}

export function buildHistoricalDatePartitions(
  startDate = HISTORICAL_DATE_START,
  endDate = defaultHistoricalDateEnd(),
): SearchPartition[] {
  const startYear = Number(startDate.slice(0, 4))
  const endYear = Number(endDate.slice(0, 4))
  if (!Number.isInteger(startYear) || !Number.isInteger(endYear) || startYear > endYear || startDate > endDate) {
    throw new Error(`GitHub Search 日期分片范围无效：${startDate}..${endDate}`)
  }

  const partitions: SearchPartition[] = []
  const preEpochEnd = `${ECOSYSTEM_EPOCH_YEAR - 1}-12-31`
  if (startDate <= preEpochEnd) {
    partitions.push({
      createdStart: startDate,
      createdEnd: endDate < preEpochEnd ? endDate : preEpochEnd,
    })
  }

  const activeStartYear = Math.max(startYear, ECOSYSTEM_EPOCH_YEAR)
  for (let year = activeStartYear; year <= endYear; year += 1) {
    for (let month = 1; month <= 12; month += RECENT_PARTITION_MONTHS) {
      const chunkStart = `${year}-${String(month).padStart(2, '0')}-01`
      const chunkEnd = monthEndDate(year, Math.min(12, month + RECENT_PARTITION_MONTHS - 1))
      const clampedStart = chunkStart < startDate ? startDate : chunkStart
      const clampedEnd = chunkEnd > endDate ? endDate : chunkEnd
      if (clampedStart > clampedEnd) continue
      partitions.push({
        createdStart: clampedStart,
        createdEnd: clampedEnd,
      })
    }
  }
  return partitions
}

function assertComplete(response: SearchPage): void {
  if (response.incomplete_results) throw new Error('GitHub Search 返回 incomplete_results')
}

async function getStarsBounds(
  fetcher: SearchPageFetcher,
  partition: SearchPartition,
): Promise<{ start: number; end: number }> {
  const [fewest, most] = await Promise.all([
    fetcher(1, partition, { sort: 'stars', order: 'asc' }),
    fetcher(1, partition, { sort: 'stars', order: 'desc' }),
  ])
  assertComplete(fewest)
  assertComplete(most)
  if (fewest.items.length === 0 || most.items.length === 0) {
    throw new Error('GitHub Search 无法确定 star 分片边界')
  }
  return {
    start: fewest.items[0].stargazers_count,
    end: most.items[0].stargazers_count,
  }
}

async function collectPartition(
  fetcher: SearchPageFetcher,
  partition: SearchPartition,
  firstPage: SearchPage,
  firstRequest: SearchRequestOptions,
  maxResultsPerQuery: number,
  pageSize: number,
  pageConcurrency: number,
  initialDatePartitions: SearchPartition[],
): Promise<SearchRepository[]> {
  assertComplete(firstPage)
  if (firstPage.total_count === 0) return []
  if (firstPage.total_count > maxResultsPerQuery) {
    let children: SearchPartition[] | null = splitDatePartition(partition)
    if (children === null && !partition.createdStart && !partition.createdEnd) {
      children = initialDatePartitions.length === 1
        ? splitDatePartition(initialDatePartitions[0])
        : initialDatePartitions
    }
    if (children === null) children = splitStarsPartition(partition)
    if (children === null && partition.starsStart === undefined) {
      const bounds = await getStarsBounds(fetcher, partition)
      children = splitStarsPartition({
        ...partition,
        starsStart: bounds.start,
        starsEnd: bounds.end,
      })
    }
    if (children === null) {
      throw new Error(
        `GitHub Search 分片仍超过 ${maxResultsPerQuery} 条且无法继续拆分：${firstPage.total_count}`,
      )
    }

    const repositories: SearchRepository[] = []
    for (const child of children) {
      const childPage = await fetcher(1, child, { sort: 'stars', order: 'desc' })
      repositories.push(...await collectPartition(
        fetcher,
        child,
        childPage,
        { sort: 'stars', order: 'desc' },
        maxResultsPerQuery,
        pageSize,
        pageConcurrency,
        initialDatePartitions,
      ))
    }
    return repositories
  }

  const repositories = [...firstPage.items]
  const pageCount = Math.ceil(firstPage.total_count / pageSize)
  if (pageCount <= 1) return repositories

  const remainingPages = Array.from({ length: pageCount - 1 }, (_, index) => index + 2)
  const pageResults: SearchRepository[][] = Array.from({ length: remainingPages.length }, () => [])
  let cursor = 0
  const workerCount = Math.max(1, Math.min(pageConcurrency, remainingPages.length))

  async function worker() {
    while (cursor < remainingPages.length) {
      const slot = cursor
      cursor += 1
      const page = remainingPages[slot]
      const response = await fetcher(page, partition, firstRequest)
      assertComplete(response)
      pageResults[slot] = response.items
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  for (const items of pageResults) {
    repositories.push(...items)
  }
  return repositories
}

export async function fetchAllSearchRepositories(
  fetcher: SearchPageFetcher,
  options: FetchAllSearchOptions = {},
): Promise<FetchAllSearchResult> {
  const maxResultsPerQuery = options.maxResultsPerQuery ?? MAX_RESULTS_PER_QUERY
  const pageSize = options.pageSize ?? SEARCH_PAGE_SIZE
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const pageConcurrency = options.pageConcurrency ?? DEFAULT_PAGE_CONCURRENCY
  const initialDatePartitions = options.initialDateStart && options.initialDateEnd
    ? [{ createdStart: options.initialDateStart, createdEnd: options.initialDateEnd }]
    : buildHistoricalDatePartitions()
  let lastError: unknown

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const rootPartition: SearchPartition = {}
      const rootPage = await fetcher(1, rootPartition, { sort: 'stars', order: 'desc' })
      const reportedByGitHub = rootPage.total_count
      const repositories = await collectPartition(
        fetcher,
        rootPartition,
        rootPage,
        { sort: 'stars', order: 'desc' },
        maxResultsPerQuery,
        pageSize,
        pageConcurrency,
        initialDatePartitions,
      )
      const uniqueRepositories = new Map<number, SearchRepository>()
      for (const repository of repositories) uniqueRepositories.set(repository.id, repository)
      const allRepositories = [...uniqueRepositories.values()].filter((repository) => (
        !repository.archived && !repository.fork
      ))
      return {
        repositories: filterEligibleRepositories(allRepositories),
        allRepositories,
        reportedByGitHub,
      }
    } catch (error) {
      lastError = error
      if (!(error instanceof Error) || !error.message.includes('incomplete_results')) throw error
    }
  }

  throw new Error(`GitHub Search 连续 ${maxAttempts} 轮仍不完整：${String(lastError)}`)
}
