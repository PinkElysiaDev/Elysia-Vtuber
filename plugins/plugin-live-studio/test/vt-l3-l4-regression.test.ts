import type { TimerScheduler } from '@elysia-ai/bot-agent'
import { describe, expect, it } from 'vitest'
import {
  AdaptiveBatcher,
  InstantRuleEventType,
  LiveBatchFlushReason,
  type LiveEventBatch,
  type LiveNormalizedEvent,
  LiveStudioPluginConfig,
  TriChannelOutputDispatcher,
  type TriChannelSinks,
} from '../src/index.ts'

const BASE_TIME_MS = 1_736_300_000_000
const QUIET_MS = 400
const MAX_WAIT_MS = 2_000
const EVENT_STEP_MS = 10
const ROOM_A = '100001'
const ROOM_B = '200002'

interface ScheduledTask {
  readonly id: number
  readonly fireAt: number
  readonly callback: () => void
  isCancelled: boolean
}

class DeterministicTestScheduler implements TimerScheduler {
  private currentMs: number
  private nextId = 1
  private readonly tasks = new Map<number, ScheduledTask>()

  constructor(initialMs: number) {
    this.currentMs = initialMs
  }

  now(): number {
    return this.currentMs
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextId++
    this.tasks.set(id, {
      id,
      fireAt: this.currentMs + Math.max(0, delayMs),
      callback,
      isCancelled: false,
    })
    return id
  }

  clearTimeout(handle: unknown): void {
    const task = this.tasks.get(Number(handle))
    if (task !== undefined) {
      task.isCancelled = true
      this.tasks.delete(task.id)
    }
  }

  advanceBy(deltaMs: number): void {
    const targetMs = this.currentMs + deltaMs
    while (true) {
      let nextTask: ScheduledTask | null = null
      for (const task of this.tasks.values()) {
        if (task.isCancelled || task.fireAt > targetMs) continue
        if (nextTask === null || task.fireAt < nextTask.fireAt) {
          nextTask = task
        }
      }
      if (nextTask === null) break
      this.currentMs = nextTask.fireAt
      this.tasks.delete(nextTask.id)
      nextTask.callback()
    }
    this.currentMs = targetMs
  }
}

function makeDanmakuEvent(
  eventId: string,
  roomId: string,
  sessionId: string | null,
  text: string,
  timestamp: number,
): LiveNormalizedEvent {
  return Object.freeze({
    eventId,
    eventType: InstantRuleEventType.DANMAKU,
    roomId,
    sessionId,
    timestamp,
    text,
    viewer: Object.freeze({
      userId: 'u-1',
      viewerNo: 1,
      name: 'Alice',
      guardLevel: 0,
      isAdmin: false,
      isAnchor: false,
    }),
  })
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function createTestBatcherHarness() {
  const scheduler = new DeterministicTestScheduler(BASE_TIME_MS)
  const batches: LiveEventBatch[] = []
  const batcher = new AdaptiveBatcher({
    config: LiveStudioPluginConfig.parse({
      batcher: { quietMs: QUIET_MS, maxWaitMs: MAX_WAIT_MS },
    }).batcher,
    onFlush: (batch) => {
      batches.push(batch)
    },
    scheduler,
  })
  return { scheduler, batches, batcher }
}

describe('VT-L3 & VT-L4 regressions: session batch isolation and per-room TTS AbortSignal', () => {
  it('VT-L3: never reuses a flushed stream sessionId for post-stream null events', async () => {
    const { scheduler, batches, batcher } = createTestBatcherHarness()

    batcher.enqueue(makeDanmakuEvent('e1', ROOM_A, 'S1', 'stream msg', BASE_TIME_MS))
    scheduler.advanceBy(QUIET_MS)
    await flushMicrotasks()

    batcher.enqueue(
      makeDanmakuEvent('e2', ROOM_A, null, 'idle msg', BASE_TIME_MS + QUIET_MS + EVENT_STEP_MS),
    )
    scheduler.advanceBy(QUIET_MS)
    await flushMicrotasks()

    expect(batches).toHaveLength(2)
    expect(batches[0]?.sessionId).toBe('S1')
    expect(batches[0]?.events.map((event) => event.eventId)).toEqual(['e1'])
    expect(batches[1]?.sessionId).toBeNull()
    expect(batches[1]?.events.map((event) => event.eventId)).toEqual(['e2'])

    await batcher.close()
  })

  it('VT-L3: splits un-flushed S1/S2/null transitions immediately and keeps parallel rooms isolated', async () => {
    const { scheduler, batches, batcher } = createTestBatcherHarness()

    batcher.enqueue(makeDanmakuEvent('a1', ROOM_A, 'S1', 'roomA s1', BASE_TIME_MS))
    batcher.enqueue(makeDanmakuEvent('b1', ROOM_B, 'SB', 'roomB sB', BASE_TIME_MS + EVENT_STEP_MS))
    batcher.enqueue(
      makeDanmakuEvent('a2', ROOM_A, 'S2', 'roomA s2', BASE_TIME_MS + EVENT_STEP_MS * 2),
    )
    batcher.enqueue(
      makeDanmakuEvent('a3', ROOM_A, null, 'roomA idle', BASE_TIME_MS + EVENT_STEP_MS * 3),
    )
    await flushMicrotasks()

    // S1 and S2 flushed immediately due to session boundaries; Room B and Room A idle stay buffered.
    expect(batches).toHaveLength(2)
    expect(batches[0]).toMatchObject({
      roomId: ROOM_A,
      sessionId: 'S1',
      flushReason: LiveBatchFlushReason.SESSION_CHANGE,
    })
    expect(batches[1]).toMatchObject({
      roomId: ROOM_A,
      sessionId: 'S2',
      flushReason: LiveBatchFlushReason.SESSION_CHANGE,
    })

    await batcher.flushRoom(ROOM_B)
    expect(batches).toHaveLength(3)
    expect(batches[2]).toMatchObject({
      roomId: ROOM_B,
      sessionId: 'SB',
      flushReason: LiveBatchFlushReason.MANUAL,
    })

    scheduler.advanceBy(QUIET_MS)
    await flushMicrotasks()
    expect(batches).toHaveLength(4)
    expect(batches[3]).toMatchObject({
      roomId: ROOM_A,
      sessionId: null,
      flushReason: LiveBatchFlushReason.QUIET_WINDOW,
    })

    await batcher.close()
  })

  it('VT-L4: interruptRoom(B) cancels only Room B while Room A plays, interruptRoom(A) advances Room B, and interruptAll() stops everything', async () => {
    const scheduler = new DeterministicTestScheduler(BASE_TIME_MS)
    let globalStopCount = 0
    const roomEvents: string[] = []
    const queue: Array<{
      readonly label: string
      readonly signal?: AbortSignal
      isCompleted: boolean
    }> = []
    let activeItem: (typeof queue)[number] | null = null

    const advanceQueue = (): void => {
      while (activeItem === null && queue.length > 0) {
        const nextEntry = queue.shift()
        if (nextEntry === undefined || nextEntry.signal?.aborted) continue
        activeItem = nextEntry
        roomEvents.push(`start:${nextEntry.label}`)
      }
    }

    const completeActive = (): void => {
      if (activeItem === null) return
      if (!activeItem.signal?.aborted) {
        activeItem.isCompleted = true
        roomEvents.push(`complete:${activeItem.label}`)
      }
      activeItem = null
      advanceQueue()
    }

    const sinks: TriChannelSinks = {
      sendDanmaku: async () => {},
      applyEmotion: async () => {},
      showLive2dDisplay: async () => {},
      showSubtitleOverlay: () => {},
      clearSubtitleOverlay: () => {},
      speakTts: async ({ text, signal }) => {
        const entry = { label: text, signal, isCompleted: false }
        signal?.addEventListener(
          'abort',
          () => {
            if (entry.isCompleted) return
            roomEvents.push(`abort:${text}`)
            if (activeItem === entry) {
              activeItem = null
              advanceQueue()
              return
            }
            const entryIndex = queue.indexOf(entry)
            if (entryIndex >= 0) queue.splice(entryIndex, 1)
          },
          { once: true },
        )
        queue.push(entry)
        advanceQueue()
      },
      stopTts: async () => {
        globalStopCount += 1
        activeItem = null
        queue.length = 0
      },
    }

    const dispatcher = new TriChannelOutputDispatcher({
      outputConfig: LiveStudioPluginConfig.parse({}).output,
      sinks,
      danmakuPacingMs: 0,
      scheduler,
    })

    // Scenario 1: A playing, B queued -> interruptRoom(B) cancels ONLY B; A completes.
    await dispatcher.dispatchDirect({ roomId: ROOM_A, text: 'A1' })
    await dispatcher.dispatchDirect({ roomId: ROOM_B, text: 'B1' })
    dispatcher.interruptRoom(ROOM_B)
    expect(globalStopCount).toBe(0)
    completeActive()
    expect(roomEvents).toEqual(['start:A1', 'abort:B1', 'complete:A1'])

    // Scenario 2: A playing, B queued -> interruptRoom(A) stops ONLY A and advances B.
    roomEvents.length = 0
    await dispatcher.dispatchDirect({ roomId: ROOM_A, text: 'A2' })
    await dispatcher.dispatchDirect({ roomId: ROOM_B, text: 'B2' })
    dispatcher.interruptRoom(ROOM_A)
    expect(globalStopCount).toBe(0)
    completeActive()
    expect(roomEvents).toEqual(['start:A2', 'abort:A2', 'start:B2', 'complete:B2'])

    // Scenario 3: interruptAll() aborts all active/queued rooms and calls global stopTts.
    roomEvents.length = 0
    await dispatcher.dispatchDirect({ roomId: ROOM_A, text: 'A3' })
    await dispatcher.dispatchDirect({ roomId: ROOM_B, text: 'B3' })
    dispatcher.interruptAll()
    expect(globalStopCount).toBe(1)
    expect(roomEvents).toContain('abort:A3')
    expect(roomEvents).toContain('abort:B3')

    dispatcher.dispose()
  })
})
