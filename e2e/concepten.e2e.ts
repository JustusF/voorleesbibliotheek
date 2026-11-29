import { test, expect, audioStats, backend, openChapterToRecord, record } from './helpers'
import { ids } from './seed'

test.beforeEach(async () => {
  await backend.reset()
})

test('voorlezer bewaart meerdere delen als concept en verstuurt ze later', async ({ page }) => {
  await openChapterToRecord(page, ids.tantanne, /Hoofdstuk 3 voorlezen/)
  await record(page, 4)
  await page.context().setOffline(true)
  await page.getByRole('button', { name: 'Bewaar voor later' }).click()
  await expect(page.getByText('Conceptopnames op dit apparaat')).toBeVisible()
  await page.context().setOffline(false)
  await page.reload()
  await expect(page.getByText('Conceptopnames op dit apparaat')).toBeVisible()
  await expect(page.getByText(/Hoofdstuk 3 · 0:0[3-5]/)).toBeVisible()

  // Een concept hoort bij de voorlezer, ook wanneer hetzelfde apparaat wordt
  // doorgegeven aan iemand anders.
  await page.goto(`/voorlezen?wie=${ids.bomma}`)
  await expect(page.getByRole('heading', { name: 'Welk hoofdstuk?' })).toBeVisible()
  await expect(page.getByText('Conceptopnames op dit apparaat')).toHaveCount(0)

  await page.goto(`/voorlezen?wie=${ids.tantanne}`)
  await expect(page.getByText('Conceptopnames op dit apparaat')).toBeVisible()

  await page.getByRole('button', { name: 'Verder opnemen' }).click()
  // Verder opnemen opent de recorder zelf, zonder de keuze 'Direct opnemen'.
  await page.getByRole('button', { name: 'Start opname' }).click()
  await expect(page.getByRole('heading', { name: 'Aan het opnemen...' })).toBeVisible()
  await page.waitForTimeout(4000)
  await page.getByRole('button', { name: 'Stop opname' }).click()
  await expect(page.getByRole('heading', { name: 'Opname klaar!' })).toBeVisible()
  await page.getByRole('button', { name: 'Bewaar voor later' }).click()
  await expect(page.getByText(/Hoofdstuk 3 · 0:0[6-9]/)).toBeVisible()

  await page.getByRole('button', { name: 'Alsnog versturen' }).click()
  await expect(page.getByRole('heading', { name: 'Bedankt Tantanne!' })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('Conceptopnames op dit apparaat')).toHaveCount(0)

  const recordings = (await backend.state()).tables.recordings.filter((recording) => recording.chapter_id === ids.kikker3)
  expect(recordings).toHaveLength(1)
  expect(String(recordings[0].audio_url)).toMatch(/\.wav$/)
  const objectName = String(recordings[0].audio_url).split('/').pop()!
  const stats = audioStats(objectName)
  expect(stats.seconds).toBeGreaterThan(6)
  expect(stats.seconds).toBeLessThan(10)
  expect(stats.maxDb).toBeGreaterThan(-20)
})

test('mislukte upload bewaart de opname als concept', async ({ page }) => {
  await backend.rules([{ match: 'storage:upload', status: 500, times: 2 }])
  await openChapterToRecord(page, ids.tantanne, /Hoofdstuk 3 voorlezen/)
  await record(page, 4)
  await page.getByRole('button', { name: 'Opslaan' }).click()

  await expect(page.getByText('Versturen mislukt. Je opname is als concept op dit apparaat bewaard.')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('Conceptopnames op dit apparaat')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Alsnog versturen' })).toBeVisible()
})

test('verder opnemen behoudt het begin als een ander tabblad het eerdere concept verstuurt', async ({ page, context }) => {
  await openChapterToRecord(page, ids.tantanne, /Hoofdstuk 3 voorlezen/)
  await record(page, 4)
  await page.getByRole('button', { name: 'Bewaar voor later' }).click()
  await expect(page.getByText('Conceptopnames op dit apparaat')).toBeVisible()

  const other = await context.newPage()
  await other.goto(`/voorlezen?wie=${ids.tantanne}`)
  await expect(other.getByRole('button', { name: 'Alsnog versturen' })).toBeVisible()
  await page.getByRole('button', { name: 'Verder opnemen' }).click()
  await expect(page.getByRole('button', { name: 'Start opname' })).toBeVisible()
  await other.getByRole('button', { name: 'Alsnog versturen' }).click()
  await expect(other.getByRole('heading', { name: 'Bedankt Tantanne!' })).toBeVisible()
  await other.close()

  await page.getByRole('button', { name: 'Start opname' }).click()
  await expect(page.getByRole('heading', { name: 'Aan het opnemen...' })).toBeVisible()
  await page.waitForTimeout(4000)
  await page.getByRole('button', { name: 'Stop opname' }).click()
  await page.getByRole('button', { name: 'Opslaan', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Bedankt Tantanne!' })).toBeVisible()
  const published = (await backend.state()).tables.recordings.filter(recording => recording.chapter_id === ids.kikker3)
  expect(published).toHaveLength(1)
  const stats = audioStats(String(published[0].audio_url).split('/').pop()!)
  expect(stats.seconds).toBeGreaterThan(6)
  expect(stats.seconds).toBeLessThan(10)
})
