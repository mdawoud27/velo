import { BadGatewayException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiService } from './ai.service';

function makeConfig(apiKey = 'fake-groq-key') {
  return {
    getOrThrow: jest.fn().mockReturnValue(apiKey),
  } as unknown as ConfigService;
}

describe('AiService', () => {
  let service: AiService;
  let config: ConfigService;

  beforeEach(() => {
    config = makeConfig();
    service = new AiService(config);
  });

  describe('suggest', () => {
    it('parses and returns JSON suggestion from Groq', async () => {
      const mockResult = { title: 'New Task', priority: 'HIGH' };
      (service as any).groq = {
        chat: {
          completions: {
            create: jest.fn().mockResolvedValue({
              choices: [{ message: { content: JSON.stringify(mockResult) } }],
            }),
          },
        },
      };

      const result = await service.suggest({ context: 'Build user auth' });

      expect(result).toEqual(mockResult);
    });

    it('throws BadGatewayException when Groq API throws an error', async () => {
      (service as any).groq = {
        chat: {
          completions: {
            create: jest.fn().mockRejectedValue(new Error('Groq timeout')),
          },
        },
      };

      await expect(service.suggest({ context: 'Test' })).rejects.toThrow(BadGatewayException);
    });

    it('times out a stalled Groq request and throws BadGatewayException', async () => {
      jest.useFakeTimers();
      const create = jest.fn(
        (_request: unknown, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), {
              once: true,
            });
          }),
      );
      (service as any).groq = { chat: { completions: { create } } };

      try {
        const result = service.suggest({ context: 'Test' });
        const rejection = expect(result).rejects.toThrow(BadGatewayException);
        await jest.advanceTimersByTimeAsync(15_000);

        await rejection;
        expect(create.mock.calls[0][1].signal.aborted).toBe(true);
        expect(create.mock.calls[0][1].maxRetries).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('throws BadGatewayException when Groq returns empty content', async () => {
      (service as any).groq = {
        chat: {
          completions: {
            create: jest.fn().mockResolvedValue({
              choices: [{ message: { content: '' } }],
            }),
          },
        },
      };

      await expect(service.suggest({ context: 'Test' })).rejects.toThrow(BadGatewayException);
    });

    it('throws BadGatewayException when Groq returns unparseable JSON', async () => {
      (service as any).groq = {
        chat: {
          completions: {
            create: jest.fn().mockResolvedValue({
              choices: [{ message: { content: 'Not valid json' } }],
            }),
          },
        },
      };

      await expect(service.suggest({ context: 'Test' })).rejects.toThrow(BadGatewayException);
    });
  });

  describe('streamSuggest', () => {
    it('times out a stalled Groq request and emits BadGatewayException', async () => {
      jest.useFakeTimers();
      let streamError: unknown;
      const create = jest.fn((_request: unknown, options: { signal: AbortSignal }) =>
        Promise.resolve({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              new Promise((resolve) => {
                options.signal.addEventListener('abort', () => resolve({ done: true }), {
                  once: true,
                });
              }),
          }),
        }),
      );
      (service as any).groq = { chat: { completions: { create } } };

      try {
        service.streamSuggest({ context: 'Test' }).subscribe({
          error: (error) => {
            streamError = error;
          },
        });
        await jest.advanceTimersByTimeAsync(15_000);

        expect(streamError).toBeInstanceOf(BadGatewayException);
        expect(create.mock.calls[0][1].signal.aborted).toBe(true);
        expect(create.mock.calls[0][1].maxRetries).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('aborts the Groq request when the client unsubscribes', () => {
      const create = jest.fn(
        (_request: unknown, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), {
              once: true,
            });
          }),
      );
      (service as any).groq = { chat: { completions: { create } } };

      const subscription = service.streamSuggest({ context: 'Test' }).subscribe();
      const signal = create.mock.calls[0][1].signal as AbortSignal;

      subscription.unsubscribe();

      expect(signal.aborted).toBe(true);
    });
  });
});
