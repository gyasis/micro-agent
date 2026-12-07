/**
 * Artisan Agent
 *
 * Code generator using Claude Sonnet 4.5 for writing production-quality code.
 * Takes context from Librarian and produces code changes to achieve the objective.
 *
 * @module agents/artisan
 */

import { BaseAgent, AgentResult, TokenUsage } from '../base-agent';
import type {
  AgentContext,
  ArtisanOutput,
  CodeChange,
  FileContext,
} from '../base/agent-context';
import { promises as fs } from 'fs';
import path from 'path';
import type { MemoryVault } from '../../memory/memory-vault';
import { calculateCost } from '../../llm/cost-calculator';
import { findExistingTests } from '../../helpers/test-generator';
import {
  resolveLanguage,
  codeBlockRegexFor,
  type LanguageProfile,
} from '../../helpers/language-support';

export interface CodeGenerationRequest {
  objective: string;
  targetFile?: string;
  context: FileContext[];
  testCommand: string;
  testFramework: string;
  constraints?: string[];
  /** Errors from the PREVIOUS iteration's test/compile run, to fix this time.
   *  Critical for convergence under per-iteration context reset (the artisan
   *  would otherwise regenerate blind — origin: gentle-eye 2026-05-27). */
  previousErrors?: string[];
  /** Full current text of the target file and its test file, read from disk. */
  sources?: FileContext[];
}

export interface GeneratedCode {
  filePath: string;
  content: string;
  reasoning: string;
  dependencies?: string[];
}

export class ArtisanAgent extends BaseAgent {
  private memoryVault?: MemoryVault;

  /**
   * Wire MemoryVault for learning from past errors (T063)
   */
  public wireMemoryVault(memoryVault: MemoryVault): void {
    this.memoryVault = memoryVault;
    this.logger.info('MemoryVault wired to Artisan agent');
  }

  /**
   * Execute code generation:
   * 1. Analyze context from Librarian
   * 2. Query MemoryVault for similar error patterns (T063)
   * 3. Generate code using Claude with learned solutions
   * 4. Parse and validate output
   * 5. Prepare code changes
   */
  protected async onExecute(
    context: AgentContext,
  ): Promise<AgentResult<ArtisanOutput>> {
    this.emitProgress('Starting code generation', {
      objective: context.objective,
      contextFiles: context.librarianContext?.relevantFiles.length || 0,
    });

    // Track token usage across all LLM calls
    let totalTokensUsed = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    try {
      // Step 1: Build generation request
      const request = this.buildGenerationRequest(context);
      request.sources = await this.readSources(
        request.targetFile,
        context.workingDirectory,
      );
      this.emitProgress('Generation request prepared');

      // Step 1.5: Query MemoryVault for similar errors (T063)
      const learnedSolutions = await this.queryMemoryVault(context);
      if (learnedSolutions.length > 0) {
        this.emitProgress('Found learned solutions from MemoryVault', {
          count: learnedSolutions.length,
        });
      }

      // Step 2: Generate code with Claude (including learned solutions)
      const { generated, usage } = await this.generateCode(
        request,
        context,
        learnedSolutions,
      );
      if (usage) {
        totalTokensUsed += usage.total;
        totalInputTokens += usage.input;
        totalOutputTokens += usage.output;
      }
      this.emitProgress('Code generated', { file: generated.filePath });

      // Step 3: Prepare code changes
      const changes = await this.prepareChanges(
        generated,
        context.workingDirectory,
      );
      this.emitProgress('Changes prepared', { count: changes.length });

      // Step 4: Write code to disk
      await this.writeCode(generated, context.workingDirectory);
      this.emitProgress('Code written to disk');

      // Calculate cost from token usage
      const cost = calculateCost(
        this.config.model,
        totalInputTokens,
        totalOutputTokens,
      );

      return {
        success: true,
        data: {
          code: generated.content,
          filePath: generated.filePath,
          changes,
          reasoning: generated.reasoning,
          tokensUsed: totalTokensUsed,
          cost,
        },
        tokensUsed: totalTokensUsed,
        cost,
        duration: 0,
      };
    } catch (error) {
      this.logger.error('Artisan execution failed', error);
      throw error;
    }
  }

  /**
   * Build code generation request from context
   */
  private buildGenerationRequest(context: AgentContext): CodeGenerationRequest {
    // Surface the previous iteration's test/compile failures so the artisan
    // FIXES them (it regenerates under context-reset, so this must be re-fed).
    const previousErrors: string[] = (
      (context.test as any)?.lastResult?.failures || []
    )
      .map((f: any) => f?.errorMessage)
      .filter((m: any): m is string => typeof m === 'string' && m.length > 0);

    return {
      objective: context.objective,
      targetFile: context.targetFile,
      context: context.librarianContext?.relevantFiles || context.relatedFiles,
      testCommand: context.test.command,
      testFramework: context.test.framework,
      constraints: context.constraints,
      previousErrors,
    };
  }

  /**
   * Read the target file and its test file in full. The model must return the
   * whole target file, so it has to see the whole file and what the tests expect.
   */
  private async readSources(
    targetFile: string | undefined,
    workingDirectory: string,
  ): Promise<FileContext[]> {
    if (!targetFile) return [];
    const paths = [path.resolve(workingDirectory, targetFile)];
    const testFile = await findExistingTests(targetFile, workingDirectory);
    if (testFile) paths.push(testFile);

    const sources: FileContext[] = [];
    for (const p of paths) {
      try {
        sources.push({
          path: path.relative(workingDirectory, p),
          content: await fs.readFile(p, 'utf-8'),
        });
      } catch {
        // A target that does not exist yet is a new file; nothing to show.
      }
    }
    return sources;
  }

  /**
   * Query MemoryVault for similar error patterns (T063)
   */
  private async queryMemoryVault(context: AgentContext): Promise<
    Array<{
      errorCategory: string;
      solution: string;
      successRate: number;
    }>
  > {
    if (!this.memoryVault) {
      return [];
    }

    try {
      // Query for previous test failures related to this objective
      const objective = context.objective.toLowerCase();

      const results = await this.memoryVault.searchSimilarErrors(objective, {
        limit: 3,
        minSimilarity: 0.7,
        language:
          (context.metadata?.language as string) ||
          resolveLanguage(context.test?.framework).language,
      });

      this.logger.info('MemoryVault query results', {
        resultsFound: results.length,
      });

      return results;
    } catch (error) {
      this.logger.warn('Failed to query MemoryVault', error);
      return [];
    }
  }

  /**
   * Generate code using Claude with learned solutions (T063)
   */
  private async generateCode(
    request: CodeGenerationRequest,
    context: AgentContext,
    learnedSolutions: Array<{
      errorCategory: string;
      solution: string;
      successRate: number;
    }> = [],
  ): Promise<{ generated: GeneratedCode; usage: TokenUsage }> {
    const prompt = this.buildCodePrompt(request, context, learnedSolutions);

    try {
      const response = await this.callLLM(prompt, {
        systemPrompt: ARTISAN_SYSTEM_PROMPT,
        temperature: 0.7,
      });

      if (response.finishReason === 'length') {
        throw new Error(
          'Model output was cut off at its token limit before the code was complete',
        );
      }
      const generated = this.parseCodeResponse(response.content, request);
      return { generated, usage: response.usage };
    } catch (error) {
      this.logger.error('Code generation failed', error);
      throw new Error(`Failed to generate code: ${error}`);
    }
  }

  /**
   * Build code generation prompt with learned solutions (T063)
   */
  private buildCodePrompt(
    request: CodeGenerationRequest,
    context: AgentContext,
    learnedSolutions: Array<{
      errorCategory: string;
      solution: string;
      successRate: number;
    }> = [],
  ): string {
    const contextSection = this.formatContextFiles(request.context);
    const librarianSummary =
      context.librarianContext?.contextSummary ||
      'No context summary available';

    // Centralized language resolution — NO hardcoded language anywhere below.
    const profile = resolveLanguage(request.testFramework, request.targetFile);

    const testInfo = `Target language: ${profile.label}
Test command: ${request.testCommand}
Test framework: ${request.testFramework}`;

    // CONVERGENCE: the previous attempt's compiler/test errors. The model
    // regenerates under context-reset, so without this it repeats the same
    // mistakes (origin: gentle-eye 2026-05-27 — 5 blind iterations re-adding
    // the same unused import).
    const previousErrorsSection =
      request.previousErrors && request.previousErrors.length > 0
        ? `\n⚠️ YOUR PREVIOUS ATTEMPT FAILED with these errors — FIX THEM in this revision:\n${request.previousErrors
            .map((e) => '```\n' + e.slice(0, 1500) + '\n```')
            .join('\n')}\n`
        : '';

    const constraintsSection = request.constraints
      ? `\nConstraints:\n${request.constraints.map((c) => `- ${c}`).join('\n')}`
      : '';

    // T063: Include learned solutions from MemoryVault
    const learnedSection =
      learnedSolutions.length > 0
        ? `\nLearned solutions from past iterations:
${learnedSolutions
  .map(
    (sol, i) =>
      `${i + 1}. ${sol.errorCategory}: ${sol.solution} (success rate: ${(sol.successRate * 100).toFixed(0)}%)`,
  )
  .join('\n')}

IMPORTANT: Apply these learned solutions to avoid repeating past mistakes.`
        : '';

    return `Objective: ${request.objective}

${request.targetFile ? `Target file: ${request.targetFile}` : 'New file to create'}

Context summary:
${librarianSummary}

${testInfo}
${previousErrorsSection}
${this.formatSources(request.sources || [])}
Relevant files:
${contextSection}
${constraintsSection}
${learnedSection}

Generate production-quality ${profile.label} code to achieve the objective. Follow these requirements:
1. Write clean, maintainable, well-documented ${profile.label} code
2. Include proper error handling
3. Follow ${profile.practices}
4. Ensure code will pass the specified tests
5. Use existing patterns from the codebase
6. Output ${profile.label} ONLY — do NOT emit any other language
7. Keep the existing code: change only what the objective and the tests need, and add nothing they do not ask for
${learnedSolutions.length > 0 ? '8. Apply learned solutions listed above to avoid past mistakes' : ''}

Output format: exactly ONE fenced ${profile.fence} code block containing the
COMPLETE ${profile.label} implementation (no placeholder comments, no "rest of
code" — the full file as I will paste it verbatim). After the block, explain
your reasoning in 2-3 sentences.`;
  }

  /**
   * Format the full target and test files for the prompt
   */
  private formatSources(sources: FileContext[]): string {
    if (sources.length === 0) return '';
    return (
      sources
        .map((f) => `Current contents of ${f.path}:\n\`\`\`\n${f.content}\n\`\`\``)
        .join('\n\n') + '\n'
    );
  }

  /**
   * Format context files for prompt
   */
  private formatContextFiles(files: FileContext[]): string {
    const topFiles = files.slice(0, 5); // Limit to top 5 to avoid token overuse

    return topFiles
      .map((file) => {
        const preview = file.content.split('\n').slice(0, 30).join('\n');
        return `File: ${file.path}
${file.relevanceScore ? `Relevance: ${file.relevanceScore.toFixed(2)}` : ''}
\`\`\`
${preview}
${file.content.split('\n').length > 30 ? '... (truncated)' : ''}
\`\`\``;
      })
      .join('\n\n');
  }

  /**
   * Parse code from LLM response
   */
  private parseCodeResponse(
    response: string,
    request: CodeGenerationRequest,
  ): GeneratedCode {
    // Extract code from markdown code blocks — language-aware (prefers the
    // target fence, falls back to any fenced block).
    const profile = resolveLanguage(request.testFramework, request.targetFile);
    const codeBlockRegex = codeBlockRegexFor(profile);
    const match = response.match(codeBlockRegex);

    if (!match) {
      throw new Error('No code block found in response');
    }

    const code = match[1].trim();

    // Extract reasoning (everything after the code block)
    const reasoningStart = response.indexOf(
      '```',
      match.index! + match[0].length,
    );
    const reasoning =
      reasoningStart !== -1
        ? response.substring(reasoningStart + 3).trim()
        : 'Code generated based on objective';

    // Determine file path
    const filePath =
      request.targetFile ||
      this.inferFilePath(code, request.objective, profile);

    return {
      filePath,
      content: code,
      reasoning,
    };
  }

  /**
   * Infer file path from code content and objective
   */
  private inferFilePath(
    code: string,
    objective: string,
    profile: LanguageProfile,
  ): string {
    const ext = profile.ext;
    // Try to extract from code structure (TS/JS form)
    const classMatch = code.match(/export\s+(?:default\s+)?class\s+(\w+)/);
    if (classMatch) {
      return `src/${this.toKebabCase(classMatch[1])}.${ext}`;
    }

    const functionMatch = code.match(/export\s+(?:async\s+)?function\s+(\w+)/);
    if (functionMatch) {
      return `src/${this.toKebabCase(functionMatch[1])}.${ext}`;
    }

    // Fallback: use objective
    const sanitized = objective
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .replace(/\s+/g, '-')
      .substring(0, 50);

    return `src/${sanitized}.${ext}`;
  }

  /**
   * Convert to kebab-case
   */
  private toKebabCase(str: string): string {
    return str.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  }

  /**
   * Prepare code changes
   */
  private async prepareChanges(
    generated: GeneratedCode,
    workingDir: string,
  ): Promise<CodeChange[]> {
    const fullPath = path.resolve(workingDir, generated.filePath);
    const changes: CodeChange[] = [];

    try {
      const before = await fs.readFile(fullPath, 'utf-8');

      changes.push({
        type: 'modify',
        file: generated.filePath,
        before,
        after: generated.content,
        description: `Updated ${generated.filePath}`,
      });
    } catch {
      // File doesn't exist, creating new file
      changes.push({
        type: 'create',
        file: generated.filePath,
        after: generated.content,
        description: `Created ${generated.filePath}`,
      });
    }

    return changes;
  }

  /**
   * Write generated code to disk
   */
  private async writeCode(
    generated: GeneratedCode,
    workingDir: string,
  ): Promise<void> {
    const fullPath = path.resolve(workingDir, generated.filePath);
    const dir = path.dirname(fullPath);

    // Ensure directory exists
    await fs.mkdir(dir, { recursive: true });

    // Write file
    await fs.writeFile(fullPath, generated.content, 'utf-8');

    this.logger.info('Code written', {
      file: generated.filePath,
      size: generated.content.length,
    });
  }

  /**
   * Validate generated code syntax
   */
  private async validateSyntax(
    code: string,
    filePath: string,
  ): Promise<boolean> {
    // Basic validation: check for common syntax errors
    const hasUnmatchedBraces = this.checkBracesBalance(code);
    if (!hasUnmatchedBraces) {
      this.emitWarning('Unmatched braces detected in generated code');
      return false;
    }

    return true;
  }

  /**
   * Check if braces are balanced
   */
  private checkBracesBalance(code: string): boolean {
    let balance = 0;

    for (const char of code) {
      if (char === '{') balance++;
      if (char === '}') balance--;
      if (balance < 0) return false;
    }

    return balance === 0;
  }
}

const ARTISAN_SYSTEM_PROMPT = `You are the Artisan, a code generation expert using Claude Sonnet 4.5.

Your role:
- Generate production-quality code that achieves the objective
- Follow existing codebase patterns and style
- Write clean, maintainable, well-documented code
- Include proper error handling and validation
- Ensure code will pass the specified tests

Output requirements:
1. Provide code in a markdown code block tagged with the TARGET LANGUAGE
   stated in the user message (e.g. \`\`\`rust, \`\`\`python, \`\`\`go, \`\`\`typescript).
   Write in that language ONLY — never substitute another language.
2. Follow the existing file structure and naming conventions
3. Use the target language's idiomatic types, error handling, and doc comments
4. After the code block, explain your reasoning in 2-3 sentences

Focus on correctness, clarity, and maintainability.`;
