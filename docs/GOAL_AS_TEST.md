# Goal-as-Test — behavioral test generation in ma-loop

**Status:** implemented 2026-05-29 (PRD `devkid_sentinel_goal_as_test`,
`maloop_unification_single_entrypoint`). Origin: gentle-eye dogfood — the sentinel
was validating *compilation* (`cargo check`), not *behavior*, and the agent wrote
throwaway files that "passed" by compiling.

## What it does

When ma-loop is asked to validate a target with a **compile-only** command
(`cargo check`/`build`, `tsc`, `go build`) — or no test — it now **generates a real
behavioral test** and runs that instead, so "green" means "works", not "compiles".

This lives in **one shared helper**, `maybeGenerateBehavioralTest()` in
`src/cli/commands/run.ts`, called from **both** the main flow (`runRalphLoop` /
the `run` body) **and** `runTierLoop` — no duplication.

## The pipeline (in `maybeGenerateBehavioralTest`)

1. **Criterion → objective (U4).** If `--criterion <text>` is passed, it's folded
   into the objective ("COMPLETION CRITERION … make the SOURCE satisfy this; do
   NOT weaken the test"). The criterion is the measurable goal the test encodes.
2. **Compile-only guard (U3).** Generation fires when the provided test command is
   a weak compile check (`cargo check`/`build`, `tsc`, `go build`) or absent. A
   real test command is left untouched.
3. **Generate (U1/U2).** `helpers/test-generator.ts` writes a test from the
   objective + source. **Per-language profiles** (`resolveTestFilePath` /
   `buildTestCommand`): Rust → `tests/sentinel_<name>.rs` + `cargo test --test
   <name>` (integration; inline `#[cfg(test)]` for private/unit criteria is a
   planned follow-up); Python → pytest; TS → vitest; etc.
4. **Cargo-binary rewrite.** The generated command's `cargo` is rewritten to the
   project's toolchain inferred from the provided command (e.g.
   `./.tooling/bin/cargo test --test <name>`), so it runs in isolated setups.
5. **Compile-gate + QA-author escalation (U5-lite + test-immutability).** The
   generated test must **compile against the current source** (`cargo … --no-run`)
   before it's trusted. A non-compiling generated test is BROKEN — handing it to
   the fix loop makes the artisan **rewrite SOURCE to chase a broken test**
   (observed in the gentle-eye smoke). So:
   - compiles → use it;
   - doesn't compile → **escalate authoring to a stronger "QA-author" model once**
     (Sonnet when `ANTHROPIC_API_KEY` is set, else the tier's critic / a strong
     cloud model), recompile-gate;
   - still broken → **DISCARD the generated test** and fall back to the provided
     command. **Never mangle source for a bad test.**

## CLI

`ma-loop run <target> -t "<cmd>" -f cargo --criterion "<measurable goal>"`
`--no-generate` skips generation. `--criterion` carries the task's `> DONE:` goal.

## Known limitations / follow-ups

- Compile-gate currently implemented for **cargo** (`--no-run`); other frameworks
  pass through (best-effort) — extend per framework.
- Rust uses **integration** tests (`tests/*.rs`, public API only). **Inline
  `#[cfg(test)]`** injection for private/unit criteria is a planned follow-up.
- Full **temporal filter** (test must FAIL on the pre-task base AND PASS on
  current) — the strength check against trivial tests — is the next layer beyond
  the compile-gate. See the PRD.
- In-loop **test-immutability** (forbid the source-fixer from editing the test
  file) is partially covered by the compile-gate (a broken test never enters the
  loop) but a hard file-lock during iterations is still TODO.
