/**
 * Soft-coordination Hub Collision Tracker for concurrent Workers modifying the same Top PageRank Hubs.
 * Emits non-blocking warnings & transcripts without locking or stalling worker slots.
 */
import { resolve } from 'node:path'

export interface HubCollision {
  readonly hubPath: string
  readonly otherTicketIds: string[]
}

export interface HubCollisionGuardPort {
  record(repoDir: string, ticketId: string, hubPaths: readonly string[]): HubCollision[]
  release(ticketId: string): void
  notifyCollision?(ticketId: string, collisions: readonly HubCollision[]): void
}

function normalizeRepoKey(repoDir: string): string {
  const norm = resolve(repoDir).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

function normalizeHubPath(hubPath: string): string {
  return hubPath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
}

export class HubCollisionTracker implements HubCollisionGuardPort {
  private readonly byRepo = new Map<string, Map<string, Set<string>>>()
  private readonly byTicket = new Map<string, { repoKey: string; hubs: Set<string> }>()

  record(repoDir: string, ticketId: string, hubPaths: readonly string[]): HubCollision[] {
    if (!hubPaths.length) return []
    const repoKey = normalizeRepoKey(repoDir)
    let repoMap = this.byRepo.get(repoKey)
    if (!repoMap) {
      repoMap = new Map()
      this.byRepo.set(repoKey, repoMap)
    }

    let ticketRec = this.byTicket.get(ticketId)
    if (!ticketRec) {
      ticketRec = { repoKey, hubs: new Set() }
      this.byTicket.set(ticketId, ticketRec)
    }

    const collisions: HubCollision[] = []
    for (const rawHub of hubPaths) {
      const clean = rawHub.trim()
      if (!clean) continue
      const normHub = normalizeHubPath(clean)
      let holders = repoMap.get(normHub)
      if (!holders) {
        holders = new Set()
        repoMap.set(normHub, holders)
      }
      const others = [...holders].filter(id => id !== ticketId)
      if (others.length > 0) {
        collisions.push({ hubPath: clean, otherTicketIds: others })
      }
      holders.add(ticketId)
      ticketRec.hubs.add(normHub)
    }
    return collisions
  }

  release(ticketId: string): void {
    const rec = this.byTicket.get(ticketId)
    if (!rec) return
    this.byTicket.delete(ticketId)
    const repoMap = this.byRepo.get(rec.repoKey)
    if (!repoMap) return
    for (const hub of rec.hubs) {
      const holders = repoMap.get(hub)
      if (!holders) continue
      holders.delete(ticketId)
      if (holders.size === 0) {
        repoMap.delete(hub)
      }
    }
    if (repoMap.size === 0) {
      this.byRepo.delete(rec.repoKey)
    }
  }

  activeHolders(repoDir: string, hubPath: string): string[] {
    const repoMap = this.byRepo.get(normalizeRepoKey(repoDir))
    const holders = repoMap?.get(normalizeHubPath(hubPath))
    return holders ? [...holders] : []
  }
}

export function formatHubCollisionNote(ticketId: string, collisions: readonly HubCollision[]): string {
  const lines = collisions.map(c => `- \`${c.hubPath}\` (also being modified by ${c.otherTicketIds.join(', ')})`)
  return `[Zhifangsi Hub Collision Alert for ${ticketId}] Concurrent Workers are modifying the same high-coupling PageRank hub file(s):\n${lines.join('\n')}\nCoordinate merges carefully to avoid interface drift or merge conflicts.`
}
