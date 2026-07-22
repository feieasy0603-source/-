import type { DomainAsset } from '../../domain/types'

export function dnsEligibilityReason(domain: DomainAsset): string | undefined {
  if (domain.sourceProvider !== 'aliyun') return '该域名不属于阿里云导入来源'
  if (domain.sourceStatus === 'disabled') return '所属阿里云账号已停用'
  if (domain.sourceStatus !== 'connected') return '所属阿里云账号异常'
  return undefined
}

export function dnsEligibleDomains(domains: DomainAsset[], allowedDomainIds?: string[]) {
  return domains.filter(domain => (!allowedDomainIds || allowedDomainIds.includes(domain.id)) && !dnsEligibilityReason(domain))
}
