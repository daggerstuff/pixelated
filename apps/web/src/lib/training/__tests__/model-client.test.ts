import { describe, expect, it, vi } from 'vitest'

import {
  buildTrainingModelEndpoint,
  generateClientReply,
  generateRubricEvaluation,
  isTrainingModelConfigured,
  resolveTrainingModelConfig,
  TrainingModelError,
  type ClientReplyGeneration,
  type GenerateClientReplyInput,
  type GenerateRubricEvaluationInput,
  type GeneratedRubricDimension,
  type RubricGeneration,
  type TrainingModelConfig,
  type TrainingModelErrorCode,
  type TrainingModelRubricDimension,
  type TrainingModelScenarioPrompt,
  type TrainingModelTurn,
} from '../model-client'

const TRAINING_ENV = {
  TRAINING_LLM_BASE_URL: 'http://127.0.0.1:18736/v1',
  TRAINING_LLM_API_KEY: 'fixture-key',
  TRAINING_LLM_MODEL: 'training-double',
}

const TURNS: TrainingModelTurn[] = [
  {
    id: 'turn-client-0',
    authorRole: 'client',
    content: 'I am not sure this is helping.',
  },
  {
    id: 'turn-trainee-1',
    authorRole: 'trainee',
    content: 'What feels hardest right now?',
  },
  {
    id: 'turn-client-1',
    authorRole: 'client',
    content: 'Talking about it.',
  },
]

const RUBRIC: { dimensions: TrainingModelRubricDimension[] } = {
  dimensions: [
    {
      id: 'd1',
      label: 'Open question',
      maxScore: 4,
      weight: 0.5,
      indicators: ['what', 'how'],
    },
    {
      id: 'd2',
      label: 'Reflection',
      maxScore: 2,
      weight: 0.5,
      indicators: ['seems'],
    },
  ],
}

const completionResponse = (
  content: string,
  status = 200,
  headers: Record<string, string> = {},
): Response =>
  new Response(
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      model: 'training-double',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content },
        },
      ],
    }),
    {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    },
  )

const requestBody = (
  init: RequestInit | undefined,
): Record<string, unknown> => {
  if (typeof init?.body !== 'string') {
    throw new Error('expected a JSON string request body')
  }
  return JSON.parse(init.body) as Record<string, unknown>
}

const lastUserContent = (
  init: RequestInit | undefined,
): Record<string, unknown> => {
  const body = requestBody(init) as {
    messages: Array<{ role: string; content: string }>
  }
  const user = body.messages.findLast((message) => message.role === 'user')
  if (!user) throw new Error('missing user message')
  return JSON.parse(user.content) as Record<string, unknown>
}

const hangingFetch = (): typeof fetch =>
  vi.fn<typeof fetch>((_url, init) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        'abort',
        () => reject(init.signal?.reason ?? new Error('aborted')),
        { once: true },
      )
    })
  })

describe('training model configuration', () => {
  it('resolves TRAINING_LLM_* and normalizes the chat completions endpoint', () => {
    const config: TrainingModelConfig | null =
      resolveTrainingModelConfig(TRAINING_ENV)
    expect(config).toEqual({
      baseUrl: 'http://127.0.0.1:18736',
      endpoint: 'http://127.0.0.1:18736/v1/chat/completions',
      apiKey: 'fixture-key',
      model: 'training-double',
    })
    expect(buildTrainingModelEndpoint('http://127.0.0.1:18736/v1')).toBe(
      'http://127.0.0.1:18736/v1/chat/completions',
    )
    expect(buildTrainingModelEndpoint('http://127.0.0.1:18736/v1/')).toBe(
      'http://127.0.0.1:18736/v1/chat/completions',
    )
    expect(buildTrainingModelEndpoint('http://127.0.0.1:18736/')).toBe(
      'http://127.0.0.1:18736/v1/chat/completions',
    )
    expect(buildTrainingModelEndpoint('http://127.0.0.1:18736')).toBe(
      'http://127.0.0.1:18736/v1/chat/completions',
    )
  })

  it('falls back to LLM_* per field when TRAINING_LLM_* is unset', () => {
    expect(
      resolveTrainingModelConfig({
        LLM_BASE_URL: 'http://fallback.example/v1',
        LLM_API_KEY: 'fallback-key',
        LLM_DEFAULT_MODEL: 'fallback-model',
      }),
    ).toEqual({
      baseUrl: 'http://fallback.example',
      endpoint: 'http://fallback.example/v1/chat/completions',
      apiKey: 'fallback-key',
      model: 'fallback-model',
    })

    expect(
      resolveTrainingModelConfig({
        TRAINING_LLM_BASE_URL: 'http://training.example/v1',
        LLM_API_KEY: 'fallback-key',
        LLM_DEFAULT_MODEL: 'fallback-model',
      }),
    ).toEqual({
      baseUrl: 'http://training.example',
      endpoint: 'http://training.example/v1/chat/completions',
      apiKey: 'fallback-key',
      model: 'fallback-model',
    })
  })

  it('prefers TRAINING_LLM_* when both names are set', () => {
    expect(
      resolveTrainingModelConfig({
        TRAINING_LLM_BASE_URL: 'http://training.example/v1',
        TRAINING_LLM_API_KEY: 'training-key',
        TRAINING_LLM_MODEL: 'training-model',
        LLM_BASE_URL: 'http://fallback.example/v1',
        LLM_API_KEY: 'fallback-key',
        LLM_DEFAULT_MODEL: 'fallback-model',
      }),
    ).toMatchObject({
      apiKey: 'training-key',
      model: 'training-model',
      endpoint: 'http://training.example/v1/chat/completions',
    })
  })

  it('reports unconfigured when base URL, API key, or model is missing', () => {
    expect(resolveTrainingModelConfig({})).toBeNull()
    expect(isTrainingModelConfigured({})).toBe(false)
    expect(isTrainingModelConfigured(TRAINING_ENV)).toBe(true)

    for (const missing of [
      { ...TRAINING_ENV, TRAINING_LLM_BASE_URL: '' },
      { ...TRAINING_ENV, TRAINING_LLM_API_KEY: '   ' },
      { ...TRAINING_ENV, TRAINING_LLM_MODEL: '' },
    ]) {
      expect(resolveTrainingModelConfig(missing)).toBeNull()
      expect(isTrainingModelConfigured(missing)).toBe(false)
    }
  })

  it('resolves as unconfigured when every model env var is empty or whitespace-only', () => {
    const blankEnv = {
      TRAINING_LLM_BASE_URL: '',
      TRAINING_LLM_API_KEY: '   ',
      TRAINING_LLM_MODEL: '',
      LLM_BASE_URL: ' ',
      LLM_API_KEY: '',
      LLM_DEFAULT_MODEL: '\t',
    }
    expect(resolveTrainingModelConfig(blankEnv)).toBeNull()
    expect(isTrainingModelConfigured(blankEnv)).toBe(false)
  })

  it('falls back to LLM_* when TRAINING_LLM_* values are blank', () => {
    expect(
      resolveTrainingModelConfig({
        TRAINING_LLM_BASE_URL: '',
        TRAINING_LLM_API_KEY: '   ',
        TRAINING_LLM_MODEL: '',
        LLM_BASE_URL: 'http://fallback.example/v1',
        LLM_API_KEY: 'fallback-key',
        LLM_DEFAULT_MODEL: 'fallback-model',
      }),
    ).toEqual({
      baseUrl: 'http://fallback.example',
      endpoint: 'http://fallback.example/v1/chat/completions',
      apiKey: 'fallback-key',
      model: 'fallback-model',
    })
  })
})

describe('generateClientReply', () => {
  it('posts an OpenAI-compatible non-streaming request and returns the validated reply', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe('http://127.0.0.1:18736/v1/chat/completions')
      expect(init?.method).toBe('POST')
      const headers = init?.headers as Record<string, string>
      expect(headers['Authorization']).toBe('Bearer fixture-key')
      expect(headers['Content-Type']).toBe('application/json')

      const body = requestBody(init) as {
        model: string
        stream: boolean
        temperature: number
        max_tokens: number
        messages: Array<{ role: string; content: string }>
      }
      expect(body.model).toBe('training-double')
      expect(body.stream).toBe(false)
      expect(body.temperature).toBe(0)
      expect(body.max_tokens).toBeGreaterThan(0)
      expect(body.messages[0]?.role).toBe('system')
      expect(body.messages.at(-1)?.role).toBe('user')

      const prompt = lastUserContent(init)
      expect(prompt['kind']).toBe('client_reply')
      expect(prompt['scenario']).toMatchObject({
        id: 'synthetic-meeting-discomfort',
        title: 'Meeting discomfort',
      })
      expect(prompt['turns']).toEqual([
        {
          id: 'turn-client-0',
          authorRole: 'client',
          content: TURNS[0].content,
        },
        {
          id: 'turn-trainee-1',
          authorRole: 'trainee',
          content: TURNS[1].content,
        },
        {
          id: 'turn-client-1',
          authorRole: 'client',
          content: TURNS[2].content,
        },
      ])

      return completionResponse(
        JSON.stringify({ content: 'I need a moment to think.' }),
      )
    })

    const scenario: TrainingModelScenarioPrompt = {
      id: 'synthetic-meeting-discomfort',
      title: 'Meeting discomfort',
    }
    const input: GenerateClientReplyInput = {
      turns: TURNS,
      scenario,
      env: TRAINING_ENV,
      fetchImpl: fetchImpl,
    }
    const result: ClientReplyGeneration = await generateClientReply(input)

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      content: 'I need a moment to think.',
      model: 'training-double',
      attempts: 1,
    })
  })

  it('throws 503 LLM_NOT_CONFIGURED without calling fetch when unset', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    await expect(
      generateClientReply({
        turns: TURNS,
        env: {},
        fetchImpl: fetchImpl,
      }),
    ).rejects.toMatchObject({
      name: 'TrainingModelError',
      code: 'LLM_NOT_CONFIGURED',
      status: 503,
      retryAfterSeconds: null,
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('throws 503 LLM_NOT_CONFIGURED when model env vars are empty strings', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    await expect(
      generateClientReply({
        turns: TURNS,
        env: {
          TRAINING_LLM_BASE_URL: '',
          TRAINING_LLM_API_KEY: '',
          TRAINING_LLM_MODEL: '',
          LLM_BASE_URL: '',
          LLM_API_KEY: '',
          LLM_DEFAULT_MODEL: '',
        },
        fetchImpl: fetchImpl,
      }),
    ).rejects.toMatchObject({
      name: 'TrainingModelError',
      code: 'LLM_NOT_CONFIGURED',
      status: 503,
      retryAfterSeconds: null,
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('retries once on a 5xx response and succeeds', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('upstream down', { status: 500 }))
      .mockResolvedValueOnce(
        completionResponse(JSON.stringify({ content: 'Recovered reply.' })),
      )

    const result = await generateClientReply({
      turns: TURNS,
      env: TRAINING_ENV,
      fetchImpl: fetchImpl,
    })

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(result).toEqual({
      content: 'Recovered reply.',
      model: 'training-double',
      attempts: 2,
    })
  })

  it('retries once on a network error and succeeds', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce(
        completionResponse(JSON.stringify({ content: 'Second attempt.' })),
      )

    const result = await generateClientReply({
      turns: TURNS,
      env: TRAINING_ENV,
      fetchImpl: fetchImpl,
    })

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(result.attempts).toBe(2)
    expect(result.content).toBe('Second attempt.')
  })

  it('never retries 4xx responses and maps them to 503 CLIENT_REPLY_UNAVAILABLE', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response('bad request', { status: 400 }),
    )

    await expect(
      generateClientReply({
        turns: TURNS,
        env: TRAINING_ENV,
        fetchImpl: fetchImpl,
      }),
    ).rejects.toMatchObject({
      code: 'CLIENT_REPLY_UNAVAILABLE',
      status: 503,
      retryAfterSeconds: '1',
      upstreamStatus: 400,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('maps exhausted 5xx retries to 503 CLIENT_REPLY_UNAVAILABLE with Retry-After', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response('upstream down', { status: 503 }),
    )

    let caught: unknown
    try {
      await generateClientReply({
        turns: TURNS,
        env: TRAINING_ENV,
        fetchImpl: fetchImpl,
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(TrainingModelError)
    expect(caught).toMatchObject({
      code: 'CLIENT_REPLY_UNAVAILABLE',
      status: 503,
      retryAfterSeconds: '1',
      upstreamStatus: 503,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('times out a hung attempt, retries once, then maps to 503 CLIENT_REPLY_UNAVAILABLE', async () => {
    const fetchImpl = hangingFetch()

    await expect(
      generateClientReply({
        turns: TURNS,
        env: TRAINING_ENV,
        timeoutMs: 20,
        fetchImpl,
      }),
    ).rejects.toMatchObject({
      code: 'CLIENT_REPLY_UNAVAILABLE',
      status: 503,
      retryAfterSeconds: '1',
      upstreamStatus: null,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('recovers when the first attempt times out and the retry succeeds', async () => {
    const hang = hangingFetch()
    const fetchImpl = vi
      .fn()
      .mockImplementationOnce(hang)
      .mockResolvedValueOnce(
        completionResponse(JSON.stringify({ content: 'After timeout.' })),
      )

    const result = await generateClientReply({
      turns: TURNS,
      env: TRAINING_ENV,
      timeoutMs: 20,
      fetchImpl: fetchImpl,
    })

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ content: 'After timeout.', attempts: 2 })
  })

  it('caps retries at one even when a larger maxRetries is requested', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response('upstream down', { status: 502 }),
    )
    await expect(
      generateClientReply({
        turns: TURNS,
        env: TRAINING_ENV,
        maxRetries: 5,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'CLIENT_REPLY_UNAVAILABLE' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    const noRetryFetch = vi.fn<typeof fetch>(
      async () => new Response('upstream down', { status: 502 }),
    )
    await expect(
      generateClientReply({
        turns: TURNS,
        env: TRAINING_ENV,
        maxRetries: 0,
        fetchImpl: noRetryFetch,
      }),
    ).rejects.toMatchObject({ code: 'CLIENT_REPLY_UNAVAILABLE' })
    expect(noRetryFetch).toHaveBeenCalledTimes(1)
  })

  it('maps malformed model output to 502 CLIENT_REPLY_INVALID without retrying', async () => {
    const malformedBodies: Array<() => Response> = [
      () =>
        new Response('not-json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      () =>
        new Response('{}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      () => completionResponse('not-json-content'),
      () => completionResponse(JSON.stringify({})),
      () => completionResponse(JSON.stringify({ content: '   ' })),
      () => completionResponse(JSON.stringify({ content: 42 })),
    ]

    const expectedCode: TrainingModelErrorCode = 'CLIENT_REPLY_INVALID'
    for (const makeResponse of malformedBodies) {
      const fetchImpl = vi.fn<typeof fetch>(async () => makeResponse())
      await expect(
        generateClientReply({
          turns: TURNS,
          env: TRAINING_ENV,
          fetchImpl: fetchImpl,
        }),
      ).rejects.toMatchObject({
        code: expectedCode,
        status: 502,
        retryAfterSeconds: null,
      })
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
  })
})

describe('generateRubricEvaluation', () => {
  it('posts the rubric prompt and returns validated dimensions with citations', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const prompt = lastUserContent(init)
      expect(prompt['kind']).toBe('rubric')
      expect(prompt['sessionId']).toBe('session-1')
      expect(prompt['rubricVersion']).toBe('rubric-v1')
      expect(prompt['rubric']).toMatchObject({
        dimensions: [
          { id: 'd1', maxScore: 4 },
          { id: 'd2', maxScore: 2 },
        ],
      })
      return completionResponse(
        JSON.stringify({
          dimensions: [
            {
              id: 'd1',
              score: 1,
              matchedIndicators: ['what'],
              citedTurnIds: ['turn-trainee-1'],
            },
            {
              id: 'd2',
              score: 0.5,
              matchedIndicators: [],
              citedTurnIds: ['turn-trainee-1', 'turn-trainee-1'],
            },
          ],
          comments: 'Fixture feedback.',
        }),
      )
    })

    const input: GenerateRubricEvaluationInput = {
      sessionId: 'session-1',
      rubricVersion: 'rubric-v1',
      turns: TURNS,
      rubric: RUBRIC,
      env: TRAINING_ENV,
      fetchImpl: fetchImpl,
    }
    const result: RubricGeneration = await generateRubricEvaluation(input)
    const dimensions: GeneratedRubricDimension[] = [
      {
        id: 'd1',
        score: 1,
        matchedIndicators: ['what'],
        citedTurnIds: ['turn-trainee-1'],
      },
      {
        id: 'd2',
        score: 0.5,
        matchedIndicators: [],
        citedTurnIds: ['turn-trainee-1'],
      },
    ]

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      dimensions,
      comments: 'Fixture feedback.',
      model: 'training-double',
      attempts: 1,
    })
  })

  it('throws 503 LLM_NOT_CONFIGURED without calling fetch when unset', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    await expect(
      generateRubricEvaluation({
        turns: TURNS,
        rubric: RUBRIC,
        env: {},
        fetchImpl: fetchImpl,
      }),
    ).rejects.toMatchObject({
      code: 'LLM_NOT_CONFIGURED',
      status: 503,
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('maps exhausted upstream failure to 503 CLIENT_REPLY_UNAVAILABLE with Retry-After', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response('upstream down', { status: 500 }),
    )
    await expect(
      generateRubricEvaluation({
        turns: TURNS,
        rubric: RUBRIC,
        env: TRAINING_ENV,
        fetchImpl: fetchImpl,
      }),
    ).rejects.toMatchObject({
      code: 'CLIENT_REPLY_UNAVAILABLE',
      status: 503,
      retryAfterSeconds: '1',
      upstreamStatus: 500,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('maps malformed rubric output and invalid citations to 502 RUBRIC_INVALID', async () => {
    const malformedOutputs: unknown[] = [
      {},
      { dimensions: [] },
      {
        dimensions: [
          {
            id: 'unknown',
            score: 1,
            matchedIndicators: [],
            citedTurnIds: ['turn-trainee-1'],
          },
        ],
      },
      {
        dimensions: [
          {
            id: 'd1',
            score: 1,
            matchedIndicators: [],
            citedTurnIds: ['turn-trainee-1'],
          },
        ],
      },
      {
        dimensions: [
          {
            id: 'd1',
            score: 5,
            matchedIndicators: [],
            citedTurnIds: ['turn-trainee-1'],
          },
          {
            id: 'd2',
            score: 1,
            matchedIndicators: [],
            citedTurnIds: ['turn-trainee-1'],
          },
        ],
      },
      {
        dimensions: [
          {
            id: 'd1',
            score: -1,
            matchedIndicators: [],
            citedTurnIds: ['turn-trainee-1'],
          },
          {
            id: 'd2',
            score: 1,
            matchedIndicators: [],
            citedTurnIds: ['turn-trainee-1'],
          },
        ],
      },
      {
        dimensions: [
          { id: 'd1', score: 1, matchedIndicators: [], citedTurnIds: [] },
          {
            id: 'd2',
            score: 1,
            matchedIndicators: [],
            citedTurnIds: ['turn-trainee-1'],
          },
        ],
      },
      {
        dimensions: [
          {
            id: 'd1',
            score: 1,
            matchedIndicators: [],
            citedTurnIds: ['turn-client-1'],
          },
          {
            id: 'd2',
            score: 1,
            matchedIndicators: [],
            citedTurnIds: ['turn-trainee-1'],
          },
        ],
      },
      {
        dimensions: [
          {
            id: 'd1',
            score: 1,
            matchedIndicators: [],
            citedTurnIds: ['invented-turn'],
          },
          {
            id: 'd2',
            score: 1,
            matchedIndicators: [],
            citedTurnIds: ['turn-trainee-1'],
          },
        ],
      },
      {
        dimensions: [
          {
            id: 'd1',
            score: 1,
            matchedIndicators: 'what',
            citedTurnIds: ['turn-trainee-1'],
          },
          {
            id: 'd2',
            score: 1,
            matchedIndicators: [],
            citedTurnIds: ['turn-trainee-1'],
          },
        ],
      },
    ]

    for (const output of malformedOutputs) {
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        completionResponse(JSON.stringify(output)),
      )
      await expect(
        generateRubricEvaluation({
          turns: TURNS,
          rubric: RUBRIC,
          env: TRAINING_ENV,
          fetchImpl: fetchImpl,
        }),
      ).rejects.toMatchObject({
        code: 'RUBRIC_INVALID',
        status: 502,
        retryAfterSeconds: null,
      })
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
  })

  it('rejects a non-JSON model envelope as 502 RUBRIC_INVALID', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response('not-json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    await expect(
      generateRubricEvaluation({
        turns: TURNS,
        rubric: RUBRIC,
        env: TRAINING_ENV,
        fetchImpl: fetchImpl,
      }),
    ).rejects.toMatchObject({
      code: 'RUBRIC_INVALID',
      status: 502,
    })
  })
})
