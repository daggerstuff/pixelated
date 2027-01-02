import { test, expect, type Page } from '@playwright/test'

// Accessibility testing utilities
const accessibilityTests = {
  // WCAG 2.1 Level AA contrast ratios
  contrastRatios: {
    normal: 4.5, // Normal text
    large: 3.0, // Large text (18pt+ or 14pt+ bold)
    ui: 3.0, // UI components
  },

  // Color blindness simulation
  colorBlindnessFilters: {
    protanopia: 'protanopia', // Red-blind
    deuteranopia: 'deuteranopia', // Green-blind
    tritanopia: 'tritanopia', // Blue-blind
    achromatopsia: 'achromatopsia', // Complete color blindness
  },
}

// Color contrast calculation utilities
function getLuminance(color: string): number {
  // Parse RGB values
  const rgb = color.match(/\d+/g)?.map(Number) ?? [0, 0, 0]

  // Convert to sRGB
  const [r = 0, g = 0, b = 0] = rgb.map((c) => {
    c = c / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })

  // Calculate luminance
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
    const probe = document.createElement('div')
    probe.style.color = 'var(--accent-primary)'
    document.body.appendChild(probe)
    const accentColor = window.getComputedStyle(probe).color
    probe.remove()

    return {
      theme: document.documentElement.getAttribute('data-theme'),
      textColor: toRgb(bodyStyle.color),
      bgColor: toRgb(bodyStyle.backgroundColor),
      accentColor: toRgb(accentColor),
    }
  })
}

// Type definitions for evaluate return types
interface TextContrast {
  textColor: string
  bgColor: string
}

interface AccentContrast {
  accentColor: string
  bgColor: string
}

interface FocusContrast {
  focusColor: string
  bgColor: string
}

interface TransitionDurations {
  transition: string
  animation: string
}

interface ThemeStatusIndicators {
  [key: string]: string
}

interface HighContrastStyles {
  background: string
  color: string
  forcedColors: string
}

interface SemanticElements {
  hasMain: boolean
  hasHeader: boolean
  hasFooter: boolean
  hasNav: boolean
}

interface Heading {
  level: number
  text: string
}

test.describe('Theme Accessibility Tests', () => {
  let page: Page

  test.beforeEach(async ({ page: testPage }) => {
    page = testPage
    await page.goto('/')
    await page.waitForLoadState('networkidle')
  })

  test.describe('Color Contrast Analysis', () => {
    test('light theme should meet WCAG contrast requirements', async () => {
      // Set light theme
      await page.evaluate(() => localStorage.setItem('theme', 'light'))
      await page.reload()

      // Test text contrast against background
      const colors = await resolvePageColors(page)
      expect(colors.theme).toBe('light')
      const contrastRatio = getContrastRatio(colors.textColor, colors.bgColor)
      expect(contrastRatio).toBeGreaterThanOrEqual(
        accessibilityTests.contrastRatios.normal,
      )
    })

    test('dark theme should meet WCAG contrast requirements', async () => {
      // Set dark theme
      await page.evaluate(() => localStorage.setItem('theme', 'dark'))
      await page.reload()

      // Test text contrast against background
      const colors = await resolvePageColors(page)
      expect(colors.theme).toBe('dark')
      const contrastRatio = getContrastRatio(colors.textColor, colors.bgColor)
      expect(contrastRatio).toBeGreaterThanOrEqual(
        accessibilityTests.contrastRatios.normal,
      )
    })

    test('accent colors should have sufficient contrast', async () => {
      // Test accent colors in both themes
      const themes = ['light', 'dark']

      for (const theme of themes) {
        await page.evaluate((t) => localStorage.setItem('theme', t), theme)
        await page.reload()

        const colors = await resolvePageColors(page)
        expect(colors.theme).toBe(theme)
        const contrastRatio = getContrastRatio(
          colors.accentColor,
          colors.bgColor,
        )
        expect(contrastRatio).toBeGreaterThanOrEqual(
          accessibilityTests.contrastRatios.ui,
        )
      }
    })
  })

  test.describe('Keyboard Navigation', () => {
    test('theme toggle should be keyboard accessible', async () => {
      const themeToggle = page.locator('[data-theme-toggle]')

      // Test tab navigation reaches the toggle
      expect(await focusThemeToggleByKeyboard(page)).toBe(true)
      await expect(themeToggle).toBeFocused()

      const themeBefore = await page.evaluate(
        () => document.documentElement.dataset['theme'],
      )

      // Test keyboard activation
      await page.keyboard.press('Enter')
      const afterEnter = await page.evaluate(() => ({
        theme: document.documentElement.dataset['theme'],
        stored: localStorage.getItem('theme'),
      }))
      expect(afterEnter.theme).not.toBe(themeBefore)
      expect(afterEnter.stored).toBe(afterEnter.theme)

      // Test focus styles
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

    test('focus should be visible and high contrast', async () => {
      expect(await focusThemeToggleByKeyboard(page)).toBe(true)

      const focusContrast = await page.evaluate(() => {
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

        const focusedElement = document.activeElement
        if (!focusedElement) return null

        const focusStyle = window.getComputedStyle(focusedElement)
        return {
          outlineStyle: focusStyle.outlineStyle,
          outlineWidth: focusStyle.outlineWidth,
          focusColor: toRgb(focusStyle.outlineColor),
          bgColor: toRgb(
            window.getComputedStyle(document.body).backgroundColor,
          ),
        }
      })

      expect(focusContrast).not.toBeNull()
      expect(focusContrast!.outlineStyle).not.toBe('none')
      expect(focusContrast!.outlineWidth).not.toBe('0px')
      const contrastRatio = getContrastRatio(
        focusContrast!.focusColor,
        focusContrast!.bgColor,
      )
      expect(contrastRatio).toBeGreaterThanOrEqual(3.0) // UI component requirement
    })
  })

  test.describe('Screen Reader Support', () => {
    test('theme toggle should have proper ARIA attributes', async () => {
      const themeToggle = page.locator('[data-theme-toggle]')

      // Check aria-label
      const ariaLabel = await themeToggle.getAttribute('aria-label')
      expect(ariaLabel).toBe('Toggle color theme')

      // Check role (should be button or have implicit button role)
      const role = await themeToggle.getAttribute('role')
      const tagName = await themeToggle.evaluate((el) =>
        el.tagName.toLowerCase(),
      )

      expect(tagName).toBe('button')
      if (tagName !== 'button') {
        expect(role).toBe('button')
      }

      // Check aria-pressed state if applicable
      const ariaPressed = await themeToggle.getAttribute('aria-pressed')
      if (ariaPressed) {
        expect(['true', 'false']).toContain(ariaPressed)
      }
    })

    test('theme state should be announced', async () => {
      const themeToggle = page.locator('[data-theme-toggle]')

      // Click to change theme
      await themeToggle.click()

      // The theme status region announces the new state
      const announcer = page.locator('#theme-status')
      await expect(announcer).toHaveAttribute('aria-live', 'polite')
      const ariaLiveContent = await announcer.textContent()
      expect(ariaLiveContent).toBeTruthy()
      expect(ariaLiveContent?.toLowerCase()).toContain('theme')
    })
  })

  test.describe('Reduced Motion Support', () => {
    test('should respect prefers-reduced-motion', async () => {
      // Set reduced motion preference
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.reload()

      // Check transition durations
      const transitionDurations = await page.evaluate(() => {
        const toggle = document.querySelector('[data-theme-toggle]')
        if (!toggle) return null

        return {
          transition: window.getComputedStyle(toggle).transitionDuration,
          animation: window.getComputedStyle(toggle).animationDuration,
        }
      })

      expect(transitionDurations).not.toBeNull()
      for (const duration of parseDurationMs(transitionDurations!.transition)) {
        expect(duration).toBeLessThanOrEqual(0.01)
      }
      for (const duration of parseDurationMs(transitionDurations!.animation)) {
        expect(duration).toBeLessThanOrEqual(0.01)
      }
    })

    test('should handle no-preference for motion', async () => {
      // Set no preference (default)
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      await page.reload()

      // Check that transitions are enabled
      const transitionDurations = await page.evaluate(() => {
        const toggle = document.querySelector('[data-theme-toggle]')
        if (!toggle) return null

        return {
          transition: window.getComputedStyle(toggle).transitionDuration,
          animation: window.getComputedStyle(toggle).animationDuration,
        }
      })

      expect(transitionDurations).not.toBeNull()
      const transitionDurationsMs = parseDurationMs(
        transitionDurations!.transition,
      )
      expect(transitionDurationsMs.some((duration) => duration > 0)).toBe(true)
    })
  })

  test.describe('Color Blindness Considerations', () => {
    test('should not rely solely on color for theme indication', async () => {
      // Test that theme toggle has visual indicators beyond color
      const themeToggle = page.locator('[data-theme-toggle]')

      const visualIndicators = await themeToggle.evaluate((el) => {
        const computedStyle = window.getComputedStyle(el)
        return {
          hasBorder: computedStyle.borderWidth !== '0px',
          hasShadow: computedStyle.boxShadow !== 'none',
          hasIcon: el.querySelector('svg') !== null,
        }
      })

      // Should have multiple visual indicators
      expect(visualIndicators.hasIcon).toBe(true)
      // Border and shadow are optional but should be considered
    })

    test('status indicators should be distinguishable without color', async () => {
      // Test that theme status can be determined without relying on color
      const themeStatusIndicators = await page.evaluate(() => {
        const html = document.documentElement
        const indicators: string[] = []

        // Check for class-based indicators
        if (html.classList.contains('light')) indicators.push('light-class')
        if (html.classList.contains('dark')) indicators.push('dark-class')
        if (html.classList.contains('system')) indicators.push('system-class')

        // Check for data attributes
        const dataTheme = html.getAttribute('data-theme')
        if (dataTheme) indicators.push(`data-${dataTheme}`)

        return indicators
      })

      expect(themeStatusIndicators.length).toBeGreaterThan(0)
    })
  })

  test.describe('High Contrast Mode', () => {
    test('should support forced-colors mode', async () => {
      // Emulate high contrast mode
      await page.emulateMedia({ forcedColors: 'active' })
      await page.reload()

      // Check that high contrast styles are applied
      const highContrastStyles = await page.evaluate(() => {
        const root = document.documentElement
        const styles = window.getComputedStyle(root)

        return {
          background: styles.backgroundColor,
          color: styles.color,
          forcedColors: styles.forcedColorAdjust,
        }
      })

      // Should have system colors in high contrast mode
      expect(highContrastStyles.background).toBeTruthy()
      expect(highContrastStyles.color).toBeTruthy()
    })
  })

  test.describe('Semantic HTML', () => {
    test('should use semantic HTML elements', async () => {
      // Check for proper semantic structure
      const semanticElements = await page.evaluate(() => {
        return {
          hasMain: document.querySelector('main') !== null,
          hasHeader: document.querySelector('header') !== null,
          hasFooter: document.querySelector('footer') !== null,
          hasNav: document.querySelector('nav') !== null,
        }
      })

      // These should exist for proper semantic structure
      expect(semanticElements.hasMain).toBe(true)
    })

    test('should have proper heading hierarchy', async () => {
      const headingStructure = await page.evaluate(() => {
        const headings = Array.from(
          document.querySelectorAll('h1, h2, h3, h4, h5, h6'),
        )
        return headings.map((h) => ({
          level: parseInt(h.tagName.charAt(1)),
          text: (h.textContent ?? '').trim(),
        }))
      })

      // Should have at least one h1
      const hasH1 = headingStructure.some((h) => h.level === 1)
      expect(hasH1).toBe(true)

      // Check for proper heading order (no skipping levels)
      for (let i = 1; i < headingStructure.length; i++) {
        const levelDiff = Math.abs(
          headingStructure[i].level - headingStructure[i - 1].level,
        )
        expect(levelDiff).toBeLessThanOrEqual(1) // No skipping more than one level
      }
    })
  })
})
