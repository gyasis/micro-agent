import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtisanAgent } from '../../../src/agents/artisan/artisan.agent';
import { createAgentContext } from '../../../src/agents/base/agent-context';

const stubLogger: any = {
  child: () => stubLogger,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

// A target longer than the 30-line preview used for librarian context files.
const TARGET =
  Array.from({ length: 40 }, (_, i) => `CONST_${i} = ${i}`).join('\n') +
  '\n\ndef add(a, b):\n    return a - b\n';
const TESTS = 'from calc import add\n\ndef test_add():\n    assert add(2, 3) == 5\n';

describe('Artisan prompt carries the target and test files', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ma-artisan-'));
    writeFileSync(join(dir, 'calc.py'), TARGET);
    writeFileSync(join(dir, 'test_calc.py'), TESTS);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('includes the whole target file and its test file', async () => {
    const agent = new ArtisanAgent(
      { type: 'artisan', provider: 'ollama', model: 'm', temperature: 0, maxTokens: 0 } as any,
      stubLogger,
      {} as any,
      { recordCost: () => {} } as any,
    );
    const callLLM = vi
      .spyOn(agent as any, 'callLLM')
      .mockResolvedValue({
        content: '```python\n' + TARGET.replace('a - b', 'a + b') + '```\nFixed.',
        usage: { input: 1, output: 1, total: 2 },
      });

    await agent.initialize(
      createAgentContext({
        sessionId: 's',
        iteration: 1,
        maxIterations: 1,
        objective: 'Make the tests pass',
        workingDirectory: dir,
        testCommand: 'python3 -m pytest',
        testFramework: 'custom',
        maxCostUsd: 1,
        maxDurationMinutes: 1,
        targetFile: 'calc.py',
      }),
    );
    await agent.execute();

    const prompt = callLLM.mock.calls[0][0] as string;
    expect(prompt).toContain('Current contents of calc.py:');
    expect(prompt).toContain('CONST_39 = 39');
    expect(prompt).toContain('return a - b');
    expect(prompt).toContain('Current contents of test_calc.py:');
    expect(prompt).toContain('assert add(2, 3) == 5');
  });
});
