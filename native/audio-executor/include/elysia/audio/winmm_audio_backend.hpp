#pragma once

#ifdef _WIN32

#include "elysia/audio/audio_backend.hpp"

#include <atomic>
#include <cstdint>
#include <mutex>
#include <string>
#include <thread>

namespace elysia::audio {

/** Windows WAVE_MAPPER sentinel device identifier. */
inline constexpr std::uint32_t WINMM_WAVE_MAPPER_ID = 0xFFFFFFFFU;

/**
 * Native Windows multimedia (winmm waveOut) real-time stereo PCM output backend
 * supporting hardware device enumeration and live hot-switching.
 */
class WinmmAudioBackend final : public IAudioOutputBackend {
 public:
  WinmmAudioBackend() = default;
  ~WinmmAudioBackend() override;

  std::string getBackendName() const override;
  std::vector<AudioDeviceDescriptor> listDevices() const override;
  std::string selectDevice(std::string_view deviceId) override;
  std::string start(AudioRenderCallback callback) override;
  void stop() override;

 private:
  std::string startLocked();
  void stopLocked();
  void runFeederLoop();

  mutable std::mutex lifecycleMutex_;
  std::atomic<bool> isRunning_{false};
  std::uint32_t selectedWaveOutId_ = WINMM_WAVE_MAPPER_ID;
  void* waveOutHandle_ = nullptr;
  void* wakeEventHandle_ = nullptr;
  void* stopEventHandle_ = nullptr;
  AudioRenderCallback renderCallback_;
  std::thread feederThread_;
};

}  // namespace elysia::audio

#endif
