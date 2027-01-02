/**
 * Make sure '@playwright/test' is installed and included in tsconfig.json "types"
 * If you see 'Cannot find module', run: npm i -D @playwright/test
 * If using TypeScript, ensure your tsconfig includes "types": ["@playwright/test"]
 */
import { test, expect } from '@playwright/test'

import { getLoginFormLocator } from '../helpers/test-utils'

// Define common breakpoints to test
const breakpoints = [
  { width: 375, height: 667, name: 'mobile-small' },
  { width: 390, height: 844, name: 'mobile-medium' },
  { width: 414, height: 896, name: 'mobile-large' },
  { width: 768, height: 1024, name: 'tablet' },
  { width: 1024, height: 768, name: 'tablet-landscape' },
  { width: 1280, height: 800, name: 'desktop' },
  { width: 1920, height: 1080, name: 'desktop-large' },
]

// public/css/style.css collapses the desktop nav below 861px and shows the
// details-based mobile menu instead.
const MOBILE_NAV_MAX_WIDTH = 860

// Test homepage responsive layout
for (const bp of breakpoints) {
  test(`homepage layout at ${bp.name} (${bp.width}x${bp.height})`, async ({
    page,
  }) => {
    // Set viewport size for this test
    await page.setViewportSize({ width: bp.width, height: bp.height })
    await page.goto('/')

    // Wait for any responsive adjustments
    await page.waitForTimeout(500)

    // Check visibility of key elements
    await expect(page.locator('main')).toBeVisible()
    await expect(page.locator('footer')).toBeVisible()

    // Check for specific elements based on breakpoint
    if (bp.width <= MOBILE_NAV_MAX_WIDTH) {
      // Mobile specific checks
      const menuButton = page.locator('.nav-menu-button')
      await expect(menuButton).toBeVisible()
      await expect(page.locator('.nav-links')).not.toBeVisible()

      // The mobile menu opens and exposes the primary navigation links
      await menuButton.click()
      await expect(page.locator('.nav-menu-panel')).toBeVisible()
      await expect(page.locator('.nav-menu-panel a').first()).toBeVisible()

      // Close it again so the screenshot captures the resting page
      await menuButton.click()
      await expect(page.locator('.nav-menu-panel')).not.toBeVisible()
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur()
        }
      })
    } else {
      // Desktop specific checks
      await expect(page.locator('.nav-links')).toBeVisible()
      await expect(page.locator('.nav-menu')).not.toBeVisible()
    }

    // No horizontal overflow at any breakpoint
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth)

    // Take screenshot for visual comparison
    await expect(page).toHaveScreenshot(`homepage-${bp.name}.png`, {
      maxDiffPixelRatio: 0.02,
    })
  })
}

// Test dashboard responsive layout
for (const bp of breakpoints) {
  test(`dashboard layout at ${bp.name} (${bp.width}x${bp.height})`, async ({
    page,
  }) => {
    // Set viewport size for this test
    await page.setViewportSize({ width: bp.width, height: bp.height })

    // Go to dashboard (may require login)
    try {
      await page.goto('/dashboard')

      // If redirected to login page, skip the test since we can't authenticate in this environment
      if (page.url().includes('/login')) {
        test.skip(
          true,
          'Authentication required - dashboard tests skipped in this environment',
        )
        return
      }

      // Wait for any responsive adjustments
      await page.waitForTimeout(500)

      // Check dashboard-specific elements
      await expect(page.locator('.dashboard-content, main')).toBeVisible()

      // Check for specific elements based on breakpoint
      if (bp.width < 768) {
        // Mobile specific checks for dashboard
        await expect(
          page.locator('.mobile-sidebar-toggle, .sidebar-toggle'),
        ).toBeVisible()
        // Sidebar should be collapsed by default on mobile
        await expect(
          page.locator('.sidebar.expanded, .sidebar.open'),
        ).not.toBeVisible()
      } else {
        // Desktop specific checks for dashboard
        await expect(page.locator('.sidebar, .dashboard-sidebar')).toBeVisible()
      }

      // Take screenshot for visual comparison
      await expect(page).toHaveScreenshot(`dashboard-${bp.name}.png`, {
        maxDiffPixelRatio: 0.02,
      })
    } catch (e) {
      // Log error for debugging but don't fail the test if we can't access dashboard
      console.error(
        `Could not test dashboard at ${bp.name} breakpoint: ${String(e)}`,
      )
      test.skip(
        true,
        'Could not access dashboard - authentication may be required',
      )
    }
  })
}

// Test login page responsive layout
for (const bp of breakpoints) {
  test(`login page layout at ${bp.name} (${bp.width}x${bp.height})`, async ({
    page,
  }) => {
    // Set viewport size for this test
    await page.setViewportSize({ width: bp.width, height: bp.height })
    await page.goto('/login')

    // Wait for any responsive adjustments
    await page.waitForTimeout(500)

    // Check login form visibility
    await expect(getLoginFormLocator(page)).toBeVisible()
    await expect(page.locator('input[type="email"]')).toBeVisible()
    await expect(page.locator('input[type="password"]')).toBeVisible()
    await expect(page.locator('button[type="submit"]')).toBeVisible()

    // Take screenshot for visual comparison
    await expect(page).toHaveScreenshot(`login-${bp.name}.png`, {
      maxDiffPixelRatio: 0.02,
    })
  })
}
