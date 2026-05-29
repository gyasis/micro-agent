# Audit — Consolidate micro-agent on `ma-loop` as the de-facto entry point

**Date:** 2026-05-29
**Origin:** gentle-eye dayflow dogfood — every sentinel fix (test-gen, target-file,
temporal filter) had to be *re-chained* into the tier path because micro-agent
maintains **two parallel execution paths**. That friction is the real problem.
**Decision:** `ma-loop` becomes the single canonical entry point; the legacy
builder.io `micro-agent`/`ma` path is retired; a TUI is kept only as a thin
optional layer over ma-loop.

---

## TL;DR (the reassuring part)

- The tier path (`runTierLoop`, what `ma-loop` uses) is a **superset-in-waiting**.
  It already shares the agents, infra, context model, budget/cost, audit DB, and
  tier escalation. **The only material capability it lacks is TEST GENERATION**
  (~40 lines, independently callable from `helpers/test-generator.ts`).
- The two paths are **complementary, not deeply forked** — they call the same
  `initializeInfrastructure()`, `initializeAgents()`, `prepareRunParameters()`,
  `runSimpleIteration()`. The "friction" is feature *divergence*, not a deep rewrite.
- The **TUI is fully decoupled** (lives only in legacy `src/cli.ts` →
  `interactive-mode.ts`). It can become a `ma-loop run --interactive` adapter.
- Net: **delete ~1,300 lines of legacy; add ~40–50 lines** to land test-gen on the
  tier path. Full unification ≈ 8–13 days; the *critical* fix ≈ 2–3 days.

## Entry points today

| Bin (package.json) | → | Path | Notes |
|---|---|---|---|
| `micro-agent`, `ma` | `dist/cli.mjs` (`src/cli.ts`, cleye) | legacy: `interactiveMode()` / `runAll()` | TUI-first, builder.io, **no tier-config** — retire |
| `ma-loop` | `dist/ralph-loop.mjs` (`src/cli/ralph-loop.ts`, commander) | `runCommand()` → **`runTierLoop`** (if `--tier-config`) else main body | the modern path; dev-kid uses the tier branch |

The fork is one `if` (run.ts:103–108): `--tier-config` → `runTierLoop` (line 911,
**no test-gen**); else the main body (line 110+, **has test-gen** at line 116).

## Feature-parity matrix (the divergence)

| Capability | main flow | tier path (ma-loop) | shared helper |
|---|---|---|---|
| **Test generation** | ✅ (run.ts:116–158) | ❌ **MISSING** | `test-generator.ts` (independently callable ✅) |
| Framework detection | ✅ | ⚠️ called but result unused | `framework-detector.ts` |
| Simple mode (artisan+tests) | ✅ | ✅ (per tier) | `runSimpleIteration()` |
| Full mode (librarian→artisan→critic) | ✅ | ✅ (per tier) | `runSingleIteration()` |
| Per-iteration error feedback | ✅ | ✅ | context / tier-engine |
| Audit SQLite DB | ❌ | ✅ | `tier-db.ts` |
| Tier escalation | ❌ | ✅ | `tier-engine.ts` |
| Budget / cost / context monitor | ✅ | ✅ | shared |
| **Interactive TUI / onboarding** | ✅ (legacy only) | ❌ | `interactive-mode.ts`, `iterate-on-test.ts` |

## What consolidation requires

**ABSORB into the tier path:**
1. **Test generation** — move the run.ts:116–158 block into `runTierLoop` after
   `prepareRunParameters` (line 981). Honor `--no-generate`. Use the tier's artisan
   model. (~40 lines, the one critical change.) *This is also where the Goal-as-Test
   work lands* (per PRD `devkid_sentinel_goal_as_test`): un-gate so it fires even
   with a run command, add Rust profiles, temporal filter.
2. Make `prepareRunParameters(..., skipFrameworkDetection)` so the tier path stops
   running unused detection (~5 lines).

**DELETE (legacy, ~1,300 lines):** `src/cli.ts`, `src/helpers/run.ts`,
`src/helpers/interactive-mode.ts`, `src/helpers/iterate-on-test.ts`, and the
helpers only those reference (`generate.ts`, `get-test-command.ts`,
`validate-project.ts`, etc. — confirm with `grep -r "helpers/(run|interactive|iterate|generate)" src/`).
Remove the `micro-agent` + `ma` bins from package.json; keep only `ma-loop`.

**TUI (optional, keep if cheap):** new `src/cli/ui/interactive-adapter.ts` — prompt
for objective/file/test, build flags, invoke `runCommand()`. Expose as
`ma-loop run --interactive`. The TUI becomes a *consumer* of ma-loop, not a sibling.

## Blast radius

| Layer | Files | Risk |
|---|---|---|
| Entry points | `cli.ts` (delete), `ralph-loop.ts` (sole entry) | medium |
| Commands | `run.ts` (absorb test-gen), `config.ts` | low |
| Helpers | ~10 legacy helpers to delete | high (verify no modern imports first) |
| Tests | ~20 test files importing legacy helpers | medium |
| package.json | drop 2 bins | low |

## Phased plan

1. **Test-gen → tier path** (2–3d, the critical one) — and fold in Goal-as-Test
   (un-gate, Rust profiles, temporal filter) per the sentinel PRD.
2. **Interactive adapter over ma-loop** (3–5d, optional TUI).
3. **Delete legacy** (1–2d) — `cli.ts` + legacy helpers + bins.
4. **De-dup** (2–3d) — extract shared `runTests()` / `captureTestFailures()`.

**Outcome:** one spine — `ma-loop run` with three modes (batch / `--interactive` /
`--tier-config`); ~46% smaller; no divergence; the Goal-as-Test sentinel has one
place to live.

## Relationship to the open PRDs

- `devkid_sentinel_goal_as_test_2026-05-29` — its test-gen/temporal-filter work
  should target the **tier path** (per this audit), not the soon-deleted main flow.
- `gentle_eye_devkid_dogfood_2026-05-26` — origin of the friction findings.
