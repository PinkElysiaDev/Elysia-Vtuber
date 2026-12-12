#pragma once

#include <cstddef>
#include <functional>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace elysia::audio {

/** Audio rendering block size in stereo frames (20 ms at 48 kHz). */
inline constexpr std::size_t AUDIO_RENDER_BLOCK_FRAMES = 960;

/** Audio rendering period in milliseconds matching AUDIO_RENDER_BLOCK_FRAMES. */
inline constexpr int AUDIO_RENDER_BLOCK_MS = 20;

/** Descriptor of an available audio output device exposed by player.devices. */
struct AudioDeviceDescriptor {
  std::string id;
  std::string name;
  bool isDefault = false;
};

/** Real-time audio mix callback invoked by the active backend for each output block. */
using AudioRenderCallback =
    std::function<void(float* interleavedStereo, std::size_t frameCount)>;

/**
 * Abstract hardware/virtual audio output backend interface.
 * Concrete implementations include WinmmAudioBackend (Windows native), NullAudioBackend
 * (cross-platform headless software clock), and optional miniaudio integration.
 */
class IAudioOutputBackend {
 public:
  virtual ~IAudioOutputBackend() = default;

  /** Returns the canonical backend identifier reported in system.hello. */
  virtual std::string getBackendName() const = 0;

  /** Returns the active OS audio driver name (e.g. "WASAPI", "Core Audio", "Null"). */
  virtual std::string getActiveDriverName() const { return getBackendName(); }

  /** Returns true when hardware audio initialization failed and silent null fallback is active. */
  virtual bool isUsingFallbackNullDevice() const noexcept { return false; }

  /** Enumerates available playback output devices on the current backend. */
  virtual std::vector<AudioDeviceDescriptor> listDevices() const = 0;

  /**
   * Selects the target output device id (empty string selects system default).
   *
   * @param deviceId Output device identifier returned by listDevices().
   * @return Empty string on success, or diagnostic error message on failure.
   */
  virtual std::string selectDevice(std::string_view deviceId) = 0;

  /**
   * Starts real-time audio rendering invoking callback periodically.
   *
   * @param callback Mixer callback producing stereo float frames in [-1, 1].
   * @return Empty string on success, or diagnostic error message on failure.
   */
  virtual std::string start(AudioRenderCallback callback) = 0;

  /** Stops rendering and releases backend threads/devices cleanly. */
  virtual void stop() = 0;
};

/**
 * Factory creating the configured audio output backend.
 *
 * @param isNullAudio When true, always creates NullAudioBackend for headless operation.
 * @return Owned audio output backend instance.
 */
std::unique_ptr<IAudioOutputBackend> createAudioOutputBackend(bool isNullAudio);

}  // namespace elysia::audio
