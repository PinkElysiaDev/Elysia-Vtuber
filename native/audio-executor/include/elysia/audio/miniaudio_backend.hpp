#pragma once

#ifdef ELYSIA_HAS_MINIAUDIO

#include "elysia/audio/audio_backend.hpp"

#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace elysia::audio {

/**
 * Cross-platform real-time stereo float audio output backend powered by miniaudio
 * (WASAPI on Windows, CoreAudio on macOS, PulseAudio/ALSA on Linux).
 *
 * Supports hardware device enumeration, live hot-switching, and automatic fallback
 * recovery to the system default endpoint (or graceful null-device degradation when
 * no physical playback device is attached) upon unexpected device stop/unplug events.
 */
class MiniaudioBackend final : public IAudioOutputBackend {
 public:
  MiniaudioBackend();
  ~MiniaudioBackend() override;

  MiniaudioBackend(const MiniaudioBackend&) = delete;
  MiniaudioBackend& operator=(const MiniaudioBackend&) = delete;

  std::string getBackendName() const override;
  std::vector<AudioDeviceDescriptor> listDevices() const override;
  std::string selectDevice(std::string_view deviceId) override;
  std::string start(AudioRenderCallback callback) override;
  void stop() override;

  /** Returns the underlying miniaudio driver name (e.g. "WASAPI", "Core Audio", "PulseAudio"). */
  std::string getActiveDriverName() const override;

  /** Returns true when no hardware playback endpoint was available and null fallback is active. */
  bool isUsingFallbackNullDevice() const noexcept override;

  /** Requests asynchronous fallback recovery to the system default playback device. */
  void requestFallbackRecovery() noexcept;

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

}  // namespace elysia::audio

#endif
