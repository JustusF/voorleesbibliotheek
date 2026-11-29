import { test, expect, backend } from './helpers'
import { baseSeed, ids } from './seed'

const progressKey = `voorleesbibliotheek_progress_${ids.magali}`
const pendingKey = 'voorleesbibliotheek_pending_ops'
const warning = 'Je luisterplek is hier bewaard. Andere apparaten zijn nog niet bijgewerkt.'

test('luisteraar kan een mislukte voortgangssync herstellen', async ({ page }) => {
  await backend.reset()
  await backend.rules([{ match: 'rest:progress:POST', status: 503, times: 40 }])
  const lastPlayed = '2026-10-08T10:00:00.000Z'
  const progress = { chapterId: ids.kikker1, recordingId: ids.recKikker1, currentTime: 12, duration: 68, completed: false, lastPlayed }
  await page.addInitScript(({ progress, progressKey, pendingKey, listenerId }) => {
    localStorage.setItem(progressKey, JSON.stringify({ [progress.chapterId]: progress }))
    localStorage.setItem(pendingKey, JSON.stringify([{
      id: 'failed-progress', table: 'progress', operation: 'insert', timestamp: progress.lastPlayed,
      data: {
        chapter_id: progress.chapterId, listener_id: listenerId, recording_id: progress.recordingId,
        playback_position: progress.currentTime, duration: progress.duration,
        completed: progress.completed, last_played: progress.lastPlayed,
      },
    }]))
  }, { progress, progressKey, pendingKey, listenerId: ids.magali })
  await page.goto('/')
  await expect(page.getByText(warning)).toBeVisible({ timeout: 20_000 })
  await expect(page.evaluate(key => JSON.parse(localStorage.getItem(key)!), progressKey)).resolves.toEqual({ [ids.kikker1]: progress })
  expect((await backend.state()).tables.progress).toHaveLength(0)

  // The notice must never sit over the transport controls on a short screen.
  await page.setViewportSize({ width: 900, height: 570 })
  await page.getByRole('button', { name: /Luisteren Beluister/ }).click()
  await page.getByRole('button', { name: /Magali/ }).click()
  await page.getByRole('button', { name: /Kikker is Kikker Max Velthuijs/ }).click()
  await page.getByRole('button', { name: /Kikker is bang/ }).click()
  await expect(page.getByText(warning)).toBeHidden()
  await page.getByRole('button', { name: 'Sluiten', exact: true }).click()
  await expect(page.getByText(warning)).toBeVisible()

  await backend.rules([])
  await page.getByRole('button', { name: 'Nu bijwerken' }).click()
  await expect(page.getByText(warning)).toBeHidden()
  const rows = (await backend.state()).tables.progress
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ listener_id: ids.magali, chapter_id: ids.kikker1 })
  expect(rows[0].playback_position).toBe(progress.currentTime)
})

test('een oude wachtrij wordt bij het openen verwerkt zonder nieuwere luisterplek te vervangen', async ({ page }) => {
  const seed = baseSeed()
  const row = {
    chapter_id: ids.kikker1, listener_id: ids.magali, recording_id: ids.recKikker1,
    playback_position: 45, duration: 68, completed: false, last_played: '2026-10-08T12:00:00.000Z',
  }
  await backend.reset({ ...seed, tables: { ...seed.tables, progress: [row] } })
  await page.addInitScript(({ pendingKey, row }) => {
    localStorage.setItem(pendingKey, JSON.stringify([{
      id: 'legacy', table: 'progress', operation: 'insert', timestamp: '2026-10-08T10:00:00.000Z',
      data: { ...row, playback_position: 10, last_played: '2026-10-08T10:00:00.000Z' },
    }]))
  }, { pendingKey, row })

  await page.goto('/')
  await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key)!), pendingKey)).toEqual([])
  expect((await backend.state()).tables.progress).toMatchObject([row])
  const local = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), progressKey)
  expect(local[ids.kikker1].currentTime).toBe(45)
})

test('een luisterplek zonder profiel blijft bewaard tot de luisteraar een naam kiest', async ({ page }) => {
  await backend.reset()
  const lastPlayed = '2026-10-08T10:00:00.000Z'
  const row = {
    chapter_id: ids.kikker1, listener_id: null, recording_id: ids.recKikker1,
    playback_position: 10, duration: 68, completed: false, last_played: lastPlayed,
  }
  await page.addInitScript(({ pendingKey, row, lastPlayed }) => {
    localStorage.setItem('voorleesbibliotheek_progress', JSON.stringify({
      [row.chapter_id]: {
        chapterId: row.chapter_id, recordingId: row.recording_id,
        currentTime: 10, duration: 68, completed: false, lastPlayed,
      },
    }))
    localStorage.setItem(pendingKey, JSON.stringify([{
      id: 'without-profile', table: 'progress', operation: 'insert', timestamp: lastPlayed, data: row,
    }]))
  }, { pendingKey, row, lastPlayed })

  await page.goto('/')
  await page.getByRole('button', { name: /Luisteren/ }).click()
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).length, pendingKey)).toBe(1)
  expect((await backend.state()).tables.progress).toHaveLength(0)

  await page.getByRole('button', { name: /Magali/ }).click()
  await expect.poll(async () => (await backend.state()).tables.progress).toMatchObject([{ ...row, listener_id: ids.magali }])
  await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key)!), pendingKey)).toEqual([])
})
