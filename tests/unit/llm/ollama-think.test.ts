import { describe, it, expect, vi, beforeEach } from 'vitest';

const { chat } = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock('ollama', () => {
  class Ollama {
    chat = chat;
  }
  return { default: { chat }, Ollama };
});

import { ProviderRouter } from '../../../src/llm/provider-router';

describe('Ollama think', () => {
  beforeEach(() => {
    chat.mockReset();
    chat.mockResolvedValue({ message: { content: 'ok' } });
    process.env.OLLAMA_BASE_URL = 'http://governor.test/llm/ollama';
  });

  const call = (think?: boolean) =>
    new ProviderRouter().complete({
      provider: 'ollama',
      model: 'm:latest',
      messages: [{ role: 'user', content: 'hi' }],
      think,
    });

  it('sends think:false when the role turns it off', async () => {
    await call(false);
    expect(chat.mock.calls[0][0].think).toBe(false);
  });

  it('sends think:true when the role turns it on', async () => {
    await call(true);
    expect(chat.mock.calls[0][0].think).toBe(true);
  });

  it('omits think when the role leaves it unset', async () => {
    await call(undefined);
    expect('think' in chat.mock.calls[0][0]).toBe(false);
  });
});
