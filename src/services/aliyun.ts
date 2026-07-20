import type { SyncedDomain } from '../domain/types'

export async function syncAliyunDomains(): Promise<SyncedDomain[]> {
  await new Promise(resolve => window.setTimeout(resolve, 900))
  return [
    { remoteId: 'ali-1', name: 'nimbus.cn' },
    { remoteId: 'ali-2', name: 'mintdesk.cn' },
    { remoteId: 'ali-3', name: 'orbitbox.cn' },
    { remoteId: 'ali-4', name: 'inkbyte.cn' },
    { remoteId: 'ali-5', name: 'tealops.cn' },
    { remoteId: 'ali-6', name: 'northdns.cn' },
    { remoteId: 'ali-7', name: 'framehub.cn' },
    { remoteId: 'ali-8', name: 'cloudnote.cn' },
    { remoteId: 'ali-9', name: 'atlasdns.cn' },
  ]
}

