#pragma once

#include "elysia/audio/audio_backend.hpp"
#include "elysia/audio/bus_state.hpp"

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace elysia::audio {

/** Nominal level telemetry push cadence (~30 Hz = 33 ms). */
inline constexpr int LEVELS_PUBLISH_INTERVAL_MS = 33;

/** Nominal playback progress push cadence (1 Hz = 1000 ms). */
inline constexpr int PROGRESS_PUBLISH_INTERVAL_MS = 1000;

/** Combined RMS/Peak level reading across both isolated audio buses. */
struct DualBusLevels {
  BusLevelReading music;
  BusLevelReading voice;
  std::int64_t timestampMs = 0;
};

/** Snapshot of both music and voice bus playback states. */
struct DualBusStatus {
  BusStatusSnapshot music;
  BusStatusSnapshot voice;
};

/** 1 Hz playback progress notification payload. */
struct BusProgressNotice {
  AudioBusId busId = AudioBusId::Music;
  std::uint64_t positionMs = 0;
  std::uint64_t durationMs = 0;
};

/** Parameters for starting playback on a single bus. */
struct PlayCommand {
  AudioBusId busId = AudioBusId::Music;
  std::string url;
  std::string audioBase64;
  std::string format;
  std::string title;
  std::optional<int> volumePercent;
  std::optional<std::string> deviceId;
  std::uint64_t startPositionMs = 0;
  std::uint32_t pcmSampleRateHz = MIX_SAMPLE_RATE_HZ;
  std::uint16_t pcmChannels = MIX_CHANNEL_COUNT;
};

/** Error classification returned by AudioEngine::play(). */
enum class PlayErrorKind {
  None,
  InvalidParams,
  PathForbidden,
  DecodeFailed,
  BackendFailed,
};

/** Outcome of executing AudioEngine::play(). */
struct PlayOutcome {
  PlayErrorKind errorKind = PlayErrorKind::None;
  std::string errorMessage;
  std::uint64_t durationMs = 0;
  std::uint64_t playbackId = 0;

  /** Returns true iff playback was successfully loaded and started. */
  bool isOk() const noexcept { return errorKind == PlayErrorKind::None; }
};

/** Observer callbacks receiving asynchronous engine telemetry notifications. */
struct AudioNotificationSink {
  std::function<bool()> hasListeners;
  std::function<void(const DualBusLevels&)> onLevels;
  std::function<void(const BusProgressNotice&)> onProgress;
  std::function<void(const BusEndedNotice&)> onEnded;
};

/**
 * Dual-bus real-time software audio mixer coordinating isolated music and voice playback,
 * output backend lifecycle, controlled file:// loading, and 30Hz/1Hz telemetry dispatch.
 */
class AudioEngine {
 public:
  /**
   * Constructs a dual-bus audio engine bound to the given output backend and file whitelist.
   *
   * @param backend Owned audio output backend implementation.
   * @param allowedFileRoots Whitelisted root directories permitted for file:// playback URLs.
   * @param notificationSink Callbacks invoked for player.levels, player.progress, and player.ended.
   */
  AudioEngine(std::unique_ptr<IAudioOutputBackend> backend,
              std::vector<std::filesystem::path> allowedFileRoots,
              AudioNotificationSink notificationSink);

  /** Stops the backend and telemetry thread cleanly. */
  ~AudioEngine();

  AudioEngine(const AudioEngine&) = delete;
  AudioEngine& operator=(const AudioEngine&) = delete;

  /**
   * Starts the audio output backend and telemetry publisher thread.
   *
   * @return Empty string on success, or diagnostic error message on failure.
   */
  std::string start();

  /** Stops telemetry publishing and audio rendering cleanly. */
  void stop();

  /** Loads and starts playback on the requested bus without disturbing the other bus. */
  PlayOutcome play(const PlayCommand& command);

  /** Stops playback on only the specified bus. */
  void stopBus(AudioBusId busId);

  /** Pauses playback on only the specified bus. */
  void pauseBus(AudioBusId busId);

  /** Resumes playback on only the specified bus. */
  void resumeBus(AudioBusId busId);

  /** Seeks playback cursor on only the specified bus and returns the clamped position in ms. */
  std::uint64_t seekBus(AudioBusId busId, std::uint64_t positionMs);

  /** Sets volume percentage (0..100) on only the specified bus. */
  void setVolume(AudioBusId busId, int volumePercent);

  /** Switches active output device on the backend. */
  std::string selectDevice(std::string_view deviceId);

  /** Lists available playback output devices. */
  std::vector<AudioDeviceDescriptor> listDevices() const;

  /** Returns an atomic snapshot of both music and voice bus playback states. */
  DualBusStatus getStatus() const;

  /** Returns the canonical name of the active audio output backend. */
  std::string getBackendName() const;

  /** Returns the active OS audio driver name (e.g. "WASAPI", "Core Audio", "Null"). */
  std::string getActiveDriverName() const;

  /** Returns true when hardware audio initialization failed and silent null fallback is active. */
  bool isUsingFallbackNullDevice() const noexcept;

 private:
  AudioBus& selectBusLocked(AudioBusId busId) noexcept;
  void renderMixedBlock(float* interleavedStereo, std::size_t frameCount);
  void enqueueEndedNotice(BusEndedNotice notice);
  void runTelemetryLoop();
  void flushPendingEndedNotices();
  void publishLevelsIfObserved();
  void publishProgressIfObserved();
  PlayOutcome loadDecodedBuffer(const PlayCommand& command, DecodedAudioBuffer& bufferOut);

  std::unique_ptr<IAudioOutputBackend> backend_;
  std::vector<std::filesystem::path> allowedFileRoots_;
  AudioNotificationSink notificationSink_;

  mutable std::mutex mixerMutex_;
  AudioBus musicBus_{AudioBusId::Music};
  AudioBus voiceBus_{AudioBusId::Voice};

  std::mutex endedQueueMutex_;
  std::deque<BusEndedNotice> pendingEndedNotices_;

  std::atomic<bool> isRunning_{false};
  std::atomic<std::uint64_t> nextPlaybackId_{1};
  std::mutex telemetryMutex_;
  std::condition_variable telemetryCv_;
  std::thread telemetryThread_;
};

}  // namespace elysia::audio
