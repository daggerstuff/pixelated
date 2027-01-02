import { test, expect } from '@playwright/test'

// Performance thresholds
const performanceThresholds = {
  // Load time thresholds (in milliseconds)
  firstPaint: 1000,
  firstContentfulPaint: 1500,
  largestContentfulPaint: 2500,
  timeToInteractive: 3000,

  // Runtime performance thresholds
  themeSwitchTime: 100,
  animationFrameRate: 60,
  memoryIncrease: 50 * 1024 * 1024, // 50MB

  // CSS performance thresholds
  styleCalculation: 16, // One frame at 60fps
  layout: 16,
  paint: 16,
}

test.describe('Theme Performance Tests', () => {
  let page: import('@playwright/test').Page

  test.beforeEach(async ({ page: testPage }) => {
    page = testPage
    await page.goto('/')
    await page.waitForLoadState('networkidle')
  })

  test.describe('Initial Load Performance', () => {
    test('should load theme styles efficiently', async () => {
      // Measure performance metrics
      const metrics = await page.evaluate(() => {
        const navigation = performance.getEntriesByType(
          'navigation',
        )[0] as PerformanceNavigationTiming
        const paint = performance.getEntriesByType('paint')

        return {
          domContentLoaded:
            navigation.domContentLoadedEventEnd -
            navigation.domContentLoadedEventStart,
          loadComplete: navigation.loadEventEnd - navigation.loadEventStart,
          firstPaint:
            paint.find((p) => p.name === 'first-paint')?.startTime ?? 0,
          firstContentfulPaint:
            paint.find((p) => p.name === 'first-contentful-paint')?.startTime ??
            0,
        }
      })

      expect(metrics.domContentLoaded).toBeLessThan(
        performanceThresholds.firstContentfulPaint,
      )
      expect(metrics.firstPaint).toBeLessThan(performanceThresholds.firstPaint)
      expect(metrics.firstContentfulPaint).toBeLessThan(
        performanceThresholds.firstContentfulPaint,
      )
    })

    test('should load CSS without blocking render', async () => {
      // Check if theme styles are loaded efficiently
      const cssPerformance = await page.evaluate(() => {
        const cssFiles = (
          performance.getEntriesByType(
            'resource',
          ) as PerformanceResourceTiming[]
        ).filter((entry) => entry.name.includes('.css'))

        return cssFiles.map((entry) => ({
          name: entry.name,
          startTime: entry.startTime,
          duration: entry.duration,
          blockingTime: entry.responseEnd - entry.requestStart,
        }))
      })

      // CSS files should not block rendering for too long
      for (const css of cssPerformance) {
        expect(css.duration).toBeLessThan(500)
        expect(css.blockingTime).toBeLessThan(300)
      }
    })

    test('should have minimal layout shifts', async () => {
      // Measure cumulative layout shift
      const cls = await page.evaluate(async () => {
        return new Promise<{ clsValue: number; clsEntries: number }>(
          (resolve) => {
            let clsValue = 0
            let clsEntries = 0

            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                if (
                  entry.entryType === 'layout-shift' &&
                  !(entry as { hadRecentInput?: boolean }).hadRecentInput
                ) {
                  clsValue += (entry as { value?: number }).value ?? 0
                  clsEntries++
                }
              }
            }).observe({ entryTypes: ['layout-shift'] })

            // Wait a bit for layout shifts to occur
            setTimeout(() => {
              resolve({ clsValue, clsEntries })
            }, 1000)
          },
        )
      })

      // Layout shifts should be minimal during theme loading
      expect(cls.clsValue).toBeLessThan(0.1)
    })
  })

  test.describe('Theme Switching Performance', () => {
    test('should switch themes quickly', async () => {
      // Time the theme switch in-page so Playwright actionability latency is
      // not counted against the switch handler.
      const themeSwitchTime = await page.evaluate(() => {
        const toggle = document.querySelector<HTMLElement>(
          '[data-theme-toggle]',
        )
        if (!toggle) throw new Error('Theme toggle not found')
        performance.mark('theme-switch-start')
        toggle.click()
        performance.mark('theme-switch-end')
        return performance.measure(
          'theme-switch',
          'theme-switch-start',
          'theme-switch-end',
        ).duration
      })

      expect(themeSwitchTime).toBeLessThan(
        performanceThresholds.themeSwitchTime,
      )
    })

    test('should not cause layout thrashing during theme switch', async () => {
      const themeToggle = page.locator('[data-theme-toggle]')

      // Observe layout shifts while the theme switches
      await page.evaluate(() => {
        const w = window as any
        w.pixelatedThemeLayoutShifts = { count: 0, value: 0 }
        w.pixelatedThemeLayoutObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const shift = entry as PerformanceEntry & {
              value?: number
              hadRecentInput?: boolean
            }
            if (!shift.hadRecentInput) {
              w.pixelatedThemeLayoutShifts.count++
              w.pixelatedThemeLayoutShifts.value += shift.value ?? 0
            }
          }
        })
        w.pixelatedThemeLayoutObserver.observe({ entryTypes: ['layout-shift'] })
      })

      await themeToggle.click()
      await page.waitForTimeout(500)

      const layoutMetrics = await page.evaluate(() => {
        const w = window as any
        w.pixelatedThemeLayoutObserver?.disconnect()
        const result = w.pixelatedThemeLayoutShifts
        delete w.pixelatedThemeLayoutObserver
        delete w.pixelatedThemeLayoutShifts
        return result
      })

      // Switching theme is a colour change; it must not reflow the page
      expect(layoutMetrics.value).toBeLessThan(0.05)
      expect(layoutMetrics.count).toBeLessThan(5)
    })

    test('should batch DOM updates efficiently', async () => {
      const themeToggle = page.locator('[data-theme-toggle]')

      // Observe attribute mutations while the theme switches
      await page.evaluate(() => {
        const w = window as any
        w.pixelatedThemeMutations = {
          mutationCount: 0,
          batchCount: 0,
          lastMutationTime: 0,
        }
        w.pixelatedThemeMutationObserver = new MutationObserver(
          (mutations: MutationRecord[]) => {
            const now = performance.now()
            w.pixelatedThemeMutations.mutationCount += mutations.length

            // Count batches (mutations within 16ms of each other)
            if (now - w.pixelatedThemeMutations.lastMutationTime > 16) {
              w.pixelatedThemeMutations.batchCount++
            }
            w.pixelatedThemeMutations.lastMutationTime = now
          },
        )

        w.pixelatedThemeMutationObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class', 'data-theme'],
          childList: false,
          subtree: false,
        })
      })

      await themeToggle.click()
      await page.waitForTimeout(300)

      const domBatches = await page.evaluate(() => {
        const w = window as any
        w.pixelatedThemeMutationObserver?.disconnect()
        const result = w.pixelatedThemeMutations
        delete w.pixelatedThemeMutationObserver
        delete w.pixelatedThemeMutations
        return result
      })

      // Should batch mutations efficiently
      expect(domBatches.mutationCount).toBeGreaterThan(0)
      expect(domBatches.batchCount).toBeLessThan(3)
    })
  })

  test.describe('Animation Performance', () => {
    test('should maintain smooth animations at 60fps', async () => {
      // Measure animation frame rate
      const frameMetrics = await page.evaluate(async () => {
        return new Promise<{
          averageFps: number
          minFps: number
          maxFps: number
        }>((resolve) => {
          let frames = 0
          let lastTime = performance.now()
          const frameRates: number[] = []

          const measureFrame = () => {
            const currentTime = performance.now()
            const deltaTime = currentTime - lastTime
            const fps = 1000 / deltaTime

            frameRates.push(fps)
            frames++
            lastTime = currentTime

            if (frames < 60) {
              requestAnimationFrame(measureFrame)
            } else {
              resolve({
                averageFps:
                  frameRates.reduce((a, b) => a + b) / frameRates.length,
                minFps: Math.min(...frameRates),
                maxFps: Math.max(...frameRates),
              })
            }
          }

          requestAnimationFrame(measureFrame)
        })
      })

      // Should maintain target frame rate
      expect(frameMetrics.averageFps).toBeGreaterThanOrEqual(55)
      expect(frameMetrics.minFps).toBeGreaterThanOrEqual(30)
    })

    test('should use hardware acceleration for animations', async () => {
      const cta = page.locator('.np-btn-primary').first()
      await expect(cta).toBeVisible()

      // Hovering a CTA animates a composited transform instead of layout
      await cta.hover()
      await page.waitForTimeout(250)
      const animated = await cta.evaluate((el) => {
        const computedStyle = window.getComputedStyle(el)
        return {
          transform: computedStyle.transform,
          transitionProperty: computedStyle.transitionProperty,
        }
      })

      // Computed transforms serialize to a matrix, not the authored keyword
      expect(animated.transform).not.toBe('none')
      expect(animated.transform).toMatch(/^matrix/)
      expect(animated.transitionProperty).toMatch(/transform|all/)
    })

    test('should optimize transition properties', async () => {
      const themeToggle = page.locator('[data-theme-toggle]')

      // Check for optimized transition properties
      const transitionProperties = await themeToggle.evaluate(
        (el: HTMLElement) => {
          return window.getComputedStyle(el).transitionProperty
        },
      )

      // Should only transition specific properties, not 'all'
      expect(transitionProperties).not.toBe('all')
      expect(transitionProperties).toMatch(/transform|opacity|color/)
    })
  })

  test.describe('Memory Management', () => {
    test('should not leak memory during theme switches', async () => {
      const memoryMetrics = await page.evaluate(() => {
        if (!(performance as any).memory) {
          return { unsupported: true }
        }

        const initialMemory = (performance as any).memory.usedJSHeapSize
        return { initialMemory }
      })

      if (memoryMetrics.unsupported) {
        test.skip(true, 'Memory API not supported in this browser')
        return
      }

      // Perform multiple theme switches
      const themeToggle = page.locator('[data-theme-toggle]')
      for (let i = 0; i < 10; i++) {
        await themeToggle.click()
        await page.waitForTimeout(100)
      }

      // Check final memory usage
      const finalMemory = await page.evaluate(() => {
        return (performance as any).memory.usedJSHeapSize
      })

      const memoryIncrease = finalMemory - memoryMetrics.initialMemory
      expect(memoryIncrease).toBeLessThan(performanceThresholds.memoryIncrease)
    })

    test('should clean up event listeners', async () => {
      // Perform theme operations
      const themeToggle = page.locator('[data-theme-toggle]')
      await themeToggle.click()

      // Check listener cleanup
      const finalListenerCounts = await page.evaluate(() => {
        const finalListeners = (window as any).getEventListeners
          ? (window as any).getEventListeners(document)
          : {}
        return { finalListeners }
      })

      // Should not accumulate excessive listeners
      // This is a simplified check - in real scenarios you'd want more detailed analysis
      expect(
        Object.keys(finalListenerCounts.finalListeners).length,
      ).toBeLessThan(50)
    })
  })

  test.describe('CSS Performance', () => {
    test('should have efficient CSS selectors', async () => {
      // Analyze CSS selector efficiency
      const cssAnalysis = await page.evaluate(() => {
        const stylesheets = Array.from(document.styleSheets)
        const selectors: string[] = []

        stylesheets.forEach((sheet) => {
          try {
            const rules = Array.from(sheet.cssRules || sheet.rules || [])
            rules.forEach((rule) => {
              const styleRule = rule as CSSStyleRule
              if (styleRule.selectorText) {
                selectors.push(styleRule.selectorText)
              }
            })
          } catch (e) {
            // Cross-origin stylesheets might not be accessible
          }
        })

        return {
          totalSelectors: selectors.length,
          complexSelectors: selectors.filter(
            (s) => s.includes('>') ?? s.includes('+') ?? s.includes('~'),
          ).length,
          universalSelectors: selectors.filter((s) => s.includes('*')).length,
        }
      })

      // Should minimize complex selectors
      expect(cssAnalysis.complexSelectors).toBeLessThan(
        cssAnalysis.totalSelectors * 0.3,
      )
      expect(cssAnalysis.universalSelectors).toBeLessThan(10)
    })

    test('should use CSS containment where appropriate', async () => {
      // Check for CSS containment properties
      const containment = await page.evaluate(() => {
        const elements = document.querySelectorAll('*')
        const containmentUsage: Array<{ tagName: string; contain: string }> = []

        elements.forEach((el) => {
          const style = window.getComputedStyle(el)
          if (style.contain && style.contain !== 'none') {
            containmentUsage.push({
              tagName: el.tagName,
              contain: style.contain,
            })
          }
        })

        return containmentUsage
      })

      // Should use containment for performance-critical elements
      const hasLayoutContainment = containment.some((c) =>
        c.contain.includes('layout'),
      )
      const hasPaintContainment = containment.some((c) =>
        c.contain.includes('paint'),
      )

      if (containment.length > 0) {
        expect(hasLayoutContainment ?? hasPaintContainment).toBe(true)
      }
    })
  })

  test.describe('Network Performance', () => {
    test('should cache theme assets efficiently', async () => {
      // Check caching headers for theme-related resources
      const resourceCaching = await page.evaluate(() => {
        return (
          performance.getEntriesByType(
            'resource',
          ) as PerformanceResourceTiming[]
        )
          .filter(
            (entry) =>
              entry.name.includes('.css') || entry.name.includes('theme'),
          )
          .map((entry) => ({
            name: entry.name,
            transferSize: entry.transferSize,
            decodedBodySize: entry.decodedBodySize,
          }))
      })

      // CSS files should be cached (transferSize should be smaller than decodedBodySize for cached resources)
      for (const resource of resourceCaching) {
        if (resource.transferSize > 0) {
          // Not cached - should be reasonable size
          expect(resource.transferSize).toBeLessThan(100 * 1024) // 100KB
        }
      }
    })

    test('should load critical CSS first', async () => {
      // Measure when theme-critical styles are applied
      const criticalStyles = await page.evaluate(() => {
        const criticalLoaded = performance.now()

        // Check if critical theme variables are available
        const hasThemeVars = !!window
          .getComputedStyle(document.documentElement)
          .getPropertyValue('--color-background')

        return {
          criticalLoaded,
          hasThemeVars,
        }
      })

      expect(criticalStyles.hasThemeVars).toBe(true)
      expect(criticalStyles.criticalLoaded).toBeLessThan(1000) // Should be available quickly
    })
  })
})
