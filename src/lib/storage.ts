import { supabase, isSupabaseConfigured as supabaseConfigured } from './supabase'
import { getStorageBackend, isAnyStorageConfigured } from './storageBackend'
import type { Book, Chapter, Recording, User } from '../types'
import { adminApi, hasAdminSession } from './adminApi'

// Re-export for use in App.tsx
export const isSupabaseConfigured = supabaseConfigured

// Export storage backend info for debugging/admin
export { isAnyStorageConfigured, getStorageBackend }

// ============================================
// SYNC ERROR REPORTING
// ============================================

export interface SyncError {
  message: string
  table?: string
  operation?: string
  timestamp: Date
}

type SyncErrorHandler = (error: SyncError, resolved?: boolean) => void
let syncErrorHandler: SyncErrorHandler | null = null

export function setSyncErrorHandler(handler: SyncErrorHandler | null): void {
  syncErrorHandler = handler
}

function reportSyncError(message: string, table?: string, operation?: string): void {
  console.error(`[Sync Error] ${message}`, { table, operation })
  syncErrorHandler?.({ message, table, operation, timestamp: new Date() })
}

// ============================================
// ERROR HANDLING & RETRY UTILITIES
// ============================================

interface RetryOptions {
  maxRetries?: number
  delayMs?: number
  onRetry?: (attempt: number, error: Error) => void
}

async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const { maxRetries = 3, delayMs = 1000, onRetry } = options
  let lastError: Error | null = null

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))

      if (attempt < maxRetries) {
        onRetry?.(attempt, lastError)
        await new Promise((resolve) => setTimeout(resolve, delayMs * attempt))
      }
    }
  }

  throw lastError
}

// Queue for offline operations to sync later
interface PendingOperation {
  id: string
  table: string
  operation: 'insert' | 'update' | 'delete'
  data: Record<string, unknown>
  timestamp: string
  retryCount: number
  lastAttempt: string | null
}

const PENDING_OPS_KEY = 'voorleesbibliotheek_pending_ops'
const MAX_RETRIES = 5
const MAX_AGE_DAYS = 7

function getPendingOperations(): PendingOperation[] {
  try {
    const stored = localStorage.getItem(PENDING_OPS_KEY)
    if (!stored) return []
    const ops: PendingOperation[] = JSON.parse(stored)
    // Migrate old ops without retryCount/lastAttempt
    return ops.map(op => ({
      ...op,
      retryCount: op.retryCount ?? 0,
      lastAttempt: op.lastAttempt ?? null,
    }))
  } catch {
    return []
  }
}

function savePendingOperations(operations: PendingOperation[]): void {
  localStorage.setItem(PENDING_OPS_KEY, JSON.stringify(operations))
}

function addPendingOperation(op: Omit<PendingOperation, 'id' | 'timestamp' | 'retryCount' | 'lastAttempt'>): void {
  const operations = getPendingOperations().filter(existing =>
    op.table !== 'progress' || existing.table !== 'progress' || progressScope(existing) !== progressScope(op)
  )
  operations.push({
    ...op,
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    retryCount: 0,
    lastAttempt: null,
  })
  savePendingOperations(operations)
}

const progressSyncMessage = 'Je luisterplek is hier bewaard. Andere apparaten zijn nog niet bijgewerkt.'

function progressScope(op: Pick<PendingOperation, 'data'>): string {
  return `${op.data.listener_id}/${op.data.chapter_id}`
}

function isListenerProgress(op: PendingOperation): boolean {
  return op.table === 'progress' && typeof op.data.listener_id === 'string' && op.data.listener_id.length > 0
}

let pendingProgressSync: Promise<void> | null = null

export function syncPendingProgress(): Promise<void> {
  if (!supabase || !navigator.onLine) return Promise.resolve()
  if (pendingProgressSync) return pendingProgressSync
  const db = supabase

  const sync = async () => {
    const attempted = new Set<string>()
    while (navigator.onLine) {
      // Earlier versions could leave several failed writes for the same chapter.
      const progress = new Map<string, PendingOperation>()
      for (const op of getPendingOperations()) {
        if (isListenerProgress(op)) progress.set(progressScope(op), op)
      }
      const op = [...progress.values()].find(item => !attempted.has(item.id))
      if (!op) break
      attempted.add(op.id)

      try {
        const data = op.data as unknown as ProgressRow & { listener_id: string }
        // A retry must not undo a newer position from a different device.
        // A missing row can be inserted. A competing insert wins over this retry.
        const { data: updated, error } = await db.from('progress').update(data)
          .eq('chapter_id', data.chapter_id).eq('listener_id', data.listener_id)
          .lte('last_played', data.last_played).select('id')
        if (error) throw error
        if (!updated?.length) {
          const { error: insertError } = await db.from('progress').upsert(data, {
            onConflict: 'chapter_id,listener_id', ignoreDuplicates: true,
          })
          if (insertError) throw insertError
        }

        const queued = getPendingOperations()
        const index = queued.findIndex(item => item.id === op.id)
        if (index >= 0) {
          savePendingOperations(queued.filter((item, i) =>
            i > index || item.table !== 'progress' || progressScope(item) !== progressScope(op)
          ))
        }
      } catch (error) {
        console.warn('Luisterplek synchroniseren mislukt:', error)
      }
    }

    if (getPendingOperations().some(isListenerProgress)) {
      reportSyncError(progressSyncMessage, 'progress', 'upsert')
    } else {
      syncErrorHandler?.({ message: progressSyncMessage, table: 'progress', timestamp: new Date() }, true)
    }
  }

  pendingProgressSync = Promise.resolve().then(sync).finally(() => { pendingProgressSync = null })
  return pendingProgressSync
}

// Administrative mutations still require a valid admin session.
export async function processPendingOperations(): Promise<{ success: number; failed: number }> {
  if (!isSupabaseConfigured || !hasAdminSession()) return { success: 0, failed: 0 }

  const operations = getPendingOperations().filter(op => op.table !== 'progress')
  const now = Date.now()
  let success = 0
  let failed = 0
  const updatedOps: PendingOperation[] = []

  for (const op of operations) {
    const ageMs = now - new Date(op.timestamp).getTime()
    if (ageMs > MAX_AGE_DAYS * 24 * 60 * 60 * 1000 || op.retryCount >= MAX_RETRIES) continue

    if (op.lastAttempt && now - new Date(op.lastAttempt).getTime() < op.retryCount * 30_000) {
      updatedOps.push(op)
      continue
    }

    try {
      if (op.operation === 'insert') {
        await adminApi.upsert(op.table, op.data)
      } else if (op.operation === 'update') {
        await adminApi.update(op.table, op.data.id as string, op.data)
      } else if (op.operation === 'delete') {
        await adminApi.delete(op.table, op.data.id as string)
      }
      success++
    } catch (error) {
      console.error(`Failed to process pending operation ${op.id}:`, error)
      updatedOps.push({ ...op, retryCount: op.retryCount + 1, lastAttempt: new Date().toISOString() })
      failed++
    }
  }

  const ids = new Set(operations.map(op => op.id))
  savePendingOperations([...getPendingOperations().filter(op => !ids.has(op.id)), ...updatedOps])
  return { success, failed }
}

// ============================================
// LOCAL STORAGE FALLBACK (when Supabase is not configured)
// ============================================

const STORAGE_KEYS = {
  books: 'voorleesbibliotheek_books',
  chapters: 'voorleesbibliotheek_chapters',
  recordings: 'voorleesbibliotheek_recordings',
  users: 'voorleesbibliotheek_users',
  progress: 'voorleesbibliotheek_progress',
}

// Progress tracking
export interface ChapterProgress {
  chapterId: string
  recordingId: string
  currentTime: number
  duration: number
  completed: boolean
  lastPlayed: string
}

interface ProgressRow {
  chapter_id: string
  recording_id: string
  listener_id: string | null
  playback_position: number
  duration: number
  completed: boolean
  last_played: string
}

function getAllProgressKeys(): string[] {
  const keys: string[] = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key === STORAGE_KEYS.progress || key?.startsWith(`${STORAGE_KEYS.progress}_`)) {
      keys.push(key)
    }
  }
  return keys
}

function progressKeyForListener(listenerId: string | null): string {
  return listenerId ? `${STORAGE_KEYS.progress}_${listenerId}` : STORAGE_KEYS.progress
}

function mergeRemoteProgressRows(rows: unknown[]): void {
  const grouped: Record<string, Record<string, ChapterProgress>> = {}

  for (const row of rows) {
    const progress = row as Partial<ProgressRow>
    if (!progress.chapter_id || !progress.recording_id) continue

    const listenerId = typeof progress.listener_id === 'string' ? progress.listener_id : null
    const key = progressKeyForListener(listenerId)
    grouped[key] ||= loadFromStorage<Record<string, ChapterProgress>>(key, {})
    const local = grouped[key][progress.chapter_id]
    if (local && progress.last_played && Date.parse(local.lastPlayed) > Date.parse(progress.last_played)) continue
    grouped[key][progress.chapter_id] = {
      chapterId: progress.chapter_id,
      recordingId: progress.recording_id,
      currentTime: Number(progress.playback_position || 0),
      duration: Number(progress.duration || 0),
      completed: Boolean(progress.completed),
      lastPlayed: progress.last_played || new Date().toISOString(),
    }
  }

  for (const [key, progress] of Object.entries(grouped)) {
    saveToStorage(key, progress)
  }
}

function removeProgressForChapters(chapterIds: Set<string>): void {
  if (chapterIds.size === 0) return

  for (const key of getAllProgressKeys()) {
    const progress = loadFromStorage<Record<string, ChapterProgress>>(key, {})
    let changed = false
    for (const chapterId of chapterIds) {
      if (progress[chapterId]) {
        delete progress[chapterId]
        changed = true
      }
    }
    if (changed) saveToStorage(key, progress)
  }
}

function cleanupProgressEntries(validChapterIds: Set<string>, validRecordingIds: Set<string>): number {
  let removedProgress = 0

  for (const key of getAllProgressKeys()) {
    const progress = loadFromStorage<Record<string, ChapterProgress>>(key, {})
    let changed = false

    for (const [chapterId, entry] of Object.entries(progress)) {
      if (!validChapterIds.has(chapterId) || !validRecordingIds.has(entry.recordingId)) {
        delete progress[chapterId]
        removedProgress++
        changed = true
      }
    }

    if (changed) saveToStorage(key, progress)
  }

  return removedProgress
}

// Family info
export const FAMILY_NAME = 'Familie Van Rij'

// Default users for Familie Van Rijn
const defaultUsers: User[] = [
  { id: '00000000-0000-0000-0000-000000000001', family_id: '1', name: 'Tantanne', avatar_url: null, role: 'reader', invite_code: null, created_at: new Date().toISOString() },
  { id: '00000000-0000-0000-0000-000000000002', family_id: '1', name: 'Bomma', avatar_url: null, role: 'reader', invite_code: null, created_at: new Date().toISOString() },
  { id: '00000000-0000-0000-0000-000000000003', family_id: '1', name: 'Gro', avatar_url: null, role: 'reader', invite_code: null, created_at: new Date().toISOString() },
  { id: '00000000-0000-0000-0000-000000000004', family_id: '1', name: 'Oma Magda', avatar_url: null, role: 'reader', invite_code: null, created_at: new Date().toISOString() },
  { id: '00000000-0000-0000-0000-000000000005', family_id: '1', name: 'Opa Hans', avatar_url: null, role: 'reader', invite_code: null, created_at: new Date().toISOString() },
  { id: '00000000-0000-0000-0000-000000000006', family_id: '1', name: 'Papa', avatar_url: null, role: 'admin', invite_code: null, created_at: new Date().toISOString() },
  { id: '00000000-0000-0000-0000-000000000007', family_id: '1', name: 'Mama', avatar_url: null, role: 'admin', invite_code: null, created_at: new Date().toISOString() },
]

function loadFromStorage<T>(key: string, defaultValue: T): T {
  try {
    const stored = localStorage.getItem(key)
    return stored ? JSON.parse(stored) : defaultValue
  } catch {
    return defaultValue
  }
}

function saveToStorage<T>(key: string, data: T): void {
  localStorage.setItem(key, JSON.stringify(data))
}

// ============================================
// BOOKS
// ============================================

export async function getBooksAsync(): Promise<Book[]> {
  if (isSupabaseConfigured && supabase) {
    const sb = supabase // Capture for closure
    try {
      const result = await withRetry(
        async () => {
          const { data, error } = await sb
            .from('books')
            .select('*')
            .order('created_at', { ascending: false })
          if (error) throw error
          return data
        },
        {
          maxRetries: 2,
          delayMs: 500,
          onRetry: (attempt, error) => {
            console.warn(`[getBooksAsync] Retry ${attempt} after error:`, error.message)
          },
        }
      )
      // Also update local storage for offline access
      if (result && result.length > 0) {
        saveToStorage(STORAGE_KEYS.books, result)
      }
      return result || []
    } catch (error) {
      console.error('Error fetching books:', error)
      // Fallback to local storage
      return loadFromStorage(STORAGE_KEYS.books, [])
    }
  }
  return loadFromStorage(STORAGE_KEYS.books, [])
}

// Synchronous version for backward compatibility
export function getBooks(): Book[] {
  return loadFromStorage(STORAGE_KEYS.books, [])
}

export function getBook(bookId: string): Book | undefined {
  return loadFromStorage<Book[]>(STORAGE_KEYS.books, [])
    .find(b => b.id === bookId)
}

export async function addBookAsync(title: string, author?: string, coverUrl?: string): Promise<Book> {
  const newBook: Book = {
    id: crypto.randomUUID(),
    family_id: '1',
    title,
    author: author || null,
    cover_url: coverUrl || null,
    created_at: new Date().toISOString(),
  }

  if (isSupabaseConfigured && hasAdminSession()) {
    const data = await adminApi.insert('books', newBook as unknown as Record<string, unknown>) as Book
    // Also save to localStorage for offline support
    const books = loadFromStorage<Book[]>(STORAGE_KEYS.books, [])
    books.push(data)
    saveToStorage(STORAGE_KEYS.books, books)
    return data
  }

  if (isSupabaseConfigured && supabase) {
    // A book that only exists on this device blocks every recording made for
    // it (the database refuses the chapter), so fail here where the reader
    // can simply try again.
    const sb = supabase
    await writeToDatabase('Boek opslaan', () => sb.from('books').insert(newBook))
  }

  const books = loadFromStorage<Book[]>(STORAGE_KEYS.books, [])
  books.push(newBook)
  saveToStorage(STORAGE_KEYS.books, books)
  return newBook
}

// Synchronous version for backward compatibility
export function addBook(title: string, author?: string, coverUrl?: string): Book {
  const newBook: Book = {
    id: crypto.randomUUID(),
    family_id: '1',
    title,
    author: author || null,
    cover_url: coverUrl || null,
    created_at: new Date().toISOString(),
  }

  const books = loadFromStorage<Book[]>(STORAGE_KEYS.books, [])
  books.push(newBook)
  saveToStorage(STORAGE_KEYS.books, books)

  // Save to Supabase asynchronously, queue if fails
  if (isSupabaseConfigured && hasAdminSession()) {
    adminApi.insert('books', newBook as unknown as Record<string, unknown>).catch(() => {
      reportSyncError('Boek opslaan mislukt', 'books', 'insert')
      addPendingOperation({
        table: 'books',
        operation: 'insert',
        data: newBook as unknown as Record<string, unknown>,
      })
    })
  } else if (isSupabaseConfigured && supabase) {
    supabase.from('books').insert(newBook).then(({ error }) => {
      if (error) {
        reportSyncError('Boek opslaan mislukt', 'books', 'insert')
        addPendingOperation({
          table: 'books',
          operation: 'insert',
          data: newBook as unknown as Record<string, unknown>,
        })
      }
    })
  }

  return newBook
}

export async function updateBookAsync(id: string, updates: Partial<Book>): Promise<Book | null> {
  if (isSupabaseConfigured && hasAdminSession()) {
    const data = await adminApi.update('books', id, updates as Record<string, unknown>) as Book
    if (!data) return null
    return data
  }

  const books = loadFromStorage<Book[]>(STORAGE_KEYS.books, [])
  const index = books.findIndex(b => b.id === id)
  if (index === -1) return null
  books[index] = { ...books[index], ...updates }
  saveToStorage(STORAGE_KEYS.books, books)
  return books[index]
}

export function updateBook(id: string, updates: Partial<Book>): Book | null {
  const books = loadFromStorage<Book[]>(STORAGE_KEYS.books, [])
  const index = books.findIndex(b => b.id === id)
  if (index === -1) return null
  books[index] = { ...books[index], ...updates }
  saveToStorage(STORAGE_KEYS.books, books)

  if (isSupabaseConfigured && hasAdminSession()) {
    adminApi.update('books', id, updates as Record<string, unknown>).catch(() => {
      reportSyncError('Boek bijwerken mislukt', 'books', 'update')
      addPendingOperation({
        table: 'books',
        operation: 'update',
        data: { id, ...updates } as unknown as Record<string, unknown>,
      })
    })
  }

  return books[index]
}

export async function deleteBookAsync(id: string): Promise<void> {
  const allChapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
  const chapterIds = new Set(allChapters.filter(c => c.book_id === id).map(c => c.id))
  const allRecordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
  const recordingsToDelete = allRecordings.filter(r => chapterIds.has(r.chapter_id))

  await Promise.all(
    recordingsToDelete.map((recording) => deleteAudioFromStorage(recording.id, recording.audio_url))
  )

  if (isSupabaseConfigured && hasAdminSession()) {
    await adminApi.delete('books', id)
  }

  const books = loadFromStorage<Book[]>(STORAGE_KEYS.books, []).filter(b => b.id !== id)
  saveToStorage(STORAGE_KEYS.books, books)
  saveToStorage(STORAGE_KEYS.chapters, allChapters.filter(c => c.book_id !== id))
  saveToStorage(STORAGE_KEYS.recordings, allRecordings.filter(r => !chapterIds.has(r.chapter_id)))
  removeProgressForChapters(chapterIds)
}

export function deleteBook(id: string): void {
  const allChapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
  const chapterIds = new Set(allChapters.filter(c => c.book_id === id).map(c => c.id))
  const allRecordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
  const recordingsToDelete = allRecordings.filter(r => chapterIds.has(r.chapter_id))

  recordingsToDelete.forEach((recording) => {
    deleteAudioFromStorage(recording.id, recording.audio_url).catch((error) => {
      console.error('Error deleting audio from storage:', error)
    })
  })

  const books = loadFromStorage<Book[]>(STORAGE_KEYS.books, []).filter(b => b.id !== id)
  saveToStorage(STORAGE_KEYS.books, books)
  saveToStorage(STORAGE_KEYS.chapters, allChapters.filter(c => c.book_id !== id))
  saveToStorage(STORAGE_KEYS.recordings, allRecordings.filter(r => !chapterIds.has(r.chapter_id)))
  removeProgressForChapters(chapterIds)

  if (isSupabaseConfigured && hasAdminSession()) {
    adminApi.delete('books', id).catch(() => {
      reportSyncError('Boek verwijderen mislukt', 'books', 'delete')
      addPendingOperation({
        table: 'books',
        operation: 'delete',
        data: { id },
      })
    })
  }
}

// ============================================
// CHAPTERS
// ============================================

export async function getChaptersAsync(): Promise<Chapter[]> {
  if (isSupabaseConfigured && supabase) {
    const { data, error } = await supabase
      .from('chapters')
      .select('*')
      .order('chapter_number', { ascending: true })
    if (error) {
      console.error('Error fetching chapters:', error)
      return []
    }
    return data || []
  }
  return loadFromStorage(STORAGE_KEYS.chapters, [])
}

export function getChapters(): Chapter[] {
  return loadFromStorage(STORAGE_KEYS.chapters, [])
}

export async function getChaptersForBookAsync(bookId: string): Promise<Chapter[]> {
  if (isSupabaseConfigured && supabase) {
    const { data, error } = await supabase
      .from('chapters')
      .select('*')
      .eq('book_id', bookId)
      .order('chapter_number', { ascending: true })
    if (error) {
      console.error('Error fetching chapters for book:', error)
      return []
    }
    return data || []
  }
  return loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
    .filter(c => c.book_id === bookId)
    .sort((a, b) => a.chapter_number - b.chapter_number)
}

export function getChaptersForBook(bookId: string): Chapter[] {
  return loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
    .filter(c => c.book_id === bookId)
    .sort((a, b) => a.chapter_number - b.chapter_number)
}

export function getChapter(chapterId: string): Chapter | undefined {
  return loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
    .find(c => c.id === chapterId)
}

export async function addChapterAsync(bookId: string, chapterNumber: number, title: string): Promise<Chapter> {
  const newChapter: Chapter = {
    id: crypto.randomUUID(),
    book_id: bookId,
    chapter_number: chapterNumber,
    title,
    created_at: new Date().toISOString(),
  }

  if (isSupabaseConfigured && hasAdminSession()) {
    const data = await adminApi.insert('chapters', newChapter as unknown as Record<string, unknown>) as Chapter
    const chapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
    chapters.push(data)
    saveToStorage(STORAGE_KEYS.chapters, chapters)
    return data
  }

  if (isSupabaseConfigured && supabase) {
    const sb = supabase
    await writeToDatabase('Hoofdstuk opslaan', () => sb.from('chapters').insert(newChapter))
  }

  const chapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
  chapters.push(newChapter)
  saveToStorage(STORAGE_KEYS.chapters, chapters)
  return newChapter
}

export function addChapter(bookId: string, chapterNumber: number, title: string): Chapter {
  const newChapter: Chapter = {
    id: crypto.randomUUID(),
    book_id: bookId,
    chapter_number: chapterNumber,
    title,
    created_at: new Date().toISOString(),
  }

  const chapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
  chapters.push(newChapter)
  saveToStorage(STORAGE_KEYS.chapters, chapters)

  if (isSupabaseConfigured && hasAdminSession()) {
    adminApi.insert('chapters', newChapter as unknown as Record<string, unknown>).catch(() => {
      reportSyncError('Hoofdstuk opslaan mislukt', 'chapters', 'insert')
      addPendingOperation({
        table: 'chapters',
        operation: 'insert',
        data: newChapter as unknown as Record<string, unknown>,
      })
    })
  } else if (isSupabaseConfigured && supabase) {
    supabase.from('chapters').insert(newChapter).then(({ error }) => {
      if (error) {
        reportSyncError('Hoofdstuk opslaan mislukt', 'chapters', 'insert')
        addPendingOperation({
          table: 'chapters',
          operation: 'insert',
          data: newChapter as unknown as Record<string, unknown>,
        })
      }
    })
  }

  return newChapter
}

export function addChapters(bookId: string, chapterTitles: string[]): Chapter[] {
  const chapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
  const newChapters: Chapter[] = chapterTitles.map((title, index) => ({
    id: crypto.randomUUID(),
    book_id: bookId,
    chapter_number: index + 1,
    title,
    created_at: new Date().toISOString(),
  }))
  chapters.push(...newChapters)
  saveToStorage(STORAGE_KEYS.chapters, chapters)

  if (isSupabaseConfigured && hasAdminSession()) {
    adminApi.insertMany('chapters', newChapters as unknown as Record<string, unknown>[]).catch(() => {
      reportSyncError('Hoofdstukken opslaan mislukt', 'chapters', 'insert')
      newChapters.forEach((chapter) => {
        addPendingOperation({
          table: 'chapters',
          operation: 'insert',
          data: chapter as unknown as Record<string, unknown>,
        })
      })
    })
  } else if (isSupabaseConfigured && supabase) {
    supabase.from('chapters').insert(newChapters).then(({ error }) => {
      if (error) {
        reportSyncError('Hoofdstukken opslaan mislukt', 'chapters', 'insert')
        newChapters.forEach((chapter) => {
          addPendingOperation({
            table: 'chapters',
            operation: 'insert',
            data: chapter as unknown as Record<string, unknown>,
          })
        })
      }
    })
  }

  return newChapters
}

export function updateChapter(id: string, updates: Partial<Chapter>): Chapter | null {
  const chapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
  const index = chapters.findIndex(c => c.id === id)
  if (index === -1) return null
  chapters[index] = { ...chapters[index], ...updates }
  saveToStorage(STORAGE_KEYS.chapters, chapters)

  if (isSupabaseConfigured && hasAdminSession()) {
    adminApi.update('chapters', id, updates as Record<string, unknown>).catch(() => {
      reportSyncError('Hoofdstuk bijwerken mislukt', 'chapters', 'update')
    })
  } else if (isSupabaseConfigured && supabase) {
    supabase.from('chapters').update(updates).eq('id', id).then(({ error }) => {
      if (error) reportSyncError('Hoofdstuk bijwerken mislukt', 'chapters', 'update')
    })
  }

  return chapters[index]
}

export async function deleteChapterAsync(id: string): Promise<void> {
  const allRecordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
  const recordingsToDelete = allRecordings.filter(r => r.chapter_id === id)

  // Delete from localStorage first
  const chapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, []).filter(c => c.id !== id)
  saveToStorage(STORAGE_KEYS.chapters, chapters)

  // Also delete any recordings for this chapter from localStorage
  saveToStorage(STORAGE_KEYS.recordings, allRecordings.filter(r => r.chapter_id !== id))
  removeProgressForChapters(new Set([id]))

  await Promise.all(
    recordingsToDelete.map((recording) => deleteAudioFromStorage(recording.id, recording.audio_url))
  )

  if (isSupabaseConfigured && hasAdminSession()) {
    // Delete recordings first, then chapter - await both for consistency
    await adminApi.deleteWhere('recordings', 'chapter_id', id).catch((recErr) => {
      console.error('Error deleting recordings for chapter from Supabase:', recErr)
    })

    await adminApi.delete('chapters', id).catch(() => {
      reportSyncError('Hoofdstuk verwijderen mislukt', 'chapters', 'delete')
      // Queue for retry later
      addPendingOperation({
        table: 'chapters',
        operation: 'delete',
        data: { id },
      })
    })
  }
}

export function deleteChapter(id: string): void {
  const allRecordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
  const recordingsToDelete = allRecordings.filter(r => r.chapter_id === id)

  const chapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, []).filter(c => c.id !== id)
  saveToStorage(STORAGE_KEYS.chapters, chapters)

  // Also delete any recordings for this chapter
  saveToStorage(STORAGE_KEYS.recordings, allRecordings.filter(r => r.chapter_id !== id))
  removeProgressForChapters(new Set([id]))

  recordingsToDelete.forEach((recording) => {
    deleteAudioFromStorage(recording.id, recording.audio_url).catch((error) => {
      console.error('Error deleting audio from storage:', error)
    })
  })

  if (isSupabaseConfigured && hasAdminSession()) {
    // Delete recordings first, then chapter
    adminApi.deleteWhere('recordings', 'chapter_id', id).catch(() => {
      reportSyncError('Opnames verwijderen mislukt', 'recordings', 'delete')
    })
    adminApi.delete('chapters', id).catch(() => {
      reportSyncError('Hoofdstuk verwijderen mislukt', 'chapters', 'delete')
      // Queue for retry later
      addPendingOperation({
        table: 'chapters',
        operation: 'delete',
        data: { id },
      })
    })
  }
}

// ============================================
// RECORDINGS
// ============================================

export async function getRecordingsAsync(): Promise<Recording[]> {
  if (isSupabaseConfigured && supabase) {
    const { data, error } = await supabase
      .from('recordings')
      .select('*')
      .order('created_at', { ascending: false })
    if (error) {
      console.error('Error fetching recordings:', error)
      return []
    }
    return data || []
  }
  return loadFromStorage(STORAGE_KEYS.recordings, [])
}

export async function refreshChapterRecordings(chapterId: string): Promise<Recording[]> {
  if (!supabase) return getRecordingsForChapter(chapterId)

  const { data, error } = await supabase.from('recordings').select('*').eq('chapter_id', chapterId)
    .order('created_at', { ascending: false })
  if (error) throw error

  const current = getRecordings().filter(recording => recording.chapter_id !== chapterId)
  saveToStorage(STORAGE_KEYS.recordings, [...current, ...data])
  return data
}

export function getRecordings(): Recording[] {
  return loadFromStorage(STORAGE_KEYS.recordings, [])
}

export function getRecordingsForChapter(chapterId: string): Recording[] {
  return loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, []).filter(r => r.chapter_id === chapterId)
}

/**
 * Replace an existing recording for a chapter+reader combination, or add new if none exists
 * This prevents duplicate recordings from the same reader for the same chapter
 */
export async function replaceRecordingAsync(
  chapterId: string,
  readerId: string,
  audioData: string | Blob,
  durationSeconds: number,
  onProgress?: (pct: number) => void
): Promise<Recording> {
  // 1. Find existing recording for this chapter + reader combination
  const existingRecording = getRecordingsForChapter(chapterId)
    .find(r => r.reader_id === readerId)

  // 2. Readers have no delete rights (and deleting first would lose the old
  //    take if the upload fails). Upload the new audio, then point the
  //    existing row at it.
  return await addRecordingAsync(
    chapterId, readerId, audioData, durationSeconds, onProgress, existingRecording?.id
  )
}

export function getRecordingsForReader(readerId: string): Recording[] {
  return loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, []).filter(r => r.reader_id === readerId)
}

// Upload audio to storage backend (R2 or Supabase)
// Throws with a descriptive message if upload fails
async function uploadAudioToStorage(
  audioBlob: Blob,
  recordingId: string,
  onProgress?: (pct: number) => void
): Promise<string> {
  const backend = getStorageBackend()

  if (!backend.isConfigured()) {
    throw new Error('Geen storage backend geconfigureerd')
  }

  console.log(`[Storage] Uploading to ${backend.name}...`)
  const url = await backend.upload(recordingId, audioBlob, onProgress)

  if (!url) {
    throw new Error(`Upload naar ${backend.name} mislukt (geen URL ontvangen)`)
  }

  console.log(`[Storage] Upload succesvol naar ${backend.name}`)
  return url
}

// Delete audio from storage backend (R2 or Supabase)
async function deleteAudioFromStorage(recordingId: string, audioUrl?: string): Promise<boolean> {
  // Supabase Storage: the file name comes from the URL (after a re-take it is
  // no longer the recording id) and the delete needs the admin session.
  const stored = audioUrl ? /\/storage\/v1\/object\/public\/audio\/([A-Za-z0-9_-]+\.(?:webm|mp4))(?:\?|$)/.exec(audioUrl) : null
  if (stored) {
    if (!hasAdminSession()) return false
    try {
      await adminApi.deleteAudio(stored[1])
      return true
    } catch (error) {
      console.error('[Storage] Audio verwijderen mislukt:', error)
      return false
    }
  }

  const backend = getStorageBackend()

  if (!backend.isConfigured()) {
    return false
  }

  console.log(`[Storage] Deleting from ${backend.name}...`)
  return backend.delete(recordingId, audioUrl)
}

export async function addRecordingAsync(
  chapterId: string,
  readerId: string,
  audioData: string | Blob,
  durationSeconds: number,
  onProgress?: (pct: number) => void,
  replaceRecordingId?: string
): Promise<Recording> {
  // Always a fresh id for the audio file: a new URL, so no player or cache
  // keeps serving the old take.
  const recordingId = crypto.randomUUID()
  let audioUrl: string

  // If audioData is a Blob and any storage backend is configured, upload to storage
  if (audioData instanceof Blob && isAnyStorageConfigured()) {
    let lastError: Error | null = null
    let uploadedUrl: string | null = null

    // Try upload up to 2 times with a short delay between attempts
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        uploadedUrl = await uploadAudioToStorage(audioData, recordingId, onProgress)
        lastError = null
        break
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err))
        console.warn(`[addRecordingAsync] Upload attempt ${attempt} failed:`, lastError.message)
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 2000))
        }
      }
    }

    if (!uploadedUrl) {
      // Never fall back to storing the audio as text: that row would go to the
      // database (megabytes that every device downloads on each sync) or stay
      // on this device only while the reader is told it was saved. The caller
      // keeps the take so the reader can try again.
      const reason = lastError?.message ?? 'onbekende fout'
      throw new Error(`Upload mislukt: ${reason}`)
    }
    audioUrl = uploadedUrl
  } else if (audioData instanceof Blob) {
    // Convert Blob to base64 for localStorage
    audioUrl = await new Promise<string>((resolve) => {
      const reader = new FileReader()
      reader.onloadend = () => resolve(reader.result as string)
      reader.readAsDataURL(audioData)
    })
  } else {
    audioUrl = audioData
  }

  if (replaceRecordingId) {
    const all = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
    const existing = all.find(r => r.id === replaceRecordingId)
    if (existing) {
      const changes = {
        audio_url: audioUrl,
        duration_seconds: durationSeconds,
        created_at: new Date().toISOString(),
      }
      const updated: Recording = { ...existing, ...changes }

      if (isSupabaseConfigured && supabase) {
        const sb = supabase
        await writeToDatabase('Opname vervangen', async () => {
          const { data, error } = await sb
            .from('recordings')
            .update(changes)
            .eq('id', replaceRecordingId)
            .select('id')
          if (error) return { error }
          // The row only existed on this device: an update touches nothing and
          // reports no error, so add it instead.
          if (!data || data.length === 0) return sb.from('recordings').insert(updated)
          return { error: null }
        })
      }

      saveToStorage(STORAGE_KEYS.recordings, all.map(r => (r.id === replaceRecordingId ? updated : r)))
      return updated
    }
  }

  const newRecording: Recording = {
    id: recordingId,
    chapter_id: chapterId,
    reader_id: readerId,
    audio_url: audioUrl,
    duration_seconds: durationSeconds,
    created_at: new Date().toISOString(),
  }

  // The database row is what makes the recording exist for the family. Only
  // when it is written do we keep the local copy and report success; a reader
  // has no way to push a local-only row later.
  if (isSupabaseConfigured && supabase) {
    const sb = supabase
    await writeToDatabase('Opname opslaan', () => sb.from('recordings').insert(newRecording))
  }

  const recordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
  recordings.push(newRecording)
  saveToStorage(STORAGE_KEYS.recordings, recordings)

  return newRecording
}

/**
 * Run a database write that must not fail silently: three attempts, then throw
 * so the screen can tell the reader it did not work.
 */
async function writeToDatabase(
  what: string,
  run: () => PromiseLike<{ error: { message: string } | null }>
): Promise<void> {
  try {
    await withRetry(
      async () => {
        const { error } = await run()
        if (error) throw new Error(error.message)
      },
      { maxRetries: 3, delayMs: 700 }
    )
  } catch (error) {
    console.error(`[${what}] mislukt:`, error)
    throw new Error(`${what} mislukt`)
  }
}

export function addRecording(chapterId: string, readerId: string, audioUrl: string, durationSeconds: number): Recording {
  const newRecording: Recording = {
    id: crypto.randomUUID(),
    chapter_id: chapterId,
    reader_id: readerId,
    audio_url: audioUrl,
    duration_seconds: durationSeconds,
    created_at: new Date().toISOString(),
  }

  const recordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
  recordings.push(newRecording)
  saveToStorage(STORAGE_KEYS.recordings, recordings)

  if (isSupabaseConfigured && supabase) {
    const sb = supabase // Capture for closure
    // For storage backends, we need to upload the audio if it's base64
    if (audioUrl.startsWith('data:') && isAnyStorageConfigured()) {
      // Convert base64 to blob and upload
      fetch(audioUrl)
        .then(res => res.blob())
        .then(async (blob) => {
          const uploadedUrl = await uploadAudioToStorage(blob, newRecording.id)
          const recordingToInsert = {
            ...newRecording,
            audio_url: uploadedUrl || audioUrl,
          }
          sb.from('recordings').insert(recordingToInsert).then(({ error }) => {
            if (error) reportSyncError('Opname opslaan mislukt', 'recordings', 'insert')
          })
        })
    } else {
      sb.from('recordings').insert(newRecording).then(({ error }) => {
        if (error) console.error('Error syncing recording to Supabase:', error)
      })
    }
  }

  return newRecording
}

export async function deleteRecordingAsync(id: string): Promise<void> {
  const allRecordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
  const recording = allRecordings.find(r => r.id === id)
  const recordings = allRecordings.filter(r => r.id !== id)
  saveToStorage(STORAGE_KEYS.recordings, recordings)

  // Delete from storage backend (R2 or Supabase Storage)
  if (isAnyStorageConfigured()) {
    await deleteAudioFromStorage(id, recording?.audio_url)
  }

  if (isSupabaseConfigured && hasAdminSession()) {
    // Delete from database
    await adminApi.delete('recordings', id).catch(() => {
      reportSyncError('Opname verwijderen mislukt', 'recordings', 'delete')
      // Queue for retry later
      addPendingOperation({
        table: 'recordings',
        operation: 'delete',
        data: { id },
      })
    })
  }
}

export function deleteRecording(id: string): void {
  const allRecordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
  const recording = allRecordings.find(r => r.id === id)
  const recordings = allRecordings.filter(r => r.id !== id)
  saveToStorage(STORAGE_KEYS.recordings, recordings)

  // Delete from storage backend (R2 or Supabase Storage)
  if (isAnyStorageConfigured()) {
    deleteAudioFromStorage(id, recording?.audio_url).catch((error) => {
      console.error('Error deleting audio from storage:', error)
    })
  }

  if (isSupabaseConfigured && hasAdminSession()) {
    // Delete from database
    adminApi.delete('recordings', id).catch(() => {
      reportSyncError('Opname verwijderen mislukt', 'recordings', 'delete')
      // Queue for retry later
      addPendingOperation({
        table: 'recordings',
        operation: 'delete',
        data: { id },
      })
    })
  }
}

// ============================================
// USERS
// ============================================

export async function getUsersAsync(): Promise<User[]> {
  if (isSupabaseConfigured && supabase) {
    const sb = supabase // Capture for closure
    try {
      const result = await withRetry(
        async () => {
          const { data, error } = await sb
            .from('users')
            .select('*')
            .order('name', { ascending: true })
          if (error) throw error
          return data
        },
        {
          maxRetries: 2,
          delayMs: 500,
          onRetry: (attempt, error) => {
            console.warn(`[getUsersAsync] Retry ${attempt} after error:`, error.message)
          },
        }
      )
      // Also update local storage for offline access
      if (result && result.length > 0) {
        saveToStorage(STORAGE_KEYS.users, result)
      }
      return result || defaultUsers
    } catch (error) {
      console.error('Error fetching users:', error)
      // Fallback to local storage
      return loadFromStorage(STORAGE_KEYS.users, defaultUsers)
    }
  }
  return loadFromStorage(STORAGE_KEYS.users, defaultUsers)
}

export function getUsers(): User[] {
  const users = loadFromStorage(STORAGE_KEYS.users, defaultUsers)
  if (users.length === 0) {
    saveToStorage(STORAGE_KEYS.users, defaultUsers)
    return defaultUsers
  }
  return users
}

export function addUser(name: string, role: 'reader' | 'admin' | 'listener' = 'reader'): User {
  const newUser: User = {
    id: crypto.randomUUID(),
    family_id: '1',
    name,
    avatar_url: null,
    role,
    invite_code: null,
    created_at: new Date().toISOString(),
  }

  const users = loadFromStorage<User[]>(STORAGE_KEYS.users, defaultUsers)
  users.push(newUser)
  saveToStorage(STORAGE_KEYS.users, users)

  if (isSupabaseConfigured && hasAdminSession()) {
    adminApi.insert('users', newUser as unknown as Record<string, unknown>).catch(() => {
      reportSyncError('Gebruiker opslaan mislukt', 'users', 'insert')
    })
  } else if (isSupabaseConfigured && supabase) {
    // A child adding themselves as listener has no admin session. Without this
    // insert their progress could never sync (it references the user row).
    supabase.from('users').insert(newUser).then(({ error }) => {
      if (error) reportSyncError('Gebruiker opslaan mislukt', 'users', 'insert')
    })
  }

  return newUser
}

export function updateUser(id: string, updates: Partial<User>): User | null {
  const users = loadFromStorage<User[]>(STORAGE_KEYS.users, defaultUsers)
  const index = users.findIndex(u => u.id === id)
  if (index === -1) return null
  users[index] = { ...users[index], ...updates }
  saveToStorage(STORAGE_KEYS.users, users)

  if (isSupabaseConfigured && hasAdminSession()) {
    adminApi.update('users', id, updates as Record<string, unknown>).catch(() => {
      reportSyncError('Gebruiker bijwerken mislukt', 'users', 'update')
    })
  }

  return users[index]
}

export function deleteUser(id: string): void {
  const users = loadFromStorage<User[]>(STORAGE_KEYS.users, defaultUsers).filter(u => u.id !== id)
  saveToStorage(STORAGE_KEYS.users, users)

  if (isSupabaseConfigured && hasAdminSession()) {
    adminApi.delete('users', id).catch(() => {
      reportSyncError('Gebruiker verwijderen mislukt', 'users', 'delete')
    })
  }
}

export function resetUsersToDefaults(): void {
  saveToStorage(STORAGE_KEYS.users, defaultUsers)
}

// ============================================
// HELPER FUNCTIONS
// ============================================

export function getBookWithChapters(bookId: string) {
  const books = loadFromStorage<Book[]>(STORAGE_KEYS.books, [])
  const book = books.find(b => b.id === bookId)
  if (!book) return null
  const chapters = getChaptersForBook(bookId)
  return { ...book, chapters }
}

export function getNextChapterNumber(bookId: string): number {
  const chapters = getChaptersForBook(bookId)
  if (chapters.length === 0) return 1
  return Math.max(...chapters.map(c => c.chapter_number)) + 1
}

export function getOrCreateNextChapter(bookId: string, chapterTitle?: string): Chapter {
  const nextNumber = getNextChapterNumber(bookId)
  const title = chapterTitle || `Hoofdstuk ${nextNumber}`
  return addChapter(bookId, nextNumber, title)
}

export async function getOrCreateNextChapterAsync(bookId: string, chapterTitle?: string): Promise<Chapter> {
  const nextNumber = getNextChapterNumber(bookId)
  const title = chapterTitle || `Hoofdstuk ${nextNumber}`
  return addChapterAsync(bookId, nextNumber, title)
}

export function getChapterWithRecordings(chapterId: string) {
  const chapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
  const chapter = chapters.find(c => c.id === chapterId)
  if (!chapter) return null
  const recordings = getRecordingsForChapter(chapterId)
  const users = getUsers()
  return {
    ...chapter,
    recordings: recordings.map(r => ({
      ...r,
      reader: users.find(u => u.id === r.reader_id),
    })),
  }
}

// ============================================
// PROGRESS TRACKING (per-listener)
// ============================================

// Active listener for progress tracking
let activeListenerId: string | null = null

export function setActiveListener(listenerId: string | null): void {
  activeListenerId = listenerId
  if (listenerId) {
    localStorage.setItem('voorleesbibliotheek_active_listener', listenerId)
  } else {
    localStorage.removeItem('voorleesbibliotheek_active_listener')
  }
}

export function getActiveListener(): string | null {
  if (activeListenerId) return activeListenerId
  const stored = localStorage.getItem('voorleesbibliotheek_active_listener')
  if (stored) {
    activeListenerId = stored
    return stored
  }
  return null
}

function getProgressKey(listenerId?: string | null): string {
  const id = listenerId !== undefined ? listenerId : getActiveListener()
  return progressKeyForListener(id)
}

export function getProgress(listenerId?: string | null): Record<string, ChapterProgress> {
  return loadFromStorage(getProgressKey(listenerId), {})
}

export function getChapterProgress(chapterId: string, listenerId?: string | null): ChapterProgress | null {
  const progress = getProgress(listenerId)
  return progress[chapterId] || null
}

export function saveChapterProgress(
  chapterId: string,
  recordingId: string,
  currentTime: number,
  duration: number,
  listenerId?: string | null
): void {
  const resolvedListenerId = listenerId !== undefined ? listenerId : getActiveListener()
  const key = progressKeyForListener(resolvedListenerId)
  const progress = loadFromStorage<Record<string, ChapterProgress>>(key, {})
  const completed = duration > 0 && currentTime >= duration - Math.min(5, duration * 0.1)
  const lastPlayed = new Date().toISOString()
  progress[chapterId] = {
    chapterId,
    recordingId,
    currentTime,
    duration,
    completed,
    lastPlayed,
  }
  saveToStorage(key, progress)

  if (isSupabaseConfigured && resolvedListenerId) {
    addPendingOperation({
      table: 'progress',
      operation: 'insert',
      data: {
        chapter_id: chapterId,
        recording_id: recordingId,
        listener_id: resolvedListenerId,
        playback_position: currentTime,
        duration,
        completed,
        last_played: lastPlayed,
      } satisfies ProgressRow,
    })
    void syncPendingProgress()
  }
}

// Migrate old global progress to a specific listener
export function migrateGlobalProgress(listenerId: string): void {
  const globalProgress = loadFromStorage<Record<string, ChapterProgress>>(STORAGE_KEYS.progress, {})
  if (Object.keys(globalProgress).length === 0 || Object.keys(getProgress(listenerId)).length > 0) return

  saveToStorage(progressKeyForListener(listenerId), globalProgress)

  // Only assign earlier failed writes that match a position migrated from
  // this browser. Untagged rows from other devices must stay unassigned.
  const migrated = getPendingOperations().filter(op => {
    if (op.table !== 'progress' || isListenerProgress(op)) return false
    const local = globalProgress[String(op.data.chapter_id)]
    return Boolean(local && local.recordingId === op.data.recording_id && local.lastPlayed === op.data.last_played)
  })
  if (migrated.length > 0) {
    for (const op of migrated) {
      addPendingOperation({ table: 'progress', operation: 'insert', data: { ...op.data, listener_id: listenerId } })
    }
    const migratedIds = new Set(migrated.map(op => op.id))
    savePendingOperations(getPendingOperations().filter(op => !migratedIds.has(op.id)))
    void syncPendingProgress()
  }
  saveToStorage(STORAGE_KEYS.progress, {})
}

// ============================================
// REALTIME SUBSCRIPTIONS
// ============================================

type RealtimeCallback<T> = (payload: { new: T; old: T | null; eventType: 'INSERT' | 'UPDATE' | 'DELETE' }) => void

export function subscribeToBooks(callback: RealtimeCallback<Book>): (() => void) | null {
  if (!isSupabaseConfigured || !supabase) return null

  const sb = supabase // Capture for closure
  const channel = sb
    .channel('books-changes')
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'books' },
      (payload) => {
        callback({
          new: payload.new as Book,
          old: payload.old as Book | null,
          eventType: payload.eventType as 'INSERT' | 'UPDATE' | 'DELETE',
        })
      }
    )
    .subscribe()

  return () => {
    sb.removeChannel(channel)
  }
}

export function subscribeToChapters(callback: RealtimeCallback<Chapter>): (() => void) | null {
  if (!isSupabaseConfigured || !supabase) return null

  const sb = supabase // Capture for closure
  const channel = sb
    .channel('chapters-changes')
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'chapters' },
      (payload) => {
        callback({
          new: payload.new as Chapter,
          old: payload.old as Chapter | null,
          eventType: payload.eventType as 'INSERT' | 'UPDATE' | 'DELETE',
        })
      }
    )
    .subscribe()

  return () => {
    sb.removeChannel(channel)
  }
}

export function subscribeToRecordings(callback: RealtimeCallback<Recording>): (() => void) | null {
  if (!isSupabaseConfigured || !supabase) return null

  const sb = supabase // Capture for closure
  const channel = sb
    .channel('recordings-changes')
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'recordings' },
      (payload) => {
        callback({
          new: payload.new as Recording,
          old: payload.old as Recording | null,
          eventType: payload.eventType as 'INSERT' | 'UPDATE' | 'DELETE',
        })
      }
    )
    .subscribe()

  return () => {
    sb.removeChannel(channel)
  }
}

export function subscribeToProgress(callback: RealtimeCallback<ChapterProgress & { chapter_id: string }>): (() => void) | null {
  if (!isSupabaseConfigured || !supabase) return null

  const sb = supabase // Capture for closure
  const channel = sb
    .channel('progress-changes')
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'progress' },
      (payload) => {
        const dbProgress = payload.new as {
          chapter_id: string
          recording_id: string
          playback_position: number
          duration: number
          completed: boolean
          last_played: string
        }

        // Convert database format to app format
        const appProgress: ChapterProgress & { chapter_id: string } = {
          chapter_id: dbProgress.chapter_id,
          chapterId: dbProgress.chapter_id,
          recordingId: dbProgress.recording_id,
          currentTime: dbProgress.playback_position,
          duration: dbProgress.duration,
          completed: dbProgress.completed,
          lastPlayed: dbProgress.last_played,
        }

        callback({
          new: appProgress,
          old: null,
          eventType: payload.eventType as 'INSERT' | 'UPDATE' | 'DELETE',
        })
      }
    )
    .subscribe()

  return () => {
    sb.removeChannel(channel)
  }
}

export function markChapterComplete(chapterId: string): void {
  const listenerId = getActiveListener()
  const key = progressKeyForListener(listenerId)
  const progress = loadFromStorage<Record<string, ChapterProgress>>(key, {})
  if (progress[chapterId]) {
    progress[chapterId].completed = true
    saveToStorage(key, progress)

    if (isSupabaseConfigured && supabase) {
      const query = supabase.from('progress').update({ completed: true }).eq('chapter_id', chapterId)
      const scopedQuery = listenerId ? query.eq('listener_id', listenerId) : query.is('listener_id', null)
      scopedQuery.then(({ error }) => {
        if (error) reportSyncError('Voltooiing opslaan mislukt', 'progress', 'update')
      })
    }
  }
}

// ============================================
// SYNC FUNCTIONS
// ============================================

// Push local-only records to Supabase before pulling (prevents data loss)
async function pushLocalOnlyRecords(): Promise<void> {
  if (!isSupabaseConfigured || !hasAdminSession()) return

  // Push books first (chapters and recordings depend on them)
  const localBooks = loadFromStorage<Book[]>(STORAGE_KEYS.books, [])
  if (localBooks.length > 0) {
    await adminApi.upsertMany('books', localBooks as unknown as Record<string, unknown>[]).catch((e) => console.warn('Push local books:', e))
  }

  // Push chapters
  const localChapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
  if (localChapters.length > 0) {
    await adminApi.upsertMany('chapters', localChapters as unknown as Record<string, unknown>[]).catch((e) => console.warn('Push local chapters:', e))
  }

  // Push recordings
  const localRecordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
  if (localRecordings.length > 0) {
    await adminApi.upsertMany('recordings', localRecordings as unknown as Record<string, unknown>[]).catch((e) => console.warn('Push local recordings:', e))
  }
}

// Sync local data to Supabase (call this when coming online or on app start)
export async function syncToSupabase(): Promise<void> {
  if (!isSupabaseConfigured || !hasAdminSession()) return

  console.log('Syncing local data to Supabase...')

  // Sync books
  const localBooks = loadFromStorage<Book[]>(STORAGE_KEYS.books, [])
  if (localBooks.length > 0) {
    await adminApi.upsertMany('books', localBooks as unknown as Record<string, unknown>[])
      .catch(() => reportSyncError('Boeken synchroniseren mislukt', 'books', 'upsert'))
  }

  // Sync chapters
  const localChapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
  if (localChapters.length > 0) {
    await adminApi.upsertMany('chapters', localChapters as unknown as Record<string, unknown>[])
      .catch(() => reportSyncError('Hoofdstukken synchroniseren mislukt', 'chapters', 'upsert'))
  }

  // Sync recordings (without uploading audio - that would be too heavy)
  const localRecordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
  if (localRecordings.length > 0) {
    await adminApi.upsertMany('recordings', localRecordings as unknown as Record<string, unknown>[])
      .catch(() => reportSyncError('Opnames synchroniseren mislukt', 'recordings', 'upsert'))
  }

  await syncPendingProgress()

  console.log('Sync complete!')
}

// Sync from Supabase to local (call this on app start)
// IMPORTANT: Supabase is the source of truth - local data that doesn't exist in Supabase should be removed
export async function syncFromSupabase(): Promise<void> {
  if (!isSupabaseConfigured || !supabase) return

  console.log('Syncing from Supabase to local...')

  // First, push any local-only records to Supabase before pulling
  // This prevents data loss for records that were saved locally but never synced
  await pushLocalOnlyRecords()

  // Then, process any pending offline operations
  const { success, failed } = await processPendingOperations()
  if (success > 0 || failed > 0) {
    console.log(`Processed pending operations: ${success} succeeded, ${failed} failed`)
  }

  // Fetch books from Supabase - merge with local-only records.
  // A failed fetch must surface: otherwise a new device shows an empty library
  // with made-up default names and no hint that loading went wrong.
  const { data: remoteBooks, error: booksError } = await supabase.from('books').select('*')
  if (booksError) throw new Error(`Boeken ophalen mislukt: ${booksError.message}`)
  if (remoteBooks) {
    const localBooks = loadFromStorage<Book[]>(STORAGE_KEYS.books, [])
    const remoteIds = new Set(remoteBooks.map(b => b.id))
    const localOnly = localBooks.filter(b => !remoteIds.has(b.id))
    saveToStorage(STORAGE_KEYS.books, [...remoteBooks, ...localOnly])
  }

  // Fetch chapters from Supabase - merge with local-only records
  const { data: remoteChapters } = await supabase.from('chapters').select('*')
  if (remoteChapters) {
    const localChapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
    const remoteIds = new Set(remoteChapters.map(c => c.id))
    const localOnly = localChapters.filter(c => !remoteIds.has(c.id))
    saveToStorage(STORAGE_KEYS.chapters, [...remoteChapters, ...localOnly])
  }

  // Fetch recordings from Supabase - merge with local-only records
  const { data: remoteRecordings } = await supabase.from('recordings').select('*')
  if (remoteRecordings) {
    const localRecordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])
    const remoteIds = new Set(remoteRecordings.map(r => r.id))
    const localOnly = localRecordings.filter(r => !remoteIds.has(r.id))
    saveToStorage(STORAGE_KEYS.recordings, [...remoteRecordings, ...localOnly])
  }

  // Fetch users from Supabase
  const { data: remoteUsers, error: usersError } = await supabase.from('users').select('*')
  if (usersError) throw new Error(`Gebruikers ophalen mislukt: ${usersError.message}`)
  if (remoteUsers && remoteUsers.length > 0) {
    saveToStorage(STORAGE_KEYS.users, remoteUsers)
  }

  // Fetch per-listener progress from Supabase
  const { data: remoteProgress } = await supabase.from('progress').select('*')
  if (remoteProgress) {
    mergeRemoteProgressRows(remoteProgress)
  }
  void syncPendingProgress()

  // Clean up any orphaned data after sync
  const { removedRecordings, removedChapters, removedProgress } = cleanupOrphanedData()
  if (removedRecordings > 0 || removedChapters > 0 || removedProgress > 0) {
    console.log(
      `Cleaned up orphaned data: ${removedChapters} chapters, ${removedRecordings} recordings, ${removedProgress} progress entries`
    )
  }

  console.log('Sync from Supabase complete!')
}

// Force a complete resync from Supabase (clears local data first)
export async function forceResyncFromSupabase(): Promise<{ success: boolean; message: string }> {
  if (!isSupabaseConfigured || !supabase) {
    return { success: false, message: 'Supabase is niet geconfigureerd' }
  }

  console.log('Force resyncing from Supabase - clearing local data first...')

  // Clear all local data
  localStorage.removeItem(STORAGE_KEYS.books)
  localStorage.removeItem(STORAGE_KEYS.chapters)
  localStorage.removeItem(STORAGE_KEYS.recordings)
  getAllProgressKeys().forEach((key) => localStorage.removeItem(key))
  localStorage.removeItem(PENDING_OPS_KEY)

  // Now sync fresh from Supabase
  await syncFromSupabase()

  const books = getBooks()
  const chapters = getChapters()
  const recordings = getRecordings()

  return {
    success: true,
    message: `Hersynchronisatie voltooid: ${books.length} boeken, ${chapters.length} hoofdstukken, ${recordings.length} opnames`,
  }
}

// Clean up orphaned data (recordings without chapters, chapters without books)
export function cleanupOrphanedData(): { removedRecordings: number; removedChapters: number; removedProgress: number } {
  const books = loadFromStorage<Book[]>(STORAGE_KEYS.books, [])
  const chapters = loadFromStorage<Chapter[]>(STORAGE_KEYS.chapters, [])
  const recordings = loadFromStorage<Recording[]>(STORAGE_KEYS.recordings, [])

  const bookIds = new Set(books.map(b => b.id))

  // Remove chapters that reference non-existent books
  const validChapters = chapters.filter(c => bookIds.has(c.book_id))
  const removedChapters = chapters.length - validChapters.length

  // Update chapterIds after filtering
  const validChapterIds = new Set(validChapters.map(c => c.id))

  // Remove recordings that reference non-existent chapters
  const validRecordings = recordings.filter(r => validChapterIds.has(r.chapter_id))
  const removedRecordings = recordings.length - validRecordings.length
  const validRecordingIds = new Set(validRecordings.map(r => r.id))
  const removedProgress = cleanupProgressEntries(validChapterIds, validRecordingIds)

  if (removedChapters > 0) {
    saveToStorage(STORAGE_KEYS.chapters, validChapters)
    console.log(`Cleaned up ${removedChapters} orphaned chapters`)
  }

  if (removedRecordings > 0) {
    saveToStorage(STORAGE_KEYS.recordings, validRecordings)
    console.log(`Cleaned up ${removedRecordings} orphaned recordings`)
  }

  return { removedRecordings, removedChapters, removedProgress }
}
