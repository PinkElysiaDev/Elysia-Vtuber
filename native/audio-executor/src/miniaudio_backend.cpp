#ifdef ELYSIA_HAS_MINIAUDIO

#include "elysia/audio/miniaudio_backend.hpp"

#include "elysia/audio/audio_decoder.hpp"

#include <miniaudio.h>

#include <array>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace elysia::audio {

namespace {

constexpr std::string_view DEFAULT_DEVICE_ID = "default";
constexpr std::string_view MINIAUDIO_BACKEND_NAME = "miniaudio";
constexpr char HEX_DIGITS[] = "0123456789abcdef";

std::string bytesToHex(const std::uint8_t* data, std::size_t length) {
  std::string hex;
  hex.reserve(length * 2);
  for (std::size_t idx = 0; idx < length; ++idx) {
    const std::uint8_t byte = data[idx];
    hex.push_back(HEX_DIGITS[(byte >> 4U) & 0x0FU]);
    hex.push_back(HEX_DIGITS[byte & 0x0FU]);
  }
  return hex;
}

std::string encodeUtf16FixedToUtf8(const ma_wchar_win32* wideChars, std::size_t maxLen) {
  std::string out;
  out.reserve(maxLen);
  for (std::size_t idx = 0; idx < maxLen; ++idx) {
    const std::uint32_t codeUnit = static_cast<std::uint32_t>(wideChars[idx]);
    if (codeUnit == 0U) {
      break;
    }
    if (codeUnit < 0x80U) {
      out.push_back(static_cast<char>(codeUnit));
    } else if (codeUnit < 0x800U) {
      out.push_back(static_cast<char>(0xC0U | (codeUnit >> 6U)));
      out.push_back(static_cast<char>(0x80U | (codeUnit & 0x3FU)));
    } else {
      out.push_back(static_cast<char>(0xE0U | (codeUnit >> 12U)));
      out.push_back(static_cast<char>(0x80U | ((codeUnit >> 6U) & 0x3FU)));
      out.push_back(static_cast<char>(0x80U | (codeUnit & 0x3FU)));
    }
  }
  return out;
}

std::string readFixedCString(const char* buffer, std::size_t maxLen) {
  std::size_t len = 0;
  while (len < maxLen && buffer[len] != '\0') {
    ++len;
  }
  return std::string(buffer, len);
}

std::string formatMaDeviceId(ma_backend backend, const ma_device_id& id, std::size_t index) {
  switch (backend) {
    case ma_backend_wasapi: {
      const std::string encoded = encodeUtf16FixedToUtf8(id.wasapi, sizeof(id.wasapi) / sizeof(id.wasapi[0]));
      return encoded.empty() ? ("wasapi:" + std::to_string(index)) : ("wasapi:" + encoded);
    }
    case ma_backend_dsound:
      return "dsound:" + bytesToHex(id.dsound, sizeof(id.dsound));
    case ma_backend_winmm:
      return "winmm:" + std::to_string(id.winmm);
    case ma_backend_coreaudio: {
      const std::string uid = readFixedCString(id.coreaudio, sizeof(id.coreaudio));
      return uid.empty() ? ("coreaudio:" + std::to_string(index)) : ("coreaudio:" + uid);
    }
    case ma_backend_pulseaudio: {
      const std::string sink = readFixedCString(id.pulse, sizeof(id.pulse));
      return sink.empty() ? ("pulse:" + std::to_string(index)) : ("pulse:" + sink);
    }
    case ma_backend_alsa: {
      const std::string pcm = readFixedCString(id.alsa, sizeof(id.alsa));
      return pcm.empty() ? ("alsa:" + std::to_string(index)) : ("alsa:" + pcm);
    }
    case ma_backend_jack:
      return "jack:" + std::to_string(id.jack);
    case ma_backend_sndio: {
      const std::string dev = readFixedCString(id.sndio, sizeof(id.sndio));
      return dev.empty() ? ("sndio:" + std::to_string(index)) : ("sndio:" + dev);
    }
    case ma_backend_audio4: {
      const std::string dev = readFixedCString(id.audio4, sizeof(id.audio4));
      return dev.empty() ? ("audio4:" + std::to_string(index)) : ("audio4:" + dev);
    }
    case ma_backend_oss: {
      const std::string dev = readFixedCString(id.oss, sizeof(id.oss));
      return dev.empty() ? ("oss:" + std::to_string(index)) : ("oss:" + dev);
    }
    case ma_backend_aaudio:
      return "aaudio:" + std::to_string(id.aaudio);
    case ma_backend_opensl:
      return "opensl:" + std::to_string(id.opensl);
    case ma_backend_null:
      return "null:" + std::to_string(id.nullbackend);
    default:
      return "ma:" + std::to_string(index);
  }
}

std::string formatMaResultError(std::string_view action, ma_result result) {
  const char* desc = ma_result_description(result);
  std::string message(action);
  message += " (ma_result=";
  message += std::to_string(static_cast<int>(result));
  if (desc != nullptr && desc[0] != '\0') {
    message += ": ";
    message += desc;
  }
  message += ")";
  return message;
}

}  // namespace

struct MiniaudioBackend::Impl {
  mutable std::mutex lifecycleMutex;
  ma_context context{};
  bool isContextInitialized = false;

  ma_device device{};
  bool isDeviceInitialized = false;
  std::atomic<bool> isFallbackNullDevice{false};

  std::atomic<bool> isRunning{false};
  std::atomic<bool> isStopping{false};
  std::atomic<bool> isSwitchingDevice{false};

  AudioRenderCallback renderCallback;
  std::string selectedDeviceId{DEFAULT_DEVICE_ID};
  bool hasExplicitDeviceId = false;
  ma_device_id explicitDeviceId{};

  std::mutex recoveryMutex;
  std::condition_variable recoveryCv;
  bool isRecoveryShutdown = false;
  bool isRecoveryRequested = false;
  std::thread recoveryThread;

  void initContextLocked() {
    if (isContextInitialized) {
      return;
    }
    ma_context_config ctxConfig = ma_context_config_init();
    ma_result result = ma_context_init(nullptr, 0, &ctxConfig, &context);
    if (result != MA_SUCCESS) {
      // Headless fallback: initialize miniaudio's built-in null backend so enumeration & playback
      // degrade cleanly without crashing on environments with zero audio drivers.
      const std::array<ma_backend, 1> nullBackends{ma_backend_null};
      result = ma_context_init(nullBackends.data(), static_cast<ma_uint32>(nullBackends.size()),
                               &ctxConfig, &context);
    }
    if (result == MA_SUCCESS) {
      isContextInitialized = true;
    }
  }

  void uninitContextLocked() {
    if (!isContextInitialized) {
      return;
    }
    ma_context_uninit(&context);
    std::memset(&context, 0, sizeof(context));
    isContextInitialized = false;
  }

  ma_device_config buildDeviceConfig(const ma_device_id* deviceIdPtr) noexcept {
    ma_device_config config = ma_device_config_init(ma_device_type_playback);
    config.playback.format = ma_format_f32;
    config.playback.channels = MIX_CHANNEL_COUNT;
    config.playback.pDeviceID = deviceIdPtr;
    config.sampleRate = MIX_SAMPLE_RATE_HZ;
    config.periodSizeInFrames = static_cast<ma_uint32>(AUDIO_RENDER_BLOCK_FRAMES);
    config.dataCallback = &Impl::onAudioData;
    config.notificationCallback = &Impl::onDeviceNotification;
    config.pUserData = this;
    return config;
  }

  std::string openFallbackNullDeviceLocked() {
    ma_device_config nullConfig = buildDeviceConfig(nullptr);
    const std::array<ma_backend, 1> nullBackends{ma_backend_null};
    const ma_result initRes = ma_device_init_ex(
        nullBackends.data(), static_cast<ma_uint32>(nullBackends.size()), nullptr, &nullConfig,
        &device);
    if (initRes != MA_SUCCESS) {
      return formatMaResultError("Failed to initialize miniaudio fallback null device", initRes);
    }
    const ma_result startRes = ma_device_start(&device);
    if (startRes != MA_SUCCESS) {
      ma_device_uninit(&device);
      std::memset(&device, 0, sizeof(device));
      return formatMaResultError("Failed to start miniaudio fallback null device", startRes);
    }
    isDeviceInitialized = true;
    isFallbackNullDevice.store(true, std::memory_order_release);
    return {};
  }

  std::string openAndStartDeviceLocked(bool allowNullFallback) {
    initContextLocked();
    if (!isContextInitialized) {
      if (allowNullFallback) {
        return openFallbackNullDeviceLocked();
      }
      return "Miniaudio audio context failed to initialize";
    }

    const ma_device_id* targetIdPtr = hasExplicitDeviceId ? &explicitDeviceId : nullptr;
    ma_device_config config = buildDeviceConfig(targetIdPtr);
    const ma_result initRes = ma_device_init(&context, &config, &device);
    if (initRes == MA_SUCCESS) {
      const ma_result startRes = ma_device_start(&device);
      if (startRes == MA_SUCCESS) {
        isDeviceInitialized = true;
        isFallbackNullDevice.store(context.backend == ma_backend_null, std::memory_order_release);
        return {};
      }
      ma_device_uninit(&device);
      std::memset(&device, 0, sizeof(device));
      if (!allowNullFallback) {
        return formatMaResultError("Failed to start miniaudio playback device", startRes);
      }
      std::cerr << "[elysia-audio-executor] "
                << formatMaResultError("Hardware playback start failed; degrading to null device",
                                       startRes)
                << "\n";
      return openFallbackNullDeviceLocked();
    }

    if (!allowNullFallback) {
      return formatMaResultError("Failed to initialize miniaudio playback device", initRes);
    }
    std::cerr << "[elysia-audio-executor] "
              << formatMaResultError("No active hardware playback device; degrading to null device",
                                     initRes)
              << "\n";
    return openFallbackNullDeviceLocked();
  }

  void closeDeviceLocked() {
    if (!isDeviceInitialized) {
      return;
    }
    ma_device_uninit(&device);
    std::memset(&device, 0, sizeof(device));
    isDeviceInitialized = false;
    isFallbackNullDevice.store(false, std::memory_order_release);
  }

  std::optional<ma_device_id> findDeviceIdLocked(std::string_view requestedId) {
    initContextLocked();
    if (!isContextInitialized) {
      return std::nullopt;
    }
    ma_device_info* playbackInfos = nullptr;
    ma_uint32 playbackCount = 0;
    const ma_result res =
        ma_context_get_devices(&context, &playbackInfos, &playbackCount, nullptr, nullptr);
    if (res != MA_SUCCESS || playbackInfos == nullptr) {
      return std::nullopt;
    }
    for (ma_uint32 idx = 0; idx < playbackCount; ++idx) {
      const std::string formatted = formatMaDeviceId(context.backend, playbackInfos[idx].id, idx);
      if (formatted == requestedId) {
        return playbackInfos[idx].id;
      }
    }
    return std::nullopt;
  }

  void enqueueRecovery() noexcept {
    {
      std::lock_guard<std::mutex> lock(recoveryMutex);
      if (isRecoveryShutdown) {
        return;
      }
      isRecoveryRequested = true;
    }
    recoveryCv.notify_one();
  }

  void runRecoveryLoop() {
    while (true) {
      {
        std::unique_lock<std::mutex> lock(recoveryMutex);
        recoveryCv.wait(lock, [this]() { return isRecoveryShutdown || isRecoveryRequested; });
        if (isRecoveryShutdown) {
          break;
        }
        isRecoveryRequested = false;
      }

      if (!isRunning.load(std::memory_order_acquire) ||
          isStopping.load(std::memory_order_acquire)) {
        continue;
      }

      std::lock_guard<std::mutex> lock(lifecycleMutex);
      if (!isRunning.load(std::memory_order_acquire) ||
          isStopping.load(std::memory_order_acquire)) {
        continue;
      }

      isSwitchingDevice.store(true, std::memory_order_release);
      closeDeviceLocked();
      selectedDeviceId = std::string(DEFAULT_DEVICE_ID);
      hasExplicitDeviceId = false;
      std::memset(&explicitDeviceId, 0, sizeof(explicitDeviceId));

      const std::string recoveryErr = openAndStartDeviceLocked(/*allowNullFallback=*/true);
      isSwitchingDevice.store(false, std::memory_order_release);
      if (!recoveryErr.empty()) {
        std::cerr << "[elysia-audio-executor] Miniaudio recovery failed: " << recoveryErr << "\n";
      } else {
        std::cerr << "[elysia-audio-executor] Audio device stopped/unplugged; recovered to system "
                     "default playback endpoint\n";
      }
    }
  }

  static void onAudioData(ma_device* pDevice,
                          void* pOutput,
                          const void* /*pInput*/,
                          ma_uint32 frameCount) {
    if (pDevice == nullptr || pOutput == nullptr || frameCount == 0U) {
      return;
    }
    auto* self = static_cast<Impl*>(pDevice->pUserData);
    auto* stereoOut = static_cast<float*>(pOutput);
    const std::size_t sampleCount = static_cast<std::size_t>(frameCount) * MIX_CHANNEL_COUNT;
    std::memset(stereoOut, 0, sampleCount * sizeof(float));

    if (self != nullptr && self->renderCallback) {
      self->renderCallback(stereoOut, static_cast<std::size_t>(frameCount));
    }
  }

  static void onDeviceNotification(const ma_device_notification* pNotification) {
    if (pNotification == nullptr || pNotification->pDevice == nullptr) {
      return;
    }
    auto* self = static_cast<Impl*>(pNotification->pDevice->pUserData);
    if (self == nullptr) {
      return;
    }

    switch (pNotification->type) {
      case ma_device_notification_type_rerouted:
        std::cerr << "[elysia-audio-executor] Playback stream rerouted by OS audio subsystem\n";
        break;
      case ma_device_notification_type_stopped:
        // Only trigger fallback recovery if the stop was unexpected (e.g. USB headset unplugged).
        if (self->isRunning.load(std::memory_order_acquire) &&
            !self->isStopping.load(std::memory_order_acquire) &&
            !self->isSwitchingDevice.load(std::memory_order_acquire)) {
          self->enqueueRecovery();
        }
        break;
      default:
        break;
    }
  }
};

MiniaudioBackend::MiniaudioBackend() : impl_(std::make_unique<Impl>()) {
  std::lock_guard<std::mutex> lock(impl_->lifecycleMutex);
  impl_->initContextLocked();
}

MiniaudioBackend::~MiniaudioBackend() {
  stop();
  std::lock_guard<std::mutex> lock(impl_->lifecycleMutex);
  impl_->uninitContextLocked();
}

std::string MiniaudioBackend::getBackendName() const {
  return std::string(MINIAUDIO_BACKEND_NAME);
}

std::vector<AudioDeviceDescriptor> MiniaudioBackend::listDevices() const {
  std::lock_guard<std::mutex> lock(impl_->lifecycleMutex);
  impl_->initContextLocked();

  std::vector<AudioDeviceDescriptor> devices;
  devices.push_back(AudioDeviceDescriptor{
      std::string(DEFAULT_DEVICE_ID),
      "System Default Audio Device",
      true,
  });

  if (!impl_->isContextInitialized) {
    return devices;
  }

  ma_device_info* playbackInfos = nullptr;
  ma_uint32 playbackCount = 0;
  const ma_result res = ma_context_get_devices(&impl_->context, &playbackInfos, &playbackCount,
                                               nullptr, nullptr);
  if (res != MA_SUCCESS || playbackInfos == nullptr) {
    return devices;
  }

  devices.reserve(static_cast<std::size_t>(playbackCount) + 1);
  for (ma_uint32 idx = 0; idx < playbackCount; ++idx) {
    const std::string deviceId =
        formatMaDeviceId(impl_->context.backend, playbackInfos[idx].id, idx);
    const std::string deviceName = playbackInfos[idx].name[0] != '\0'
                                       ? std::string(playbackInfos[idx].name)
                                       : ("Audio Device " + std::to_string(idx));
    devices.push_back(AudioDeviceDescriptor{
        deviceId,
        deviceName,
        false,
    });
  }
  return devices;
}

std::string MiniaudioBackend::selectDevice(std::string_view deviceId) {
  std::lock_guard<std::mutex> lock(impl_->lifecycleMutex);

  bool nextHasExplicit = false;
  ma_device_id nextExplicitId{};
  std::string nextCanonicalId(DEFAULT_DEVICE_ID);

  if (!deviceId.empty() && deviceId != DEFAULT_DEVICE_ID) {
    const auto resolved = impl_->findDeviceIdLocked(deviceId);
    if (!resolved.has_value()) {
      return "Unknown miniaudio playback device id: " + std::string(deviceId);
    }
    nextHasExplicit = true;
    nextExplicitId = *resolved;
    nextCanonicalId = std::string(deviceId);
  }

  const bool isUnchanged =
      (impl_->hasExplicitDeviceId == nextHasExplicit) &&
      (impl_->selectedDeviceId == nextCanonicalId) &&
      (!nextHasExplicit || ma_device_id_equal(&impl_->explicitDeviceId, &nextExplicitId));
  if (isUnchanged && (!impl_->isRunning.load(std::memory_order_acquire) ||
                      (impl_->isDeviceInitialized && !impl_->isFallbackNullDevice.load()))) {
    return {};
  }

  const std::string prevSelectedId = impl_->selectedDeviceId;
  const bool prevHasExplicit = impl_->hasExplicitDeviceId;
  const ma_device_id prevExplicitId = impl_->explicitDeviceId;

  impl_->selectedDeviceId = std::move(nextCanonicalId);
  impl_->hasExplicitDeviceId = nextHasExplicit;
  impl_->explicitDeviceId = nextExplicitId;

  if (!impl_->isRunning.load(std::memory_order_acquire)) {
    return {};
  }

  impl_->isSwitchingDevice.store(true, std::memory_order_release);
  impl_->closeDeviceLocked();
  const std::string openErr = impl_->openAndStartDeviceLocked(/*allowNullFallback=*/!nextHasExplicit);
  if (!openErr.empty()) {
    // Restore previous working endpoint if switching to the requested device failed.
    impl_->selectedDeviceId = prevSelectedId;
    impl_->hasExplicitDeviceId = prevHasExplicit;
    impl_->explicitDeviceId = prevExplicitId;
    impl_->openAndStartDeviceLocked(/*allowNullFallback=*/true);
    impl_->isSwitchingDevice.store(false, std::memory_order_release);
    return openErr;
  }

  impl_->isSwitchingDevice.store(false, std::memory_order_release);
  return {};
}

std::string MiniaudioBackend::start(AudioRenderCallback callback) {
  std::lock_guard<std::mutex> lock(impl_->lifecycleMutex);
  if (impl_->isRunning.load(std::memory_order_acquire)) {
    return "MiniaudioBackend is already started";
  }

  impl_->renderCallback = std::move(callback);
  impl_->isStopping.store(false, std::memory_order_release);
  impl_->isSwitchingDevice.store(false, std::memory_order_release);

  {
    std::lock_guard<std::mutex> recLock(impl_->recoveryMutex);
    impl_->isRecoveryShutdown = false;
    impl_->isRecoveryRequested = false;
    impl_->recoveryThread = std::thread(&Impl::runRecoveryLoop, impl_.get());
  }

  const std::string openErr =
      impl_->openAndStartDeviceLocked(/*allowNullFallback=*/!impl_->hasExplicitDeviceId);
  if (!openErr.empty()) {
    impl_->isStopping.store(true, std::memory_order_release);
    std::thread recoveryToJoin;
    {
      std::lock_guard<std::mutex> recLock(impl_->recoveryMutex);
      impl_->isRecoveryShutdown = true;
      recoveryToJoin = std::move(impl_->recoveryThread);
    }
    impl_->recoveryCv.notify_all();
    // Safe to join here because isRunning is still false so runRecoveryLoop exits immediately
    // without attempting to acquire lifecycleMutex.
    if (recoveryToJoin.joinable()) {
      recoveryToJoin.join();
    }
    impl_->renderCallback = nullptr;
    return openErr;
  }

  impl_->isRunning.store(true, std::memory_order_release);
  return {};
}

void MiniaudioBackend::stop() {
  impl_->isStopping.store(true, std::memory_order_release);
  impl_->isRunning.store(false, std::memory_order_release);

  std::thread recoveryToJoin;
  {
    std::lock_guard<std::mutex> recLock(impl_->recoveryMutex);
    impl_->isRecoveryShutdown = true;
    impl_->isRecoveryRequested = false;
    recoveryToJoin = std::move(impl_->recoveryThread);
  }
  impl_->recoveryCv.notify_all();
  if (recoveryToJoin.joinable()) {
    recoveryToJoin.join();
  }

  std::lock_guard<std::mutex> lock(impl_->lifecycleMutex);
  impl_->closeDeviceLocked();
  impl_->renderCallback = nullptr;
}

std::string MiniaudioBackend::getActiveDriverName() const {
  std::lock_guard<std::mutex> lock(impl_->lifecycleMutex);
  if (impl_->isFallbackNullDevice.load(std::memory_order_acquire)) {
    return "Null";
  }
  if (!impl_->isContextInitialized) {
    return "uninitialized";
  }
  const char* name = ma_get_backend_name(impl_->context.backend);
  return name != nullptr ? std::string(name) : std::string("unknown");
}

bool MiniaudioBackend::isUsingFallbackNullDevice() const noexcept {
  return impl_->isFallbackNullDevice.load(std::memory_order_acquire);
}

void MiniaudioBackend::requestFallbackRecovery() noexcept {
  if (impl_->isRunning.load(std::memory_order_acquire) &&
      !impl_->isStopping.load(std::memory_order_acquire)) {
    impl_->enqueueRecovery();
  }
}

}  // namespace elysia::audio

#endif
