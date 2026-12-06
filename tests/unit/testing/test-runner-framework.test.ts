import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { TestRunner } from '../../../src/testing/test-runner';

const hasPytest = (() => {
  try {
    execSync('python3 -m pytest --version', { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

// A Python project with no pytest.ini / pyproject.toml: directory detection says 'custom'.
describe.skipIf(!hasPytest)('TestRunner framework selection', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ma-fw-'));
    writeFileSync(join(dir, 'test_ok.py'), 'def test_a():\n    assert 1 == 1\n');
    writeFileSync(join(dir, 'run.sh'), 'python3 -m pytest -v -p no:cacheprovider\n');
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads the framework from the command when the directory gives none', async () => {
    const r = await new TestRunner().runTests({
      workingDirectory: dir,
      testCommand: 'python3 -m pytest -v -p no:cacheprovider',
    });
    expect(r.results.summary.status).toBe('passed');
    expect(r.results.summary.passed).toBe(1);
  });

  it('treats an explicit custom framework like no answer', async () => {
    const r = await new TestRunner().runTests({
      workingDirectory: dir,
      testCommand: 'python3 -m pytest -v -p no:cacheprovider',
      framework: 'custom',
    });
    expect(r.results.summary.status).toBe('passed');
  });

  it('uses the framework the caller names when the command hides it', async () => {
    const r = await new TestRunner().runTests({
      workingDirectory: dir,
      testCommand: 'sh run.sh',
      framework: 'pytest',
    });
    expect(r.results.summary.status).toBe('passed');
    expect(r.results.summary.passed).toBe(1);
  });
});
