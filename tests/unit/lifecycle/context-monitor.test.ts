import { describe, it, expect, vi } from 'vitest';
import { ContextMonitor } from '../../../src/lifecycle/context-monitor';

describe('ContextMonitor with a model of unknown context window', () => {
  it('counts tokens but raises no threshold and requests no reset', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = new ContextMonitor({});
    m.registerAgent('artisan', 'ornith-1.5-35b:latest');

    expect(m.trackTokens('artisan', 50_000)).toBeNull();
    expect(m.shouldResetContext()).toBe(false);

    const u = m.getUsage('artisan')!;
    expect(u.tokens).toBe(50_000);
    expect(Number.isNaN(u.percentage)).toBe(true);
  });

  it('still warns past 40% for a model with a known window', () => {
    const m = new ContextMonitor({ known: 10_000 });
    m.registerAgent('critic', 'known');
    expect(m.trackTokens('critic', 4_500)?.level).toBe('warning');
    expect(m.shouldResetContext()).toBe(true);
  });
});
