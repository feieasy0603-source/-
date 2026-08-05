import { describe, expect, it, vi } from 'vitest'

const { effectDependencies } = vi.hoisted(() => ({ effectDependencies: [] as unknown[][] }))

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useEffect: (_effect: () => void | (() => void), dependencies?: readonly unknown[]) => { effectDependencies.push([...(dependencies ?? [])]) },
    useMemo: <T,>(factory: () => T) => factory(),
    useRef: <T,>(initialValue: T) => ({ current: initialValue }),
    useState: <T,>(initialValue: T) => [initialValue, vi.fn()] as [T, (value: T) => void],
  }
})

import { AdminGrants } from './AdminGrants'

describe('AdminGrants search', () => {
  it('does not use callback identity as a search trigger', () => {
    effectDependencies.splice(0)

    AdminGrants({ grants: [], onSearch: vi.fn(), onAction: async () => undefined })
    AdminGrants({ grants: [], onSearch: vi.fn(), onAction: async () => undefined })

    expect(effectDependencies).toEqual([[''], ['']])
  })
})
