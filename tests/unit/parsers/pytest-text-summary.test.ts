import { describe, it, expect } from 'vitest';
import { PytestParser } from '../../../src/parsers/pytest-parser';

// Output captured from pytest 9.0.3 on a file with one passing, one failing
// and one skipped test.
const QUIET = `.Fs                                                                      [100%]
=================================== FAILURES ===================================
____________________________________ test_b ____________________________________

    def test_b():
>       assert 1 == 2
E       assert 1 == 2

test_m.py:5: AssertionError
=========================== short test summary info ============================
FAILED test_m.py::test_b - assert 1 == 2
1 failed, 1 passed, 1 skipped in 0.10s
`;

const VERBOSE = `test_m.py::test_a PASSED                                                 [ 33%]
test_m.py::test_b FAILED                                                 [ 66%]
test_m.py::test_c SKIPPED (unconditional skip)                           [100%]

=========================== short test summary info ============================
FAILED test_m.py::test_b - assert 1 == 2
==================== 1 failed, 1 passed, 1 skipped in 0.10s ====================
`;

describe('PytestParser text summary', () => {
  it('counts every test in quiet mode from the final line', async () => {
    const r = await new PytestParser().parse(QUIET);
    expect(r.summary).toMatchObject({
      total: 3,
      passed: 1,
      failed: 1,
      skipped: 1,
      status: 'failed',
    });
  });

  it('keeps the failure message from the short summary in quiet mode', async () => {
    const r = await new PytestParser().parse(QUIET);
    const failed = r.tests.find((t) => t.name === 'test_b');
    expect(failed?.status).toBe('failed');
    expect(failed?.error?.message).toBe('assert 1 == 2');
  });

  it('does not count a failure twice in verbose mode', async () => {
    const r = await new PytestParser().parse(VERBOSE);
    expect(r.summary).toMatchObject({ total: 3, passed: 1, failed: 1, skipped: 1 });
    expect(r.tests.filter((t) => t.name === 'test_b')).toHaveLength(1);
    expect(r.tests.find((t) => t.name === 'test_b')?.error?.message).toBe('assert 1 == 2');
  });

  it('reports a quiet all-pass run as passed with its count', async () => {
    const r = await new PytestParser().parse('..                                     [100%]\n2 passed in 0.01s\n');
    expect(r.summary).toMatchObject({ total: 2, passed: 2, failed: 0, status: 'passed' });
  });
});
