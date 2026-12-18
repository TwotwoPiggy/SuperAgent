/**
 * Replay harness: compares the SystemOne decision gate against the existing generative
 * Router on historical candidates, without touching live state.
 *
 * Usage (from universal-superagent/):
 *   SYSTEMONE_API_KEY=sk-... npx tsx scripts/systemone-replay.ts --state-dir <dir> [--limit 200] [--json out.json]
 *
 * The script is read-only: it never enqueues effects, creates tickets, or writes decisions.
 * It reports agreement, abstention rate, and every disagreement so the gate can be tuned
 * before it is enabled in `auto` mode.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import {
  DEFAULT_GATE_THRESHOLDS, SystemOneClient, SystemOneError,
  judgeGate, noulProbability, planGateQuestions,
  type GateThresholds, type Rule, type Settings, type SystemOneAnswer,
} from '@superagent/core'

interface Args {
  stateDir?: string
  cardFile?: string
  limit: number
  json?: string
  rulesFile?: string
  endpoint: string
  model: string
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    limit: 200,
    endpoint: process.env.SYSTEMONE_ENDPOINT ?? 'https://discovery-api.intern-ai.org.cn/v1/systemone',
    model: process.env.SYSTEMONE_MODEL ?? 'intern-decision-4b',
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const next = () => argv[++i]
    if (flag === '--state-dir') args.stateDir = next()
    else if (flag === '--cards') args.cardFile = next()
    else if (flag === '--rules') args.rulesFile = next()
    else if (flag === '--limit') args.limit = Number(next())
    else if (flag === '--json') args.json = next()
    else if (flag === '--endpoint') args.endpoint = String(next())
    else if (flag === '--model') args.model = String(next())
    else if (flag === '--help' || flag === '-h') { printHelp(); process.exit(0) }
  }
  return args
}

function printHelp(): void {
  console.log(`Replay historical candidate cards through the SystemOne gate.

  --state-dir <dir>   Super Agent state directory (reads SQLite + settings)
  --cards <file>      JSON file of candidate cards, for offline replay without a state dir
  --rules <file>      JSON file of policy rules (defaults to built-in defaults)
  --limit <n>         Max candidates to replay (default 200)
  --json <file>       Write the full report as JSON
  --endpoint <url>    SystemOne endpoint
  --model <id>        Decision model id (default intern-decision-4b)

Env: SYSTEMONE_API_KEY (required), SYSTEMONE_ENDPOINT, SYSTEMONE_MODEL`)
}

interface ReplayCase {
  label: string
  card: Record<string, unknown>
  baselineDecision: string
  baselineRules: string[]
}

const DEFAULT_RULES: Rule[] = [
  { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Explicit requests to correct a typo, wording, punctuation or existing translation.' },
  { id: 'visual', name: 'Visual fixes', enabled: true, instruction: 'Explicit implementation requests for local spacing, alignment, overflow or styling.' },
  { id: 'local-regression', name: 'Local test regression', enabled: true, instruction: 'Speculatively investigate a clear local regression without changing public contracts.' },
]

function loadRules(file?: string): Rule[] {
  if (!file) return DEFAULT_RULES
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { rules?: Rule[] } | Rule[]
  return Array.isArray(parsed) ? parsed : parsed.rules ?? DEFAULT_RULES
}

/**
 * Reads historical decisions from the state directory. Deliberately tolerant: the exact
 * schema of past audit payloads varies, so anything unreadable is skipped, not fatal.
 */
function loadCasesFromStateDir(stateDir: string, limit: number): ReplayCase[] {
  const dbPath = join(stateDir, 'superagent.sqlite')
  type Row = { payload: string }
  interface SyncDb {
    prepare(sql: string): { all(...params: unknown[]): unknown[] }
    close(): void
  }
  let openDb: ((path: string) => SyncDb) | undefined
  try {
    // node:sqlite ships with Node 22+; resolve it lazily so this script stays runnable
    // on older runtimes that use --cards instead.
    const sqlite = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => SyncDb }
    openDb = path => new sqlite.DatabaseSync(path)
  } catch {
    console.error('node:sqlite is unavailable in this Node build; use --cards instead.')
    return []
  }

  const db = openDb(dbPath)
  const cases: ReplayCase[] = []
  try {
    const rows = db.prepare(
      'SELECT payload FROM decisions ORDER BY rowid DESC LIMIT ?',
    ).all(limit) as Row[]
    for (const row of rows) {
      try {
        const decision = JSON.parse(row.payload) as Record<string, unknown>
        if (!decision || typeof decision !== 'object') continue
        const card = decision.card as Record<string, unknown> | undefined
        if (!card) continue
        const audit = decision.audit as Record<string, unknown> | undefined
        const matches = Array.isArray(audit?.matches)
          ? (audit.matches as Array<{ rule_id?: string }>).map(m => String(m.rule_id ?? '')).filter(Boolean)
          : []
        cases.push({
          label: String(decision.id ?? `decision-${cases.length}`),
          card,
          baselineDecision: String(decision.kind ?? 'unknown'),
          baselineRules: matches,
        })
      } catch {
        /* skip unreadable rows */
      }
    }
  } finally {
    db.close()
  }
  return cases
}

function loadCasesFromFile(file: string): ReplayCase[] {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as ReplayCase[]
  return parsed.map((entry, index) => ({
    label: entry.label ?? `case-${index}`,
    card: entry.card ?? (entry as unknown as Record<string, unknown>),
    baselineDecision: entry.baselineDecision ?? 'unknown',
    baselineRules: entry.baselineRules ?? [],
  }))
}

interface ReplayResult {
  label: string
  baseline: string
  gate: string
  abstained: boolean
  matchedRules: string[]
  agree: boolean
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const apiKey = process.env.SYSTEMONE_API_KEY ?? process.env.TOKENPLAN_API_KEY
  if (!apiKey) {
    console.error('SYSTEMONE_API_KEY is required.')
    process.exit(2)
  }

  const rules = loadRules(args.rulesFile)
  const settings = { eval: { mode: 'auto' } } as unknown as Pick<Settings, 'eval'>
  const cases = args.cardFile
    ? loadCasesFromFile(args.cardFile)
    : args.stateDir
      ? loadCasesFromStateDir(args.stateDir, args.limit)
      : []

  if (!cases.length) {
    console.error('No candidates to replay. Pass --cards <file> or --state-dir <dir>.')
    process.exit(2)
  }

  const plan = planGateQuestions(rules)
  const client = new SystemOneClient({ endpoint: args.endpoint, model: args.model, apiKey })
  const thresholds: GateThresholds = DEFAULT_GATE_THRESHOLDS
  const results: ReplayResult[] = []
  let errors = 0

  for (const [index, testCase] of cases.slice(0, args.limit).entries()) {
    let answers: Record<string, SystemOneAnswer>
    try {
      const response = await client.decide(testCase.card, plan.questions)
      answers = response.answers
    } catch (error) {
      errors++
      const detail = error instanceof SystemOneError
        ? `${error.message} ${error.body ?? ''}`
        : error instanceof Error
          ? error.message
          : String(error)
      console.error(`[${index + 1}/${cases.length}] ${testCase.label}: ${detail}`)
      continue
    }

    const judgement = judgeGate(plan, answers, thresholds, 'inferred')
    const baselineNormalised = testCase.baselineDecision === 'accept' ? 'accept'
      : testCase.baselineDecision === 'unavailable' ? 'unavailable'
        : 'ignore'
    results.push({
      label: testCase.label,
      baseline: baselineNormalised,
      gate: judgement.decision,
      abstained: judgement.abstained,
      matchedRules: judgement.matchedRuleIds,
      agree: judgement.decision === baselineNormalised,
    })
  }

  const agree = results.filter(r => r.agree).length
  const abstained = results.filter(r => r.abstained).length
  const gateAccepts = results.filter(r => r.gate === 'accept')
  const baselineAccepts = results.filter(r => r.baseline === 'accept')
  const missedAccepts = results.filter(r => r.baseline === 'accept' && r.gate !== 'accept')
  const falseAccepts = results.filter(r => r.baseline !== 'accept' && r.gate === 'accept')

  const pct = (value: number, total: number) => total ? `${((value / total) * 100).toFixed(1)}%` : 'n/a'
  console.log('\n=== SystemOne gate vs generative Router ===')
  console.log(`Replayed        : ${results.length} (${errors} errors)`)
  console.log(`Agreement       : ${agree}/${results.length} (${pct(agree, results.length)})`)
  console.log(`Gate accepts    : ${gateAccepts.length} (baseline ${baselineAccepts.length})`)
  console.log(`Abstentions     : ${abstained} (${pct(abstained, results.length)})`)
  console.log(`Missed accepts  : ${missedAccepts.length}  <- baseline accepted, gate did not`)
  console.log(`False accepts   : ${falseAccepts.length}  <- gate accepted, baseline did not`)

  if (missedAccepts.length) {
    console.log('\nMissed accepts:')
    for (const row of missedAccepts.slice(0, 20)) {
      console.log(`  - ${row.label}: gate=${row.gate} matched=[${row.matchedRules.join(',')}]`)
    }
  }
  if (falseAccepts.length) {
    console.log('\nFalse accepts:')
    for (const row of falseAccepts.slice(0, 20)) {
      console.log(`  - ${row.label}: matched=[${row.matchedRules.join(',')}]`)
    }
  }

  if (args.json) {
    writeFileSync(args.json, JSON.stringify({ results, thresholds, plan: plan.ruleIds }, null, 2), 'utf8')
    console.log(`\nFull report written to ${args.json}`)
  }
}

void main()
