import { useState, useEffect, useReducer, useCallback, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useLocation, useNavigate } from 'react-router-dom'
import { useInAppBack } from '../hooks/useInAppBack'
import { Button, CloudDecoration, Avatar, Card, ConfirmDialog, Icon } from '../components/ui'
import { AudioRecorder } from '../components/AudioRecorder'
import { FileUpload } from '../components/FileUpload'
import { getBooks, getBook, getUsers, replaceRecordingAsync, addBookAsync, getOrCreateNextChapterAsync, getChaptersForBook, getRecordingsForChapter, updateChapter, getRecordingsForReader, getChapter } from '../lib/storage'
import { uploadAudioFile } from '../lib/audioUpload'
import { checkAvailableStorage, type StorageCheckResult } from '../lib/storageSpaceCheck'
import { checkChapterLock, acquireLock, releaseLock, releaseLockOnPageHide, LOCK_RENEW_MS, type LockCheckResult } from '../lib/recordingLock'
import { clearBackup, getRecoverableRecording } from '../lib/recordingBackup'
import { assembleDraftForUpload, deleteRecordingDraft, formatDraftDuration, getRecordingDraft, getRecordingDrafts, saveDraftSegment, withDraftUpload, type RecordingDraft } from '../lib/recordingDrafts'
import { chapterLink, getKnownReader, getLastBookForReader, rememberReader } from '../lib/resume'
import type { Book, Chapter, User, Recording } from '../types'

type Step = 'reader' | 'book' | 'chapter' | 'record' | 'success'
type RecordMode = 'record' | 'upload' | null
type BookMode = 'select' | 'new'

// Wizard state managed by useReducer
interface WizardState {
  step: Step
  selectedReader: User | null
  selectedBook: Book | null
  currentChapter: Chapter | null
  recordMode: RecordMode
  bookMode: BookMode
}

type WizardAction =
  | { type: 'SELECT_READER'; reader: User }
  | { type: 'SELECT_BOOK'; book: Book }
  | { type: 'SET_CHAPTER'; chapter: Chapter }
  | { type: 'SET_RECORD_MODE'; mode: RecordMode }
  | { type: 'SET_BOOK_MODE'; mode: BookMode }
  | { type: 'SET_STEP'; step: Step }
  | { type: 'BACK_TO_READER' }
  | { type: 'BACK_TO_BOOK' }
  | { type: 'BACK_TO_CHAPTER' }
  | { type: 'BACK_TO_RECORD' }
  | { type: 'RESET_FOR_NEW_BOOK' }
  | { type: 'RESET_FOR_ANOTHER_CHAPTER' }
  | { type: 'RESUME_INTERRUPTED'; book: Book; chapter: Chapter }

const initialWizardState: WizardState = {
  step: 'reader',
  selectedReader: null,
  selectedBook: null,
  currentChapter: null,
  recordMode: null,
  bookMode: 'select',
}

function wizardReducer(state: WizardState, action: WizardAction): WizardState {
  switch (action.type) {
    case 'SELECT_READER':
      return { ...state, step: 'book', selectedReader: action.reader }
    case 'SELECT_BOOK':
      return { ...state, step: 'chapter', selectedBook: action.book, bookMode: 'select' }
    case 'SET_CHAPTER':
      return { ...state, currentChapter: action.chapter }
    case 'SET_RECORD_MODE':
      return { ...state, recordMode: action.mode }
    case 'SET_BOOK_MODE':
      return { ...state, bookMode: action.mode }
    case 'SET_STEP':
      return { ...state, step: action.step }
    case 'BACK_TO_READER':
      return { ...state, step: 'reader', selectedReader: null }
    case 'BACK_TO_BOOK':
      return { ...state, step: 'book', selectedBook: null }
    case 'BACK_TO_CHAPTER':
      return { ...state, step: 'chapter', currentChapter: null, recordMode: null }
    case 'BACK_TO_RECORD':
      return { ...state, step: 'record', recordMode: null }
    case 'RESET_FOR_NEW_BOOK':
      return { ...state, step: 'book', selectedBook: null, currentChapter: null, recordMode: null }
    case 'RESET_FOR_ANOTHER_CHAPTER':
      return { ...state, step: 'chapter', currentChapter: null, recordMode: null }
    case 'RESUME_INTERRUPTED':
      return { ...state, step: 'record', selectedBook: action.book, currentChapter: action.chapter, recordMode: 'record' }
    default:
      return state
  }
}

// A reader who comes in through their personal link, or who recorded on this
// device before, skips "Wie ben jij?" and lands on the book they were reading.
function initWizard(search: string): WizardState {
  const reader = getKnownReader(search)
  if (!reader) return initialWizardState
  const book = getLastBookForReader(reader.id)
  return {
    ...initialWizardState,
    selectedReader: reader,
    selectedBook: book,
    step: book ? 'chapter' : 'book',
  }
}

export function ReadPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const pageTitleRef = useRef<HTMLHeadingElement>(null)
  const [wizard, dispatch] = useReducer(wizardReducer, location.search, initWizard)
  const { step, selectedReader, selectedBook, currentChapter, recordMode, bookMode } = wizard

  const [books, setBooks] = useState<Book[]>([])
  const [users, setUsers] = useState<User[]>([])
  const [newBookTitle, setNewBookTitle] = useState('')
  const [bookChapters, setBookChapters] = useState<Chapter[]>(() =>
    wizard.selectedBook ? getChaptersForBook(wizard.selectedBook.id) : []
  )

  // Overwrite confirmation state
  const [showOverwriteConfirm, setShowOverwriteConfirm] = useState(false)
  const [pendingChapter, setPendingChapter] = useState<Chapter | null>(null)

  // Chapter editing state
  const [editingChapter, setEditingChapter] = useState<Chapter | null>(null)
  const [editChapterTitle, setEditChapterTitle] = useState('')

  // Reader dashboard state
  const [showDashboard, setShowDashboard] = useState(false)
  const [readerRecordings, setReaderRecordings] = useState<Recording[]>(() =>
    wizard.selectedReader ? getRecordingsForReader(wizard.selectedReader.id) : []
  )

  // Saving progress state
  const [isSaving, setIsSaving] = useState(false)
  const [recorderBusy, setRecorderBusy] = useState(false)
  const [showStopConfirm, setShowStopConfirm] = useState(false)
  const [saveProgress, setSaveProgress] = useState(0)

  // New book author state
  const [newBookAuthor, setNewBookAuthor] = useState('')

  // Save error state
  const [saveError, setSaveError] = useState<string | null>(null)

  // Upload state
  const [uploadState, setUploadState] = useState<{
    isUploading: boolean
    error: string | null
    progress: number
  }>({ isUploading: false, error: null, progress: 0 })

  // Storage check state
  const [storageCheck, setStorageCheck] = useState<StorageCheckResult | null>(null)
  const [isCheckingStorage, setIsCheckingStorage] = useState(false)

  // Lock check state
  const [lockWarning, setLockWarning] = useState<LockCheckResult | null>(null)
  const [showLockWarning, setShowLockWarning] = useState(false)
  const [lockedChapter, setLockedChapter] = useState<Chapter | null>(null)
  const activeLockRef = useRef<{ chapterId: string; readerId: string; readerName: string } | null>(null)

  // Creating a book or chapter failed (no connection): say so on the spot
  const [stepError, setStepError] = useState<string | null>(null)

  // A recording that was cut off (tab closed, phone locked) and can be finished
  const [interrupted, setInterrupted] = useState<{ book: Book; chapter: Chapter; seconds: number } | null>(null)
  const [recoverOnMount, setRecoverOnMount] = useState(false)
  const [drafts, setDrafts] = useState<RecordingDraft[]>([])
  const [sendingDraftId, setSendingDraftId] = useState<string | null>(null)
  const [draftToDelete, setDraftToDelete] = useState<RecordingDraft | null>(null)
  const savingRecordingRef = useRef(false)
  const captureBaseRef = useRef<RecordingDraft | null>(null)

  // Each wizard screen starts at its heading. Without this, choosing a book
  // from the bottom of a long list can leave the next screen blank in view.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' })
      pageTitleRef.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [step, bookMode, recordMode])

  useEffect(() => {
    setBooks(getBooks())
    setUsers(getUsers())
  }, [])

  const refreshDrafts = useCallback(async () => {
    try {
      setDrafts(selectedReader ? await getRecordingDrafts(selectedReader.id) : [])
    } catch (error) {
      console.warn('Concepten ophalen mislukt:', error)
    }
  }, [selectedReader])

  useEffect(() => {
    void refreshDrafts()
  }, [refreshDrafts])

  // Offer the cut-off recording on the chapter list, named by chapter. It used
  // to pop up inside whatever chapter was opened next and was saved there.
  useEffect(() => {
    if (step !== 'chapter' || !selectedReader) return
    let cancelled = false
    getRecoverableRecording().then((found) => {
      if (cancelled) return
      const chapter = found?.meta.chapterId ? getChapter(found.meta.chapterId) : undefined
      const book = chapter ? getBook(chapter.book_id) : undefined
      if (found && chapter && book && found.meta.readerId === selectedReader.id) {
        setInterrupted({ book, chapter, seconds: found.chunks.length * 10 })
      } else {
        setInterrupted(null)
      }
    })
    return () => { cancelled = true }
  }, [step, selectedReader])

  // Keep the lock alive while this screen is open, and drop it when the tab
  // goes away. Without this a closed tab kept the chapter locked.
  useEffect(() => {
    const renew = setInterval(() => {
      const lock = activeLockRef.current
      if (lock) void acquireLock(lock.chapterId, lock.readerId, lock.readerName)
    }, LOCK_RENEW_MS)
    const onPageHide = () => {
      const lock = activeLockRef.current
      if (!lock) return
      activeLockRef.current = null
      releaseLockOnPageHide(lock.chapterId, lock.readerId)
    }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      clearInterval(renew)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [])

  // Prevent closing tab while saving
  const handleBeforeUnload = useCallback((e: BeforeUnloadEvent) => {
    e.preventDefault()
  }, [])

  useEffect(() => {
    if (isSaving) {
      window.addEventListener('beforeunload', handleBeforeUnload)
    } else {
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [isSaving, handleBeforeUnload])

  const releaseActiveLock = useCallback(async () => {
    const lock = activeLockRef.current
    if (!lock) return

    activeLockRef.current = null
    await releaseLock(lock.chapterId, lock.readerId)
  }, [])

  useEffect(() => {
    return () => {
      const lock = activeLockRef.current
      if (!lock) return

      activeLockRef.current = null
      releaseLock(lock.chapterId, lock.readerId).catch((error) => {
        console.error('Error releasing recording lock:', error)
      })
    }
  }, [])

  // The lock is a heads-up, not a gate: two readers may both record a chapter
  // (both takes are kept). `force` is the reader saying "I know, go on".
  const ensureActiveLock = useCallback(async (chapter: Chapter, reader: User, force = false): Promise<boolean> => {
    const existingLock = activeLockRef.current
    if (existingLock?.chapterId === chapter.id && existingLock.readerId === reader.id) {
      return true
    }

    if (existingLock) {
      await releaseActiveLock()
    }

    if (!force) {
      const lockStatus = await checkChapterLock(chapter.id, reader.id)
      if (lockStatus.isLocked) {
        setLockWarning(lockStatus)
        setLockedChapter(chapter)
        setShowLockWarning(true)
        return false
      }
    }

    await acquireLock(chapter.id, reader.id, reader.name)
    activeLockRef.current = { chapterId: chapter.id, readerId: reader.id, readerName: reader.name }
    return true
  }, [releaseActiveLock])

  const handleReaderSelect = (reader: User) => {
    setReaderRecordings(getRecordingsForReader(reader.id))
    rememberReader(reader.id)
    dispatch({ type: 'SELECT_READER', reader })
  }

  const handleBookSelect = (book: Book) => {
    const chapters = getChaptersForBook(book.id)
    setBookChapters(chapters)
    dispatch({ type: 'SELECT_BOOK', book })
  }

  const handleChapterSelect = async (chapter: Chapter, force = false) => {
    if (!selectedReader) return

    const hasLock = await ensureActiveLock(chapter, selectedReader, force)
    if (!hasLock) return
    setRecoverOnMount(false)

    // Check if chapter already has recordings
    const existingRecordings = getRecordingsForChapter(chapter.id)
    if (existingRecordings.length > 0) {
      // Show confirmation dialog
      setPendingChapter(chapter)
      setShowOverwriteConfirm(true)
    } else {
      // No existing recordings, check storage and proceed
      dispatch({ type: 'SET_CHAPTER', chapter })
      await checkStorageAndProceed()
    }
  }

  const handleConfirmOverwrite = async () => {
    if (pendingChapter) {
      dispatch({ type: 'SET_CHAPTER', chapter: pendingChapter })
      setPendingChapter(null)
      // Check storage before going to record step
      await checkStorageAndProceed()
    }
    setShowOverwriteConfirm(false)
  }

  // Check storage space before allowing recording
  const checkStorageAndProceed = async () => {
    setIsCheckingStorage(true)
    try {
      const result = await checkAvailableStorage()
      setStorageCheck(result)
      // Always go on: the record step explains why the buttons are disabled.
      // Staying on the chapter list made the tap look like it did nothing.
      dispatch({ type: 'SET_STEP', step: 'record' })
      if (!result.canRecord) {
        await releaseActiveLock()
      }
    } catch (error) {
      await releaseActiveLock()
      throw error
    } finally {
      setIsCheckingStorage(false)
    }
  }

  // Start recording or upload
  const handleStartRecording = async (mode: 'record' | 'upload') => {
    if (!currentChapter || !selectedReader) return
    const hasLock = await ensureActiveLock(currentChapter, selectedReader)
    if (!hasLock) return
    captureBaseRef.current = drafts.find(draft => draft.chapterId === currentChapter.id && draft.readerId === selectedReader.id) ?? null
    dispatch({ type: 'SET_RECORD_MODE', mode })
  }

  // Release lock when canceling
  const handleCancelRecording = async () => {
    captureBaseRef.current = null
    // Cancel is deliberate: do not offer this take back later as "interrupted"
    await clearBackup()
    setRecoverOnMount(false)
    await releaseActiveLock()
    dispatch({ type: 'SET_RECORD_MODE', mode: null })
  }

  const handleSaveForLater = async (blob: Blob, duration: number) => {
    if (!currentChapter || !selectedReader || !selectedBook || savingRecordingRef.current) return
    savingRecordingRef.current = true
    setIsSaving(true)
    setSaveProgress(0)
    setSaveError(null)
    try {
      await saveDraftSegment({
        chapterId: currentChapter.id,
        readerId: selectedReader.id,
        bookId: selectedBook.id,
        segment: blob,
        durationSeconds: duration,
        base: captureBaseRef.current,
      })
      captureBaseRef.current = null
      await clearBackup()
      await refreshDrafts()
      void releaseActiveLock().catch(error => console.warn('Opnameslot vrijgeven mislukt:', error))
      dispatch({ type: 'BACK_TO_CHAPTER' })
    } catch (error) {
      console.warn('Concept bewaren mislukt:', error)
      setSaveError('Het concept kon niet worden bewaard. Je opname staat nog klaar op dit scherm.')
    } finally {
      savingRecordingRef.current = false
      setIsSaving(false)
    }
  }

  const finishSave = async (readerId: string, sentDraft?: RecordingDraft | null) => {
    if (sentDraft) await deleteRecordingDraft(sentDraft).catch(error => console.warn('Verstuurd concept opruimen mislukt:', error))
    await refreshDrafts()
    setReaderRecordings(getRecordingsForReader(readerId))
    await releaseActiveLock()
    setSaveError(null)
    dispatch({ type: 'SET_STEP', step: 'success' })
  }

  const handleSendDraft = async (draft: RecordingDraft) => {
    if (selectedReader?.id !== draft.readerId || savingRecordingRef.current) return
    const chapter = getChapter(draft.chapterId)
    if (!chapter) return
    savingRecordingRef.current = true
    setSendingDraftId(draft.id)
    setStepError(null)
    setIsSaving(true)
    setSaveProgress(0)
    try {
      await ensureActiveLock(chapter, selectedReader, true)
      await withDraftUpload(draft.chapterId, draft.readerId, async () => {
        const current = await getRecordingDraft(draft.chapterId, draft.readerId)
        if (!current) {
          setStepError('Dit concept staat niet meer op dit apparaat.')
          await refreshDrafts()
          return
        }
        dispatch({ type: 'SET_CHAPTER', chapter })
        const assembled = await assembleDraftForUpload(current)
        await replaceRecordingAsync(chapter.id, draft.readerId, assembled.blob, Math.round(assembled.durationSeconds), setSaveProgress)
        await finishSave(draft.readerId, current)
      })
    } catch (error) {
      console.error('Fout bij versturen concept:', error)
      setStepError(error instanceof Error ? error.message : 'Het concept kon niet worden verstuurd. Het blijft op dit apparaat bewaard.')
    } finally {
      await releaseActiveLock()
      savingRecordingRef.current = false
      setIsSaving(false)
      setSendingDraftId(null)
    }
  }

  const handleDeleteDraft = async () => {
    if (!draftToDelete || savingRecordingRef.current) return
    try {
      await deleteRecordingDraft(draftToDelete)
      await refreshDrafts()
      setDraftToDelete(null)
    } catch (error) {
      console.warn('Concept verwijderen mislukt:', error)
      setDraftToDelete(null)
      setStepError('Het concept kon niet worden verwijderd. Probeer het opnieuw.')
    }
  }

  const handleContinueDraft = async (draft: RecordingDraft) => {
    if (!selectedReader) return
    const chapter = getChapter(draft.chapterId)
    const book = chapter ? getBook(chapter.book_id) : undefined
    if (!chapter || !book) return
    await ensureActiveLock(chapter, selectedReader, true)
    captureBaseRef.current = draft
    setBookChapters(getChaptersForBook(book.id))
    dispatch({ type: 'RESUME_INTERRUPTED', book, chapter })
  }

  const handleCancelOverwrite = async () => {
    await releaseActiveLock()
    setPendingChapter(null)
    setShowOverwriteConfirm(false)
  }

  // Chapter editing functions
  const handleEditChapter = (chapter: Chapter, e: React.MouseEvent) => {
    e.stopPropagation()
    setEditingChapter(chapter)
    setEditChapterTitle(chapter.title)
  }

  const handleSaveChapterEdit = () => {
    if (!editingChapter || !editChapterTitle.trim()) return
    updateChapter(editingChapter.id, { title: editChapterTitle.trim() })
    if (selectedBook) {
      setBookChapters(getChaptersForBook(selectedBook.id))
    }
    setEditingChapter(null)
    setEditChapterTitle('')
  }

  const handleCancelChapterEdit = () => {
    setEditingChapter(null)
    setEditChapterTitle('')
  }

  const handleNewChapter = async () => {
    if (!selectedBook) return
    setStepError(null)
    setRecoverOnMount(false)
    let chapter: Chapter
    try {
      chapter = await getOrCreateNextChapterAsync(selectedBook.id)
    } catch {
      setStepError('Het nieuwe hoofdstuk kon niet worden aangemaakt. Controleer je internet en probeer het nog een keer.')
      return
    }
    dispatch({ type: 'SET_CHAPTER', chapter })
    setBookChapters(getChaptersForBook(selectedBook.id))
    // Check storage before going to record step
    await checkStorageAndProceed()
  }

  // Pick up the recording that was cut off, in the chapter it belongs to
  const handleResumeInterrupted = async () => {
    if (!interrupted || !selectedReader) return
    await ensureActiveLock(interrupted.chapter, selectedReader, true)
    setBookChapters(getChaptersForBook(interrupted.book.id))
    captureBaseRef.current = drafts.find(draft => draft.chapterId === interrupted.chapter.id && draft.readerId === selectedReader.id) ?? null
    setRecoverOnMount(true)
    dispatch({ type: 'RESUME_INTERRUPTED', book: interrupted.book, chapter: interrupted.chapter })
    setInterrupted(null)
  }

  const handleDiscardInterrupted = async () => {
    await clearBackup()
    setInterrupted(null)
  }

  const handleCreateBook = async () => {
    if (!newBookTitle.trim()) return
    setStepError(null)

    // Create the book with optional author
    let book: Book
    try {
      book = await addBookAsync(newBookTitle.trim(), newBookAuthor.trim() || undefined)
    } catch {
      setStepError('Het boek kon niet worden opgeslagen. Controleer je internet en probeer het nog een keer.')
      return
    }

    // Refresh books list and select the new book
    setBooks(getBooks())
    setNewBookTitle('')
    setNewBookAuthor('')
    dispatch({ type: 'SET_BOOK_MODE', mode: 'select' })
    handleBookSelect(book)
  }

  const handleRecordingComplete = async (blob: Blob, duration: number) => {
    if (!currentChapter || !selectedReader || savingRecordingRef.current) return
    savingRecordingRef.current = true
    setIsSaving(true)
    setSaveProgress(0)
    setSaveError(null)
    try {
      // Saving a finished take is never held back by someone else's lock.
      await ensureActiveLock(currentChapter, selectedReader, true)
      await withDraftUpload(currentChapter.id, selectedReader.id, async () => {
        const draft = await getRecordingDraft(currentChapter.id, selectedReader.id) ?? captureBaseRef.current
        const assembled = draft
          ? await assembleDraftForUpload(draft, blob)
          : { blob, durationSeconds: duration }
        // Replaces this reader's earlier take of the chapter, if there is one
        await replaceRecordingAsync(
          currentChapter.id,
          selectedReader.id,
          assembled.blob,
          Math.round(assembled.durationSeconds),
          (pct) => setSaveProgress(pct)
        )

        captureBaseRef.current = null
        await clearBackup()
        await finishSave(selectedReader.id, draft)
      })
    } catch (error) {
      console.error('Fout bij opslaan opname:', error)
      try {
        await saveDraftSegment({
          chapterId: currentChapter.id,
          readerId: selectedReader.id,
          bookId: currentChapter.book_id,
          segment: blob,
          durationSeconds: duration,
          base: captureBaseRef.current,
        })
        captureBaseRef.current = null
        await clearBackup()
        await refreshDrafts()
        await releaseActiveLock()
        setStepError('Versturen mislukt. Je opname is als concept op dit apparaat bewaard.')
        dispatch({ type: 'BACK_TO_CHAPTER' })
      } catch (draftError) {
        console.warn('Opname als concept bewaren mislukt:', draftError)
        setSaveError('Je opname staat nog op dit scherm. Probeer opnieuw op te slaan voordat je dit scherm sluit.')
      }
    } finally {
      savingRecordingRef.current = false
      setIsSaving(false)
    }
  }

  const handleFileUpload = async (file: File) => {
    if (!currentChapter || !selectedReader) return
    await ensureActiveLock(currentChapter, selectedReader, true)

    // Reset upload state
    setUploadState({ isUploading: true, error: null, progress: 0 })

    try {
      // Use shared upload utility with validation and duration detection
      const result = await uploadAudioFile(
        file,
        currentChapter.id,
        selectedReader.id,
        {
          maxSizeBytes: 50 * 1024 * 1024, // 50MB
        },
        (progress) => setUploadState(prev => ({ ...prev, progress }))
      )

      if (!result.success) {
        // Handle validation/upload errors
        setUploadState({
          isUploading: false,
          error: result.message,
          progress: 0,
        })
        await releaseActiveLock()
        return
      }

      // Success - refresh recordings and proceed
      setReaderRecordings(getRecordingsForReader(selectedReader.id))
      setUploadState({ isUploading: false, error: null, progress: 0 })
      // Release the lock after successful upload
      await releaseActiveLock()

      // Brief delay before showing success to let user see the uploaded file
      setTimeout(() => dispatch({ type: 'SET_STEP', step: 'success' }), 500)

    } catch (error) {
      console.error('Unexpected upload error:', error)
      setUploadState({
        isUploading: false,
        error: 'Er ging iets mis bij het uploaden. Probeer het opnieuw.',
        progress: 0,
      })
      await releaseActiveLock()
    }
  }

  const handleBack = async () => {
    if (isSaving) return
    // Terug tijdens een opname gooit hem weg: eerst vragen
    if (step === 'record' && recordMode === 'record' && recorderBusy) {
      setShowStopConfirm(true)
      return
    }
    if (step === 'success') {
      dispatch({ type: 'BACK_TO_RECORD' })
    } else if (step === 'record') {
      if (recordMode) {
        await releaseActiveLock()
        dispatch({ type: 'SET_RECORD_MODE', mode: null })
      } else {
        await releaseActiveLock()
        dispatch({ type: 'BACK_TO_CHAPTER' })
      }
    } else if (step === 'chapter') {
      await releaseActiveLock()
      setBookChapters([])
      dispatch({ type: 'BACK_TO_BOOK' })
    } else if (step === 'book') {
      if (bookMode === 'new') {
        dispatch({ type: 'SET_BOOK_MODE', mode: 'select' })
        setNewBookTitle('')
        setNewBookAuthor('')
      } else {
        dispatch({ type: 'BACK_TO_READER' })
      }
    } else {
      navigate('/')
    }
  }

  // Terugknop van de telefoon: één stap terug in de wizard, niet de app uit
  useInAppBack(step !== 'reader', () => void handleBack())

  // Go to the next chapter directly
  const handleNextChapter = async () => {
    if (!selectedBook || !currentChapter) return
    const chapters = getChaptersForBook(selectedBook.id)
    setBookChapters(chapters)
    const sorted = [...chapters].sort((a, b) => a.chapter_number - b.chapter_number)
    const currentIndex = sorted.findIndex(c => c.id === currentChapter.id)
    const nextChapter = sorted[currentIndex + 1]
    if (nextChapter) {
      await handleChapterSelect(nextChapter)
    }
  }

  // Get the next chapter (for UI display)
  const getNextChapter = (): Chapter | null => {
    if (!selectedBook || !currentChapter) return null
    const sorted = [...bookChapters].sort((a, b) => a.chapter_number - b.chapter_number)
    const currentIndex = sorted.findIndex(c => c.id === currentChapter.id)
    return sorted[currentIndex + 1] || null
  }

  // Go back to chapter selection for another recording
  const handleAnotherChapter = () => {
    if (!selectedBook) return
    setBookChapters(getChaptersForBook(selectedBook.id))
    dispatch({ type: 'RESET_FOR_ANOTHER_CHAPTER' })
  }

  const getStepIndex = (s: Step): number => {
    const steps = ['reader', 'book', 'chapter', 'record']
    const index = steps.indexOf(s)
    return index === -1 ? steps.length : index
  }

  // One tap to tell the family there is something new to listen to. Without
  // this nobody knows a chapter was added.
  const handleShare = async () => {
    if (!currentChapter || !selectedBook || !selectedReader) return
    const generic = /^hoofdstuk\s*\d+$/i.test(currentChapter.title.trim())
    const what = generic
      ? `hoofdstuk ${currentChapter.chapter_number}`
      : `hoofdstuk ${currentChapter.chapter_number} (${currentChapter.title})`
    const text = `${selectedReader.name} heeft ${what} van ${selectedBook.title} voorgelezen. Luister hier:`
    const url = chapterLink(currentChapter.id)
    if (navigator.share) {
      try {
        await navigator.share({ text, url })
      } catch {
        // Share sheet closed without sending: nothing to do
      }
      return
    }
    window.open(`https://wa.me/?text=${encodeURIComponent(`${text} ${url}`)}`, '_blank', 'noopener')
  }

  const readerDrafts = drafts.filter(draft => draft.readerId === selectedReader?.id)
  const bookDrafts = readerDrafts.filter(draft => draft.bookId === selectedBook?.id)
  const otherDraftBooks = books.filter(book => book.id !== selectedBook?.id && readerDrafts.some(draft => draft.bookId === book.id))
  const nextUnread = [...bookChapters]
    .sort((a, b) => a.chapter_number - b.chapter_number)
    .find(ch => getRecordingsForChapter(ch.id).length === 0) ?? null
  const nextChapterNumber = nextUnread
    ? nextUnread.chapter_number
    : bookChapters.length > 0 ? Math.max(...bookChapters.map(c => c.chapter_number)) + 1 : 1

  return (
    <div className="min-h-screen p-6 md:p-8 relative overflow-hidden">
      <CloudDecoration />

      {/* Header */}
      <motion.header
        initial={{ opacity: 0, y: -20 }}
        animate={{ opacity: 1, y: 0 }}
        className="flex items-center gap-4 mb-8 relative z-10"
      >
        <Button variant="ghost" onClick={handleBack} aria-label="Terug" className="!min-w-0 !min-h-0 p-4">
          <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
        </Button>
        <h1 ref={pageTitleRef} tabIndex={-1} className="font-display text-3xl md:text-4xl text-cocoa focus:outline-none">
          {step === 'reader' && 'Wie ben jij?'}
          {step === 'book' && 'Welk boek ga je voorlezen?'}
          {step === 'chapter' && 'Welk hoofdstuk?'}
          {step === 'record' && selectedBook?.title}
          {step === 'success' && 'Gelukt!'}
        </h1>
        {selectedReader && (step === 'book' || step === 'chapter') && (
          <button
            onClick={() => dispatch({ type: 'BACK_TO_READER' })}
            className="ml-auto shrink-0 flex items-center gap-2 px-3 py-1.5 rounded-full bg-white/60 hover:bg-white transition-colors"
            aria-label={`Je leest voor als ${selectedReader.name}. Wissel van voorlezer`}
          >
            <Avatar src={selectedReader.avatar_url} name={selectedReader.name} size="sm" className="shrink-0" />
            <span className="text-sm font-medium text-cocoa whitespace-nowrap hidden sm:inline">{selectedReader.name}</span>
            <span className="text-sm text-cocoa-light underline hidden sm:inline">Niet jij?</span>
          </button>
        )}
      </motion.header>

      {/* Progress indicator */}
      {step !== 'success' && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          className="max-w-lg mx-auto mb-8"
        >
          <div className="flex items-center justify-between">
            {['reader', 'book', 'chapter', 'record'].map((s, i) => (
              <div key={s} className="flex items-center">
                <div className={`
                  w-8 h-8 md:w-10 md:h-10 rounded-full flex items-center justify-center font-display text-sm md:text-lg
                  ${getStepIndex(step) >= i
                    ? 'bg-honey text-ink'
                    : 'bg-cream-dark text-cocoa-light'
                  }
                `}>
                  {i + 1}
                </div>
                {i < 3 && (
                  <div className={`
                    w-8 md:w-16 h-1 mx-1 md:mx-3
                    ${getStepIndex(step) > i
                      ? 'bg-honey'
                      : 'bg-cream-dark'
                    }
                  `} />
                )}
              </div>
            ))}
          </div>
          <div className="flex justify-between mt-2 text-xs md:text-sm text-cocoa-light">
            <span>Wie</span>
            <span>Boek</span>
            <span>Hoofdstuk</span>
            <span>Opnemen</span>
          </div>
        </motion.div>
      )}

      {stepError && (
        <div role="alert" className="max-w-2xl mx-auto mb-4 p-4 bg-sunset/10 border-2 border-sunset/30 rounded-xl flex items-start gap-3 relative z-10">
          <p className="flex-1 text-cocoa">{stepError}</p>
          <button onClick={() => setStepError(null)} className="shrink-0 px-2 text-sm text-cocoa-light underline">
            Sluiten
          </button>
        </div>
      )}

      {(step === 'book' || step === 'chapter') && otherDraftBooks.length > 0 && (
        <div className="relative z-10 mx-auto mb-5 flex max-w-2xl flex-wrap gap-2">
          {otherDraftBooks.map(book => (
            <Button key={book.id} variant="secondary" size="sm" disabled={isSaving} onClick={() => handleBookSelect(book)}>
              Concept in {book.title}
            </Button>
          ))}
        </div>
      )}

      <AnimatePresence mode="wait">
        {/* Step: Reader Selection */}
        {step === 'reader' && (
          <motion.div
            key="reader"
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            className="max-w-2xl mx-auto"
          >
            <p className="text-center text-cocoa-light text-lg mb-8">Kies je naam zodat de kinderen weten wie voorleest</p>
            <div className="grid grid-cols-2 gap-4 md:gap-6">
              {users.filter(u => u.role === 'reader' || u.role === 'admin').map((user) => (
                <motion.button
                  key={user.id}
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.98 }}
                  onClick={() => handleReaderSelect(user)}
                  className="p-6 bg-white rounded-[24px] shadow-soft hover:shadow-lifted flex flex-col items-center gap-4 transition-shadow"
                >
                  <Avatar
                    src={user.avatar_url}
                    name={user.name}
                    size="xl"
                  />
                  <span className="font-display text-xl md:text-2xl text-cocoa">{user.name}</span>
                </motion.button>
              ))}
            </div>
          </motion.div>
        )}

        {/* Step: Book Selection */}
        {step === 'book' && bookMode === 'select' && (
          <motion.div
            key="book"
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            className="max-w-2xl mx-auto"
          >
            {selectedReader && (
              <div className="flex items-center gap-3 mb-6 p-3 bg-white/50 rounded-xl">
                <Avatar src={selectedReader.avatar_url} name={selectedReader.name} size="sm" />
                <span className="text-cocoa flex-1">Voorlezer: <strong>{selectedReader.name}</strong></span>
                {readerRecordings.length > 0 && (
                  <button
                    onClick={() => setShowDashboard(!showDashboard)}
                    className="text-sm text-honey font-medium flex items-center gap-1 hover:underline"
                  >
                    {readerRecordings.length} opname{readerRecordings.length !== 1 ? 's' : ''}
                    <svg className={`w-4 h-4 transition-transform ${showDashboard ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                    </svg>
                  </button>
                )}
              </div>
            )}

            {/* Reader's recordings dashboard */}
            <AnimatePresence>
              {showDashboard && readerRecordings.length > 0 && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  className="mb-6 overflow-hidden"
                >
                  <div className="bg-white rounded-[20px] p-4 shadow-soft">
                    <h3 className="font-display text-lg text-cocoa mb-3">Jouw opnames</h3>
                    <div className="space-y-2 max-h-48 overflow-y-auto">
                      {readerRecordings.slice().reverse().map((recording) => {
                        const chapter = getChapter(recording.chapter_id)
                        const book = chapter ? getBook(chapter.book_id) : undefined
                        const mins = Math.floor(recording.duration_seconds / 60)
                        const secs = recording.duration_seconds % 60
                        const durationText = `${mins}:${secs.toString().padStart(2, '0')}`

                        return (
                          <div key={recording.id} className="flex items-center gap-3 p-2 rounded-lg bg-cream/50">
                            <div className="w-8 h-8 shrink-0 rounded-lg bg-moss/40 text-ink flex items-center justify-center">
                              <Icon name="check" className="w-4 h-4" />
                            </div>
                            <div className="flex-1 min-w-0">
                              <p className="font-medium text-cocoa text-sm truncate">
                                {chapter?.title || 'Hoofdstuk'}
                              </p>
                              <p className="text-xs text-cocoa-light truncate">
                                {book?.title || 'Onbekend boek'} • {durationText}
                              </p>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            <div className="space-y-3">
              {/* Add new book button - always visible at top */}
              <motion.button
                whileHover={{ scale: 1.02, x: 4 }}
                whileTap={{ scale: 0.98 }}
                onClick={() => dispatch({ type: 'SET_BOOK_MODE', mode: 'new' })}
                className="w-full p-5 bg-gradient-to-r from-honey to-honey-dark rounded-[20px] shadow-soft hover:shadow-lifted text-left flex items-center gap-4 transition-shadow"
              >
                <div className="w-12 h-12 shrink-0 rounded-[12px] bg-white/40 text-ink flex items-center justify-center">
                  <Icon name="plus" className="w-6 h-6" />
                </div>
                <span className="font-display text-xl text-ink">Nieuw boek toevoegen</span>
                <svg className="w-6 h-6 text-ink/80 ml-auto" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </motion.button>

              {/* Existing books */}
              {books.map((book) => (
                <motion.button
                  key={book.id}
                  whileHover={{ scale: 1.02, x: 4 }}
                  whileTap={{ scale: 0.98 }}
                  onClick={() => handleBookSelect(book)}
                  className="w-full p-5 bg-white rounded-[20px] shadow-soft hover:shadow-lifted text-left flex items-center gap-4 transition-shadow"
                >
                  <div className="w-12 h-12 shrink-0 rounded-[12px] bg-honey-light text-ink flex items-center justify-center">
                    <Icon name="book" className="w-6 h-6" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <span className="font-display text-xl text-cocoa block">{book.title}</span>
                    {book.author && (
                      <span className="text-sm text-cocoa-light">{book.author}</span>
                    )}
                  </div>
                  <svg className="w-6 h-6 text-cocoa-light ml-auto flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                </motion.button>
              ))}
            </div>
          </motion.div>
        )}

        {/* Step: New Book Form */}
        {step === 'book' && bookMode === 'new' && (
          <motion.div
            key="new-book"
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            className="max-w-md mx-auto"
          >
            <Card hoverable={false} className="p-6">
              <div className="text-center mb-6">
                <h2 className="font-display text-xl text-cocoa">Nieuw boek toevoegen</h2>
                <p className="text-cocoa-light text-sm mt-2">
                  Je kunt direct beginnen met opnemen. Hoofdstukken worden automatisch aangemaakt.
                </p>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-cocoa mb-2">
                    Titel van het boek
                  </label>
                  <input
                    type="text"
                    value={newBookTitle}
                    onChange={(e) => setNewBookTitle(e.target.value)}
                    placeholder="Bijv. Kikker en zijn vriendjes"
                    className="w-full px-4 py-3 rounded-xl border-2 border-cream-dark focus:border-honey focus:outline-none transition-colors"
                    autoFocus
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newBookTitle.trim()) {
                        void handleCreateBook()
                      }
                    }}
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-cocoa mb-2">
                    Auteur (optioneel)
                  </label>
                  <input
                    type="text"
                    value={newBookAuthor}
                    onChange={(e) => setNewBookAuthor(e.target.value)}
                    placeholder="Bijv. Max Velthuijs"
                    className="w-full px-4 py-3 rounded-xl border-2 border-cream-dark focus:border-honey focus:outline-none transition-colors"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newBookTitle.trim()) {
                        void handleCreateBook()
                      }
                    }}
                  />
                </div>

                <div className="flex gap-3 pt-2">
                  <Button
                    variant="ghost"
                    onClick={() => {
                      dispatch({ type: 'SET_BOOK_MODE', mode: 'select' })
                      setNewBookTitle('')
                      setNewBookAuthor('')
                    }}
                    className="flex-1"
                  >
                    Annuleren
                  </Button>
                  <Button
                    variant="primary"
                    onClick={handleCreateBook}
                    disabled={!newBookTitle.trim()}
                    className="flex-1"
                  >
                    Start opnemen
                  </Button>
                </div>
              </div>
            </Card>
          </motion.div>
        )}

        {/* Step: Chapter Selection */}
        {step === 'chapter' && (
          <motion.div
            key="chapter"
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            className="max-w-2xl mx-auto"
          >
            {selectedBook && (
              <div className="flex items-center gap-3 mb-6 p-3 bg-white/50 rounded-xl">
                <div className="w-10 h-10 shrink-0 rounded-[10px] bg-honey-light text-ink flex items-center justify-center">
                  <Icon name="book" className="w-5 h-5" />
                </div>
                <span className="text-cocoa flex-1 min-w-0"><strong>{selectedBook.title}</strong></span>
                <button
                  onClick={handleBack}
                  className="shrink-0 px-3 text-sm text-cocoa-light underline"
                >
                  Ander boek
                </button>
              </div>
            )}

            {interrupted && (
              <div className="mb-6 p-4 bg-honey/10 border-2 border-honey/40 rounded-[20px]">
                <p className="font-display text-lg text-cocoa">Je vorige opname is niet opgeslagen</p>
                <p className="text-cocoa-light mt-1">
                  {interrupted.book.title}, hoofdstuk {interrupted.chapter.chapter_number}
                  {/^hoofdstuk\s*\d+$/i.test(interrupted.chapter.title.trim()) ? '' : ` (${interrupted.chapter.title})`}
                  : ongeveer {Math.max(1, Math.round(interrupted.seconds / 60))} min staat nog op dit apparaat.
                </p>
                <div className="flex flex-wrap gap-3 mt-3">
                  <Button variant="primary" size="sm" onClick={handleResumeInterrupted}>
                    Opname terughalen
                  </Button>
                  <Button variant="ghost" size="sm" onClick={handleDiscardInterrupted}>
                    Weggooien
                  </Button>
                </div>
              </div>
            )}

            {bookDrafts.length > 0 && (
              <div className="mb-6 rounded-[20px] border border-sky/40 bg-sky/10 p-4">
                <p className="font-display text-lg text-cocoa">Conceptopnames op dit apparaat</p>
                <p className="text-sm text-cocoa-light mt-1">Je familie kan ze horen zodra je ze verstuurt.</p>
                <div className="space-y-3 mt-4">
                  {bookDrafts.map((draft) => {
                    const chapter = getChapter(draft.chapterId)
                    if (!chapter) return null
                    return (
                      <div key={draft.id} className="bg-white/80 rounded-xl p-3">
                        <p className="font-medium text-cocoa leading-snug">Hoofdstuk {chapter.chapter_number} · {formatDraftDuration(draft.durationSeconds)}</p>
                        {!/^hoofdstuk\s*\d+$/i.test(chapter.title.trim()) && <p className="text-sm text-cocoa-light">{chapter.title}</p>}
                        <div className="flex flex-wrap gap-2 mt-3">
                          <Button variant="primary" size="sm" disabled={sendingDraftId !== null} onClick={() => void handleContinueDraft(draft)}>Verder opnemen</Button>
                          <Button variant="secondary" size="sm" className="hover:text-ink" disabled={sendingDraftId !== null} onClick={() => void handleSendDraft(draft)}>{sendingDraftId === draft.id ? 'Versturen...' : 'Alsnog versturen'}</Button>
                          <Button variant="ghost" size="sm" disabled={sendingDraftId !== null} onClick={() => setDraftToDelete(draft)}>Verwijderen</Button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            <div className="space-y-3">
              {/* The one obvious next step: the first chapter nobody has read yet,
                  or a new chapter when everything is recorded */}
              {!bookDrafts.some(draft => draft.chapterId === nextUnread?.id) && (
                <motion.button
                  whileTap={{ scale: 0.98 }}
                  onClick={() => (nextUnread ? handleChapterSelect(nextUnread) : handleNewChapter())}
                  className="w-full p-5 bg-gradient-to-r from-honey to-honey-dark rounded-[20px] shadow-soft hover:shadow-lifted text-left flex items-center gap-4 transition-shadow"
                >
                  <div className="w-12 h-12 shrink-0 rounded-[12px] bg-white/40 text-ink flex items-center justify-center">
                    <Icon name="mic" className="w-6 h-6" />
                  </div>
                  <div>
                    <span className="font-display text-xl text-ink block">
                      Hoofdstuk {nextChapterNumber} voorlezen
                    </span>
                    <span className="text-ink/80 text-sm">
                      {nextUnread && !/^hoofdstuk\s*\d+$/i.test(nextUnread.title.trim())
                        ? nextUnread.title
                        : 'Het volgende hoofdstuk'}
                    </span>
                  </div>
                  <svg className="w-6 h-6 text-ink/80 ml-auto" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                </motion.button>
              )}

              {/* Existing chapters */}
              {bookChapters.length > 0 && (
                <div className="pt-2">
                  {/* Chapter count summary */}
                  {(() => {
                    const sortedChapters = [...bookChapters].sort((a, b) => a.chapter_number - b.chapter_number)
                    const recordedCount = sortedChapters.filter(ch => getRecordingsForChapter(ch.id).length > 0).length
                    return (
                      <div className="flex items-center gap-3 mb-4 px-1">
                        <p className="text-cocoa-light text-base flex-1">Of kies een bestaand hoofdstuk</p>
                        <span className="text-sm text-cocoa-light bg-white/60 px-3 py-1 rounded-full">
                          {recordedCount} van {sortedChapters.length} voorgelezen
                        </span>
                      </div>
                    )
                  })()}
                  {[...bookChapters].sort((a, b) => a.chapter_number - b.chapter_number).map((chapter) => {
                    const recordings = getRecordingsForChapter(chapter.id)
                    const hasRecording = recordings.length > 0
                    const isEditing = editingChapter?.id === chapter.id
                    const readerNames = hasRecording
                      ? recordings.map(r => users.find(u => u.id === r.reader_id)?.name).filter(Boolean)
                      : []
                    const durationSec = hasRecording ? recordings[0].duration_seconds : 0
                    const durationText = durationSec > 0 ? `${Math.max(1, Math.round(durationSec / 60))} min` : ''
                    const genericTitle = /^hoofdstuk\s*\d+$/i.test(chapter.title.trim())

                    if (isEditing) {
                      return (
                        <div key={chapter.id} className="w-full p-5 bg-white rounded-[20px] shadow-lifted mb-3">
                          <div className="flex items-center gap-3 mb-3">
                            <div className="w-14 h-14 rounded-[14px] bg-sky-light flex items-center justify-center font-display text-2xl text-cocoa">
                              {chapter.chapter_number}
                            </div>
                            <input
                              type="text"
                              value={editChapterTitle}
                              onChange={(e) => setEditChapterTitle(e.target.value)}
                              className="flex-1 px-4 py-3 text-lg rounded-xl border-2 border-honey focus:outline-none"
                              autoFocus
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') handleSaveChapterEdit()
                                if (e.key === 'Escape') handleCancelChapterEdit()
                              }}
                            />
                          </div>
                          <div className="flex gap-2 justify-end">
                            <Button variant="ghost" size="sm" onClick={handleCancelChapterEdit}>
                              Annuleren
                            </Button>
                            <Button variant="primary" size="sm" onClick={handleSaveChapterEdit}>
                              Opslaan
                            </Button>
                          </div>
                        </div>
                      )
                    }

                    return (
                      <div
                        key={chapter.id}
                        className="w-full p-4 bg-white rounded-[20px] shadow-soft hover:shadow-lifted flex items-center gap-2 transition-shadow mb-3"
                      >
                        <button
                          onClick={() => handleChapterSelect(chapter)}
                          className="flex-1 min-w-0 flex items-center gap-4 text-left cursor-pointer"
                        >
                          <div className={`relative shrink-0 w-14 h-14 rounded-[14px] flex items-center justify-center font-display text-2xl ${hasRecording ? 'bg-moss/40 text-cocoa' : 'bg-sky-light text-ink'}`}>
                            {chapter.chapter_number}
                            {hasRecording && (
                              <span className="absolute -top-1.5 -right-1.5 w-6 h-6 rounded-full bg-moss text-ink flex items-center justify-center">
                                <Icon name="check" className="w-4 h-4" />
                              </span>
                            )}
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="font-display text-lg leading-snug text-cocoa line-clamp-2">
                              {genericTitle ? `Hoofdstuk ${chapter.chapter_number}` : chapter.title}
                            </p>
                            <p className="text-sm text-cocoa-light truncate">
                              {hasRecording
                                ? [readerNames.join(', '), durationText].filter(Boolean).join(' · ')
                                : 'Nog niet voorgelezen'}
                            </p>
                          </div>
                        </button>
                        {/* Edit button */}
                        <button
                          onClick={(e) => handleEditChapter(chapter, e)}
                          className="shrink-0 p-3 rounded-xl hover:bg-cream-dark transition-colors cursor-pointer"
                          aria-label={`Titel van hoofdstuk ${chapter.chapter_number} bewerken`}
                        >
                          <svg className="w-6 h-6 text-cocoa-light" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                          </svg>
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </motion.div>
        )}

        {/* Step: Record/Upload Selection */}
        {step === 'record' && !recordMode && (
          <motion.div
            key="record-choice"
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            className="max-w-md mx-auto"
          >
            <div className="bg-white rounded-[32px] shadow-lifted p-8">
              <div className="text-center mb-8">
                <div className="flex justify-center mb-4">
                  {selectedReader && (
                    <Avatar src={selectedReader.avatar_url} name={selectedReader.name} size="lg" />
                  )}
                </div>
                <p className="text-cocoa-light mb-2">{selectedReader?.name} gaat opnemen:</p>
                <p className="font-display text-2xl text-cocoa">
                  {selectedBook?.title}
                </p>
                <p className="font-display text-lg text-cocoa-light">
                  {currentChapter?.title}
                </p>
              </div>

              {/* Storage warning */}
              {storageCheck && !storageCheck.canRecord && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  className="mb-6 p-4 bg-sunset/10 border-2 border-sunset/30 rounded-xl"
                >
                  <div className="flex items-start gap-3">
                    <svg className="w-6 h-6 text-sunset flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                    </svg>
                    <div>
                      <p className="font-medium text-sunset">Onvoldoende opslagruimte</p>
                      <p className="text-sm text-cocoa-light mt-1">{storageCheck.message}</p>
                      <p className="text-sm text-cocoa-light mt-2">
                        Beschikbaar: <strong>{storageCheck.availableFormatted}</strong> |
                        Nodig: <strong>{storageCheck.requiredFormatted}</strong>
                      </p>
                    </div>
                  </div>
                </motion.div>
              )}

              {/* Loading state while checking storage */}
              {isCheckingStorage && (
                <div className="mb-6 flex items-center justify-center gap-3 text-cocoa-light">
                  <motion.div
                    animate={{ rotate: 360 }}
                    transition={{ duration: 1, repeat: Infinity, ease: 'linear' }}
                    className="w-5 h-5 border-2 border-honey border-t-transparent rounded-full"
                  />
                  <span>Opslagruimte controleren...</span>
                </div>
              )}

              <div className="space-y-4">
                <Button
                  variant="record"
                  size="xl"
                  onClick={() => handleStartRecording('record')}
                  disabled={isCheckingStorage || (storageCheck !== null && !storageCheck.canRecord)}
                  className="w-full text-xl py-6"
                >
                  <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
                  </svg>
                  Direct opnemen
                </Button>

                <Button
                  variant="secondary"
                  size="lg"
                  onClick={() => handleStartRecording('upload')}
                  disabled={isCheckingStorage || (storageCheck !== null && !storageCheck.canRecord)}
                  className="w-full text-lg py-5"
                >
                  <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
                  </svg>
                  Bestand uploaden
                </Button>
              </div>
            </div>
          </motion.div>
        )}

        {/* Step: Recording */}
        {step === 'record' && recordMode === 'record' && (
          <motion.div
            key="recording"
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            className="relative"
          >
            {saveError && (
              <motion.div
                initial={{ opacity: 0, y: -10 }}
                animate={{ opacity: 1, y: 0 }}
                className="max-w-md mx-auto mb-4 p-4 bg-sunset/10 border-2 border-sunset/30 rounded-xl flex items-start gap-3"
              >
                <svg className="w-6 h-6 text-sunset flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
                <div className="flex-1">
                  <p className="font-medium text-sunset">Opslaan mislukt</p>
                  <p className="text-sm text-cocoa-light mt-1">{saveError}</p>
                </div>
                <button onClick={() => setSaveError(null)} className="text-cocoa-light hover:text-cocoa">
                  <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </motion.div>
            )}
            <AudioRecorder
              onRecordingComplete={handleRecordingComplete}
              onSaveForLater={handleSaveForLater}
              onCancel={handleCancelRecording}
              onBusyChange={setRecorderBusy}
              chapterId={currentChapter?.id}
              readerId={selectedReader?.id}
              recoverOnMount={recoverOnMount}
              draftDurationSeconds={currentChapter && selectedReader ? drafts.find((draft) => draft.chapterId === currentChapter.id && draft.readerId === selectedReader.id)?.durationSeconds : 0}
            />

            {/* Saving overlay */}
            <AnimatePresence>
              {isSaving && (
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="absolute inset-0 bg-white/80 backdrop-blur-sm rounded-[32px] flex flex-col items-center justify-center z-50"
                >
                  <motion.div
                    animate={{ rotate: 360 }}
                    transition={{ duration: 1.2, repeat: Infinity, ease: 'linear' }}
                    className="w-12 h-12 border-4 border-honey border-t-transparent rounded-full mb-4"
                  />
                  <p className="font-display text-xl text-cocoa">Opname opslaan...</p>
                  {saveProgress > 0 && saveProgress < 100 ? (
                    <div className="w-48 mt-3">
                      <div className="w-full bg-cream-dark rounded-full h-2">
                        <motion.div
                          className="bg-honey h-2 rounded-full"
                          animate={{ width: `${saveProgress}%` }}
                          transition={{ duration: 0.3 }}
                        />
                      </div>
                      <p className="text-cocoa-light text-sm mt-1 text-center">{saveProgress}%</p>
                    </div>
                  ) : (
                    <p className="text-cocoa-light text-sm mt-2">Even geduld, sluit dit scherm niet</p>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        )}

        {/* Step: Upload */}
        {step === 'record' && recordMode === 'upload' && (
          <motion.div
            key="upload"
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
          >
            <FileUpload
              onFileSelect={handleFileUpload}
              onReset={() => setUploadState({ isUploading: false, error: null, progress: 0 })}
              isUploading={uploadState.isUploading}
              uploadError={uploadState.error}
              uploadProgress={uploadState.progress}
            />
          </motion.div>
        )}

        {/* Step: Success */}
        {step === 'success' && (
          <motion.div
            key="success"
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            className="max-w-md mx-auto text-center"
          >
            <motion.div
              initial={{ scale: 0 }}
              animate={{ scale: 1 }}
              transition={{ type: 'spring', stiffness: 200, delay: 0.2 }}
              className="w-24 h-24 mx-auto mb-6 bg-moss rounded-full flex items-center justify-center shadow-floating"
            >
              <svg className="w-12 h-12 text-ink" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
            </motion.div>

            <h2 className="font-display text-3xl text-cocoa mb-4">
              Bedankt {selectedReader?.name}!
            </h2>
            <p className="text-cocoa-light mb-2">
              <strong>{currentChapter?.title}</strong> van <strong>{selectedBook?.title}</strong>
            </p>
            <p className="text-cocoa-light mb-8">
              is opgeslagen en kan nu beluisterd worden.
            </p>

            <div className="flex flex-col gap-4">
              <Button variant="play" size="lg" onClick={handleShare} className="w-full">
                <svg className="w-6 h-6 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z" />
                </svg>
                Laat de familie weten
              </Button>

              {/* Next chapter if available */}
              {getNextChapter() ? (
                <Button variant="primary" size="lg" onClick={handleNextChapter} className="w-full">
                  <svg className="w-6 h-6 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 5l7 7-7 7M5 5l7 7-7 7" />
                  </svg>
                  Volgend hoofdstuk: {getNextChapter()?.title}
                </Button>
              ) : (
                <Button variant="primary" size="lg" onClick={handleAnotherChapter} className="w-full">
                  <svg className="w-6 h-6 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                  Alle hoofdstukken opgenomen!
                </Button>
              )}

              <div className="flex gap-4">
                <Button variant="secondary" onClick={handleAnotherChapter} className="flex-1">
                  Ander hoofdstuk
                </Button>
                <Button variant="ghost" onClick={() => navigate('/')} className="flex-1">
                  Klaar voor nu
                </Button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Overwrite confirmation dialog */}
      <ConfirmDialog
        isOpen={showOverwriteConfirm}
        onClose={handleCancelOverwrite}
        onConfirm={handleConfirmOverwrite}
        title="Opnieuw voorlezen?"
        message="Dit hoofdstuk is al voorgelezen. Een eerdere opname van jou wordt vervangen; opnames van anderen blijven staan."
        confirmText="Ja, nieuwe opname"
        cancelText="Nee, annuleren"
        variant="default"
      />

      {/* Terug gedrukt tijdens een opname */}
      <ConfirmDialog
        isOpen={showStopConfirm}
        onClose={() => setShowStopConfirm(false)}
        onConfirm={() => void handleCancelRecording()}
        title="Stoppen met opnemen?"
        message="Wat je nu hebt ingesproken wordt dan niet bewaard."
        confirmText="Ja, stoppen"
        cancelText="Verder opnemen"
        variant="default"
      />

      <ConfirmDialog
        isOpen={draftToDelete !== null}
        onClose={() => setDraftToDelete(null)}
        onConfirm={() => void handleDeleteDraft()}
        title="Concept verwijderen?"
        message="Deze conceptopname verdwijnt van dit apparaat."
        confirmText="Verwijder concept"
        cancelText="Bewaar concept"
        variant="danger"
      />

      {/* Lock warning dialog */}
      <ConfirmDialog
        isOpen={showLockWarning}
        onClose={() => setShowLockWarning(false)}
        onConfirm={() => {
          if (lockedChapter) void handleChapterSelect(lockedChapter, true)
        }}
        title="Hoofdstuk wordt al opgenomen"
        message={`${lockWarning?.message || 'Iemand anders is dit hoofdstuk aan het opnemen.'} Je kunt een ander hoofdstuk kiezen, of het toch ook voorlezen: dan staan er straks twee opnames.`}
        confirmText="Toch voorlezen"
        cancelText="Ander hoofdstuk"
        variant="default"
      />
    </div>
  )
}
