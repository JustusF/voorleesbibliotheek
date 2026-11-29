import type { Page } from '@playwright/test'
import { expect, test, backend } from './helpers'

test.beforeEach(async () => {
  await backend.reset()
})

async function openPlayer(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: /Luisteren/ }).click()
  await page.getByRole('button', { name: /Magali/ }).click()
  await page.getByRole('button', { name: /Kikker is Kikker/ }).click()
  await page.getByRole('button', { name: /Kikker en de vreemdeling/ }).click()
  await expect(page.getByRole('heading', { name: 'Kikker en de vreemdeling' })).toBeVisible()
}

async function playToEnd(page: Page) {
  await page.getByRole('button', { name: 'Afspelen' }).click()
  await expect.poll(() => page.evaluate(() => document.querySelector('audio')?.currentTime ?? 0)).toBeGreaterThan(0)
  await page.evaluate(() => {
    const audio = document.querySelector('audio')!
    audio.currentTime = audio.duration - 0.25
  })
}

test('slaaptimer stopt aan het einde van dit hoofdstuk', async ({ page }) => {
  await openPlayer(page)
  await page.getByRole('button', { name: 'Stop na dit hoofdstuk' }).click()
  await expect(page.getByRole('button', { name: 'Annuleren' })).toBeVisible()

  await playToEnd(page)
  await expect(page.getByText(/Volgend hoofdstuk in/)).toHaveCount(0)
  await page.waitForTimeout(5_500)
  await expect(page.getByRole('heading', { name: 'Kikker en de vreemdeling' })).toBeVisible()
})

test('slaaptimer uit laat het volgende hoofdstuk normaal doorgaan', async ({ page }) => {
  await openPlayer(page)
  await page.getByRole('button', { name: 'Stop na dit hoofdstuk' }).click()
  await page.getByRole('button', { name: 'Stopt na dit hoofdstuk' }).click()
  await page.getByRole('button', { name: 'Uit', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Stop na dit hoofdstuk' })).toBeVisible()

  await playToEnd(page)
  await expect(page.getByRole('heading', { name: 'Kikker is bang' })).toBeVisible({ timeout: 15_000 })
})

test('stop na dit hoofdstuk annuleert een zichtbare chapter-countdown', async ({ page }) => {
  await openPlayer(page)
  await playToEnd(page)
  await expect(page.getByText(/Volgend hoofdstuk in/)).toBeVisible()

  await page.getByRole('button', { name: 'Stop na dit hoofdstuk' }).click()
  await page.waitForTimeout(5_500)
  await expect(page.getByRole('heading', { name: 'Kikker en de vreemdeling' })).toBeVisible()
  await expect(page.getByText(/Volgend hoofdstuk in/)).toHaveCount(0)
})

test('slaaptimerlabel blijft volledig leesbaar op een 320px telefoon', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 })
  await openPlayer(page)

  const timer = page.getByRole('button', { name: 'Slaaptimer' })
  await expect(timer).toBeVisible()
  await expect(timer).toHaveText('Slaaptimer')
  expect(await timer.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
})
