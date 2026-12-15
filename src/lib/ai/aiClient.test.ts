import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The fallback loop lives in the renderer bridge (aiClient.chat). It walks
// FALLBACK_MODELS and must send the candidate model on each attempt, otherwise
// the main process always uses the persisted model and the loop is dead code.
// These tests mock window.electronAI and assert the model actually flows.

const FALLBACK_MODELS = [
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
];

interface CapturedChat {
  model?: string;
}

function installMockBridge(opts: {
  configuredModel: string;
  /** model -> whether it errors with a model-not-found message */
  failFor: (model: string) => boolean;
}) {
  const captured: CapturedChat[] = [];
  const calls: { getConfig: number; setConfig: { model: string }[] } = {
    getConfig: 0,
    setConfig: [],
  };

  const bridge = {
    getConfig: async () => {
      calls.getConfig++;
      return {
        success: true,
        data: {
          enabled: true,
          voiceEnabled: true,
          hasKey: true,
          model: opts.configuredModel,
          transcribeModel: 'whisper-large-v3',
        },
      };
    },
    setConfig: async (patch: { model: string }) => {
      calls.setConfig.push(patch);
      return {
        success: true,
        data: {
          enabled: true,
          voiceEnabled: true,
          hasKey: true,
          model: patch.model,
          transcribeModel: 'whisper-large-v3',
        },
      };
    },
    chat: async (payload: { model?: string }) => {
      captured.push({ model: payload.model });
      const model = payload.model || opts.configuredModel;
      if (opts.failFor(model)) {
        return { success: false, error: 'model does not exist or you do not have access to it' };
      }
      return {
        success: true,
        data: { message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
      };
    },
    transcribe: async () => ({ success: true, data: { text: '' } }),
  };

  (window as any).electronAI = bridge;
  return { captured, calls };
}

describe('aiClient.chat model fallback', () => {
  const origWindow = globalThis.window;

  beforeEach(() => {
    // aiClient reads window.electronAI; give it a clean object each test.
    globalThis.window = {} as any;
  });

  afterEach(() => {
    globalThis.window = origWindow;
    vi.restoreAllMocks();
  });

  it('walks fallback models and sends the candidate model on each attempt', async () => {
    // Configured model fails; the second fallback succeeds.
    const { aiClient } = await import('./aiClient');
    const { captured } = installMockBridge({
      configuredModel: FALLBACK_MODELS[0],
      failFor: (m) => m !== FALLBACK_MODELS[1],
    });

    const res = await aiClient.chat([{ role: 'user', content: 'hi' }]);

    expect(res.success).toBe(true);
    // First attempt = configured model, second = the next fallback.
    expect(captured.map((c) => c.model)).toEqual([FALLBACK_MODELS[0], FALLBACK_MODELS[1]]);
  });

  it('persists the first working model once a fallback succeeds', async () => {
    const { aiClient } = await import('./aiClient');
    const { calls } = installMockBridge({
      configuredModel: FALLBACK_MODELS[0],
      failFor: (m) => m !== FALLBACK_MODELS[2],
    });

    await aiClient.chat([{ role: 'user', content: 'hi' }]);

    // Should persist exactly one model switch — to the model that worked.
    expect(calls.setConfig).toHaveLength(1);
    expect(calls.setConfig[0].model).toBe(FALLBACK_MODELS[2]);
  });

  it('does not persist a model when the configured model already works', async () => {
    const { aiClient } = await import('./aiClient');
    const { calls, captured } = installMockBridge({
      configuredModel: FALLBACK_MODELS[0],
      failFor: () => false,
    });

    await aiClient.chat([{ role: 'user', content: 'hi' }]);

    expect(calls.setConfig).toHaveLength(0);
    expect(captured).toHaveLength(1);
    expect(captured[0].model).toBe(FALLBACK_MODELS[0]);
  });

  it('returns the real error without walking fallbacks on a non-model error', async () => {
    const { aiClient } = await import('./aiClient');
    installMockBridge({
      configuredModel: FALLBACK_MODELS[0],
      failFor: () => true, // fail "everything" but with a non-model error
    });
    // Overwrite chat to return a non-model error (e.g. rate limit / bad key).
    (window as any).electronAI.chat = async () => ({
      success: false,
      error: 'Groq rate limit reached - try again in a moment.',
    });

    const res = await aiClient.chat([{ role: 'user', content: 'hi' }]);
    expect(res.success).toBe(false);
    expect(res.error).toContain('rate limit');
  });
});
