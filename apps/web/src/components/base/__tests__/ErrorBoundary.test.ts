/** @vitest-environment node */

import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it } from 'vitest'

import ErrorBoundaryModule from '../ErrorBoundary.astro'

type RenderableComponent = Parameters<
  Awaited<ReturnType<typeof AstroContainer.create>>['renderToString']
>[0]

// The shared `*.astro` ambient declaration types components as `unknown`.
const ErrorBoundary = ErrorBoundaryModule as unknown as RenderableComponent

const doms: JSDOM[] = []

async function renderBoundary(props: Record<string, unknown> = {}) {
  const container = await AstroContainer.create()
  const html = await container.renderToString(ErrorBoundary, {
    props,
    slots: {
      default: '<div data-testid="test-content">Test Content</div>',
    },
  })

  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    runScripts: 'dangerously',
  })
  doms.push(dom)
  return { html, dom }
}

describe('ErrorBoundary', () => {
  afterEach(() => {
    while (doms.length > 0) {
      doms.pop()?.window.close()
    }
  })

  it('renders slotted children and keeps the fallback hidden at rest', async () => {
    const { dom } = await renderBoundary()
    const { document } = dom.window

    const content = document.querySelector('[data-testid="test-content"]')
    expect(content).not.toBeNull()
    expect(content?.textContent).toBe('Test Content')

    const fallback = document.querySelector<HTMLElement>('[slot="fallback"]')
    expect(fallback).not.toBeNull()
    expect(fallback?.hidden).toBe(true)
    expect(fallback?.textContent?.trim()).toBe(
      'Something went wrong. Please try refreshing the page.',
    )
  })

  it('renders a custom fallback message, still hidden at rest', async () => {
    const customFallback = 'Custom error message'
    const { dom } = await renderBoundary({ fallback: customFallback })
    const { document } = dom.window

    const fallback = document.querySelector<HTMLElement>('[slot="fallback"]')
    expect(fallback).not.toBeNull()
    expect(fallback?.textContent?.trim()).toBe(customFallback)
    expect(fallback?.hidden).toBe(true)
  })

  it('reveals the fallback when the window emits an error event', async () => {
    const { dom } = await renderBoundary()
    const { document } = dom.window

    const fallback = document.querySelector<HTMLElement>('[slot="fallback"]')
    expect(fallback?.hidden).toBe(true)

    dom.window.dispatchEvent(
      new dom.window.ErrorEvent('error', { message: 'boom' }),
    )

    expect(fallback?.hidden).toBe(false)
  })

  it('reveals the fallback on an unhandled rejection', async () => {
    const { dom } = await renderBoundary()
    const { document } = dom.window

    const fallback = document.querySelector<HTMLElement>('[slot="fallback"]')
    expect(fallback?.hidden).toBe(true)

    dom.window.dispatchEvent(new dom.window.Event('unhandledrejection'))

    expect(fallback?.hidden).toBe(false)
  })
})
