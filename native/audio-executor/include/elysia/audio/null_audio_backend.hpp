#pragma once

#include "elysia/audio/audio_backend.hpp"

#include <atomic>
#include <condition_variable>
#include <mutex>
#include <string>
#include <thread>

namespace elysia::audio {

/** Canonical identifier for the headless null-audio default device. */
inline constexpr std::string_view NULL_AUDIO_DEVICE_ID = "null-default";

/**
 * Headless software-clock audio output backend that drives real-time 1x mixing
 * without requiring an OS sound card (ideal for CI and headless verification).
 */
class NullAudioBackend final : public IAudioOutputBackend {
 public:
  NullAudioBackend() = default;
  ~NullAudioBackend() override;

  std::string getBackendName() const override;
  std::string getActiveDriverName() const override { return "Null"; }
  std::vector<AudioDeviceDescriptor> listDevices() const override;
  std::string selectDevice(std::string_view deviceId) override;
  std::string start(AudioRenderCallback callback) override;
  void stop() override;

 private:
  void runClockLoop();

  std::atomic<bool> isRunning_{false};
  std::mutex stopMutex_;
  std::condition_variable stopCv_;
  AudioRenderCallback renderCallback_;
  std::thread clockThread_;
  std::string activeDeviceId_{NULL_AUDIO_DEVICE_ID};
};

}  // namespace elysia::audio
