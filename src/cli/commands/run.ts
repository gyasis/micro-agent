/**
 * Run Command
 *
 * Orchestrates the complete Ralph Loop multi-agent workflow:
 * 1. Load configuration
 * 2. Initialize agents
 * 3. Run iteration loop
 * 4. Manage context resets
 * 5. Track budget and success criteria
 *
 * @module cli/commands/run
 */

import path from 'path';
import { createLogger } from '../../utils/logger';
import { loadConfig } from '../../config/config-loader';
import { ProviderRouter } from '../../llm/provider-router';
import { CostTracker } from '../../llm/cost-tracker';
import { IterationManager } from '../../lifecycle/iteration-manager';
import { ContextMonitor } from '../../lifecycle/context-monitor';
import { SessionResetter } from '../../lifecycle/session-resetter';
import { LibrarianAgent } from '../../agents/librarian/librarian.agent';
import { ArtisanAgent } from '../../agents/artisan/artisan.agent';
import { CriticAgent } from '../../agents/critic/critic.agent';
import {
  createAgentContext,
  updatePhase,
  withLibrarianContext,
  withArtisanCode,
  withCriticReview,
  withTestResults,
  isBudgetExceeded,
  withEscalationContext,
} from '../../agents/base/agent-context';
import type { AgentContext } from '../../agents/base/agent-context';
import { v4 as uuidv4 } from 'uuid';
import {
  loadTierConfig,
  validateTierConfig,
} from '../../lifecycle/tier-config';
import {
  detectFramework,
  getDefaultTestCommand,
} from '../../parsers/framework-detector';
import { runTier } from '../../lifecycle/tier-engine';
import {
  buildAccumulatedSummary,
  withTierEscalationContext,
} from '../../lifecycle/tier-accumulator';
import {
  openAuditDatabase,
  writeRunMetadata,
  updateRunMetadata,
  closeAuditDatabase,
} from '../../lifecycle/tier-db';
import type { TierEscalationConfig } from '../../lifecycle/types';

const logger = createLogger();

export interface RunOptions {
  objective?: string;
  test?: string;
  framework?: string;
  maxIterations?: string;
  maxBudget?: string;
  maxDuration?: string;
  config?: string;
  librarian?: string;
  artisan?: string;
  critic?: string;
  chaos?: string;
  adversarial?: boolean;
  resetFrequency?: string;
  verbose?: boolean;
  simpleIterations?: string; // --simple N (default "5")
  noEscalate?: boolean; // --no-escalate flag
  fullMode?: boolean; // --full flag
  tierConfig?: string; // --tier-config <path>
  generate?: boolean; // Commander sets false when --no-generate is passed
  criterion?: string; // --criterion <text>: the task's measurable completion criterion (Goal-as-Test)
}

/**
 * Run Micro Agent (Ralph Loop engine) for target file or objective
 */
export async function runCommand(
  target: string,
  options: RunOptions,
): Promise<void> {
  const startTime = Date.now();

  logger.info('🤖 Micro Agent starting (Ralph Loop engine)', {
    target,
    ...options,
  });

  try {
    // Step 1: Load configuration
    const config = await loadConfig(
      options.config ? { configPath: options.config } : undefined,
    );
    logger.info('Configuration loaded');

    // ── Tier Engine Path (when --tier-config is provided) ─────────────────────────
    const tierConfigPath = options.tierConfig ?? config.tierConfigFile;
    if (tierConfigPath) {
      await runTierLoop(target, options, config, tierConfigPath);
      return;
    }

    // Step 2: Prepare run parameters
    const params = await prepareRunParameters(target, options, config);
    logger.info('Run parameters prepared', params);

    // Step 2.5: Test Generation (Goal-as-Test, shared helper).
    // This is the path dev-kid actually drives (main flow / simple mode). The
    // helper un-gates generation when the provided command is compile-only
    // (e.g. `cargo check`), supports Rust, and folds in the criterion.
    // (PRD maloop_unification U1/U3/U4)
    await maybeGenerateBehavioralTest(params, options, config);

    // Step 3: Initialize infrastructure
    const { providerRouter, costTracker, iterationManager, contextMonitor } =
      await initializeInfrastructure(params, config);
    logger.info('Infrastructure initialized');

    // Step 4: Initialize agents
    const agents = await initializeAgents(
      config,
      providerRouter,
      costTracker,
      options,
    );
    logger.info('Agents initialized', {
      librarian: agents.librarian.getConfig().model,
      artisan: agents.artisan.getConfig().model,
      critic: agents.critic.getConfig().model,
    });

    // Register agents with context monitor for token tracking
    contextMonitor.registerAgent(
      'librarian',
      agents.librarian.getConfig().model,
    );
    contextMonitor.registerAgent('artisan', agents.artisan.getConfig().model);
    contextMonitor.registerAgent('critic', agents.critic.getConfig().model);

    // Step 5: Create initial context
    let context = createAgentContext({
      sessionId: uuidv4(),
      iteration: 0,
      maxIterations: params.maxIterations,
      objective: params.objective,
      workingDirectory: params.workingDirectory,
      testCommand: params.testCommand,
      testFramework: params.testFramework as any,
      maxCostUsd: params.maxBudget,
      maxDurationMinutes: params.maxDuration,
      targetFile: params.targetFile,
      requirements: params.requirements,
    });

    logger.info('Starting iteration loop', {
      sessionId: context.sessionId,
      maxIterations: params.maxIterations,
    });

    // Step 6: Simple mode loop (Artisan + Tests only)
    let success = false;
    let iteration = 0;
    const simpleMax = params.simpleIterations;
    const useFullMode = params.fullMode;
    const noEscalate = params.noEscalate;

    // Accumulate simple mode failure records for escalation handoff
    const simpleRecords: Array<{
      iteration: number;
      codeChangeSummary: string;
      testStatus: 'passed' | 'failed' | 'error';
      failedTests: string[];
      errorMessages: string[];
      duration: number;
      cost: number;
    }> = [];

    let simpleCost = 0;
    let fullCost = 0;
    let simpleIterationCount = 0;
    let fullIterationCount = 0;
    const fullErrorMessages: string[] = [];

    // ── Phase A: Simple mode (skip if --full) ──────────────────────────────
    if (!useFullMode) {
      logger.info(`\n${'='.repeat(60)}`);
      logger.info(`Simple Mode: up to ${simpleMax} iteration(s)`);
      logger.info('='.repeat(60));

      while (simpleIterationCount < simpleMax && !success) {
        simpleIterationCount++;
        iteration++;
        context.iteration.iteration = iteration;

        logger.info(`\n[Simple ${simpleIterationCount}/${simpleMax}]`);

        try {
          if (isBudgetExceeded(context)) {
            logger.warn('Budget exceeded during simple mode, stopping');
            break;
          }

          const iterStart = Date.now();
          const prevCost = context.budget.currentCostUsd;

          const result = await runSimpleIteration(
            context,
            agents,
            contextMonitor,
          );
          context = result.context;
          success = result.success;

          const iterCost = context.budget.currentCostUsd - prevCost;
          simpleCost += iterCost;

          // Get failure info from last test result
          const lastResult = context.test.lastResult;
          const failedTests = lastResult?.failures.map((f) => f.testName) || [];
          const errorMessages =
            lastResult?.failures
              .map((f) => f.errorMessage)
              .filter((v, i, a) => a.indexOf(v) === i) || [];
          const artisanReasoning =
            context.artisanCode?.reasoning || 'code modified';

          simpleRecords.push({
            iteration: simpleIterationCount,
            codeChangeSummary: artisanReasoning.slice(0, 200),
            testStatus: success ? 'passed' : 'failed',
            failedTests,
            errorMessages,
            duration: Date.now() - iterStart,
            cost: iterCost,
          });

          if (success) {
            logger.info(
              `Simple Mode: Solved in ${simpleIterationCount}/${simpleMax} iterations`,
            );
            break;
          }

          // Context reset every iteration (Ralph Loop gold standard)
          if (iterationManager.shouldResetContext()) {
            await resetContext(
              agents,
              contextMonitor,
              context.sessionId,
              iteration,
            );
          }
        } catch (error) {
          logger.error(
            `Simple mode iteration ${simpleIterationCount} error`,
            error,
          );
          const errorSignature = String(error);
          const shouldStop = iterationManager.trackError(errorSignature);
          if (shouldStop) {
            logger.error('Circuit breaker triggered in simple mode');
            break;
          }
        }
      }
    }

    // ── Phase B: Escalation ────────────────────────────────────────────────
    if (
      !success &&
      !noEscalate &&
      !useFullMode &&
      simpleRecords.length > 0 &&
      !isBudgetExceeded(context)
    ) {
      const summary = buildFailureSummary(simpleRecords);
      context = withEscalationContext(context, summary.naturalLanguageSummary);

      logger.info(`\n${'='.repeat(60)}`);
      logger.info(
        `Escalating to Full Mode after ${simpleIterationCount} simple iteration(s)`,
      );
      logger.info(
        `   Summary: ${summary.naturalLanguageSummary.slice(0, 200)}...`,
      );
      logger.info(
        `   Remaining budget: $${(context.budget.maxCostUsd - context.budget.currentCostUsd).toFixed(3)}`,
      );
      logger.info('='.repeat(60));
    }

    // ── Phase C: Full mode loop ────────────────────────────────────────────
    const shouldRunFullMode =
      useFullMode || (!success && !noEscalate && !isBudgetExceeded(context));
    const remainingIterations = params.maxIterations - simpleIterationCount;

    if (shouldRunFullMode && remainingIterations > 0) {
      logger.info(`\n${'='.repeat(60)}`);
      logger.info(
        `Full Mode: up to ${remainingIterations} iteration(s) remaining`,
      );
      logger.info('='.repeat(60));

      while (fullIterationCount < remainingIterations && !success) {
        fullIterationCount++;
        iteration++;
        context.iteration.iteration = iteration;

        logger.info(`\n[Full ${fullIterationCount}/${remainingIterations}]`);

        try {
          if (isBudgetExceeded(context)) {
            logger.warn('Budget exceeded during full mode, stopping');
            break;
          }

          const prevCost = context.budget.currentCostUsd;

          const result = await runSingleIteration(
            context,
            agents,
            iterationManager,
            contextMonitor,
          );
          context = result.context;
          success = result.success;

          fullCost += context.budget.currentCostUsd - prevCost;

          // Capture full mode errors for failure report
          if (!success) {
            const lastResult = context.test.lastResult;
            const errs = lastResult?.failures.map((f) => f.errorMessage) || [];
            for (const e of errs) {
              if (!fullErrorMessages.includes(e)) fullErrorMessages.push(e);
            }
          }

          if (iterationManager.shouldResetContext()) {
            await resetContext(
              agents,
              contextMonitor,
              context.sessionId,
              iteration,
            );
          }

          logger.info(
            `Full Mode iteration ${fullIterationCount} ${success ? 'SUCCESS' : 'FAILED'}`,
            {
              cost: context.budget.currentCostUsd.toFixed(3),
            },
          );

          if (success) {
            logger.info('Objective achieved!');
            break;
          }
        } catch (error) {
          logger.error(
            `Full mode iteration ${fullIterationCount} error`,
            error,
          );
          const errorSignature = String(error);
          const shouldStop = iterationManager.trackError(errorSignature);
          if (shouldStop) {
            logger.error('Circuit breaker triggered in full mode');
            break;
          }
        }
      }
    }

    // Step 7: Final report
    const duration = (Date.now() - startTime) / 1000;
    const escalated = simpleIterationCount > 0 && fullIterationCount > 0;
    const modeLabel = useFullMode
      ? 'Full only'
      : success && simpleIterationCount > 0 && fullIterationCount === 0
        ? 'Simple only'
        : escalated && success
          ? 'Simple -> Full (escalated)'
          : escalated && !success
            ? 'Simple -> Full (escalated, also failed)'
            : 'Full only';

    logger.info('\n' + '='.repeat(60));
    if (success) {
      logger.info(
        fullIterationCount > 0
          ? `Full Mode: Solved in ${fullIterationCount} additional iteration(s)`
          : `Simple Mode: Solved in ${simpleIterationCount}/${params.simpleIterations} iterations`,
      );
    } else {
      logger.info(
        escalated
          ? 'Both modes exhausted without success'
          : 'Micro Agent Complete',
      );
    }
    logger.info('='.repeat(60));
    logger.info(`Status:     ${success ? 'SUCCESS' : 'FAILED'}`);
    logger.info(`Mode:       ${modeLabel}`);
    logger.info(
      `Iterations: ${simpleIterationCount} simple / ${fullIterationCount} full / ${simpleIterationCount + fullIterationCount} total`,
    );
    logger.info(
      `Cost:       $${simpleCost.toFixed(3)} simple / $${fullCost.toFixed(3)} full / $${context.budget.currentCostUsd.toFixed(3)} total`,
    );
    logger.info(`Duration:   ${duration.toFixed(1)}s`);

    // On full failure, show per-phase error summary
    if (!success) {
      const simpleErrors = [
        ...new Set(simpleRecords.flatMap((r) => r.errorMessages)),
      ].slice(0, 5);
      if (simpleErrors.length > 0) {
        logger.info('\nSimple mode errors:');
        for (const e of simpleErrors) logger.info(`  - "${e}"`);
      }
      if (fullErrorMessages.length > 0) {
        logger.info('\nFull mode errors:');
        for (const e of fullErrorMessages.slice(0, 5))
          logger.info(`  - "${e}"`);
      }
    }

    process.exit(success ? 0 : 1);
  } catch (error) {
    logger.error('❌ Micro Agent failed', error);
    process.exit(1);
  }
}

/**
 * Prepare run parameters.
 * Auto-detects test framework and command from the project when not explicitly provided.
 */
async function prepareRunParameters(
  target: string,
  options: RunOptions,
  config: any,
): Promise<{
  objective: string;
  targetFile?: string;
  workingDirectory: string;
  testCommand: string;
  testFramework: string;
  maxIterations: number;
  maxBudget: number;
  maxDuration: number;
  requirements?: string[];
  simpleIterations: number;
  noEscalate: boolean;
  fullMode: boolean;
}> {
  const isFile = target.endsWith('.ts') || target.endsWith('.js')
    || target.endsWith('.py') || target.endsWith('.rs')
    || target.endsWith('.rb') || target.endsWith('.java');

  // Auto-detect framework and test command from project manifest files
  // (package.json, pyproject.toml, Cargo.toml, Gemfile, pom.xml, etc.)
  let detectedCommand: string | undefined;
  let detectedFramework: string | undefined;
  if (!options.test || !options.framework) {
    const detection = await detectFramework(process.cwd());
    detectedCommand = detection.command;
    detectedFramework = detection.framework;
    if (detection.command) {
      logger.info(`Auto-detected test framework: ${detection.framework} → ${detection.command}`);
    }
  }

  const testFramework = options.framework || detectedFramework || 'vitest';
  const testCommand = options.test
    || config.testing?.defaultCommand
    || detectedCommand
    || getDefaultTestCommand(testFramework as any);

  return {
    objective:
      options.objective || (isFile ? `Make ${target} pass all tests` : target),
    targetFile: isFile ? target : undefined,
    workingDirectory: process.cwd(),
    testCommand,
    testFramework,
    maxIterations: parseInt(options.maxIterations || '30', 10),
    maxBudget: parseFloat(options.maxBudget || '2.00'),
    maxDuration: parseInt(options.maxDuration || '15', 10),
    simpleIterations: parseInt(options.simpleIterations || '5', 10),
    noEscalate: options.noEscalate || false,
    fullMode: options.fullMode || false,
  };
}

/**
 * Parse a model spec like "ollama/qwen2.5-coder:latest" into { provider, model }.
 * Bare model names (no slash) default to openai.
 */
function parseModelSpec(spec: string): {
  provider: 'anthropic' | 'google' | 'openai' | 'ollama' | 'azure' | 'huggingface';
  model: string;
} {
  const slashIndex = spec.indexOf('/');
  if (slashIndex === -1) {
    return { provider: 'openai', model: spec };
  }
  return {
    provider: spec.slice(0, slashIndex) as any,
    model: spec.slice(slashIndex + 1),
  };
}

/**
 * Initialize infrastructure components
 */
async function initializeInfrastructure(params: any, config: any) {
  const providerRouter = new ProviderRouter();
  const costTracker = new CostTracker(params.maxBudget);

  const iterationManager = new IterationManager({
    sessionId: 'run',
    maxIterations: params.maxIterations,
    maxCostUsd: params.maxBudget,
    maxDurationMinutes: params.maxDuration,
    contextResetFrequency: config.memory?.contextResetFrequency || 1,
    entropyThreshold: 3,
  });

  const contextMonitor = new ContextMonitor();

  return { providerRouter, costTracker, iterationManager, contextMonitor };
}

/**
 * Initialize agents
 */
async function initializeAgents(
  config: any,
  providerRouter: ProviderRouter,
  costTracker: CostTracker,
  options: RunOptions,
) {
  // Fallbacks match defaults.ts (free-first local Ollama; no Anthropic key in this env).
  const librarianConfig = {
    type: 'librarian' as const,
    provider: config.models?.librarian?.provider || 'ollama',
    model:
      options.librarian || config.models?.librarian?.model || 'qwen3-coder:30b',
    temperature: config.models?.librarian?.temperature || 0.3,
    think: config.models?.librarian?.think,
  };

  const artisanConfig = {
    type: 'artisan' as const,
    provider: config.models?.artisan?.provider || 'ollama',
    model:
      options.artisan || config.models?.artisan?.model || 'devstral:latest',
    temperature: config.models?.artisan?.temperature || 0.7,
    think: config.models?.artisan?.think,
  };

  const criticConfig = {
    type: 'critic' as const,
    provider: config.models?.critic?.provider || 'ollama',
    model: options.critic || config.models?.critic?.model || 'deepseek-r1:32b',
    temperature: config.models?.critic?.temperature || 0.2,
    think: config.models?.critic?.think,
  };

  const librarian = new LibrarianAgent(
    librarianConfig,
    logger,
    providerRouter,
    costTracker,
  );

  const artisan = new ArtisanAgent(
    artisanConfig,
    logger,
    providerRouter,
    costTracker,
  );

  const critic = new CriticAgent(
    criticConfig,
    logger,
    providerRouter,
    costTracker,
  );

  return { librarian, artisan, critic };
}

/**
 * Run a single simple mode iteration — Artisan + Tests only.
 * Skips Librarian (phase 1) and Critic (phase 3).
 */
async function runSimpleIteration(
  context: AgentContext,
  agents: any,
  contextMonitor: ContextMonitor,
): Promise<{
  context: AgentContext;
  success: boolean;
}> {
  // Phase 2: Artisan - Code Generation (only phase in simple mode)
  logger.info('Simple Mode: Artisan generating code...');
  let updatedContext = updatePhase(context, 'generation');

  await agents.artisan.initialize(updatedContext);
  const artisanResult = await agents.artisan.execute();

  if (!artisanResult.success || !artisanResult.data) {
    throw new Error('Artisan failed to generate code');
  }

  updatedContext = withArtisanCode(updatedContext, artisanResult.data);
  contextMonitor.trackTokens('artisan', artisanResult.tokensUsed);

  // Log what the Artisan changed so the user can follow along
  const reasoning = artisanResult.data.reasoning || '(no reasoning provided)';
  logger.info(
    `  Artisan: ${reasoning.slice(0, 200)}${reasoning.length > 200 ? '...' : ''}`,
  );
  if (artisanResult.data.changes?.length) {
    for (const change of artisanResult.data.changes.slice(0, 3)) {
      logger.info(`  Change:  ${String(change).slice(0, 120)}`);
    }
  }

  // Phase 4: Testing - Run actual tests
  logger.info('Simple Mode: Running tests...');
  updatedContext = updatePhase(updatedContext, 'testing');

  const { createTestRunner } = await import('../../testing/test-runner');
  const testRunner = createTestRunner(logger);

  const testResult = await testRunner.runTests({
    workingDirectory: context.workingDirectory,
    testCommand: context.test.command,
    framework: context.test.framework,
    timeout: 120000,
  });

  updatedContext = withTestResults(updatedContext, testResult.results);

  const testsPass =
    testResult.success && testResult.results.summary.status === 'passed';

  if (testsPass) {
    logger.info(
      `  Tests: ✓ ALL PASSED (${testResult.results.summary.passed} tests)`,
    );
  } else {
    logger.info(
      `  Tests: ✗ ${testResult.results.summary.failed} failed / ${testResult.results.summary.total} total`,
    );
    // Show each failing test and its error message
    const failedTests = (testResult.results.tests || []).filter(
      (t) => t.status === 'failed' || t.status === 'error',
    );
    for (const failure of failedTests.slice(0, 5)) {
      logger.info(`    ✗ ${failure.name}`);
      if (failure.error?.message) {
        // Observable: show the first ~12 lines of the real error (rustc spans,
        // assertion diffs) — not just a 120-char first line. The agent gets the
        // full message; the operator/log gets enough to SEE what broke.
        const lines = failure.error.message.split('\n').slice(0, 12);
        for (const l of lines) logger.info(`      │ ${l.slice(0, 200)}`);
      }
    }
  }
  logger.info(
    `  Cost:  $${artisanResult.cost?.toFixed(4) || '0.0000'} this iteration`,
  );

  return {
    context: updatedContext,
    success: testsPass,
  };
}

/**
 * Build a structured failure summary from simple mode iteration records.
 * The naturalLanguageSummary is injected into the Librarian prompt on escalation.
 */
function buildFailureSummary(
  records: Array<{
    iteration: number;
    codeChangeSummary: string;
    testStatus: 'passed' | 'failed' | 'error';
    failedTests: string[];
    errorMessages: string[];
    duration: number;
    cost: number;
  }>,
): {
  totalSimpleIterations: number;
  totalSimpleCost: number;
  uniqueErrorSignatures: string[];
  finalTestState: { failedTests: string[]; lastErrorMessages: string[] };
  naturalLanguageSummary: string;
} {
  const totalSimpleCost = records.reduce((sum, r) => sum + r.cost, 0);

  // Deduplicate error signatures
  const allErrors = records.flatMap((r) => r.errorMessages);
  const uniqueErrorSignatures = [...new Set(allErrors)];

  // Last iteration state
  const lastRecord = records[records.length - 1];
  const finalTestState = {
    failedTests: lastRecord?.failedTests || [],
    lastErrorMessages: lastRecord?.errorMessages || [],
  };

  // Build natural language summary (capped for token efficiency)
  const lines: string[] = [
    `SIMPLE MODE HISTORY (${records.length} iteration${records.length !== 1 ? 's' : ''}, all failed):`,
    '',
  ];

  for (const r of records) {
    const errSummary =
      r.errorMessages.slice(0, 2).join('; ') || 'no error captured';
    lines.push(
      `Iteration ${r.iteration}: ${r.codeChangeSummary || 'code modified'}. Tests: ${errSummary}`,
    );
  }

  lines.push('');
  lines.push(
    `Unique error patterns: ${uniqueErrorSignatures.slice(0, 5).join(' | ') || 'none'}`,
  );

  // Cap at ~500 tokens (roughly 2000 chars)
  const rawSummary = lines.join('\n');
  const naturalLanguageSummary =
    rawSummary.length > 2000
      ? rawSummary.slice(0, 1950) +
        '\n[summary truncated for context efficiency]'
      : rawSummary;

  return {
    totalSimpleIterations: records.length,
    totalSimpleCost,
    uniqueErrorSignatures,
    finalTestState,
    naturalLanguageSummary,
  };
}

/**
 * Run single iteration of the Ralph Loop
 */
async function runSingleIteration(
  context: AgentContext,
  agents: any,
  iterationManager: IterationManager,
  contextMonitor: ContextMonitor,
): Promise<{
  context: AgentContext;
  success: boolean;
  approved: boolean;
}> {
  // Phase 1: Librarian - Context Analysis
  logger.info('Phase 1: Librarian analyzing context...');
  let updatedContext = updatePhase(context, 'context');

  await agents.librarian.initialize(updatedContext);
  const librarianResult = await agents.librarian.execute();

  if (!librarianResult.success || !librarianResult.data) {
    throw new Error('Librarian failed to analyze context');
  }

  updatedContext = withLibrarianContext(updatedContext, librarianResult.data);
  contextMonitor.trackTokens('librarian', librarianResult.tokensUsed);

  // Phase 2: Artisan - Code Generation
  logger.info('Phase 2: Artisan generating code...');
  updatedContext = updatePhase(updatedContext, 'generation');

  await agents.artisan.initialize(updatedContext);
  const artisanResult = await agents.artisan.execute();

  if (!artisanResult.success || !artisanResult.data) {
    throw new Error('Artisan failed to generate code');
  }

  updatedContext = withArtisanCode(updatedContext, artisanResult.data);
  contextMonitor.trackTokens('artisan', artisanResult.tokensUsed);

  // Phase 3: Critic - Code Review
  logger.info('Phase 3: Critic reviewing code...');
  updatedContext = updatePhase(updatedContext, 'review');

  await agents.critic.initialize(updatedContext);
  const criticResult = await agents.critic.execute();

  if (!criticResult.success || !criticResult.data) {
    throw new Error('Critic failed to review code');
  }

  updatedContext = withCriticReview(updatedContext, criticResult.data);
  contextMonitor.trackTokens('critic', criticResult.tokensUsed);

  // Phase 4: Testing - Run actual tests
  logger.info('Phase 4: Running tests...');
  updatedContext = updatePhase(updatedContext, 'testing');

  // Run tests using test runner
  const { createTestRunner } = await import('../../testing/test-runner');
  const testRunner = createTestRunner(logger);

  const testResult = await testRunner.runTests({
    workingDirectory: context.workingDirectory,
    testCommand: context.test.command,
    framework: context.test.framework,
    timeout: 120000, // 2 minutes
  });

  // Update context with test results (T091)
  updatedContext = withTestResults(updatedContext, testResult.results);

  const testsPass =
    testResult.success && testResult.results.summary.status === 'passed';

  logger.info('Tests completed', {
    status: testResult.results.summary.status,
    passed: testResult.results.summary.passed,
    failed: testResult.results.summary.failed,
    total: testResult.results.summary.total,
  });

  return {
    context: updatedContext,
    success: testsPass && criticResult.data.approved,
    approved: criticResult.data.approved,
  };
}

/**
 * Reset agent contexts
 */
async function resetContext(
  agents: any,
  contextMonitor: ContextMonitor,
  sessionId: string,
  iteration: number,
): Promise<void> {
  const resetter = new SessionResetter({ sessionId, verbose: false });

  // Register agent cleanup hooks so resetter actually wipes agent state
  resetter.registerAgentCleanup('librarian', () => agents.librarian.cleanup());
  resetter.registerAgentCleanup('artisan', () => agents.artisan.cleanup());
  resetter.registerAgentCleanup('critic', () => agents.critic.cleanup());

  await resetter.reset(iteration);

  contextMonitor.reset();

  logger.info('Context reset complete');
}

/**
 * Run the tier escalation loop when --tier-config is provided.
 */
/**
 * Goal-as-Test: ensure the run validates BEHAVIOR, not just compilation.
 *
 * If a target file exists and the provided test command is a weak compile-only
 * check (`cargo check`/`build`, `tsc`, `go build`) — or there's no test — generate
 * a real behavioral test (now incl. Rust → `tests/sentinel_<name>.rs`) and point
 * the test command at it, rewriting the cargo binary to the project's toolchain
 * (e.g. ./.tooling/bin/cargo). Folds the task criterion into the objective.
 * Shared by the main flow AND the tier loop so there is ONE place for this.
 * (PRD maloop_unification U1/U3/U4)
 */
async function maybeGenerateBehavioralTest(
  params: any,
  options: RunOptions,
  config: any,
): Promise<void> {
  if (options.criterion) {
    params.objective =
      `${params.objective}\n\nCOMPLETION CRITERION (the goal — make the SOURCE ` +
      `satisfy this; do NOT weaken the test to pass):\n${options.criterion}`;
  }
  if (!params.targetFile || options.generate === false) return;
  const providedCmd: string = params.testCommand || '';
  const isCompileOnly = /\b(cargo\s+(check|build)|tsc(\s|$)|go\s+build)\b/.test(
    providedCmd,
  );
  // A real (non-compile-only) test command was given → keep it, don't generate.
  if (!isCompileOnly && providedCmd) return;
  try {
    const { findExistingTests, generateTestFile } = await import(
      '../../helpers/test-generator'
    );
    const existing = await findExistingTests(
      params.targetFile,
      params.workingDirectory,
    );
    if (existing) {
      logger.info(`[goal-as-test] Using existing test: ${existing}`);
      return;
    }
    logger.info(
      `[goal-as-test] "${providedCmd || '(none)'}" is compile-only — generating a ` +
        `behavioral test for ${params.targetFile}`,
    );
    const genResult = await generateTestFile({
      targetFile: params.targetFile,
      objective: params.objective,
      workingDir: params.workingDirectory,
      framework: params.testFramework,
      provider: (config.models?.artisan?.provider as any) || 'ollama',
      model:
        options.artisan || config.models?.artisan?.model || 'devstral:latest',
      verbose: options.verbose,
    });
    // Rewrite the cargo binary to match the project's toolchain so the generated
    // command runs in isolated setups (e.g. ./.tooling/bin/cargo test --test X).
    const rewriteCargoBin = (cmd: string): string => {
      const bm = providedCmd.match(/^(\S*cargo)\s+(?:check|build|test)/);
      return bm && cmd.startsWith('cargo ')
        ? bm[1] + cmd.slice('cargo'.length)
        : cmd;
    };
    const genCmd = rewriteCargoBin(genResult.testCommand);
    logger.info(
      `[goal-as-test] Generated ${genResult.testFilePath}; test command → ${genCmd}`,
    );

    // ── U5-lite + test-immutability + QA-author escalation ───────────────────
    // A generated test that does NOT COMPILE is BROKEN. Handing it to the fix
    // loop makes the artisan rewrite SOURCE to chase a broken test (observed in
    // the gentle-eye smoke). So compile-gate it (`cargo … --no-run`); on failure
    // ESCALATE authoring to a stronger "QA-author" model once; if STILL broken,
    // DISCARD the test and fall back to the provided command — never mangle
    // source for a bad test. (PRD devkid_sentinel_goal_as_test U5)
    const isCargoCmd =
      /(^|\/|\s)cargo(\s|$)/.test(genCmd) || params.testFramework === 'cargo';
    const compiles = async (cmd: string): Promise<boolean> => {
      if (!isCargoCmd) return true; // compile-gate implemented for cargo today
      const { execSync } = await import('node:child_process');
      try {
        execSync(`${cmd} --no-run`, {
          cwd: params.workingDirectory,
          stdio: 'pipe',
          timeout: 180000,
        });
        return true;
      } catch {
        return false;
      }
    };

    if (await compiles(genCmd)) {
      params.testCommand = genCmd;
    } else {
      logger.warn(
        `[goal-as-test] Generated test does NOT compile — escalating to a stronger QA-author model...`,
      );
      let recovered = false;
      try {
        // Strong author: Sonnet when an Anthropic key is configured, else the
        // tier's critic / a strong cloud model.
        const qaProvider = (process.env.ANTHROPIC_API_KEY
          ? 'anthropic'
          : config.models?.critic?.provider || 'google') as any;
        const qaModel = process.env.ANTHROPIC_API_KEY
          ? 'claude-sonnet-4-6'
          : config.models?.critic?.model || 'gemini-2.5-pro';
        const regen = await generateTestFile({
          targetFile: params.targetFile,
          objective: params.objective,
          workingDir: params.workingDirectory,
          framework: params.testFramework,
          provider: qaProvider,
          model: qaModel,
          verbose: options.verbose,
        });
        const regenCmd = rewriteCargoBin(regen.testCommand);
        if (await compiles(regenCmd)) {
          logger.info(
            `[goal-as-test] QA-author (${qaModel}) produced a COMPILING test — using it.`,
          );
          params.testCommand = regenCmd;
          recovered = true;
        }
      } catch (qaErr) {
        logger.warn(
          `[goal-as-test] QA-author escalation failed: ${String(qaErr)}`,
        );
      }
      if (!recovered) {
        logger.warn(
          `[goal-as-test] No compiling test could be generated — DISCARDING it and ` +
            `falling back to "${providedCmd}" (refusing to drive a source fix with a broken test).`,
        );
        try {
          const fsp = await import('node:fs/promises');
          const p = await import('node:path');
          await fsp.rm(
            p.resolve(params.workingDirectory, genResult.testFilePath),
            { force: true },
          );
        } catch {}
        params.testCommand = providedCmd;
      }
    }
    // ─────────────────────────────────────────────────────────────────────────
  } catch (genErr) {
    logger.warn(
      `[goal-as-test] Test generation failed: ${String(genErr)} — falling back ` +
        `to the provided command`,
    );
  }
}

async function runTierLoop(
  target: string,
  options: RunOptions,
  config: any,
  tierConfigPath: string,
): Promise<void> {
  // T030: Load and validate tier config
  let tierConfig: TierEscalationConfig;
  try {
    tierConfig = await loadTierConfig(
      path.resolve(process.cwd(), tierConfigPath),
    );
  } catch (err: any) {
    const errors = validateTierConfig(null);
    logger.error(`Tier config error: ${err.message}`);
    if (errors.length > 0) {
      for (const e of errors) logger.error(`  - ${e}`);
    }
    process.exit(1);
  }

  // T029: Warn if legacy flags used alongside --tier-config
  const legacyFlags: string[] = [];
  if (options.simpleIterations) legacyFlags.push('--simple');
  if (options.noEscalate) legacyFlags.push('--no-escalate');
  if (options.fullMode) legacyFlags.push('--full');
  if (legacyFlags.length > 0) {
    logger.warn(
      `Warning: The following flags are ignored when --tier-config is active: ${legacyFlags.join(', ')}`,
    );
  }

  // T009: Print startup banner — tier table
  const totalTiers = tierConfig.tiers.length;
  logger.info(`\n┌─────────────────────────────────────────┐`);
  logger.info(
    `│  Tier Escalation Plan (${totalTiers} tier(s))${' '.repeat(Math.max(0, 9 - String(totalTiers).length))}       │`,
  );
  logger.info(`├──────┬────────────────┬────────┬────────┤`);
  logger.info(`│  #   │  Name          │  Mode  │  Model │`);
  logger.info(`├──────┼────────────────┼────────┼────────┤`);
  for (let i = 0; i < tierConfig.tiers.length; i++) {
    const t = tierConfig.tiers[i];
    const num = String(i + 1).padEnd(2);
    const name = t.name.slice(0, 14).padEnd(14);
    const mode = t.mode.padEnd(6);
    const model = t.models.artisan.slice(0, 6).padEnd(6);
    logger.info(`│  ${num}  │  ${name}  │ ${mode} │ ${model} │`);
  }
  logger.info(`└──────┴────────────────┴────────┴────────┘`);

  // T026: Open audit DB if configured
  let auditDb = null;
  const resolvedDbPath = tierConfig.global?.auditDbPath
    ? path.resolve(process.cwd(), tierConfig.global.auditDbPath)
    : null;
  if (resolvedDbPath) {
    try {
      auditDb = openAuditDatabase(resolvedDbPath);
      logger.info(`[audit] Opened SQLite DB at: ${resolvedDbPath}`);
    } catch (err: any) {
      logger.warn(
        `[audit] Failed to open audit DB: ${err.message} — continuing without audit`,
      );
    }
  }

  // T026: Generate runId and write initial run_metadata
  const runId = uuidv4();
  const startedAt = new Date().toISOString();
  const params = await prepareRunParameters(target, options, config);

  // Goal-as-Test (shared helper) — generate a behavioral test when the command is
  // compile-only. (PRD maloop_unification U1/U3/U4)
  await maybeGenerateBehavioralTest(params, options, config);

  if (auditDb) {
    writeRunMetadata(auditDb, {
      runId,
      objective: params.objective,
      workingDirectory: params.workingDirectory,
      testCommand: params.testCommand,
      tierConfigPath: path.resolve(process.cwd(), tierConfigPath),
      startedAt,
      outcome: 'in_progress',
    });
  }

  // Initialize infrastructure + agents
  const { providerRouter, costTracker, iterationManager, contextMonitor } =
    await initializeInfrastructure(params, config);
  const agents = await initializeAgents(
    config,
    providerRouter,
    costTracker,
    options,
  );

  contextMonitor.registerAgent('librarian', agents.librarian.getConfig().model);
  contextMonitor.registerAgent('artisan', agents.artisan.getConfig().model);
  contextMonitor.registerAgent('critic', agents.critic.getConfig().model);

  // Create initial AgentContext
  let context = createAgentContext({
    sessionId: runId,
    iteration: 0,
    maxIterations: params.maxIterations,
    objective: params.objective,
    workingDirectory: params.workingDirectory,
    testCommand: params.testCommand,
    testFramework: params.testFramework as any,
    maxCostUsd: params.maxBudget,
    maxDurationMinutes: params.maxDuration,
    targetFile: params.targetFile,
    requirements: params.requirements,
  });

  // T008/T015/T016/T017: Loop through tiers
  const tierResults: import('../../lifecycle/types').TierRunResult[] = [];
  let overallSuccess = false;
  let successTierName: string | undefined;
  let successIteration: number | undefined;
  let budgetStopped = false;

  for (let i = 0; i < tierConfig.tiers.length; i++) {
    const tier = tierConfig.tiers[i];

    // Apply tier model overrides to agents
    if (tier.models?.artisan) {
      const artisanSpec = parseModelSpec(tier.models.artisan);
      agents.artisan.updateConfig({ provider: artisanSpec.provider, model: artisanSpec.model, think: tier.think?.artisan });
    }
    if (tier.models?.librarian) {
      const libSpec = parseModelSpec(tier.models.librarian);
      agents.librarian.updateConfig({ provider: libSpec.provider, model: libSpec.model, think: tier.think?.librarian });
    }
    if (tier.models?.critic) {
      const critSpec = parseModelSpec(tier.models.critic);
      agents.critic.updateConfig({ provider: critSpec.provider, model: critSpec.model, think: tier.think?.critic });
    }

    const { result, finalContext } = await runTier(
      {
        runId,
        tierConfig: tier,
        tierIndex: i,
        totalTiers: tierConfig.tiers.length,
        context,
        agents,
        testRunner: contextMonitor,
        db: auditDb,
      },
      (ctx, ags, _testRunner) => runSimpleIteration(ctx, ags, contextMonitor),
    );

    tierResults.push(result);
    context = finalContext;

    if (result.success) {
      overallSuccess = true;
      successTierName = tier.name;
      const successRecord = result.records.find(
        (r) => r.testStatus === 'passed',
      );
      successIteration = successRecord?.iteration;
      break;
    }

    if (result.exitReason === 'budget_exhausted') {
      budgetStopped = true;
      break;
    }

    // Not last tier and not success: build accumulated summary and inject escalation context (T017)
    if (i < tierConfig.tiers.length - 1) {
      const summary = buildAccumulatedSummary(tierResults);
      context = withTierEscalationContext(context, summary);
      logger.info(
        `\n[tier-escalation] Tier ${i + 1} "${tier.name}" exhausted (${result.iterationsRan} iterations). Escalating to tier ${i + 2}...`,
      );
      logger.info(
        `  Accumulated: ${summary.totalIterationsAcrossTiers} iteration(s), $${summary.totalCostUsdAcrossTiers.toFixed(4)}`,
      );
      if (summary.lastFailedTests.length > 0) {
        logger.info(
          `  Last failing tests: ${summary.lastFailedTests.slice(0, 3).join(', ')}`,
        );
      }
    }
  }

  // T011/T018: Print final multi-tier report
  const totalCost = tierResults.reduce((s, r) => s + r.totalCostUsd, 0);
  const totalIterations = tierResults.reduce((s, r) => s + r.iterationsRan, 0);

  logger.info('\n' + '='.repeat(60));
  logger.info('Tier Escalation Report');
  logger.info('='.repeat(60));
  logger.info('');

  // Per-tier rows
  const statusLabel = (
    r: import('../../lifecycle/types').TierRunResult,
    idx: number,
  ): string => {
    if (r.success) return 'success';
    if (r.exitReason === 'budget_exhausted') return 'budget_stopped';
    if (idx < tierResults.length) return 'failed';
    return 'not_reached';
  };

  for (let i = 0; i < tierConfig.tiers.length; i++) {
    const tier = tierConfig.tiers[i];
    const result = tierResults[i];
    if (!result) {
      logger.info(`  Tier ${i + 1}: ${tier.name} [${tier.mode}] — not_reached`);
      continue;
    }
    const label = statusLabel(result, i);
    logger.info(
      `  Tier ${i + 1}: ${tier.name} [${tier.mode}] — ${result.iterationsRan} iter(s), $${result.totalCostUsd.toFixed(4)} — ${label}`,
    );
  }

  logger.info('');
  logger.info(
    `  Total: ${totalIterations} iteration(s), $${totalCost.toFixed(4)}`,
  );
  logger.info(
    `  Outcome: ${overallSuccess ? 'SUCCESS' : budgetStopped ? 'BUDGET_EXHAUSTED' : 'FAILED'}`,
  );

  // T027: Audit path + run ID
  if (resolvedDbPath) {
    logger.info('');
    logger.info(`  Audit DB: ${resolvedDbPath}`);
    logger.info(`  Run ID:   ${runId}`);
    if (!overallSuccess) {
      logger.info(
        `\n  Query hint: sqlite3 "${resolvedDbPath}" "SELECT * FROM tier_attempts WHERE run_id='${runId}' ORDER BY tier_index, iteration;"`,
      );
    }
  }

  logger.info('='.repeat(60));

  // T026: Update run_metadata with final outcome
  if (auditDb) {
    const outcomeValue: 'success' | 'failed' | 'budget_exhausted' =
      overallSuccess
        ? 'success'
        : budgetStopped
          ? 'budget_exhausted'
          : 'failed';
    updateRunMetadata(auditDb, runId, {
      completedAt: new Date().toISOString(),
      outcome: outcomeValue,
      resolvedTierName: successTierName,
      resolvedIteration: successIteration,
    });
    closeAuditDatabase(auditDb);
  }

  process.exit(overallSuccess ? 0 : 1);
}
