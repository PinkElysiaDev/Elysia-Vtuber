#ifdef _WIN32

#include "elysia/audio/winmm_audio_backend.hpp"

#include "elysia/audio/audio_decoder.hpp"

#include <windows.h>
#include <mmsystem.h>

#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
#include <iostream>
#include <optional>
#include <vector>

namespace elysia::audio {

namespace {

constexpr std::size_t RING_BUFFER_SLOTS = 3;
constexpr WORD PCM_BITS_PER_SAMPLE = 16;
constexpr std::size_t BITS_PER_BYTE = 8;
constexpr float INT16_MAX_FLOAT = 32767.0f;
constexpr DWORD FEEDER_WAIT_TIMEOUT_MS = 100;
constexpr std::string_view DEFAULT_DEVICE_ID = "default";

std::string convertWideToUtf8(const wchar_t* wideText) {
  if (wideText == nullptr || wideText[0] == L'\0') {
    return {};
  }
  const int requiredBytes =
      WideCharToMultiByte(CP_UTF8, 0, wideText, -1, nullptr, 0, nullptr, nullptr);
  if (requiredBytes <= 1) {
    return {};
  }
  std::string utf8(static_cast<std::size_t>(requiredBytes - 1), '\0');
  WideCharToMultiByte(CP_UTF8, 0, wideText, -1, utf8.data(), requiredBytes, nullptr, nullptr);
  return utf8;
}

std::optional<UINT> resolveWaveOutDeviceIndex(std::string_view deviceId) {
  if (deviceId.empty() || deviceId == DEFAULT_DEVICE_ID) {
    return WAVE_MAPPER;
  }
  UINT parsedIndex = 0;
  const auto result = std::from_chars(deviceId.data(), deviceId.data() + deviceId.size(),
                                      parsedIndex);
  if (result.ec != std::errc{} || result.ptr != deviceId.data() + deviceId.size()) {
    return std::nullopt;
  }
  if (parsedIndex >= waveOutGetNumDevs()) {
    return std::nullopt;
  }
  return parsedIndex;
}

void convertFloatBlockToInt16(const std::vector<float>& floatSamples,
                              std::vector<std::int16_t>& pcmOut) {
  for (std::size_t idx = 0; idx < floatSamples.size(); ++idx) {
    const float clamped = std::clamp(floatSamples[idx], -1.0f, 1.0f);
    pcmOut[idx] = static_cast<std::int16_t>(std::lrintf(clamped * INT16_MAX_FLOAT));
  }
}

}  // namespace

WinmmAudioBackend::~WinmmAudioBackend() {
  stop();
}

std::string WinmmAudioBackend::getBackendName() const {
  return "winmm";
}

std::vector<AudioDeviceDescriptor> WinmmAudioBackend::listDevices() const {
  std::vector<AudioDeviceDescriptor> devices;
  devices.push_back(AudioDeviceDescriptor{
      std::string(DEFAULT_DEVICE_ID),
      "System Default Audio Device",
      true,
  });

  const UINT deviceCount = waveOutGetNumDevs();
  for (UINT idx = 0; idx < deviceCount; ++idx) {
    WAVEOUTCAPSW caps{};
    if (waveOutGetDevCapsW(static_cast<UINT_PTR>(idx), &caps, sizeof(caps)) != MMSYSERR_NOERROR) {
      continue;
    }
    devices.push_back(AudioDeviceDescriptor{
        std::to_string(idx),
        convertWideToUtf8(caps.szPname),
        false,
    });
  }
  return devices;
}

std::string WinmmAudioBackend::selectDevice(std::string_view deviceId) {
  const auto targetIndex = resolveWaveOutDeviceIndex(deviceId);
  if (!targetIndex.has_value()) {
    return "Unknown Windows audio device id: " + std::string(deviceId);
  }

  std::lock_guard<std::mutex> lock(lifecycleMutex_);
  const auto nextWaveOutId = static_cast<std::uint32_t>(*targetIndex);
  if (selectedWaveOutId_ == nextWaveOutId) {
    return {};
  }
  const bool isPreviouslyRunning = isRunning_.load(std::memory_order_acquire);
  selectedWaveOutId_ = nextWaveOutId;
  if (!isPreviouslyRunning) {
    return {};
  }

  stopLocked();
  return startLocked();
}

std::string WinmmAudioBackend::start(AudioRenderCallback callback) {
  std::lock_guard<std::mutex> lock(lifecycleMutex_);
  if (isRunning_.load(std::memory_order_acquire)) {
    return "WinmmAudioBackend is already started";
  }
  renderCallback_ = std::move(callback);
  return startLocked();
}

void WinmmAudioBackend::stop() {
  std::lock_guard<std::mutex> lock(lifecycleMutex_);
  stopLocked();
}

std::string WinmmAudioBackend::startLocked() {
  wakeEventHandle_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  stopEventHandle_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (wakeEventHandle_ == nullptr || stopEventHandle_ == nullptr) {
    stopLocked();
    return "Failed to create Win32 synchronization events";
  }

  WAVEFORMATEX format{};
  format.wFormatTag = WAVE_FORMAT_PCM;
  format.nChannels = MIX_CHANNEL_COUNT;
  format.nSamplesPerSec = MIX_SAMPLE_RATE_HZ;
  format.wBitsPerSample = PCM_BITS_PER_SAMPLE;
  format.nBlockAlign = static_cast<WORD>(format.nChannels * (format.wBitsPerSample / BITS_PER_BYTE));
  format.nAvgBytesPerSec = format.nSamplesPerSec * format.nBlockAlign;

  HWAVEOUT openedHandle = nullptr;
  const MMRESULT openResult = waveOutOpen(
      &openedHandle, static_cast<UINT>(selectedWaveOutId_), &format,
      reinterpret_cast<DWORD_PTR>(wakeEventHandle_), 0, CALLBACK_EVENT);
  if (openResult != MMSYSERR_NOERROR) {
    stopLocked();
    return "Failed to open Windows waveOut device (MMRESULT=" + std::to_string(openResult) + ")";
  }

  waveOutHandle_ = openedHandle;
  isRunning_.store(true, std::memory_order_release);
  feederThread_ = std::thread(&WinmmAudioBackend::runFeederLoop, this);
  return {};
}

void WinmmAudioBackend::stopLocked() {
  isRunning_.store(false, std::memory_order_release);
  if (stopEventHandle_ != nullptr) {
    SetEvent(static_cast<HANDLE>(stopEventHandle_));
  }
  if (feederThread_.joinable()) {
    feederThread_.join();
  }
  if (waveOutHandle_ != nullptr) {
    auto handle = static_cast<HWAVEOUT>(waveOutHandle_);
    waveOutReset(handle);
    waveOutClose(handle);
    waveOutHandle_ = nullptr;
  }
  if (wakeEventHandle_ != nullptr) {
    CloseHandle(static_cast<HANDLE>(wakeEventHandle_));
    wakeEventHandle_ = nullptr;
  }
  if (stopEventHandle_ != nullptr) {
    CloseHandle(static_cast<HANDLE>(stopEventHandle_));
    stopEventHandle_ = nullptr;
  }
}

void WinmmAudioBackend::runFeederLoop() {
  auto waveHandle = static_cast<HWAVEOUT>(waveOutHandle_);
  const std::size_t samplesPerBlock = AUDIO_RENDER_BLOCK_FRAMES * MIX_CHANNEL_COUNT;

  std::vector<float> floatMix(samplesPerBlock, 0.0f);
  std::array<std::vector<std::int16_t>, RING_BUFFER_SLOTS> pcmSlots;
  std::array<WAVEHDR, RING_BUFFER_SLOTS> headers{};

  std::size_t preparedCount = 0;
  for (std::size_t slot = 0; slot < RING_BUFFER_SLOTS; ++slot) {
    pcmSlots[slot].assign(samplesPerBlock, 0);
    headers[slot].lpData = reinterpret_cast<LPSTR>(pcmSlots[slot].data());
    headers[slot].dwBufferLength = static_cast<DWORD>(samplesPerBlock * sizeof(std::int16_t));
    const MMRESULT prepareResult = waveOutPrepareHeader(waveHandle, &headers[slot], sizeof(WAVEHDR));
    if (prepareResult != MMSYSERR_NOERROR) {
      std::cerr << "[elysia-audio-executor] waveOutPrepareHeader failed (MMRESULT="
                << prepareResult << "), stopping feeder loop\n";
      isRunning_.store(false, std::memory_order_release);
      break;
    }
    ++preparedCount;
  }

  const std::array<HANDLE, 2> waitHandles{
      static_cast<HANDLE>(stopEventHandle_),
      static_cast<HANDLE>(wakeEventHandle_),
  };

  while (isRunning_.load(std::memory_order_acquire)) {
    bool hasQueuedSlot = false;
    for (std::size_t slot = 0; slot < preparedCount; ++slot) {
      if ((headers[slot].dwFlags & WHDR_INQUEUE) != 0) {
        continue;
      }
      std::fill(floatMix.begin(), floatMix.end(), 0.0f);
      if (renderCallback_) {
        renderCallback_(floatMix.data(), AUDIO_RENDER_BLOCK_FRAMES);
      }
      convertFloatBlockToInt16(floatMix, pcmSlots[slot]);
      const MMRESULT writeResult = waveOutWrite(waveHandle, &headers[slot], sizeof(WAVEHDR));
      if (writeResult != MMSYSERR_NOERROR) {
        std::cerr << "[elysia-audio-executor] waveOutWrite failed (MMRESULT=" << writeResult
                  << "), stopping feeder loop\n";
        isRunning_.store(false, std::memory_order_release);
        break;
      }
      hasQueuedSlot = true;
    }

    if (!hasQueuedSlot && isRunning_.load(std::memory_order_acquire)) {
      WaitForMultipleObjects(static_cast<DWORD>(waitHandles.size()), waitHandles.data(), FALSE,
                             FEEDER_WAIT_TIMEOUT_MS);
    }
  }

  waveOutReset(waveHandle);
  for (std::size_t slot = 0; slot < preparedCount; ++slot) {
    waveOutUnprepareHeader(waveHandle, &headers[slot], sizeof(WAVEHDR));
  }
}

}  // namespace elysia::audio

#endif
