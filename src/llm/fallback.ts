import type { LLMProvider } from './types.js';
import { LLMError } from './types.js';

export function withFallback(primary: LLMProvider, alternative: () => LLMProvider | undefined): LLMProvider {
  return {
    name: primary.name,
    listModels: primary.listModels?.bind(primary),
    async complete(request) {
      try { return await primary.complete(request); }
      catch (error) {
        if (error instanceof LLMError && error.status && error.status < 500 && ![408,429].includes(error.status)) throw error;
        const provider = alternative();
        if (!provider) throw error;
        return provider.complete({ ...request, model: undefined,
          messages: request.messages.map(m => m.role === 'assistant' ? { ...m, raw: undefined } : m) });
      }
    },
  };
}
