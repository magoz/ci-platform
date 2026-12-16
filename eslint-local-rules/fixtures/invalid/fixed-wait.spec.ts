import { expect, test } from '@playwright/test'

test('waits a fixed time in the page', async ({ page }) => {
  await page.goto('/')
  await page.waitForTimeout(500)
  await expect(page.getByText('Saved')).toBeVisible()
  await page.mainFrame().waitForTimeout(100)
})
