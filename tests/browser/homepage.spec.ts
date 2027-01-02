import { test, expect } from '@playwright/test'

test('homepage has correct layout on desktop', async ({ page }) => {
  await page.goto('/')

  // Check navigation is visible
  await expect(
    page.getByRole('navigation', { name: 'Primary navigation' }),
  ).toBeVisible()
  await expect(page.locator('.nav-links')).toBeVisible()

  // Check main sections of the page
  await expect(page.locator('main')).toBeVisible()

  // Make sure footer exists
  await expect(page.locator('footer')).toBeVisible()
})

// Mobile-specific test
test('homepage navigation is correctly transformed on mobile', async ({
  page,
  isMobile,
}) => {
  // Skip this test for non-mobile browsers
  test.skip(!isMobile, 'This test is mobile-only')

  await page.goto('/')

  // Check that mobile menu button is visible
  const menuButton = page.locator('.nav-menu-button')
  await expect(menuButton).toBeVisible()

  // Desktop navigation should be hidden on mobile
  await expect(page.locator('.nav-links')).not.toBeVisible()

  // Click on the mobile menu button
  await menuButton.click()

  // After clicking, the mobile menu should be visible
  await expect(page.locator('.nav-menu-panel')).toBeVisible()
})

// Test for visual regression
test('homepage visual comparison', async ({ page }) => {
  await page.goto('/')

  // Wait for any animations to complete
  await page.waitForTimeout(1000)

  // Take screenshot for visual comparison
  await expect(page).toHaveScreenshot('homepage.png', {
    // Allow small differences due to rendering variations across browsers
    maxDiffPixelRatio: 0.02,
  })
})
