import { describe, expect, it } from 'vitest'

import * as clinicalValidity from '../clinical-validity'

type Handler = (context: unknown) => Response | Promise<Response>

const REFUSAL_CODE = 'CLINICAL_VALIDITY_API_GONE'
const REFUSAL_ERROR = 'Clinical validity benchmark API is not available'

async function invoke(path: string, method = 'GET'): Promise<Response> {
  const url = new URL(`http://localhost${path}`)
  const handler = (clinicalValidity as Record<string, unknown>)['ALL'] as
    | Handler
    | undefined
  expect(handler).toBeTypeOf('function')
  return (handler as Handler)({
    request: new Request(url.toString(), { method }),
    url,
  })
}

describe('Clinical Validity API refusal', () => {
  it('returns 410 Gone with a stable JSON code on GET', async () => {
    const response = await invoke('/api/dashboard/clinical-validity')

    expect(response.status).toBe(410)
    expect(response.headers.get('Content-Type')).toBe('application/json')
    await expect(response.json()).resolves.toEqual({
      error: REFUSAL_ERROR,
      code: REFUSAL_CODE,
    })
  })

  it('ignores ?mock=true and never returns mock fields', async () => {
    const response = await invoke('/api/dashboard/clinical-validity?mock=true')

    expect(response.status).toBe(410)
    const body = await response.json()
    expect(body).toEqual({
      error: REFUSAL_ERROR,
      code: REFUSAL_CODE,
    })
    for (const field of [
      'passRate',
      'scoreDistribution',
      'queueDepth',
      'weeklyTrend',
      'mockData',
      'metadata',
    ]) {
      expect(body).not.toHaveProperty(field)
    }
    expect(JSON.stringify(body)).not.toMatch(/mock/i)
  })

  it('returns an identical non-random refusal on repeated calls and every method', async () => {
    const first = await invoke('/api/dashboard/clinical-validity')
    const second = await invoke('/api/dashboard/clinical-validity')
    expect(await first.text()).toBe(await second.text())

    for (const method of [
      'POST',
      'PUT',
      'PATCH',
      'DELETE',
      'HEAD',
      'OPTIONS',
    ]) {
      const response = await invoke('/api/dashboard/clinical-validity', method)
      expect(response.status).toBe(410)
      expect(response.headers.get('Content-Type')).toBe('application/json')
    }
  })
})
