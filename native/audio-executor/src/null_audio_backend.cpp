#include "elysia/audio/null_audio_backend.hpp"

#include "elysia/audio/audio_decoder.hpp"

#include <chrono>
#include <vector>

namespace elysia::audio {

NullAudioBackend::~NullAudioBackend() {
  stop();
}

std::string NullAudioBackend::getBackendName() const {
  return "null-audio";
}

std::vector<AudioDeviceDescriptor> NullAudioBackend::listDevices() const {
  return {AudioDeviceDescriptor{
      std::string(NULL_AUDIO_DEVICE_ID),
      "Null Audio Device (Headless)",
      true,
  }};
}

std::string NullAudioBackend::selectDevice(std::string_view deviceId) {
  if (deviceId.empty() || deviceId == NULL_AUDIO_DEVICE_ID || deviceId == "default") {
    activeDeviceId_ = std::string(NULL_AUDIO_DEVICE_ID);
    return {};
  }
  return "Unknown null-audio device id: " + std::string(deviceId);
}

std::string NullAudioBackend::start(AudioRenderCallback callback) {
  if (isRunning_.load(std::memory_order_acquire)) {
    return "NullAudioBackend is already started";
  }
  renderCallback_ = std::move(callback);
  isRunning_.store(true, std::memory_order_release);
  clockThread_ = std::thread(&NullAudioBackend::runClockLoop, this);
  return {};
}

void NullAudioBackend::stop() {
  const bool isPreviouslyRunning = isRunning_.exchange(false, std::memory_order_acq_rel);
  if (!isPreviouslyRunning) {
    return;
  }
  {
    std::lock_guard<std::mutex> lock(stopMutex_);
    stopCv_.notify_all();
  }
  if (clockThread_.joinable()) {
    clockThread_.join();
  }
}

void NullAudioBackend::runClockLoop() {
  std::vector<float> scratchBuffer(AUDIO_RENDER_BLOCK_FRAMES * MIX_CHANNEL_COUNT, 0.0f);
  const auto blockPeriod = std::chrono::milliseconds(AUDIO_RENDER_BLOCK_MS);
  auto nextTick = std::chrono::steady_clock::now();

  while (isRunning_.load(std::memory_order_acquire)) {
    std::fill(scratchBuffer.begin(), scratchBuffer.end(), 0.0f);
    if (renderCallback_) {
      renderCallback_(scratchBuffer.data(), AUDIO_RENDER_BLOCK_FRAMES);
    }
    nextTick += blockPeriod;

    std::unique_lock<std::mutex> lock(stopMutex_);
    stopCv_.wait_until(lock, nextTick,
                       [this] { return !isRunning_.load(std::memory_order_acquire); });
  }
}

}  // namespace elysia::audio
