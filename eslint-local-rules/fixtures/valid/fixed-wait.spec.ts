import { expect, test } from '@playwright/test'

test('waits on the page, never a fixed time', async ({ page }) => {
  test.setTimeout(60_000)
  await page.goto('/')
  await expect(page.getByText('Saved')).toBeVisible()
  await expect.poll(() => page.title()).toBe('Saved')
})
