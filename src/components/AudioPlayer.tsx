import { useState, useRef, useEffect, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Button } from './ui'
import { getChapterProgress, saveChapterProgress, getChapterWithRecordings } from '../lib/storage'
import { playChapterChime } from '../lib/chime'
import type { Recording, Chapter, Book, User } from '../types'

interface ChapterWithRecordingStatus extends Chapter {
  hasRecording: boolean
  isCurrentChapter: boolean
}

interface AudioPlayerProps {
  recording: Recording
  chapter: Chapter
  book: Book
  reader: User
  allChapters: Chapter[]
  onClose: () => void
  onNext?: () => void
  onPrevious?: () => void
  onChapterSelect?: (chapter: Chapter) => void
  onRecordingSelect?: (recording: Recording, reader: User) => void
  onRefreshRecordings?: () => Promise<boolean>
  nextGap?: {
    missingChapterNumber: number
    nextPlayableChapterNumber?: number
    onGoToNextPlayable?: () => void
  }
  availableRecordings?: Array<{ recording: Recording; reader: User }>
}

type SleepTimerOption = null | 5 | 10 | 15 | 30 | 'end_of_chapter'
type PlaybackSpeed = 0.75 | 1 | 1.25 | 1.5 | 2

export function AudioPlayer({
  recording,
  chapter,
  book,
  reader,
  allChapters,
  onClose,
  onNext,
  onPrevious,
  onChapterSelect,
  onRecordingSelect,
  onRefreshRecordings,
  nextGap,
  availableRecordings,
}: AudioPlayerProps) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  const [isBuffering, setIsBuffering] = useState(false)
  const [hasError, setHasError] = useState(false)
  const [autoplayBlocked, setAutoplayBlocked] = useState(false)
  const triedMimeFallback = useRef(false)
  const fallbackRequestRef = useRef<AbortController | null>(null)
  const fallbackObjectUrl = useRef<string | null>(null)
  const currentTimeRef = useRef(0)
  const [displayTime, setDisplayTime] = useState(0)
  const [duration, setDuration] = useState(recording.duration_seconds || 0)
  const [showChapterList, setShowChapterList] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showSleepTimerOptions, setShowSleepTimerOptions] = useState(false)
  const lastSaveRef = useRef(0)
  const lastSavedProgressRef = useRef<string | null>(null)
  const lastDisplayUpdateRef = useRef(0)
  const previousRecordingIdRef = useRef(recording.id)
  const previousAudioUrlRef = useRef(recording.audio_url)
  const wasPlayingRef = useRef(false)
  // Changing the source and immediately calling play() is racy on mobile
  // browsers. Keep the intent until the new source emits canplay.
  const playAfterLoadRef = useRef(false)
  const progressBarRef = useRef<HTMLDivElement>(null)

  // Playback speed - persist in localStorage
  const [playbackSpeed, setPlaybackSpeed] = useState<PlaybackSpeed>(() => {
    const saved = localStorage.getItem('voorleesbibliotheek_playback_speed')
    if (saved) {
      const parsed = parseFloat(saved)
      if ([0.75, 1, 1.25, 1.5, 2].includes(parsed)) return parsed as PlaybackSpeed
    }
    return 1
  })

  // Sleep timer
  const [sleepTimer, setSleepTimer] = useState<SleepTimerOption>(null)
  const [sleepTimeRemaining, setSleepTimeRemaining] = useState<number | null>(null)
  const sleepTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const sleepDeadlineRef = useRef<number | null>(null)

  // Auto-play next chapter countdown
  const [autoPlayCountdown, setAutoPlayCountdown] = useState<number | null>(null)
  const [isRefreshingRecordings, setIsRefreshingRecordings] = useState(false)
  const [refreshMessage, setRefreshMessage] = useState<string | null>(null)
  const autoPlayTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const pendingNextRef = useRef<(() => void) | null>(null)

  // Chime preference (persisted)
  const [chimeEnabled, setChimeEnabled] = useState(() => {
    return localStorage.getItem('voorleesbibliotheek_chime_enabled') !== 'false'
  })

  // Build chapter list with recording status
  const chaptersWithStatus: ChapterWithRecordingStatus[] = allChapters
    .sort((a, b) => a.chapter_number - b.chapter_number)
    .map(ch => ({
      ...ch,
      hasRecording: (getChapterWithRecordings(ch.id)?.recordings.length ?? 0) > 0,
      isCurrentChapter: ch.id === chapter.id,
    }))

  // Save progress periodically
  // Reads the position from currentTimeRef, not from the <audio> element: this
  // also runs as cleanup when the chapter changes, and by then the element
  // already holds the next recording at 0:00. Reading the element reset the
  // chapter that was just finished to "not started".
  const saveProgress = useCallback((position = currentTimeRef.current, total = duration) => {
    if (total <= 0 || !Number.isFinite(total) || position <= 0) return
    const snapshot = `${chapter.id}/${recording.id}/${position}/${total}`
    if (lastSavedProgressRef.current === snapshot) return

    lastSavedProgressRef.current = snapshot
    saveChapterProgress(chapter.id, recording.id, position, total)
  }, [chapter.id, recording.id, duration])

  // Persist playback speed and chime preference
  useEffect(() => {
    localStorage.setItem('voorleesbibliotheek_playback_speed', String(playbackSpeed))
  }, [playbackSpeed])

  useEffect(() => {
    localStorage.setItem('voorleesbibliotheek_chime_enabled', String(chimeEnabled))
  }, [chimeEnabled])

  // Cancel auto-play countdown
  const cancelAutoPlay = useCallback(() => {
    if (autoPlayTimerRef.current) {
      clearInterval(autoPlayTimerRef.current)
      autoPlayTimerRef.current = null
    }
    pendingNextRef.current = null
    playAfterLoadRef.current = false
    setAutoPlayCountdown(null)
  }, [])

  const chooseSleepTimer = (option: SleepTimerOption) => {
    // A listener can set “after this chapter” while the next-chapter countdown
    // is visible. That choice has to win over the already queued transition.
    if (option === 'end_of_chapter') cancelAutoPlay()
    setSleepTimer(option)
    setShowSleepTimerOptions(false)
  }

  // Start auto-play countdown (5 seconds)
  const startAutoPlayCountdown = useCallback((onNextFn: () => void) => {
    cancelAutoPlay()
    pendingNextRef.current = onNextFn
    setAutoPlayCountdown(5)
    let secondsLeft = 5
    autoPlayTimerRef.current = setInterval(() => {
      secondsLeft--
      if (secondsLeft > 0) {
        setAutoPlayCountdown(secondsLeft)
        return
      }
      const next = pendingNextRef.current
      cancelAutoPlay()
      next?.()
    }, 1000)
  }, [cancelAutoPlay])

  // Cleanup auto-play timer on unmount
  useEffect(() => {
    return () => {
      if (autoPlayTimerRef.current) clearInterval(autoPlayTimerRef.current)
    }
  }, [])

  const skipForward = useCallback(() => {
    if (!audioRef.current) return
    audioRef.current.currentTime = Math.min(audioRef.current.currentTime + 15, duration)
  }, [duration])

  const skipBackward = useCallback(() => {
    if (!audioRef.current) return
    audioRef.current.currentTime = Math.max(audioRef.current.currentTime - 15, 0)
  }, [])

  // Media Session API for lockscreen controls
  useEffect(() => {
    if (!('mediaSession' in navigator)) return

    navigator.mediaSession.metadata = new MediaMetadata({
      title: chapter.title,
      artist: reader.name,
      album: book.title,
      artwork: book.cover_url ? [
        { src: book.cover_url, sizes: '256x256', type: 'image/jpeg' },
        { src: book.cover_url, sizes: '512x512', type: 'image/jpeg' },
      ] : [],
    })

    navigator.mediaSession.setActionHandler('play', () => {
      audioRef.current?.play().then(() => setIsPlaying(true)).catch(() => {})
    })
    navigator.mediaSession.setActionHandler('pause', () => {
      audioRef.current?.pause()
      setIsPlaying(false)
    })
    navigator.mediaSession.setActionHandler('seekbackward', () => skipBackward())
    navigator.mediaSession.setActionHandler('seekforward', () => skipForward())
    navigator.mediaSession.setActionHandler('previoustrack', onPrevious || null)
    navigator.mediaSession.setActionHandler('nexttrack', onNext || null)

    return () => {
      navigator.mediaSession.setActionHandler('play', null)
      navigator.mediaSession.setActionHandler('pause', null)
      navigator.mediaSession.setActionHandler('seekbackward', null)
      navigator.mediaSession.setActionHandler('seekforward', null)
      navigator.mediaSession.setActionHandler('previoustrack', null)
      navigator.mediaSession.setActionHandler('nexttrack', null)
    }
  }, [chapter.title, reader.name, book.title, book.cover_url, onNext, onPrevious, skipBackward, skipForward])

  // Track if we should auto-play when chapter changes
  useEffect(() => {
    if (isPlaying) {
      wasPlayingRef.current = true
    }
  }, [isPlaying])

  // Auto-play when recording changes (gesture-aware for iOS)
  useEffect(() => {
    const hasNewSource = previousRecordingIdRef.current !== recording.id
      || previousAudioUrlRef.current !== recording.audio_url
    if (hasNewSource) {
      cancelAutoPlay()
      playAfterLoadRef.current = wasPlayingRef.current
      setIsPlaying(false)
      setIsLoading(true)
      setIsBuffering(false)
      setHasError(false)
      setRefreshMessage(null)
      setAutoplayBlocked(false)
      previousRecordingIdRef.current = recording.id
      previousAudioUrlRef.current = recording.audio_url
      wasPlayingRef.current = false
      lastSaveRef.current = 0
      currentTimeRef.current = 0
      setDisplayTime(0)
      setDuration(recording.duration_seconds || 0)
      triedMimeFallback.current = false
    }
  }, [recording.id, recording.audio_url, recording.duration_seconds, cancelAutoPlay])

  useEffect(() => {
    return () => {
      fallbackRequestRef.current?.abort()
      fallbackRequestRef.current = null
      if (fallbackObjectUrl.current) URL.revokeObjectURL(fallbackObjectUrl.current)
      fallbackObjectUrl.current = null
    }
  }, [recording.id, recording.audio_url])

  useEffect(() => {
    if (!isLoading) return
    const timeout = setTimeout(() => {
      fallbackRequestRef.current?.abort()
      setIsLoading(false)
      setHasError(true)
    }, 20_000)
    return () => clearTimeout(timeout)
  }, [isLoading, recording.id, recording.audio_url])

  // Load saved progress on mount
  useEffect(() => {
    const savedProgress = getChapterProgress(chapter.id)
    if (savedProgress && savedProgress.recordingId === recording.id && !savedProgress.completed) {
      if (audioRef.current) {
        audioRef.current.currentTime = savedProgress.currentTime
        currentTimeRef.current = savedProgress.currentTime
        setDisplayTime(savedProgress.currentTime)
      }
    }
  }, [chapter.id, recording.id])

  // Apply playback speed
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackSpeed
    }
  }, [playbackSpeed])

  // Sleep timer logic
  useEffect(() => {
    if (sleepTimerRef.current) {
      clearInterval(sleepTimerRef.current)
      sleepTimerRef.current = null
    }

    if (sleepTimer === null) {
      sleepDeadlineRef.current = null
      setSleepTimeRemaining(null)
      return
    }

    if (sleepTimer === 'end_of_chapter') {
      sleepDeadlineRef.current = null
      setSleepTimeRemaining(null)
      return
    }

    // Calculate from a deadline so a backgrounded tab cannot turn a five
    // minute timer into a much longer one when the browser throttles intervals.
    const deadline = Date.now() + sleepTimer * 60_000
    sleepDeadlineRef.current = deadline
    const tick = () => {
      const activeDeadline = sleepDeadlineRef.current
      if (activeDeadline === null) return
      const secondsLeft = Math.max(0, Math.ceil((activeDeadline - Date.now()) / 1000))
      setSleepTimeRemaining(secondsLeft || null)
      if (secondsLeft > 0) return

      if (sleepTimerRef.current) {
        clearInterval(sleepTimerRef.current)
        sleepTimerRef.current = null
      }
      audioRef.current?.pause()
      setIsPlaying(false)
      cancelAutoPlay()
      setSleepTimer(null)
    }
    tick()
    sleepTimerRef.current = setInterval(tick, 1_000)
    const catchUpAfterBackground = () => {
      if (!document.hidden) tick()
    }
    document.addEventListener('visibilitychange', catchUpAfterBackground)

    return () => {
      if (sleepTimerRef.current) clearInterval(sleepTimerRef.current)
      document.removeEventListener('visibilitychange', catchUpAfterBackground)
    }
  }, [sleepTimer, cancelAutoPlay])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return

    // Throttle timeupdate to ~4x/sec to avoid 60fps re-renders
    const handleTimeUpdate = () => {
      currentTimeRef.current = audio.currentTime
      // Update progress bar via DOM for smooth animation without React re-renders
      if (progressBarRef.current && duration > 0) {
        progressBarRef.current.style.width = `${(audio.currentTime / duration) * 100}%`
      }
      const now = Date.now()
      if (now - lastDisplayUpdateRef.current >= 250) {
        lastDisplayUpdateRef.current = now
        setDisplayTime(audio.currentTime)
      }
      if (audio.currentTime - lastSaveRef.current >= 5) {
        saveProgress()
        lastSaveRef.current = audio.currentTime
      }
    }
    // Recordings made in the browser (webm) carry no length in the file: the
    // element reports Infinity until it has played to the end. Use the length
    // stored with the recording until the real one is known.
    const knownDuration = () =>
      Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : recording.duration_seconds || 0
    const handleDurationChange = () => {
      const next = knownDuration()
      if (next > 0) setDuration(next)
    }
    const playWhenReady = () => {
      if (!playAfterLoadRef.current) return
      playAfterLoadRef.current = false
      audio.play().then(() => {
        setIsPlaying(true)
        setAutoplayBlocked(false)
      }).catch(error => {
        setIsPlaying(false)
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          setAutoplayBlocked(true)
        }
      })
    }
    const handleLoadedMetadata = () => {
      setDuration(knownDuration())
      setIsLoading(false)
      setHasError(false)
      audio.playbackRate = playbackSpeed
      const savedProgress = getChapterProgress(chapter.id)
      if (savedProgress && savedProgress.recordingId === recording.id && !savedProgress.completed) {
        audio.currentTime = savedProgress.currentTime
        currentTimeRef.current = savedProgress.currentTime
        setDisplayTime(savedProgress.currentTime)
      }
      playWhenReady()
    }
    const handleEnded = () => {
      // The player was running until this exact event. Preserve that while
      // React swaps sources, otherwise the next chapter remains paused.
      wasPlayingRef.current = true
      setIsPlaying(false)
      const total = Math.max(knownDuration(), audio.currentTime, 1)
      currentTimeRef.current = total
      saveProgress(total, total)
      // If sleep timer is "end of chapter", don't auto-play next
      if (sleepTimer === 'end_of_chapter') {
        cancelAutoPlay()
        setSleepTimer(null)
        if (chimeEnabled) playChapterChime()
        return
      }
      if (onNext) {
        if (chimeEnabled) playChapterChime()
        // Show 5-second countdown before auto-playing next chapter
        startAutoPlayCountdown(onNext)
      }
    }
    const handleWaiting = () => setIsBuffering(true)
    const handleCanPlay = () => {
      setIsBuffering(false)
      setIsLoading(false)
      playWhenReady()
    }
    const handleError = async () => {
      setIsPlaying(false)
      triedMimeFallback.current ||= Boolean(fallbackObjectUrl.current)
      if (!triedMimeFallback.current && [3, 4].includes(audio.error?.code ?? 0)) {
        triedMimeFallback.current = true
        const request = new AbortController()
        fallbackRequestRef.current = request
        try {
          const response = await fetch(recording.audio_url, {
            headers: { Range: 'bytes=0-11' }, signal: request.signal, cache: 'no-store',
          })
          if (!response.ok || response.status !== 206) {
            await response.body?.cancel()
          } else {
            const bytes = new Uint8Array(await response.arrayBuffer())
            const isMp4 = bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
            if (isMp4) {
              const file = await fetch(recording.audio_url, { signal: request.signal })
              if (file.ok) {
                const blob = await file.blob()
                if (request.signal.aborted) return
                fallbackObjectUrl.current = URL.createObjectURL(blob.slice(0, blob.size, 'audio/mp4'))
                audio.src = fallbackObjectUrl.current
                audio.load()
                return
              }
            }
          }
        } catch (error) {
          if (!request.signal.aborted) console.warn('Audioformaat controleren mislukt:', error)
        } finally {
          if (fallbackRequestRef.current === request) fallbackRequestRef.current = null
        }
        if (request.signal.aborted) return
      }
      setHasError(true)
      setIsLoading(false)
      setIsBuffering(false)
    }

    audio.addEventListener('timeupdate', handleTimeUpdate)
    audio.addEventListener('loadedmetadata', handleLoadedMetadata)
    audio.addEventListener('durationchange', handleDurationChange)
    audio.addEventListener('ended', handleEnded)
    audio.addEventListener('waiting', handleWaiting)
    audio.addEventListener('canplay', handleCanPlay)
    audio.addEventListener('error', handleError)

    return () => {
      saveProgress()
      audio.removeEventListener('timeupdate', handleTimeUpdate)
      audio.removeEventListener('loadedmetadata', handleLoadedMetadata)
      audio.removeEventListener('durationchange', handleDurationChange)
      audio.removeEventListener('ended', handleEnded)
      audio.removeEventListener('waiting', handleWaiting)
      audio.removeEventListener('canplay', handleCanPlay)
      audio.removeEventListener('error', handleError)
    }
  }, [
    chapter.id,
    recording.id,
    recording.audio_url,
    recording.duration_seconds,
    saveProgress,
    sleepTimer,
    playbackSpeed,
    duration,
    chimeEnabled,
    onNext,
    cancelAutoPlay,
    startAutoPlayCountdown,
  ])

  const togglePlay = () => {
    if (!audioRef.current || hasError) return
    cancelAutoPlay()
    if (isPlaying) {
      wasPlayingRef.current = false
      audioRef.current.pause()
      saveProgress(audioRef.current.currentTime)
      setIsPlaying(false)
    } else {
      setAutoplayBlocked(false)
      audioRef.current.play().then(() => {
        setIsPlaying(true)
      }).catch(() => {
        setIsPlaying(false)
      })
    }
  }

  const retryLoad = () => {
    if (!audioRef.current) return
    fallbackRequestRef.current?.abort()
    if (fallbackObjectUrl.current) {
      URL.revokeObjectURL(fallbackObjectUrl.current)
      fallbackObjectUrl.current = null
    }
    triedMimeFallback.current = false
    setHasError(false)
    setRefreshMessage(null)
    setIsLoading(true)
    audioRef.current.src = recording.audio_url
    audioRef.current.load()
  }

  const refreshRecordings = async () => {
    if (!onRefreshRecordings) return
    setIsRefreshingRecordings(true)
    setRefreshMessage(null)
    try {
      if (!(await onRefreshRecordings())) setRefreshMessage('Er staat geen nieuwere opname klaar.')
    } catch {
      setRefreshMessage('Kon de opnames niet verversen. Probeer het zo nog eens.')
    } finally {
      setIsRefreshingRecordings(false)
    }
  }

  const seekTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const seek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const time = parseFloat(e.target.value)
    currentTimeRef.current = time
    setDisplayTime(time)
    // Update progress bar immediately via DOM
    if (progressBarRef.current && duration > 0) {
      progressBarRef.current.style.width = `${(time / duration) * 100}%`
    }
    // Debounce actual audio seek to avoid thrashing
    if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current)
    seekTimeoutRef.current = setTimeout(() => {
      if (audioRef.current) {
        audioRef.current.currentTime = time
      }
    }, 50)
  }

  const cycleSpeed = () => {
    const speeds: PlaybackSpeed[] = [0.75, 1, 1.25, 1.5, 2]
    const idx = speeds.indexOf(playbackSpeed)
    setPlaybackSpeed(speeds[(idx + 1) % speeds.length])
  }

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60)
    const secs = Math.floor(seconds % 60)
    return `${mins}:${secs.toString().padStart(2, '0')}`
  }

  const formatSleepRemaining = (seconds: number) => {
    const mins = Math.floor(seconds / 60)
    const secs = seconds % 60
    if (mins > 0) return `${mins}m ${secs}s`
    return `${secs}s`
  }

  const progress = duration > 0 ? (displayTime / duration) * 100 : 0

  return (
    <AnimatePresence>
      <motion.div
        data-audio-player
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 bg-cream/95 backdrop-blur-sm z-50 flex items-end sm:items-center justify-center sm:p-4"
        onClick={onClose}
      >
        <motion.div
          initial={{ scale: 0.9, y: 20 }}
          animate={{ scale: 1, y: 0 }}
          exit={{ scale: 0.9, y: 20 }}
          onClick={(e) => e.stopPropagation()}
          className="bg-white rounded-t-[32px] sm:rounded-[32px] shadow-floating p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:p-8 w-full sm:max-w-md relative max-h-[95dvh] sm:max-h-none overflow-y-auto"
        >
          <audio
            ref={audioRef}
            crossOrigin={/^https:\/\/[^/]+\.supabase\.co\//i.test(recording.audio_url) ? 'anonymous' : undefined}
            src={recording.audio_url}
            preload="metadata"
          />

          {/* Top buttons row */}
          <div className="flex justify-between mb-4 sm:absolute sm:top-4 sm:left-4 sm:right-4 sm:mb-0">
            {/* Chapter list button */}
            <button
              onClick={() => { setShowChapterList(!showChapterList); setShowSettings(false) }}
              aria-label="Inhoudsopgave"
              className={`w-11 h-11 sm:w-12 sm:h-12 rounded-full flex items-center justify-center transition-colors ${
                showChapterList ? 'bg-sky text-ink' : 'bg-cream-dark hover:bg-honey-light text-cocoa'
              }`}
            >
              <svg className="w-5 h-5 sm:w-6 sm:h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 10h16M4 14h16M4 18h16" />
              </svg>
            </button>

            <div className="flex gap-2">
              {/* Settings button */}
              <button
                onClick={() => { setShowSettings(!showSettings); setShowChapterList(false) }}
                aria-label="Instellingen"
                className={`w-11 h-11 sm:w-12 sm:h-12 rounded-full flex items-center justify-center transition-colors ${
                  showSettings ? 'bg-sky text-ink' : 'bg-cream-dark hover:bg-honey-light text-cocoa'
                }`}
              >
                <svg className="w-5 h-5 sm:w-6 sm:h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
              </button>

              {/* Close button */}
              <button
                onClick={onClose}
                aria-label="Sluiten"
                className="w-11 h-11 sm:w-12 sm:h-12 rounded-full bg-cream-dark hover:bg-honey-light flex items-center justify-center transition-colors"
              >
                <svg className="w-5 h-5 sm:w-6 sm:h-6 text-cocoa" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          </div>

          {/* Book cover */}
          <div className="flex justify-center mb-4 sm:mb-6 mt-2 sm:mt-8">
            <motion.div
              animate={isPlaying ? { scale: [1, 1.02, 1] } : {}}
              transition={{ duration: 2, repeat: Infinity }}
              className="w-40 h-52 sm:w-48 sm:h-60 rounded-[24px] overflow-hidden shadow-lifted"
            >
              {book.cover_url ? (
                <img src={book.cover_url} alt={book.title} className="w-full h-full object-cover" />
              ) : (
                <div className="w-full h-full bg-gradient-to-br from-honey to-honey-dark flex items-center justify-center">
                  <svg className="w-16 h-16 text-white/80" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
                  </svg>
                </div>
              )}
            </motion.div>
          </div>

          {/* Chapter info */}
          <div className="text-center mb-4 sm:mb-6">
            <p className="text-cocoa-light text-sm mb-1">
              {book.title} · hoofdstuk {chapter.chapter_number}
            </p>
            <h2 className="font-display text-xl sm:text-2xl text-cocoa mb-1">{chapter.title}</h2>
            <p className="text-cocoa-light text-sm">
              Voorgelezen door <span className="font-semibold">{reader.name}</span>
            </p>

            {/* Reader selection */}
            {availableRecordings && availableRecordings.length > 1 && (
              <div className="flex items-center justify-center gap-2 mt-2">
                {availableRecordings.map(({ recording: rec, reader: r }) => (
                  <button
                    key={rec.id}
                    onClick={() => onRecordingSelect?.(rec, r)}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs transition-colors ${
                      rec.id === recording.id
                        ? 'bg-sky text-ink'
                        : 'bg-cream-dark text-cocoa hover:bg-honey-light'
                    }`}
                  >
                    <span className="w-5 h-5 rounded-full bg-white/30 flex items-center justify-center text-[10px] font-bold">
                      {r.name.charAt(0)}
                    </span>
                    {r.name}
                  </button>
                ))}
              </div>
            )}
          </div>

          {isLoading && <p className="mb-4 text-center text-sm text-cocoa-light" role="status">Audio laden…</p>}
          {hasError && (
            <div className="mb-4 rounded-2xl border border-sunset/50 bg-sunset/10 p-4">
              <div role="alert">
                <h3 className="font-display text-lg text-cocoa">Kon audio niet laden</h3>
                {refreshMessage && <p className="mt-1 text-sm text-cocoa-light">{refreshMessage}</p>}
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button variant="primary" size="sm" onClick={retryLoad} className="min-h-11">Opnieuw proberen</Button>
                {onRefreshRecordings && (
                  <Button variant="secondary" size="sm" onClick={() => void refreshRecordings()} disabled={isRefreshingRecordings} className="min-h-11">
                    {isRefreshingRecordings ? 'Bezig met verversen…' : 'Opname verversen'}
                  </Button>
                )}
              </div>
            </div>
          )}

          {/* Autoplay blocked - show tap to play (iOS Safari) */}
          {autoplayBlocked && !isPlaying && !hasError && !isLoading && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              className="mb-4 flex justify-center"
            >
              <button
                onClick={togglePlay}
                className="flex items-center gap-2 px-5 py-3 bg-sky text-ink rounded-full font-medium shadow-soft hover:shadow-lifted transition-shadow"
              >
                <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M8 5v14l11-7z" />
                </svg>
                Tik om af te spelen
              </button>
            </motion.div>
          )}

          {nextGap && (
            <div role="status" className="mb-4 rounded-2xl bg-honey-light/50 px-4 py-3 text-left">
              <p className="font-semibold text-cocoa">Hoofdstuk {nextGap.missingChapterNumber} is nog niet voorgelezen</p>
              {nextGap.nextPlayableChapterNumber && nextGap.onGoToNextPlayable ? (
                <Button variant="secondary" size="sm" onClick={nextGap.onGoToNextPlayable} className="mt-2">
                  Ga naar hoofdstuk {nextGap.nextPlayableChapterNumber}
                </Button>
              ) : (
                <p className="mt-1 text-sm text-cocoa-light">Er zijn nog geen latere hoofdstukken voorgelezen.</p>
              )}
            </div>
          )}

          {/* Progress bar */}
          <div className="mb-4 sm:mb-6">
            {/* Enlarged seek slider with bigger touch area (min 48px) */}
            <div className="relative py-2 flex items-center">
              {/* Track and filled part drawn here; the input on top only supplies the thumb */}
              <div className="absolute left-0 right-0 h-3 bg-cream-dark rounded-full overflow-hidden pointer-events-none" aria-hidden="true">
                <div
                  ref={progressBarRef}
                  className="h-full bg-sky rounded-full"
                  style={{ width: `${progress}%` }}
                />
              </div>
              <input
                type="range"
                min={0}
                max={duration || 100}
                value={displayTime}
                onChange={seek}
                aria-label="Audio voortgang"
                aria-valuetext={`${formatTime(displayTime)} van ${formatTime(duration)}`}
                className="audio-seek-slider relative w-full rounded-full appearance-none cursor-pointer !bg-transparent"
              />
            </div>
            <div className="flex justify-between text-sm text-cocoa-light" aria-live="polite" aria-atomic="true">
              <span>{formatTime(displayTime)}</span>
              <span aria-label={`Totale duur ${formatTime(duration)}`}>{formatTime(duration)}</span>
            </div>
            {isBuffering && (
              <p className="text-center text-sm text-cocoa-light mt-1" aria-live="polite">
                Bufferen...
              </p>
            )}
          </div>

          {/* Controls - main row with skip buttons */}
          <div className="flex items-center justify-center gap-3 sm:gap-4 mb-3" role="group" aria-label="Audio bediening">
            {/* Previous chapter */}
            <button
              onClick={onPrevious}
              disabled={!onPrevious}
              aria-label="Vorig hoofdstuk"
              className="w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-cream-dark hover:bg-honey-light disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center transition-colors"
            >
              <svg className="w-5 h-5 sm:w-6 sm:h-6 text-cocoa" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M11 19l-7-7 7-7m8 14l-7-7 7-7" />
              </svg>
            </button>

            {/* Skip backward 15s */}
            <button
              onClick={skipBackward}
              aria-label="15 seconden terug"
              className="w-12 h-12 sm:w-14 sm:h-14 rounded-full bg-cream-dark hover:bg-honey-light flex items-center justify-center transition-colors relative"
            >
              <svg className="w-6 h-6 sm:w-7 sm:h-7 text-cocoa" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12.066 11.2a1 1 0 000 1.6l5.334 4A1 1 0 0019 16V8a1 1 0 00-1.6-.8l-5.333 4zM4.066 11.2a1 1 0 000 1.6l5.334 4A1 1 0 0011 16V8a1 1 0 00-1.6-.8l-5.334 4z" />
              </svg>
              <span className="absolute -bottom-0.5 text-[9px] font-bold text-cocoa-light">15</span>
            </button>

            {/* Play/Pause */}
            <Button
              variant="play"
              size="xl"
              onClick={togglePlay}
              aria-label={isPlaying ? 'Pauzeren' : 'Afspelen'}
              disabled={hasError || isLoading}
              className="relative !w-16 !h-16 sm:!w-20 sm:!h-20"
            >
              {isPlaying && !isBuffering && (
                <motion.div
                  className="absolute inset-0 rounded-[32px] border-4 border-sky"
                  animate={{ scale: [1, 1.2, 1], opacity: [1, 0, 1] }}
                  transition={{ duration: 2, repeat: Infinity }}
                  aria-hidden="true"
                />
              )}
              {isBuffering ? (
                <motion.div
                  animate={{ rotate: 360 }}
                  transition={{ duration: 1, repeat: Infinity, ease: 'linear' }}
                  className="w-8 h-8 sm:w-10 sm:h-10 border-4 border-ink border-t-transparent rounded-full"
                  aria-hidden="true"
                />
              ) : isPlaying ? (
                <svg className="w-10 h-10 sm:w-12 sm:h-12" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M6 4h4v16H6V4zm8 0h4v16h-4V4z" />
                </svg>
              ) : (
                <svg className="w-10 h-10 sm:w-12 sm:h-12" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M8 5v14l11-7z" />
                </svg>
              )}
            </Button>

            {/* Skip forward 15s */}
            <button
              onClick={skipForward}
              aria-label="15 seconden vooruit"
              className="w-12 h-12 sm:w-14 sm:h-14 rounded-full bg-cream-dark hover:bg-honey-light flex items-center justify-center transition-colors relative"
            >
              <svg className="w-6 h-6 sm:w-7 sm:h-7 text-cocoa" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11.933 12.8a1 1 0 000-1.6L6.6 7.2A1 1 0 005 8v8a1 1 0 001.6.8l5.333-4zM19.933 12.8a1 1 0 000-1.6l-5.333-4A1 1 0 0013 8v8a1 1 0 001.6.8l5.333-4z" />
              </svg>
              <span className="absolute -bottom-0.5 text-[9px] font-bold text-cocoa-light">15</span>
            </button>

            {/* Next chapter */}
            <button
              onClick={onNext}
              disabled={!onNext}
              aria-label="Volgend hoofdstuk"
              className="w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-cream-dark hover:bg-honey-light disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center transition-colors"
            >
              <svg className="w-5 h-5 sm:w-6 sm:h-6 text-cocoa" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M13 5l7 7-7 7M5 5l7 7-7 7" />
              </svg>
            </button>
          </div>

          {/* Sleep timer lives beside the playback controls, rather than in a
              separate settings screen. The two primary choices fit on a 320px
              phone and the remaining minute choices stay one tap away. */}
          <div className="mb-3 rounded-2xl bg-lavender/25 p-2 sm:max-w-md sm:mx-auto">
            <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
              <button
                type="button"
                onClick={() => setShowSleepTimerOptions(open => !open)}
                aria-expanded={showSleepTimerOptions}
                aria-controls="sleep-timer-options"
                className="min-h-11 px-2 sm:px-3 rounded-xl text-left text-sm font-semibold text-cocoa hover:bg-white/70 transition-colors"
              >
                <span className="flex items-center gap-1.5">
                  <svg className="hidden w-4 h-4 shrink-0 sm:block sm:w-5 sm:h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
                  </svg>
                  <span className="whitespace-normal break-words leading-tight">
                    {sleepTimer === null
                      ? 'Slaaptimer'
                      : sleepTimer === 'end_of_chapter'
                        ? 'Stopt na dit hoofdstuk'
                        : `Slaaptimer ${sleepTimeRemaining === null ? `${sleepTimer} min` : formatSleepRemaining(sleepTimeRemaining)}`}
                  </span>
                </span>
              </button>
              {sleepTimer === 'end_of_chapter' ? (
                <button
                  type="button"
                  onClick={() => chooseSleepTimer(null)}
                  className="min-h-11 max-w-36 px-2 rounded-xl bg-white text-center text-sm font-semibold leading-tight text-cocoa shadow-soft hover:bg-cream transition-colors"
                >
                  Annuleren
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => chooseSleepTimer('end_of_chapter')}
                  className="min-h-11 max-w-36 px-2 rounded-xl bg-white text-center text-sm font-semibold leading-tight text-cocoa shadow-soft hover:bg-cream transition-colors"
                >
                  Stop na dit hoofdstuk
                </button>
              )}
            </div>
            <AnimatePresence initial={false}>
              {showSleepTimerOptions && (
                <motion.div
                  id="sleep-timer-options"
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  className="grid grid-cols-3 gap-2 overflow-hidden pt-2"
                >
                  {([
                    { value: 5, label: '5 min' },
                    { value: 10, label: '10 min' },
                    { value: 15, label: '15 min' },
                    { value: 30, label: '30 min' },
                    { value: null, label: 'Uit' },
                  ]).map(option => (
                    <button
                      type="button"
                      key={String(option.value)}
                      onClick={() => chooseSleepTimer(option.value as SleepTimerOption)}
                      className={`min-h-11 rounded-xl text-sm font-semibold transition-colors ${
                        sleepTimer === option.value
                          ? 'bg-lavender text-ink'
                          : 'bg-white/70 text-cocoa hover:bg-white'
                      }`}
                    >
                      {option.label}
                    </button>
                  ))}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Auto-play countdown overlay */}
          {autoPlayCountdown !== null && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              className="mb-3 flex items-center justify-center gap-3"
            >
              <div className="flex items-center gap-3 px-5 py-3 bg-sky-light/30 rounded-2xl">
                <span className="text-sm text-cocoa">
                  Volgend hoofdstuk in <span className="font-bold text-sky">{autoPlayCountdown}</span>s
                </span>
                <button
                  onClick={cancelAutoPlay}
                  className="px-3 py-1.5 bg-white rounded-full text-xs font-bold text-cocoa shadow-soft hover:shadow-lifted transition-shadow"
                >
                  Annuleer
                </button>
              </div>
            </motion.div>
          )}

          {/* Secondary controls row: speed + playback rate indicator */}
          <div className="flex items-center justify-center gap-4">
            <button
              onClick={cycleSpeed}
              aria-label={`Snelheid: ${playbackSpeed}x`}
              className="px-3 py-1.5 rounded-full bg-cream-dark hover:bg-honey-light text-xs font-bold text-cocoa transition-colors"
            >
              {playbackSpeed}x
            </button>
          </div>

          {/* Settings panel overlay */}
          <AnimatePresence>
            {showSettings && (
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 20 }}
                className="absolute inset-0 bg-white rounded-t-[32px] sm:rounded-[32px] z-20 flex flex-col"
              >
                <div className="flex items-center justify-between p-4 border-b border-cream-dark">
                  <h3 className="font-display text-xl text-cocoa">Instellingen</h3>
                  <button
                    onClick={() => setShowSettings(false)}
                    className="w-10 h-10 rounded-full bg-cream-dark hover:bg-honey-light flex items-center justify-center transition-colors"
                  >
                    <svg className="w-5 h-5 text-cocoa" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto p-4 space-y-6">
                  {/* Playback speed */}
                  <div>
                    <h4 className="text-sm font-medium text-cocoa mb-3">Afspeelsnelheid</h4>
                    <div className="flex gap-2">
                      {([
                        { value: 0.75 as PlaybackSpeed, label: 'Langzaam' },
                        { value: 1 as PlaybackSpeed, label: 'Normaal' },
                        { value: 1.25 as PlaybackSpeed, label: 'Sneller' },
                        { value: 1.5 as PlaybackSpeed, label: 'Snel' },
                        { value: 2 as PlaybackSpeed, label: '2x' },
                      ]).map(({ value, label }) => (
                        <button
                          key={value}
                          onClick={() => setPlaybackSpeed(value)}
                          className={`flex-1 py-2.5 rounded-xl text-sm font-bold transition-colors ${
                            playbackSpeed === value
                              ? 'bg-sky text-ink'
                              : 'bg-cream-dark text-cocoa hover:bg-honey-light'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Chime toggle */}
                  <div className="flex items-center justify-between">
                    <div>
                      <h4 className="text-sm font-medium text-cocoa">Hoofdstuk-geluidje</h4>
                      <p className="text-xs text-cocoa-light mt-0.5">Belletje tussen hoofdstukken</p>
                    </div>
                    <button
                      onClick={() => setChimeEnabled(!chimeEnabled)}
                      className={`relative w-12 h-7 rounded-full transition-colors ${
                        chimeEnabled ? 'bg-sky' : 'bg-cream-dark'
                      }`}
                      role="switch"
                      aria-checked={chimeEnabled}
                      aria-label="Hoofdstuk geluidje aan/uit"
                    >
                      <span className={`absolute top-0.5 left-0.5 w-6 h-6 rounded-full bg-white shadow-soft transition-transform ${
                        chimeEnabled ? 'translate-x-5' : ''
                      }`} />
                    </button>
                  </div>

                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Chapter list overlay */}
          <AnimatePresence>
            {showChapterList && (
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 20 }}
                className="absolute inset-0 bg-white rounded-t-[32px] sm:rounded-[32px] z-20 flex flex-col"
              >
                <div className="flex items-center justify-between p-4 border-b border-cream-dark">
                  <h3 className="font-display text-xl text-cocoa">Inhoudsopgave</h3>
                  <button
                    onClick={() => setShowChapterList(false)}
                    className="w-10 h-10 rounded-full bg-cream-dark hover:bg-honey-light flex items-center justify-center transition-colors"
                  >
                    <svg className="w-5 h-5 text-cocoa" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto p-4 space-y-2">
                  {chaptersWithStatus.map((ch) => (
                    <button
                      key={ch.id}
                      onClick={() => {
                        if (ch.hasRecording && onChapterSelect && !ch.isCurrentChapter) {
                          setShowChapterList(false)
                          onChapterSelect(ch)
                        }
                      }}
                      disabled={!ch.hasRecording || ch.isCurrentChapter}
                      className={`w-full p-3 rounded-xl text-left flex items-center gap-3 transition-colors ${
                        ch.isCurrentChapter
                          ? 'bg-sky text-ink'
                          : ch.hasRecording
                          ? 'bg-cream-dark/50 hover:bg-cream-dark text-cocoa'
                          : 'bg-cream/50 text-cocoa-light opacity-50 cursor-not-allowed'
                      }`}
                    >
                      <div className={`w-8 h-8 rounded-lg flex items-center justify-center font-display text-sm ${
                        ch.isCurrentChapter
                          ? 'bg-white/40'
                          : ch.hasRecording
                          ? 'bg-sky-light'
                          : 'bg-cream-dark'
                      }`}>
                        {ch.chapter_number}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className={`font-medium truncate ${ch.isCurrentChapter ? 'text-ink' : ''}`}>
                          {ch.title}
                        </p>
                        {ch.isCurrentChapter && (
                          <p className="text-xs text-ink/80">Nu aan het luisteren</p>
                        )}
                        {!ch.hasRecording && (
                          <p className="text-xs">Nog niet ingelezen</p>
                        )}
                      </div>
                      {ch.hasRecording && !ch.isCurrentChapter && (
                        <svg className="w-5 h-5 text-cocoa-light" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                        </svg>
                      )}
                      {ch.isCurrentChapter && (
                        <div className="flex items-center gap-1">
                          <span className="w-2 h-2 bg-white rounded-full animate-pulse" />
                        </div>
                      )}
                    </button>
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  )
}
