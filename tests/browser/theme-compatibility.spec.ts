import { test, expect, Page, Browser, BrowserContext } from '@playwright/test'

// Test configuration for different browsers and devices
const testConfig = {
  browsers: ['chromium', 'firefox', 'webkit'],
  devices: [
    'Desktop Chrome',
    'Desktop Firefox',
    'Desktop Safari',
    'iPhone 12',
    'iPad',
  ],
  viewportSizes: [
    { name: 'mobile', width: 375, height: 667 },
    { name: 'tablet', width: 768, height: 1024 },
    { name: 'desktop', width: 1920, height: 1080 },
  ],
}

function getLuminance(color: string): number {
  const rgb = color.match(/\d+/g)?.map(Number) ?? [0, 0, 0]
  const [r = 0, g = 0, b = 0] = rgb.map((c) => {
    c = c / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function getContrastRatio(color1: string, color2: string): number {
  const lum1 = getLuminance(color1)
  const lum2 = getLuminance(color2)
  const brightest = Math.max(lum1, lum2)
  const darkest = Math.min(lum1, lum2)
  return (brightest + 0.05) / (darkest + 0.05)
}

function parseDurationMs(value: string): number[] {
  return value.split(',').map((part) => {
    const trimmed = part.trim()
    if (trimmed.endsWith('ms')) return parseFloat(trimmed)
    if (trimmed.endsWith('s')) return parseFloat(trimmed) * 1000
    return Number.NaN
  })
}

async function focusThemeToggleByKeyboard(page: Page): Promise<boolean> {
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press('Tab')
    const focused = await page.evaluate(
      () => document.activeElement?.hasAttribute('data-theme-toggle') ?? false,
    )
    if (focused) return true
  }
  return false
}

async function resolvePageColors(page: Page) {
  return page.evaluate(() => {
    const toRgb = (color: string) => {
      const canvas = document.createElement('canvas')
      canvas.width = 1
      canvas.height = 1
      const ctx = canvas.getContext('2d')
      if (!ctx) return color
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, 1, 1)
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
      const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data
      return `rgb(${r}, ${g}, ${b})`
    }

    const bodyStyle = window.getComputedStyle(document.body)
    return {
      theme: document.documentElement.getAttribute('data-theme'),
      textColor: toRgb(bodyStyle.color),
      bgColor: toRgb(bodyStyle.backgroundColor),
    }
  })
}

test.describe('Theme Compatibility Tests', () => {
  let page: Page
  let context: BrowserContext
  let browser: Browser

  test.beforeAll(async ({ browser: testBrowser }) => {
    browser = testBrowser
    context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
      javaScriptEnabled: true,
    })
    page = await context.newPage()
  })

  test.afterAll(async () => {
    await context.close()
  })

  test.beforeEach(async ({ baseURL }) => {
    await page.setViewportSize({ width: 1920, height: 1080 })
    await page.goto(baseURL ?? 'http://localhost:5173')
    await page.evaluate(() => localStorage.removeItem('theme'))
    await page.reload()
    await page.waitForLoadState('networkidle')
  })

  test.describe('Cross-Browser Theme Rendering', () => {
    test('should render light theme correctly across browsers', async ({
      browserName,
    }) => {
      // Set light theme
      await page.evaluate(() => {
        localStorage.setItem('theme', 'light')
      })

      await page.reload()

      // Verify the light theme tokens are applied
      const colors = await resolvePageColors(page)
      expect(colors.theme).toBe('light')
      expect(getLuminance(colors.bgColor)).toBeGreaterThan(0.8)
      expect(getLuminance(colors.textColor)).toBeLessThan(0.1)
      expect(
        getContrastRatio(colors.textColor, colors.bgColor),
      ).toBeGreaterThanOrEqual(4.5)

      // Screenshot for visual regression testing
      await page.screenshot({
        path: `tests/screenshots/${browserName}-light-theme.png`,
        fullPage: true,
      })
    })

    test('should render dark theme correctly across browsers', async ({
      browserName,
    }) => {
      // Set dark theme
      await page.evaluate(() => {
        localStorage.setItem('theme', 'dark')
      })

      await page.reload()

      // Verify the dark theme tokens are applied
      const colors = await resolvePageColors(page)
      expect(colors.theme).toBe('dark')
      expect(getLuminance(colors.bgColor)).toBeLessThan(0.05)
      expect(getLuminance(colors.textColor)).toBeGreaterThan(0.5)
      expect(
        getContrastRatio(colors.textColor, colors.bgColor),
      ).toBeGreaterThanOrEqual(4.5)

      // Screenshot for visual regression testing
      await page.screenshot({
        path: `tests/screenshots/${browserName}-dark-theme.png`,
        fullPage: true,
      })
    })

    test('should handle system theme preference', async ({
      browserName: _browserName,
    }) => {
      // Mock system dark preference
      await page.addInitScript(() => {
        Object.defineProperty(window, 'matchMedia', {
          writable: true,
          value: (query: string) => ({
            matches: query === '(prefers-color-scheme: dark)',
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          }),
        })
      })

      await page.evaluate(() => {
        localStorage.setItem('theme', 'system')
      })

      await page.reload()

      // The site is dark-first: a "system" preference resolves to the
      // authored dark tokens.
      const colors = await resolvePageColors(page)
      expect(['dark', 'system']).toContain(colors.theme)
      expect(getLuminance(colors.bgColor)).toBeLessThan(0.05)
      expect(getLuminance(colors.textColor)).toBeGreaterThan(0.5)
    })
  })

  test.describe('Theme Toggle Functionality', () => {
    test('should switch between themes correctly', async () => {
      const themeToggle = page.locator('[data-theme-toggle]')

      const readState = () =>
        page.evaluate(() => {
          const sun = document.querySelector('.nav-toggle-sun')
          const moon = document.querySelector('.nav-toggle-moon')
          return {
            theme: document.documentElement.getAttribute('data-theme'),
            stored: localStorage.getItem('theme'),
            sunDisplay: sun ? window.getComputedStyle(sun).display : '',
            moonDisplay: moon ? window.getComputedStyle(moon).display : '',
            meta: document
              .querySelector('meta[name="theme-color"]')
              ?.getAttribute('content'),
          }
        })

      const before = await readState()

      // Click to switch themes
      await themeToggle.click()

      // Verify theme changed and persisted
      const after = await readState()
      expect(after.theme).not.toBe(before.theme)
      expect(after.stored).toBe(after.theme)
      expect(after.meta).toBe(after.theme === 'light' ? '#f6f5f0' : '#0b0b0c')

      // Verify visual feedback (the sun/moon icon swaps)
      expect(after.sunDisplay).not.toBe(before.sunDisplay)
      expect(after.moonDisplay).not.toBe(before.moonDisplay)
    })

    test('should persist theme preference', async () => {
      // Switch via the real toggle, then reload
      await page.locator('[data-theme-toggle]').click()
      const storedTheme = await page.evaluate(() =>
        localStorage.getItem('theme'),
      )
      expect(['light', 'dark']).toContain(storedTheme)

      // Reload page
      await page.reload()

      // Verify theme persisted
      const persistedTheme = await page.evaluate(() =>
        localStorage.getItem('theme'),
      )
      expect(persistedTheme).toBe(storedTheme)

      const colors = await resolvePageColors(page)
      expect(colors.theme).toBe(storedTheme)
    })

    test('should update meta theme-color', async () => {
      const metaThemeColor = page.locator('meta[name="theme-color"]')

      // Test light theme
      await page.evaluate(() => {
        localStorage.setItem('theme', 'light')
      })
      await page.reload()

      const lightThemeColor = await metaThemeColor.getAttribute('content')
      expect(lightThemeColor).toBe('#f6f5f0')

      // Test dark theme
      await page.evaluate(() => {
        localStorage.setItem('theme', 'dark')
      })
      await page.reload()

      const darkThemeColor = await metaThemeColor.getAttribute('content')
      expect(darkThemeColor).toBe('#0b0b0c')
    })
  })

  test.describe('Responsive Design', () => {
    for (const viewport of testConfig.viewportSizes) {
      test(`should render correctly on ${viewport.name} viewport`, async ({
        browserName,
      }) => {
        await page.setViewportSize({
          width: viewport.width,
          height: viewport.height,
        })
        await page.reload()

        // Test theme toggle visibility
        const themeToggle = page.locator('[data-theme-toggle]')
        await expect(themeToggle).toBeVisible()

        // Test layout stability: no horizontal overflow
        const overflow = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }))
        expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth)

        // Screenshot for visual regression testing
        await page.screenshot({
          path: `tests/screenshots/${browserName}-${viewport.name}-responsive.png`,
          fullPage: true,
        })
      })
    }
  })

  test.describe('CSS Feature Support', () => {
    test('should support CSS custom properties', async () => {
      const supportsCustomProperties = await page.evaluate(() => {
        return CSS.supports('--test', '0')
      })
      expect(supportsCustomProperties).toBe(true)
    })

    test('should support backdrop-filter', async () => {
      const supportsBackdropFilter = await page.evaluate(() => {
        return (
          CSS.supports('backdrop-filter', 'blur(12px)') ||
          CSS.supports('-webkit-backdrop-filter', 'blur(12px)')
        )
      })

      // Should support either standard or webkit prefix
      expect(supportsBackdropFilter).toBe(true)
    })

    test('should support color-mix function', async () => {
      const supportsColorMix = await page.evaluate(() => {
        return CSS.supports('color', 'color-mix(in srgb, red, blue)')
      })

      // Modern browsers should support this
      const browserName = await page.evaluate(() => navigator.userAgent)
      if (
        browserName.includes('Chrome') ||
        browserName.includes('Firefox') ||
        browserName.includes('Safari')
      ) {
        expect(supportsColorMix).toBe(true)
      }
    })
  })

  test.describe('Accessibility', () => {
    test('should have proper ARIA labels', async () => {
      const themeToggle = page.locator('[data-theme-toggle]')
      await expect(themeToggle).toHaveAttribute(
        'aria-label',
        'Toggle color theme',
      )
    })

    test('should be keyboard navigable', async () => {
      // Tab to the toggle so :focus-visible applies
      expect(await focusThemeToggleByKeyboard(page)).toBe(true)

      const themeToggle = page.locator('[data-theme-toggle]')
      await expect(themeToggle).toBeFocused()

      // Check focus styles
      const focusStyles = await themeToggle.evaluate((el) => {
        const computedStyle = window.getComputedStyle(el)
        return {
          outline: computedStyle.outline,
          outlineWidth: computedStyle.outlineWidth,
        }
      })

      expect(focusStyles.outline).not.toBe('none')
      expect(focusStyles.outlineWidth).not.toBe('0px')
    })

    test('should support reduced motion preferences', async () => {
      // Set reduced motion preference
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.reload()

      const transitionDuration = await page.evaluate(() => {
        const toggle = document.querySelector('[data-theme-toggle]')
        return toggle
          ? window.getComputedStyle(toggle).transitionDuration
          : null
      })

      expect(transitionDuration).not.toBeNull()
      for (const duration of parseDurationMs(transitionDuration!)) {
        expect(duration).toBeLessThanOrEqual(0.01)
      }
    })

    test('should have sufficient color contrast', async () => {
      for (const theme of ['dark', 'light']) {
        await page.evaluate((t) => {
          localStorage.setItem('theme', t)
        }, theme)
        await page.reload()

        const colors = await resolvePageColors(page)
        expect(colors.theme).toBe(theme)
        expect(
          getContrastRatio(colors.textColor, colors.bgColor),
        ).toBeGreaterThanOrEqual(4.5)
      }
    })
  })

  test.describe('Performance', () => {
    test('should load theme styles efficiently', async () => {
      const performanceEntries = await page.evaluate(() => {
        return performance
          .getEntriesByType('resource')
          .filter((entry: any) => entry.name.includes('.css'))
          .map((entry: any) => ({
            name: entry.name,
            duration: entry.duration,
            size: entry.transferSize,
          }))
      })

      // CSS files should load quickly
      for (const entry of performanceEntries) {
        expect(entry.duration).toBeLessThan(1000) // Less than 1 second
      }
    })

    test('should not cause layout thrashing', async () => {
      // Measure layout performance during theme switch
      await page.evaluate(() => {
        performance.mark('theme-switch-start')
        document.querySelector<HTMLElement>('[data-theme-toggle]')?.click()
        performance.mark('theme-switch-end')
      })

      const measure = await page.evaluate(() => {
        return performance.measure(
          'theme-switch',
          'theme-switch-start',
          'theme-switch-end',
        )
      })

      expect(measure.duration).toBeLessThan(100) // Should be very fast
    })
  })

  test.describe('Browser-Specific Issues', () => {
    test('should handle Safari backdrop-filter gracefully', async ({
      browserName,
    }) => {
      if (browserName === 'webkit') {
        // Test glass morphism effects in Safari
        const glassElements = await page.locator('.glass-surface').count()

        if (glassElements > 0) {
          const backdropFilter = await page.evaluate(() => {
            const element = document.querySelector('.glass-surface')
            return (
              window.getComputedStyle(element!).backdropFilter ||
              window.getComputedStyle(element!).backdropFilter
            )
          })

          // Should have either standard or webkit backdrop filter
          expect(backdropFilter).toBeTruthy()
        }
      }
    })

    test('should handle Firefox color-scheme correctly', async ({
      browserName,
    }) => {
      if (browserName === 'firefox') {
        await page.evaluate(() => {
          localStorage.setItem('theme', 'dark')
        })
        await page.reload()

        const colorScheme = await page.evaluate(() => {
          return window.getComputedStyle(document.documentElement).colorScheme
        })

        // Firefox should respect color-scheme
        expect(colorScheme).toBeTruthy()
      }
    })

    test('should handle Chrome CSS custom properties', async ({
      browserName,
    }) => {
      if (browserName === 'chromium') {
        // Test complex CSS variable inheritance in Chrome
        const computedStyles = await page.evaluate(() => {
          const testElement = document.createElement('div')
          testElement.style.setProperty('--test-var', 'red')
          testElement.style.color = 'var(--test-var)'
          document.body.appendChild(testElement)

          return window.getComputedStyle(testElement).color
        })

        expect(computedStyles).toBe('rgb(255, 0, 0)')
      }
    })
  })
})
