import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AliyunAccount, AliyunZoneChoice, ImportDomainsResult } from '../../domain/types'
import { ImportDomainsModal } from './AdminDomains'
import { acceptsZoneResponse, formatImportIssues, mutateThenRefresh, remainingSelectedZoneIds } from './accountSelection'

const account: AliyunAccount = { id: 'account-1', name: '生产账号', status: 'connected', maskedAccessKeyId: 'LTAI****1234', dnsManagementAvailable: true, domainCount: 0 }
const zones: AliyunZoneChoice[] = [
  { remoteId: 'zone-1', name: 'example.com', state: 'eligible' },
  { remoteId: 'zone-2', name: 'taken.com', state: 'eligible' },
]

describe('account selection safeguards', () => {
  it('accepts only the latest zone-list request token', () => {
    expect(acceptsZoneResponse(1, 2)).toBe(false)
    expect(acceptsZoneResponse(2, 2)).toBe(true)
    expect(acceptsZoneResponse(2, 3)).toBe(false)
  })

  it('formats every partial import issue with the conflicting owner', () => {
    const result: ImportDomainsResult = {
      imported: ['example.com'],
      reconnected: [],
      restored: [],
      alreadyImported: ['taken.com'],
      conflicts: [{ remoteId: 'zone-3', name: 'conflict.com', sourceName: '共享账号' }],
    }

    expect(formatImportIssues(result, zones)).toEqual([
      'taken.com：已导入',
      'conflict.com：已由共享账号导入',
    ])
  })

  it('removes completed zone IDs while retaining failed selections from name-shaped results', () => {
    const result: ImportDomainsResult = {
      imported: ['example.com'],
      reconnected: [],
      restored: [],
      alreadyImported: ['taken.com'],
      conflicts: [],
    }

    expect([...remainingSelectedZoneIds(new Set(['zone-1', 'zone-2']), result, zones)]).toEqual(['zone-2'])
  })

  it('keeps a successful mutation resolved when its refresh fails', async () => {
    const mutation = vi.fn().mockResolvedValue('created')
    const refresh = vi.fn().mockRejectedValue(new Error('列表暂不可用'))

    await expect(mutateThenRefresh(mutation, refresh)).resolves.toEqual({ result: 'created', refreshError: new Error('列表暂不可用') })
    expect(mutation).toHaveBeenCalledOnce()
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('renders a mobile current-page select-all checkbox outside the hidden table header', () => {
    const html = renderToStaticMarkup(<ImportDomainsModal account={account} zones={zones} loading={false} error="" onClose={() => undefined} onImport={async () => ({ imported: [], reconnected: [], restored: [], alreadyImported: [], conflicts: [] })} />)

    expect(html).toContain('mobile-page-select')
    expect(html).toContain('选择本页可导入域名')
    expect(html).toContain('已选择 0 个域名')
  })
})
