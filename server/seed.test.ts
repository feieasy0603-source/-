import { describe, expect, it } from 'vitest'
import { seedPlanRows } from './seed.js'

describe('database seed data', () => {
  it('defines stable unique plan keys for idempotent inserts', () => {
    const first = seedPlanRows()
    const second = seedPlanRows()
    expect(first.map(plan => plan.kind)).toEqual(['subdomain', 'root'])
    expect(new Set(first.map(plan => plan.kind)).size).toBe(first.length)
    expect(second).toEqual(first)
  })
})
