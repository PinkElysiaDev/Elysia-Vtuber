import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  AudioDuckingConfigSchema,
  AudioExecutorMode,
  AudioPluginConfig,
  AutoDuckingController,
  calculateDuckedVolume,
  DEFAULT_DUCKING_RATIO,
  DEFAULT_DUCKING_RELEASE_DELAY_MS,
  DEFAULT_EXECUTOR_PORT,
  DEFAULT_MUSIC_VOLUME,
  DEFAULT_VOICE_VOLUME,
  DuckingPhase,
} from '../src/index.ts'

const INITIAL_MUSIC_VOLUME = 70
const DUCKED_DEFAULT_VOLUME = 21
const UPDATED_MUSIC_VOLUME = 50
const UPDATED_DUCKED_VOLUME = 15
const NORMAL_UPDATED_VOLUME = 80
const NORMAL_UPDATED_DUCKED_VOLUME = 24
const ATTACK_FADE_MS = 80
const RELEASE_FADE_MS = 200
const FADE_STEP_MS = 20
const RELEASE_DELAY_MS = 350
const PARTIAL_SILENCE_MS = 200
const JUST_BEFORE_RELEASE_MS = 349

describe('AudioPluginConfig schema and Auto-Ducking state machine', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('applies Zod v4 defaults via .prefault({}), enforces strict/mode superRefine, and marks token as secret', () => {
    const parsed = AudioPluginConfig.parse({ executablePath: '/mock/elysia-audio-executor' })
    expect(parsed.mode).toBe(AudioExecutorMode.MANAGED)
    expect(parsed.executablePath).toBe('/mock/elysia-audio-executor')
    expect(parsed.port).toBe(DEFAULT_EXECUTOR_PORT)
    expect(parsed.musicVolume).toBe(DEFAULT_MUSIC_VOLUME)
    expect(parsed.voiceVolume).toBe(DEFAULT_VOICE_VOLUME)
    expect(parsed.ducking).toEqual({
      enabled: true,
      ratio: DEFAULT_DUCKING_RATIO,
      releaseDelayMs: DEFAULT_DUCKING_RELEASE_DELAY_MS,
    })
    expect(AudioPluginConfig.shape.token.meta()).toMatchObject({ secret: true })

    const jsonSchema = z.toJSONSchema(AudioPluginConfig) as {
      readonly type?: string
      readonly properties?: Readonly<Record<string, unknown>>
    }
    expect(jsonSchema.type).toBe('object')
    expect(jsonSchema.properties).toMatchObject({
      mode: expect.any(Object),
      port: expect.any(Object),
      musicVolume: expect.any(Object),
      voiceVolume: expect.any(Object),
      ducking: expect.any(Object),
      allowedFileRoots: expect.any(Object),
    })

    expect(
      AudioPluginConfig.parse({ executablePath: '/mock/elysia-audio-executor', port: 0 }).port,
    ).toBe(0)
    expect(
      AudioPluginConfig.parse({ mode: AudioExecutorMode.ATTACH, port: DEFAULT_EXECUTOR_PORT }),
    ).toMatchObject({ mode: AudioExecutorMode.ATTACH, port: DEFAULT_EXECUTOR_PORT })
    expect(() => AudioPluginConfig.parse({})).toThrow()
    expect(() => AudioPluginConfig.parse({ executablePath: '   ' })).toThrow()
    expect(() => AudioPluginConfig.parse({ mode: AudioExecutorMode.ATTACH, port: 0 })).toThrow()
    expect(() =>
      AudioPluginConfig.parse({
        mode: AudioExecutorMode.ATTACH,
        unknownKey: true,
      } as unknown),
    ).toThrow()
    expect(() =>
      AudioPluginConfig.parse({
        mode: AudioExecutorMode.ATTACH,
        ducking: { unknownDuckKey: 1 } as unknown,
      }),
    ).toThrow()
    expect(() => AudioPluginConfig.parse({ port: 80 })).toThrow()
    expect(() => AudioPluginConfig.parse({ musicVolume: 101 })).toThrow()
    expect(() => AudioPluginConfig.parse({ ducking: { ratio: 0.01 } })).toThrow()
    expect(() => AudioPluginConfig.parse({ ducking: { releaseDelayMs: 4000 } })).toThrow()
  })

  it('computes clamped integer ducked volumes', () => {
    expect(calculateDuckedVolume(INITIAL_MUSIC_VOLUME, DEFAULT_DUCKING_RATIO)).toBe(
      DUCKED_DEFAULT_VOLUME,
    )
    expect(calculateDuckedVolume(UPDATED_MUSIC_VOLUME, DEFAULT_DUCKING_RATIO)).toBe(
      UPDATED_DUCKED_VOLUME,
    )
    expect(calculateDuckedVolume(0, DEFAULT_DUCKING_RATIO)).toBe(0)
    expect(calculateDuckedVolume(100, 1)).toBe(100)
  })

  it('ramps music down on voice start and restores smoothly after releaseDelayMs', async () => {
    vi.useFakeTimers()
    const emittedVolumes: number[] = []
    const controller = new AutoDuckingController({
      config: AudioDuckingConfigSchema.parse({}),
      initialMusicVolume: INITIAL_MUSIC_VOLUME,
      attackFadeMs: ATTACK_FADE_MS,
      releaseFadeMs: RELEASE_FADE_MS,
      fadeStepMs: FADE_STEP_MS,
      onMusicVolumeRamp: (volume) => {
        emittedVolumes.push(volume)
      },
    })

    controller.onVoiceStart()
    expect(controller.getSnapshot().phase).toBe(DuckingPhase.DUCKED)
    expect(controller.getSnapshot().isDucked).toBe(true)
    expect(controller.getSnapshot().isVoiceActive).toBe(true)

    await vi.advanceTimersByTimeAsync(ATTACK_FADE_MS)
    expect(emittedVolumes.length).toBeGreaterThan(1)
    expect(emittedVolumes.at(-1)).toBe(DUCKED_DEFAULT_VOLUME)
    for (let idx = 1; idx < emittedVolumes.length; idx += 1) {
      expect(emittedVolumes[idx]).toBeLessThan(emittedVolumes[idx - 1] ?? 100)
    }

    const attackStepsCount = emittedVolumes.length
    controller.onVoiceEnd()
    expect(controller.getSnapshot().hasPendingRelease).toBe(true)

    await vi.advanceTimersByTimeAsync(JUST_BEFORE_RELEASE_MS)
    expect(controller.getSnapshot().phase).toBe(DuckingPhase.DUCKED)
    expect(emittedVolumes.length).toBe(attackStepsCount)

    await vi.advanceTimersByTimeAsync(1 + RELEASE_FADE_MS)
    expect(controller.getSnapshot().phase).toBe(DuckingPhase.NORMAL)
    expect(controller.getSnapshot().effectiveMusicVolume).toBe(INITIAL_MUSIC_VOLUME)
    expect(emittedVolumes.at(-1)).toBe(INITIAL_MUSIC_VOLUME)
    controller.dispose()
  })

  it('cancels pending restore timer across consecutive voice utterances without volume bounce', async () => {
    vi.useFakeTimers()
    const emittedVolumes: number[] = []
    const controller = new AutoDuckingController({
      config: AudioDuckingConfigSchema.parse({ releaseDelayMs: RELEASE_DELAY_MS }),
      initialMusicVolume: INITIAL_MUSIC_VOLUME,
      attackFadeMs: 0,
      releaseFadeMs: 0,
      onMusicVolumeRamp: (volume) => {
        emittedVolumes.push(volume)
      },
    })

    controller.onVoiceStart()
    expect(emittedVolumes).toEqual([DUCKED_DEFAULT_VOLUME])

    controller.onVoiceEnd()
    await vi.advanceTimersByTimeAsync(PARTIAL_SILENCE_MS)
    expect(controller.getSnapshot().isDucked).toBe(true)

    // Second utterance begins before releaseDelayMs expires.
    controller.onVoiceStart()
    expect(controller.getSnapshot().hasPendingRelease).toBe(false)
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS)
    expect(controller.getSnapshot().isDucked).toBe(true)
    expect(emittedVolumes).toEqual([DUCKED_DEFAULT_VOLUME])

    controller.onVoiceEnd()
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS)
    expect(controller.getSnapshot().isDucked).toBe(false)
    expect(emittedVolumes).toEqual([DUCKED_DEFAULT_VOLUME, INITIAL_MUSIC_VOLUME])
    controller.dispose()
  })

  it('recalculates output proportionally when user adjusts music volume during ducking and restores to new volume', async () => {
    vi.useFakeTimers()
    const emittedVolumes: number[] = []
    const controller = new AutoDuckingController({
      config: AudioDuckingConfigSchema.parse({ releaseDelayMs: RELEASE_DELAY_MS }),
      initialMusicVolume: INITIAL_MUSIC_VOLUME,
      attackFadeMs: 0,
      releaseFadeMs: 0,
      onMusicVolumeRamp: (volume) => {
        emittedVolumes.push(volume)
      },
    })

    controller.onVoiceStart()
    expect(emittedVolumes).toEqual([DUCKED_DEFAULT_VOLUME])

    const recalculatedEffective = controller.setUserMusicVolume(UPDATED_MUSIC_VOLUME)
    expect(recalculatedEffective).toBe(UPDATED_DUCKED_VOLUME)
    expect(controller.getSnapshot().userMusicVolume).toBe(UPDATED_MUSIC_VOLUME)
    expect(controller.getSnapshot().effectiveMusicVolume).toBe(UPDATED_DUCKED_VOLUME)

    controller.onVoiceEnd()
    await vi.advanceTimersByTimeAsync(RELEASE_DELAY_MS)
    expect(controller.getSnapshot().phase).toBe(DuckingPhase.NORMAL)
    expect(controller.getSnapshot().effectiveMusicVolume).toBe(UPDATED_MUSIC_VOLUME)
    expect(emittedVolumes).toEqual([DUCKED_DEFAULT_VOLUME, UPDATED_MUSIC_VOLUME])

    expect(controller.setUserMusicVolume(NORMAL_UPDATED_VOLUME)).toBe(NORMAL_UPDATED_VOLUME)
    controller.onVoiceStart()
    expect(emittedVolumes.at(-1)).toBe(NORMAL_UPDATED_DUCKED_VOLUME)
    controller.dispose()
  })

  it('supports zero releaseDelayMs, disabled mode, reset, dispose, and ramp error isolation', async () => {
    const disabledEmits: number[] = []
    const disabledController = new AutoDuckingController({
      config: AudioDuckingConfigSchema.parse({ enabled: false }),
      initialMusicVolume: INITIAL_MUSIC_VOLUME,
      onMusicVolumeRamp: (volume) => {
        disabledEmits.push(volume)
      },
    })
    disabledController.onVoiceStart()
    disabledController.onVoiceEnd()
    expect(disabledController.getSnapshot().isDucked).toBe(false)
    expect(disabledEmits).toEqual([])
    disabledController.dispose()

    const rampErrors: number[] = []
    const zeroDelayController = new AutoDuckingController({
      config: AudioDuckingConfigSchema.parse({ releaseDelayMs: 0 }),
      initialMusicVolume: INITIAL_MUSIC_VOLUME,
      attackFadeMs: 0,
      releaseFadeMs: 0,
      onMusicVolumeRamp: async (volume) => {
        if (volume === DUCKED_DEFAULT_VOLUME) {
          throw new Error('async ramp failure')
        }
      },
      onRampError: (_error, targetVolume) => {
        rampErrors.push(targetVolume)
      },
    })

    zeroDelayController.onVoiceStart()
    await Promise.resolve()
    expect(rampErrors).toEqual([DUCKED_DEFAULT_VOLUME])

    zeroDelayController.onVoiceEnd()
    expect(zeroDelayController.getSnapshot().phase).toBe(DuckingPhase.NORMAL)

    zeroDelayController.onVoiceStart()
    zeroDelayController.reset()
    expect(zeroDelayController.getSnapshot().phase).toBe(DuckingPhase.NORMAL)
    expect(zeroDelayController.getSnapshot().userMusicVolume).toBe(INITIAL_MUSIC_VOLUME)

    zeroDelayController.dispose()
    zeroDelayController.onVoiceStart()
    expect(zeroDelayController.getSnapshot().phase).toBe(DuckingPhase.NORMAL)
  })
})
