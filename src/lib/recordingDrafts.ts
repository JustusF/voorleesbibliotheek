export interface RecordingDraft {
  id: string
  chapterId: string
  readerId: string
  bookId: string
  revision: string
  durationSeconds: number
  createdAt: string
  updatedAt: string
  segments: Blob[]
}

const DB_NAME = 'voorleesbibliotheek-recording-drafts'
const STORE_NAME = 'drafts'
const DB_VERSION = 1
const WAV_SAMPLE_RATE = 16_000
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024

function draftId(chapterId: string, readerId: string) {
  return `${readerId}:${chapterId}`
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'id' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function runTransaction<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDB()
  try {
    const transaction = db.transaction(STORE_NAME, mode)
    const request = operation(transaction.objectStore(STORE_NAME))
    const result = await new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error ?? new Error('Conceptopslag afgebroken'))
    })
    return result
  } finally {
    db.close()
  }
}

export async function getRecordingDraft(chapterId: string, readerId: string): Promise<RecordingDraft | null> {
  return (await runTransaction('readonly', (store) => store.get(draftId(chapterId, readerId)))) ?? null
}

export async function getRecordingDrafts(readerId: string): Promise<RecordingDraft[]> {
  const drafts = await runTransaction('readonly', (store) => store.getAll()) as RecordingDraft[]
  return drafts.filter((draft) => draft.readerId === readerId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export async function saveDraftSegment(input: Pick<RecordingDraft, 'chapterId' | 'readerId' | 'bookId'> & { segment: Blob; durationSeconds: number; base?: RecordingDraft | null }): Promise<RecordingDraft> {
  const db = await openDB()
  try {
    const transaction = db.transaction(STORE_NAME, 'readwrite')
    const store = transaction.objectStore(STORE_NAME)
    const id = draftId(input.chapterId, input.readerId)
    return await new Promise<RecordingDraft>((resolve, reject) => {
      let saved: RecordingDraft
      const request = store.get(id)
      request.onsuccess = () => {
        const existing = (request.result as RecordingDraft | undefined) ?? input.base
        const now = new Date().toISOString()
        const revision = crypto.randomUUID()
        saved = existing
          ? {
              ...existing,
              revision,
              durationSeconds: existing.durationSeconds + input.durationSeconds,
              updatedAt: now,
              segments: [...existing.segments, input.segment],
            }
          : {
              id,
              chapterId: input.chapterId,
              readerId: input.readerId,
              bookId: input.bookId,
              revision,
              durationSeconds: input.durationSeconds,
              createdAt: now,
              updatedAt: now,
              segments: [input.segment],
            }
        store.put(saved)
      }
      transaction.oncomplete = () => resolve(saved)
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error ?? new Error('Conceptopslag afgebroken'))
    })
  } finally {
    db.close()
  }
}

export async function withDraftUpload(chapterId: string, readerId: string, upload: () => Promise<void>): Promise<void> {
  if (!navigator.locks) return upload()
  await navigator.locks.request(`voorleesbibliotheek-draft-upload:${draftId(chapterId, readerId)}`, upload)
}

export async function deleteRecordingDraft(snapshot: RecordingDraft): Promise<void> {
  await runTransaction('readwrite', store => {
    const request = store.get(snapshot.id)
    request.addEventListener('success', () => {
      // Another tab may have added a take while this version was uploading.
      const current = request.result as RecordingDraft | undefined
      if (current && current.revision === snapshot.revision) store.delete(snapshot.id)
    })
    return request
  })
}

export function formatDraftDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60)
  return `${minutes}:${Math.round(seconds % 60).toString().padStart(2, '0')}`
}

function wavHeader(pcmBytes: number): ArrayBuffer {
  const view = new DataView(new ArrayBuffer(44))
  const writeText = (offset: number, value: string) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)))
  writeText(0, 'RIFF')
  view.setUint32(4, 36 + pcmBytes, true)
  writeText(8, 'WAVE')
  writeText(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, WAV_SAMPLE_RATE, true)
  view.setUint32(28, WAV_SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeText(36, 'data')
  view.setUint32(40, pcmBytes, true)
  return view.buffer
}

/** Decode independent recorder sessions before joining them into a single playable file. */
export async function assembleDraftForUpload(draft: RecordingDraft, finalSegment?: Blob): Promise<{ blob: Blob; durationSeconds: number }> {
  const segments = finalSegment ? [...draft.segments, finalSegment] : draft.segments
  if (segments.length === 1) return { blob: segments[0], durationSeconds: draft.durationSeconds }

  const decoder = new OfflineAudioContext(1, 1, WAV_SAMPLE_RATE)
  const pcmChunks: ArrayBuffer[] = []
  let pcmBytes = 0
  for (const segment of segments) {
    // Decode at the output sample rate and keep only encoded PCM between takes.
    const buffer = await decoder.decodeAudioData(await segment.arrayBuffer())
    pcmBytes += buffer.length * 2
    if (pcmBytes + 44 > MAX_UPLOAD_BYTES) {
      throw new Error('Dit concept is te lang om als één opname te versturen. Het concept blijft op dit apparaat bewaard.')
    }
    let samples = buffer.getChannelData(0)
    if (buffer.numberOfChannels > 1) {
      const mono = new OfflineAudioContext(1, buffer.length, WAV_SAMPLE_RATE)
      const source = mono.createBufferSource()
      source.buffer = buffer
      source.connect(mono.destination)
      source.start()
      samples = (await mono.startRendering()).getChannelData(0)
    }
    const pcm = new DataView(new ArrayBuffer(samples.length * 2))
    samples.forEach((sample, index) => pcm.setInt16(index * 2, Math.max(-1, Math.min(1, sample)) * 0x7fff, true))
    pcmChunks.push(pcm.buffer)
  }
  return {
    blob: new Blob([wavHeader(pcmBytes), ...pcmChunks], { type: 'audio/wav' }),
    durationSeconds: pcmBytes / (WAV_SAMPLE_RATE * 2),
  }
}
