/** Native IDE Subagent Bridge: lets Antigravity, VS Code Copilot, Qoder, and DSH native subagents claim and complete Tickets. */
import type { AssignmentRunner, HarnessKind, Ticket, TicketInput } from '@superagent/core'

export interface PendingNativeAssignment {
  ticketId: string
  assignmentId: string
  directory: string
  preferredHarness?: HarnessKind
  queuedAt: string
  claimed?: { harness: HarnessKind; externalId?: string; claimedAt: string; lastHeartbeatAt: string }
  pendingInputs: TicketInput[]
}

export class NativeIdeBridge {
  private readonly items = new Map<string, PendingNativeAssignment>()

  registerPending(ticket: Ticket, assignmentId: string, directory: string, harness?: HarnessKind): PendingNativeAssignment {
    const existing = this.items.get(ticket.id)
    const entry: PendingNativeAssignment = {
      ticketId: ticket.id,
      assignmentId,
      directory,
      preferredHarness: harness,
      queuedAt: existing?.queuedAt ?? new Date().toISOString(),
      claimed: existing?.claimed,
      pendingInputs: ticket.inputs.filter(i => ticket.undelivered.includes(i.id)),
    }
    this.items.set(ticket.id, entry)
    return entry
  }

  claim(ticketId: string, assignmentId: string | undefined, harness: HarnessKind, externalId?: string): {
    entry: PendingNativeAssignment
    runner: AssignmentRunner
  } {
    const entry = this.items.get(ticketId)
    if (!entry) {
      throw new Error(`No active native-ide assignment registered for ticket ${ticketId}`)
    }
    if (assignmentId && entry.assignmentId !== assignmentId) {
      throw new Error(`Assignment mismatch: expected ${entry.assignmentId}, got ${assignmentId}`)
    }
    const runner: AssignmentRunner = { mode: 'native-ide', harness, ...(externalId ? { externalId } : {}) }
    const now = new Date().toISOString()
    entry.claimed = { harness, externalId, claimedAt: now, lastHeartbeatAt: now }
    return { entry, runner }
  }

  touchHeartbeat(ticketId: string, nowIso = new Date().toISOString()): PendingNativeAssignment | undefined {
    const entry = this.items.get(ticketId)
    if (!entry?.claimed) return undefined
    entry.claimed.lastHeartbeatAt = nowIso
    return entry
  }

  get(ticketId: string): PendingNativeAssignment | undefined {
    return this.items.get(ticketId)
  }

  pushInputs(ticketId: string, inputs: TicketInput[]): void {
    const entry = this.items.get(ticketId)
    if (!entry) return
    for (const input of inputs) {
      if (!entry.pendingInputs.some(x => x.id === input.id)) {
        entry.pendingInputs.push(input)
      }
    }
  }

  consumeInputs(ticketId: string): TicketInput[] {
    const entry = this.items.get(ticketId)
    if (!entry) return []
    if (entry.claimed) entry.claimed.lastHeartbeatAt = new Date().toISOString()
    const items = [...entry.pendingInputs]
    entry.pendingInputs = []
    return items
  }

  listStaleClaimed(leaseTimeoutMs: number, nowMs = Date.now()): PendingNativeAssignment[] {
    if (leaseTimeoutMs <= 0) return []
    return [...this.items.values()].filter(entry => {
      if (!entry.claimed) return false
      const lastMs = Date.parse(entry.claimed.lastHeartbeatAt || entry.claimed.claimedAt)
      return Number.isFinite(lastMs) && nowMs - lastMs >= leaseTimeoutMs
    })
  }

  release(ticketId: string): void {
    this.items.delete(ticketId)
  }

  listPending(): PendingNativeAssignment[] {
    return [...this.items.values()]
  }
}
