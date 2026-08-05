export interface RoutePage { page: number; pageSize: number; offset: number }

function positiveInteger(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

export function requestedPage(query: Record<string, unknown>): RoutePage {
  const page = Math.min(10_000, positiveInteger(query.page, 1))
  const pageSize = Math.min(100, positiveInteger(query.pageSize, 25))
  return { page, pageSize, offset: (page - 1) * pageSize }
}

export function routePageResult<T>(items: T[], page: RoutePage, total: number) {
  return { items, page: page.page, pageSize: page.pageSize, total, totalPages: Math.max(1, Math.ceil(total / page.pageSize)) }
}
