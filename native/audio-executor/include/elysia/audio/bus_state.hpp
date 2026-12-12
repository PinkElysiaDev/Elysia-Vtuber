#pragma once

#include "elysia/audio/audio_decoder.hpp"

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

namespace elysia::audio {

/** Minimum and maximum permitted bus volume percentages. */
inline constexpr int MIN_VOLUME_PERCENT = 0;
inline constexpr int MAX_VOLUME_PERCENT = 100;

/** Isolated mixer bus identifier (music vs voice/TTS). */
enum class AudioBusId {
  Music,
  Voice,
};

/** Real-time normalized RMS and peak audio amplitude reading in [0, 1]. */
struct BusLevelReading {
  float rms = 0.0f;
  float peak = 0.0f;
};

/** Immutable snapshot of a single bus playback state for player.status. */
struct BusStatusSnapshot {
  AudioBusId busId = AudioBusId::Music;
  bool isPlaying = false;
  bool isPaused = false;
  std::uint64_t playbackId = 0;
  std::string title;
  std::string url;
  int volumePercent = MAX_VOLUME_PERCENT;
  std::uint64_t positionMs = 0;
  std::uint64_t durationMs = 0;
};

/** Notification payload emitted when a track finishes or is stopped on a bus. */
struct BusEndedNotice {
  AudioBusId busId = AudioBusId::Music;
  std::string url;
  std::string reason;
  std::uint64_t playbackId = 0;
};

/**
 * Parses a channel name ("music", "voice", or alias "tts") into an AudioBusId.
 *
 * @param channelName Incoming RPC channel string.
 * @return Corresponding AudioBusId, or std::nullopt if invalid.
 */
std::optional<AudioBusId> parseAudioBusId(std::string_view channelName) noexcept;

/**
 * Returns the canonical wire channel name ("music" or "voice") for an AudioBusId.
 *
 * @param busId Bus identifier.
 * @return Canonical channel string view.
 */
std::string_view formatAudioBusId(AudioBusId busId) noexcept;

/**
 * Isolated single-bus playback state machine with smoothed gain ramping and RMS/Peak metering.
 */
class AudioBus {
 public:
  /**
   * Constructs an idle audio bus with the given canonical bus identifier.
   *
   * @param busId Music or Voice bus identifier.
   */
  explicit AudioBus(AudioBusId busId) noexcept : busId_(busId) {}

  /**
   * Loads a decoded stereo track and starts playback from startPositionMs.
   *
   * @param track Decoded canonical 48 kHz stereo audio buffer.
   * @param title Optional display title.
   * @param url Original playback URL or source tag.
   * @param startPositionMs Optional starting offset in milliseconds.
   */
  void startTrack(DecodedAudioBuffer track,
                  std::string title,
                  std::string url,
                  std::uint64_t startPositionMs,
                  std::uint64_t playbackId = 0);

  /**
   * Stops playback on this bus and resets cursor/levels.
   *
   * @return BusEndedNotice with reason "stopped" if a track was active, otherwise std::nullopt.
   */
  std::optional<BusEndedNotice> stopTrack();

  /** Pauses active playback on this bus without clearing track position. */
  void pauseTrack() noexcept;

  /** Resumes paused playback on this bus. */
  void resumeTrack() noexcept;

  /**
   * Seeks playback cursor to positionMs clamped within [0, durationMs].
   *
   * @param positionMs Target playback offset in milliseconds.
   * @return Actual clamped playback position in milliseconds.
   */
  std::uint64_t seekTrack(std::uint64_t positionMs) noexcept;

  /**
   * Updates the target volume percentage (0..100) with smooth gain ramping during mix.
   *
   * @param volumePercent Target volume in [0, 100].
   */
  void setVolumePercent(int volumePercent) noexcept;

  /**
   * Additively renders frameCount stereo frames into interleavedStereo and updates RMS/Peak.
   *
   * @param interleavedStereo Destination stereo float buffer (length >= frameCount * 2).
   * @param frameCount Number of stereo frames to render.
   * @return BusEndedNotice with reason "completed" if playback reached EOF during this block.
   */
  std::optional<BusEndedNotice> mixIntoBuffer(float* interleavedStereo,
                                              std::size_t frameCount) noexcept;

  /** Captures a snapshot of this bus's current playback state. */
  BusStatusSnapshot getStatusSnapshot() const;

  /** Returns the latest measured RMS and peak levels for this bus. */
  BusLevelReading getLatestLevel() const noexcept { return latestLevel_; }

 private:
  std::uint64_t computePositionMs() const noexcept;

  AudioBusId busId_;
  DecodedAudioBuffer track_;
  std::size_t frameCursor_ = 0;
  bool isPlaying_ = false;
  bool isPaused_ = false;
  std::uint64_t playbackId_ = 0;
  std::string title_;
  std::string url_;
  int targetVolumePercent_ = MAX_VOLUME_PERCENT;
  float currentGain_ = 1.0f;
  BusLevelReading latestLevel_{};
};

}  // namespace elysia::audio
