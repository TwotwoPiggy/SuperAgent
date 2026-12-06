import { describe, expect, it } from 'vitest'
import { HubCollisionTracker, formatHubCollisionNote } from '../src/zhifangsi-hub-guard.js'

describe('HubCollisionTracker (Multi-Worker PageRank Hub Soft Coordination)', () => {
  it('detects concurrent collisions on the same hub in the same repo and cleans up on release', () => {
    const tracker = new HubCollisionTracker()
    const repoA = '/work/payment-service'
    const repoB = '/work/other-service'

    // First ticket touches core hub -> no collision
    expect(tracker.record(repoA, 'tkt_1', ['src/core/ledger.ts'])).toEqual([])
    expect(tracker.activeHolders(repoA, 'src/core/ledger.ts')).toEqual(['tkt_1'])

    // Different repo with same relative file -> no collision
    expect(tracker.record(repoB, 'tkt_other', ['src/core/ledger.ts'])).toEqual([])

    // Second ticket touches same hub in repoA -> collision reported!
    const collisions = tracker.record(repoA, 'tkt_2', ['src/core/ledger.ts'])
    expect(collisions).toEqual([{ hubPath: 'src/core/ledger.ts', otherTicketIds: ['tkt_1'] }])
    expect(formatHubCollisionNote('tkt_2', collisions)).toContain('tkt_1')

    // Releasing tkt_1 clears collision for future tickets
    tracker.release('tkt_1')
    expect(tracker.activeHolders(repoA, 'src/core/ledger.ts')).toEqual(['tkt_2'])
    tracker.release('tkt_2')
    expect(tracker.activeHolders(repoA, 'src/core/ledger.ts')).toEqual([])
  })
})
