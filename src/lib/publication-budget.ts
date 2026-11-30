/**
 * Hard ceiling from deploy/server/dsh-plugins-store-receive.
 * The receiver sets `ulimit -f` to 128 MiB and kills oversized uploads with
 * SIGXFSZ (exit 153). It also rejects more than 10_000 archive entries or
 * 512 MiB extracted, and keeps three releases on disk.
 *
 * GitHub-hosted ubuntu-latest gives about 14 GB disk and 7 GB RAM. The
 * receiver upload timeout is 300s, so the compressed tarball must stay well
 * below the 128 MiB file-size trap.
 *
 * Publication caps target ~60-75% of those limits so star history, extra
 * routes, and HTML growth cannot silently cross SIGXFSZ.
 */
export const DEPLOY_MAX_ARCHIVE_BYTES = 128 * 1024 * 1024
export const DEPLOY_MAX_EXTRACTED_BYTES = 512 * 1024 * 1024
export const DEPLOY_MAX_ARCHIVE_ENTRIES = 10_000
export const DEPLOY_UPLOAD_TIMEOUT_SECONDS = 300

export const PUBLISH_COMPRESSED_BUDGET_BYTES = Math.floor(DEPLOY_MAX_ARCHIVE_BYTES * 0.75)
export const PUBLISH_EXTRACTED_BUDGET_BYTES = Math.floor(DEPLOY_MAX_EXTRACTED_BYTES * 0.75)
export const PUBLISH_FILE_BUDGET = 6_000

export const MAX_PUBLISHED_REPOSITORIES = 5_000
export const MAX_PUBLISHED_TOPICS = 400
export const MAX_TOPIC_PAGE_ITEMS = 120
export const DISCOVERY_PUBLICATION_RATIO = 0.15
const DISCOVERY_RESERVE_MIN_LIMIT = 20

export interface PublicationRankInput {
  repositoryId: number
  stars: number
  pushedAt: string
  verified: boolean
  validationOverall?: string
  validation?: {
    overall?: string
  }
}

export interface PublishTreeMeasurement {
  files: number
  uncompressedBytes: number
  compressedBytes?: number
  archiveEntries?: number
}

function normalizeLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined || !Number.isFinite(limit) || limit < 0) return fallback
  return Math.floor(limit)
}

function resolveValidationOverall(entry: PublicationRankInput): string | undefined {
  return entry.validationOverall ?? entry.validation?.overall
}

function discoveryQualityTier(entry: PublicationRankInput): number {
  const overall = resolveValidationOverall(entry)
  if (overall === 'security-review') return 0
  if (
    overall === 'check-failed'
    || overall === 'sandbox-failed'
    || overall === 'unrecognized'
    || overall === 'not-applicable'
  ) {
    return 1
  }
  if (overall === 'expired') return 3
  return 2
}

function compareByPopularityAndFreshness(
  left: PublicationRankInput,
  right: PublicationRankInput,
): number {
  const starDelta = right.stars - left.stars
  if (starDelta !== 0) return starDelta
  const leftPushed = Date.parse(left.pushedAt)
  const rightPushed = Date.parse(right.pushedAt)
  const leftTime = Number.isFinite(leftPushed) ? leftPushed : 0
  const rightTime = Number.isFinite(rightPushed) ? rightPushed : 0
  if (rightTime !== leftTime) return rightTime - leftTime
  return left.repositoryId - right.repositoryId
}

function compareHealthyDiscovery(
  left: PublicationRankInput,
  right: PublicationRankInput,
): number {
  const starDelta = right.stars - left.stars
  if (starDelta !== 0) return starDelta
  const tierDelta = discoveryQualityTier(right) - discoveryQualityTier(left)
  if (tierDelta !== 0) return tierDelta
  return compareByPopularityAndFreshness(left, right)
}

function compareFallbackDiscovery(
  left: PublicationRankInput,
  right: PublicationRankInput,
): number {
  const tierDelta = discoveryQualityTier(right) - discoveryQualityTier(left)
  if (tierDelta !== 0) return tierDelta
  return compareByPopularityAndFreshness(left, right)
}

export function comparePublicationRank(
  left: PublicationRankInput,
  right: PublicationRankInput,
): number {
  const verifiedDelta = Number(right.verified) - Number(left.verified)
  if (verifiedDelta !== 0) return verifiedDelta
  if (!left.verified && !right.verified) {
    const leftTier = discoveryQualityTier(left)
    const rightTier = discoveryQualityTier(right)
    const leftHealthy = leftTier >= 2 ? 1 : 0
    const rightHealthy = rightTier >= 2 ? 1 : 0
    if (rightHealthy !== leftHealthy) return rightHealthy - leftHealthy
    if (leftHealthy === 0 && rightTier !== leftTier) return rightTier - leftTier
  }
  return compareByPopularityAndFreshness(left, right)
}

export function selectPublishedByRank<T extends PublicationRankInput>(
  entries: readonly T[],
  limit = MAX_PUBLISHED_REPOSITORIES,
): T[] {
  const max = normalizeLimit(limit, MAX_PUBLISHED_REPOSITORIES)
  if (max === 0 || entries.length === 0) return []
  if (entries.length <= max || max < DISCOVERY_RESERVE_MIN_LIMIT) {
    return [...entries].sort(comparePublicationRank).slice(0, max)
  }

  const verifiedPool: T[] = []
  const healthyDiscoveryPool: T[] = []
  const fallbackDiscoveryPool: T[] = []

  for (const entry of entries) {
    if (entry.verified) {
      verifiedPool.push(entry)
    } else if (discoveryQualityTier(entry) >= 2) {
      healthyDiscoveryPool.push(entry)
    } else {
      fallbackDiscoveryPool.push(entry)
    }
  }

  verifiedPool.sort(compareByPopularityAndFreshness)
  healthyDiscoveryPool.sort(compareHealthyDiscovery)
  fallbackDiscoveryPool.sort(compareFallbackDiscovery)

  // Reserve a bounded slice for high-star newly updated (expired) or pending
  // discovery projects so active repositories do not vanish whenever verified
  // count exceeds the publication ceiling. Failed or quarantined entries never
  // displace verified entries.
  const discoveryReserve = Math.floor(max * DISCOVERY_PUBLICATION_RATIO)
  const reservedDiscovery = healthyDiscoveryPool.slice(0, discoveryReserve)
  const remainingDiscovery = healthyDiscoveryPool.slice(reservedDiscovery.length)
  const selectedVerified = verifiedPool.slice(0, Math.max(0, max - reservedDiscovery.length))

  const selected: T[] = [...selectedVerified, ...reservedDiscovery]
  if (selected.length < max && remainingDiscovery.length > 0) {
    selected.push(...remainingDiscovery.slice(0, max - selected.length))
  }
  if (selected.length < max && fallbackDiscoveryPool.length > 0) {
    selected.push(...fallbackDiscoveryPool.slice(0, max - selected.length))
  }

  return selected.sort(comparePublicationRank)
}

export function selectPublishedTopics(
  entries: readonly { topics?: readonly string[] }[],
  limit = MAX_PUBLISHED_TOPICS,
): string[] {
  const max = normalizeLimit(limit, MAX_PUBLISHED_TOPICS)
  const counts = new Map<string, number>()
  for (const entry of entries) {
    for (const topic of new Set(entry.topics ?? [])) {
      if (!topic) continue
      counts.set(topic, (counts.get(topic) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .sort(([leftTopic, leftCount], [rightTopic, rightCount]) => (
      rightCount - leftCount || leftTopic.localeCompare(rightTopic)
    ))
    .slice(0, max)
    .map(([topic]) => topic)
}

export function assertFitsDeployBudget(measurement: PublishTreeMeasurement): void {
  if (measurement.files > PUBLISH_FILE_BUDGET) {
    throw new Error(
      `Generated site exceeds the file publication budget: ${measurement.files} > ${PUBLISH_FILE_BUDGET}`,
    )
  }
  if (
    measurement.archiveEntries !== undefined
    && measurement.archiveEntries > PUBLISH_FILE_BUDGET
  ) {
    throw new Error(
      `Generated site exceeds the archive entry publication budget: ${measurement.archiveEntries} > ${PUBLISH_FILE_BUDGET}`,
    )
  }
  if (measurement.uncompressedBytes > PUBLISH_EXTRACTED_BUDGET_BYTES) {
    throw new Error(
      `Generated site exceeds the extracted publication budget: ${measurement.uncompressedBytes} > ${PUBLISH_EXTRACTED_BUDGET_BYTES}`,
    )
  }
  if (
    measurement.compressedBytes !== undefined
    && measurement.compressedBytes > PUBLISH_COMPRESSED_BUDGET_BYTES
  ) {
    throw new Error(
      `Generated site exceeds the compressed publication budget: ${measurement.compressedBytes} > ${PUBLISH_COMPRESSED_BUDGET_BYTES}`,
    )
  }
}
