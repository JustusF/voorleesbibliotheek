import {
  getBooks,
  getChapters,
  getChaptersForBook,
  getChapterWithRecordings,
  getProgress,
  getRecordingsForReader,
  getUsers,
} from './storage'
import type { ChapterProgress } from './storage'
import type { Book, Chapter, Recording, User } from '../types'

export interface PlayableChapter {
  book: Book
  chapter: Chapter
  recording: Recording
  reader: User
}

export interface ResumePlayableItem extends PlayableChapter {
  kind: 'playable'
  /** Seconds already listened; 0 when this is the next, not yet started chapter */
  currentTime: number
  /** True when the previous chapter was finished and this is the one after it */
  isNextChapter: boolean
}

export interface ResumeGapItem {
  kind: 'gap'
  book: Book
  finishedChapter: Chapter
  missingChapterNumber: number
  nextPlayable?: PlayableChapter
}

export type ResumeItem = ResumePlayableItem | ResumeGapItem

export type NextChapterStep =
  | { kind: 'end' }
  | { kind: 'playable'; playable: PlayableChapter }
  | { kind: 'gap'; missingChapterNumber: number; nextPlayable?: PlayableChapter }

/**
 * Find the next step in a book without silently jumping over an absent
 * chapter. This is shared by the player and the home-screen resume card.
 */
export function getNextChapterStep(current: Chapter): NextChapterStep {
  const later = getChaptersForBook(current.book_id)
    .filter(chapter => chapter.chapter_number > current.chapter_number)
  if (later.length === 0) return { kind: 'end' }

  const expectedChapterNumber = current.chapter_number + 1
  for (const chapter of later) {
    const playable = resolvePlayableChapter(chapter.id)
    if (!playable) continue
    if (chapter.chapter_number === expectedChapterNumber) return { kind: 'playable', playable }
    return { kind: 'gap', missingChapterNumber: expectedChapterNumber, nextPlayable: playable }
  }
  return { kind: 'gap', missingChapterNumber: expectedChapterNumber }
}

/** Resolve a chapter to something the player can start, or null if there is no recording. */
export function resolvePlayableChapter(
  chapterId: string,
  preferredRecordingId?: string
): PlayableChapter | null {
  const chapterData = getChapterWithRecordings(chapterId)
  if (!chapterData || chapterData.recordings.length === 0) return null

  const recording =
    chapterData.recordings.find(r => r.id === preferredRecordingId) ?? chapterData.recordings[0]
  const reader = getUsers().find(u => u.id === recording.reader_id)
  const book = getBooks().find(b => b.id === chapterData.book_id)
  if (!reader || !book) return null

  const { recordings: _recordings, ...chapter } = chapterData
  void _recordings
  return { book, chapter, recording, reader }
}

/**
 * Where should this listener pick up? The chapter they were in the middle of,
 * or the chapter after the one they finished last.
 */
export function getResumeItem(listenerId: string): ResumeItem | null {
  const latest = Object.entries(getProgress(listenerId))
    .filter(([, p]: [string, ChapterProgress]) => p.completed || p.currentTime > 5)
    .sort(([, a], [, b]) => (b.lastPlayed || '').localeCompare(a.lastPlayed || ''))[0]
  if (!latest) return null

  const [chapterId, progress] = latest

  if (!progress.completed) {
    const playable = resolvePlayableChapter(chapterId, progress.recordingId)
    return playable ? { ...playable, kind: 'playable', currentTime: progress.currentTime, isNextChapter: false } : null
  }

  const finished = getChapters().find(c => c.id === chapterId)
  if (!finished) return null

  const next = getNextChapterStep(finished)
  if (next.kind === 'end') return null
  if (next.kind === 'playable') return { ...next.playable, kind: 'playable', currentTime: 0, isNextChapter: true }

  const book = getBooks().find(item => item.id === finished.book_id)
  return book
    ? { kind: 'gap', book, finishedChapter: finished, missingChapterNumber: next.missingChapterNumber, nextPlayable: next.nextPlayable }
    : null
}

/** The book a reader recorded for most recently, so they can carry on with it. */
export function getLastBookForReader(readerId: string): Book | null {
  const latest = getRecordingsForReader(readerId)
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))[0]
  if (!latest) return null

  const chapter = getChapters().find(c => c.id === latest.chapter_id)
  if (!chapter) return null
  return getBooks().find(b => b.id === chapter.book_id) ?? null
}

const READER_KEY = 'voorleesbibliotheek_reader'

export function rememberReader(readerId: string | null): void {
  if (readerId) localStorage.setItem(READER_KEY, readerId)
  else localStorage.removeItem(READER_KEY)
}

/** Reader from a personal link (?wie=<id>) or the one this device used last. */
export function getKnownReader(search: string): User | null {
  const id = new URLSearchParams(search).get('wie') ?? localStorage.getItem(READER_KEY)
  if (!id) return null
  return getUsers().find(u => u.id === id && (u.role === 'reader' || u.role === 'admin')) ?? null
}

export function readerLink(readerId: string): string {
  return `${window.location.origin}/voorlezen?wie=${readerId}`
}

/** Link that opens the player on one chapter, for sharing with the family. */
export function chapterLink(chapterId: string): string {
  return `${window.location.origin}/luisteren?hoofdstuk=${chapterId}`
}

export function chapterIdFromSearch(search: string): string | null {
  return new URLSearchParams(search).get('hoofdstuk')
}
