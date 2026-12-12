#include "elysia/audio/audio_engine.hpp"

#include "elysia/common/base64.hpp"
#include "elysia/common/path_guard.hpp"

#include <algorithm>
#include <chrono>

namespace elysia::audio {

namespace {

constexpr std::string_view FILE_URL_PREFIX = "file://";
constexpr std::string_view HTTP_URL_PREFIX = "http://";
constexpr std::string_view HTTPS_URL_PREFIX = "https://";

std::int64_t getUnixEpochMillis() noexcept {
  const auto now = std::chrono::system_clock::now().time_since_epoch();
  return std::chrono::duration_cast<std::chrono::milliseconds>(now).count();
}

bool hasPrefixCaseInsensitive(std::string_view text, std::string_view prefix) noexcept {
  if (text.size() < prefix.size()) {
    return false;
  }
  for (std::size_t idx = 0; idx < prefix.size(); ++idx) {
    const unsigned char lhs = static_cast<unsigned char>(text[idx]);
    const unsigned char rhs = static_cast<unsigned char>(prefix[idx]);
    const char lowerLhs = (lhs >= 'A' && lhs <= 'Z') ? static_cast<char>(lhs + ('a' - 'A'))
                                                     : static_cast<char>(lhs);
    const char lowerRhs = (rhs >= 'A' && rhs <= 'Z') ? static_cast<char>(rhs + ('a' - 'A'))
                                                     : static_cast<char>(rhs);
    if (lowerLhs != lowerRhs) {
      return false;
    }
  }
  return true;
}

}  // namespace

AudioEngine::AudioEngine(std::unique_ptr<IAudioOutputBackend> backend,
                         std::vector<std::filesystem::path> allowedFileRoots,
                         AudioNotificationSink notificationSink)
    : backend_(std::move(backend)),
      allowedFileRoots_(std::move(allowedFileRoots)),
      notificationSink_(std::move(notificationSink)) {}

AudioEngine::~AudioEngine() {
  stop();
}

std::string AudioEngine::start() {
  if (isRunning_.load(std::memory_order_acquire)) {
    return "AudioEngine is already running";
  }

  const std::string backendError =
      backend_->start([this](float* interleavedStereo, std::size_t frameCount) {
        renderMixedBlock(interleavedStereo, frameCount);
      });
  if (!backendError.empty()) {
    return backendError;
  }

  isRunning_.store(true, std::memory_order_release);
  telemetryThread_ = std::thread(&AudioEngine::runTelemetryLoop, this);
  return {};
}

void AudioEngine::stop() {
  const bool isPreviouslyRunning = isRunning_.exchange(false, std::memory_order_acq_rel);
  if (!isPreviouslyRunning) {
    return;
  }
  {
    std::lock_guard<std::mutex> lock(telemetryMutex_);
    telemetryCv_.notify_all();
  }
  if (telemetryThread_.joinable()) {
    telemetryThread_.join();
  }
  backend_->stop();
}

PlayOutcome AudioEngine::play(const PlayCommand& command) {
  if (command.deviceId.has_value()) {
    const std::string deviceError = backend_->selectDevice(*command.deviceId);
    if (!deviceError.empty()) {
      return {PlayErrorKind::BackendFailed, deviceError, 0};
    }
  }

  DecodedAudioBuffer decodedBuffer;
  const PlayOutcome loadResult = loadDecodedBuffer(command, decodedBuffer);
  if (!loadResult.isOk()) {
    return loadResult;
  }

  const std::uint64_t durationMs = decodedBuffer.durationMs;
  const std::uint64_t playbackId = nextPlaybackId_.fetch_add(1, std::memory_order_relaxed);
  {
    std::lock_guard<std::mutex> lock(mixerMutex_);
    AudioBus& bus = selectBusLocked(command.busId);
    if (command.volumePercent.has_value()) {
      bus.setVolumePercent(*command.volumePercent);
    }
    bus.startTrack(std::move(decodedBuffer), command.title, command.url, command.startPositionMs,
                   playbackId);
  }
  return {PlayErrorKind::None, {}, durationMs, playbackId};
}

void AudioEngine::stopBus(AudioBusId busId) {
  std::optional<BusEndedNotice> notice;
  {
    std::lock_guard<std::mutex> lock(mixerMutex_);
    notice = selectBusLocked(busId).stopTrack();
  }
  if (notice.has_value()) {
    enqueueEndedNotice(std::move(*notice));
  }
}

void AudioEngine::pauseBus(AudioBusId busId) {
  std::lock_guard<std::mutex> lock(mixerMutex_);
  selectBusLocked(busId).pauseTrack();
}

void AudioEngine::resumeBus(AudioBusId busId) {
  std::lock_guard<std::mutex> lock(mixerMutex_);
  selectBusLocked(busId).resumeTrack();
}

std::uint64_t AudioEngine::seekBus(AudioBusId busId, std::uint64_t positionMs) {
  std::lock_guard<std::mutex> lock(mixerMutex_);
  return selectBusLocked(busId).seekTrack(positionMs);
}

void AudioEngine::setVolume(AudioBusId busId, int volumePercent) {
  std::lock_guard<std::mutex> lock(mixerMutex_);
  selectBusLocked(busId).setVolumePercent(volumePercent);
}

std::string AudioEngine::selectDevice(std::string_view deviceId) {
  return backend_->selectDevice(deviceId);
}

std::vector<AudioDeviceDescriptor> AudioEngine::listDevices() const {
  return backend_->listDevices();
}

DualBusStatus AudioEngine::getStatus() const {
  std::lock_guard<std::mutex> lock(mixerMutex_);
  return DualBusStatus{musicBus_.getStatusSnapshot(), voiceBus_.getStatusSnapshot()};
}

std::string AudioEngine::getBackendName() const {
  return backend_->getBackendName();
}

std::string AudioEngine::getActiveDriverName() const {
  return backend_->getActiveDriverName();
}

bool AudioEngine::isUsingFallbackNullDevice() const noexcept {
  return backend_->isUsingFallbackNullDevice();
}

AudioBus& AudioEngine::selectBusLocked(AudioBusId busId) noexcept {
  return busId == AudioBusId::Music ? musicBus_ : voiceBus_;
}

void AudioEngine::renderMixedBlock(float* interleavedStereo, std::size_t frameCount) {
  std::optional<BusEndedNotice> musicEnded;
  std::optional<BusEndedNotice> voiceEnded;

  {
    std::lock_guard<std::mutex> lock(mixerMutex_);
    musicEnded = musicBus_.mixIntoBuffer(interleavedStereo, frameCount);
    voiceEnded = voiceBus_.mixIntoBuffer(interleavedStereo, frameCount);
  }

  const std::size_t sampleCount = frameCount * MIX_CHANNEL_COUNT;
  for (std::size_t idx = 0; idx < sampleCount; ++idx) {
    interleavedStereo[idx] = std::clamp(interleavedStereo[idx], -1.0f, 1.0f);
  }

  if (musicEnded.has_value()) {
    enqueueEndedNotice(std::move(*musicEnded));
  }
  if (voiceEnded.has_value()) {
    enqueueEndedNotice(std::move(*voiceEnded));
  }
}

void AudioEngine::enqueueEndedNotice(BusEndedNotice notice) {
  {
    std::lock_guard<std::mutex> lock(endedQueueMutex_);
    pendingEndedNotices_.push_back(std::move(notice));
  }
  telemetryCv_.notify_one();
}

void AudioEngine::runTelemetryLoop() {
  const auto levelsPeriod = std::chrono::milliseconds(LEVELS_PUBLISH_INTERVAL_MS);
  const auto progressPeriod = std::chrono::milliseconds(PROGRESS_PUBLISH_INTERVAL_MS);
  auto nextLevelsTick = std::chrono::steady_clock::now() + levelsPeriod;
  auto nextProgressTick = std::chrono::steady_clock::now() + progressPeriod;

  const auto shouldWakeTelemetry = [this]() -> bool {
    if (!isRunning_.load(std::memory_order_acquire)) {
      return true;
    }
    std::lock_guard<std::mutex> queueLock(endedQueueMutex_);
    return !pendingEndedNotices_.empty();
  };

  while (isRunning_.load(std::memory_order_acquire)) {
    std::unique_lock<std::mutex> lock(telemetryMutex_);
    telemetryCv_.wait_until(lock, nextLevelsTick, shouldWakeTelemetry);
    lock.unlock();

    flushPendingEndedNotices();
    if (!isRunning_.load(std::memory_order_acquire)) {
      break;
    }

    const auto now = std::chrono::steady_clock::now();
    if (now >= nextLevelsTick) {
      publishLevelsIfObserved();
      nextLevelsTick = now + levelsPeriod;
    }
    if (now >= nextProgressTick) {
      publishProgressIfObserved();
      nextProgressTick = now + progressPeriod;
    }
  }
}

void AudioEngine::flushPendingEndedNotices() {
  std::deque<BusEndedNotice> batch;
  {
    std::lock_guard<std::mutex> lock(endedQueueMutex_);
    batch.swap(pendingEndedNotices_);
  }
  if (!notificationSink_.onEnded) {
    return;
  }
  for (const auto& notice : batch) {
    notificationSink_.onEnded(notice);
  }
}

void AudioEngine::publishLevelsIfObserved() {
  if (!notificationSink_.onLevels ||
      (notificationSink_.hasListeners && !notificationSink_.hasListeners())) {
    return;
  }
  DualBusLevels levels{};
  {
    std::lock_guard<std::mutex> lock(mixerMutex_);
    levels.music = musicBus_.getLatestLevel();
    levels.voice = voiceBus_.getLatestLevel();
  }
  levels.timestampMs = getUnixEpochMillis();
  notificationSink_.onLevels(levels);
}

void AudioEngine::publishProgressIfObserved() {
  if (!notificationSink_.onProgress ||
      (notificationSink_.hasListeners && !notificationSink_.hasListeners())) {
    return;
  }
  const DualBusStatus status = getStatus();
  if (status.music.isPlaying && !status.music.isPaused) {
    notificationSink_.onProgress(
        BusProgressNotice{AudioBusId::Music, status.music.positionMs, status.music.durationMs});
  }
  if (status.voice.isPlaying && !status.voice.isPaused) {
    notificationSink_.onProgress(
        BusProgressNotice{AudioBusId::Voice, status.voice.positionMs, status.voice.durationMs});
  }
}

PlayOutcome AudioEngine::loadDecodedBuffer(const PlayCommand& command,
                                           DecodedAudioBuffer& bufferOut) {
  if (!command.audioBase64.empty()) {
    auto decoded = common::decodeBase64(command.audioBase64);
    if (!decoded.has_value()) {
      return {PlayErrorKind::DecodeFailed, "Invalid base64 audioBase64 payload", 0};
    }
    AudioDecodeResult decodeResult =
        decodeAudioPayload(*decoded, command.format, command.pcmSampleRateHz, command.pcmChannels);
    if (!decodeResult.hasAudio()) {
      return {PlayErrorKind::DecodeFailed, std::move(decodeResult.errorMessage), 0};
    }
    bufferOut = std::move(*decodeResult.audio);
    return {PlayErrorKind::None, {}, bufferOut.durationMs};
  }

  if (!command.url.empty()) {
    if (hasPrefixCaseInsensitive(command.url, FILE_URL_PREFIX)) {
      const auto resolved = common::resolveControlledFileUrl(command.url, allowedFileRoots_);
      if (!resolved.hasResolvedPath()) {
        return {PlayErrorKind::PathForbidden, resolved.errorMessage, 0};
      }
      AudioDecodeResult decodeResult = decodeAudioFile(
          *resolved.resolvedPath, command.format, command.pcmSampleRateHz, command.pcmChannels);
      if (!decodeResult.hasAudio()) {
        return {PlayErrorKind::DecodeFailed, std::move(decodeResult.errorMessage), 0};
      }
      bufferOut = std::move(*decodeResult.audio);
      return {PlayErrorKind::None, {}, bufferOut.durationMs};
    }
    if (hasPrefixCaseInsensitive(command.url, HTTP_URL_PREFIX) ||
        hasPrefixCaseInsensitive(command.url, HTTPS_URL_PREFIX)) {
      return {PlayErrorKind::InvalidParams,
              "Direct HTTP(S) streaming is disabled in offline native build; pass audioBase64 or "
              "whitelisted file:// URL",
              0};
    }
    return {PlayErrorKind::PathForbidden,
            "Unsupported URL scheme; only whitelisted file:// URLs or audioBase64 are allowed",
            0};
  }

  return {PlayErrorKind::InvalidParams, "player.play requires either audioBase64 or url", 0};
}

}  // namespace elysia::audio
