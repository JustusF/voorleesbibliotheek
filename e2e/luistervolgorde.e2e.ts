import type { Page } from '@playwright/test'
import { test, expect, backend } from './helpers'
import { baseSeed, ids, audioUrl } from './seed'

const gapRecordingId = 'e0000000-0000-4000-8000-000000000040'

function seedWithChapterFourRecording() {
  const seed = baseSeed()
  seed.tables.recordings.push({
    id: gapRecordingId,
    chapter_id: ids.kikker4,
    reader_id: ids.tantanne,
    audio_url: audioUrl(`${ids.recKikker2}.webm`),
    duration_seconds: 8,
    created_at: '2026-10-10T10:00:00.000+00:00',
  })
  return seed
}

async function openSecondChapter(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: /Luisteren/ }).click()
  await page.getByRole('button', { name: /Magali/ }).click()
  await page.getByRole('button', { name: /Kikker is Kikker/ }).click()
  await page.getByRole('button', { name: /Kikker is bang/ }).click()
}

test('hoofdstuk zonder opname stopt automatisch luisteren en biedt de latere opname bewust aan', async ({ page }) => {
  await backend.reset(seedWithChapterFourRecording())
  await openSecondChapter(page)

  await expect(page.getByText('Hoofdstuk 3 is nog niet voorgelezen')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Ga naar hoofdstuk 4' })).toBeVisible()

  await page.getByRole('button', { name: 'Afspelen' }).click()
  await expect.poll(() => page.evaluate(() => document.querySelector('audio')?.currentTime ?? 0)).toBeGreaterThan(1)
  await page.evaluate(() => {
    const audio = document.querySelector('audio')!
    audio.currentTime = audio.duration - 1
  })

  // The old flow would silently skip chapter 3 and enter chapter 4 after a
  // countdown. The player now stays with the completed chapter until asked.
  await page.waitForTimeout(7_000)
  await expect(page.getByRole('heading', { name: 'Kikker is bang' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Ga naar hoofdstuk 4' })).toBeVisible()

  await page.getByRole('button', { name: 'Ga naar hoofdstuk 4' }).click()
  await expect(page.getByRole('heading', { name: 'Kikker in de kou' })).toBeVisible()
  await page.getByRole('button', { name: 'Vorig hoofdstuk', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Kikker is bang' })).toBeVisible()
})

test('nummergat zonder aangemaakt hoofdstuk wordt ook als onderbreking getoond', async ({ page }) => {
  const seed = seedWithChapterFourRecording()
  seed.tables.chapters = seed.tables.chapters.filter(chapter => chapter.id !== ids.kikker3)
  await backend.reset(seed)
  await openSecondChapter(page)

  await expect(page.getByText('Hoofdstuk 3 is nog niet voorgelezen')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Ga naar hoofdstuk 4' })).toBeVisible()
})

test('laatste nog niet voorgelezen hoofdstuk belooft geen volgend hoofdstuk', async ({ page }) => {
  await backend.reset(baseSeed())
  await openSecondChapter(page)

  await expect(page.getByText('Hoofdstuk 3 is nog niet voorgelezen')).toBeVisible()
  await expect(page.getByText('Er zijn nog geen latere hoofdstukken voorgelezen')).toBeVisible()
  await expect(page.getByRole('button', { name: /Ga naar hoofdstuk/ })).toHaveCount(0)
})

test('startpagina toont de onderbreking in plaats van stil naar een later hoofdstuk te springen', async ({ page }) => {
  const seed = seedWithChapterFourRecording()
  seed.tables.progress.push({
    chapter_id: ids.kikker2,
    listener_id: ids.magali,
    recording_id: ids.recKikker2,
    playback_position: 8,
    duration: 8,
    completed: true,
    last_played: '2026-10-10T11:00:00.000+00:00',
  })
  await backend.reset(seed)
  await page.addInitScript(listenerId => localStorage.setItem('voorleesbibliotheek_active_listener', listenerId), ids.magali)
  await page.goto('/')

  await expect(page.getByText('Hoofdstuk 3 is nog niet voorgelezen')).toBeVisible()
  await page.getByRole('button', { name: 'Ga naar hoofdstuk 4' }).click()
  await expect(page.getByRole('heading', { name: 'Kikker in de kou' })).toBeVisible()
})
