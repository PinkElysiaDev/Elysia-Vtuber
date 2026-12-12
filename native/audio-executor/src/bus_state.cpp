#include "elysia/audio/bus_state.hpp"

#include <algorithm>
#include <cmath>

namespace elysia::audio {

namespace {

constexpr float VOLUME_PERCENT_DIVISOR = 100.0f;
constexpr float GAIN_RAMP_DURATION_SECONDS = 0.025f;
constexpr float GAIN_RAMP_STEP_PER_FRAME =
    1.0f / (static_cast<float>(MIX_SAMPLE_RATE_HZ) * GAIN_RAMP_DURATION_SECONDS);
constexpr std::uint64_t MILLIS_PER_SECOND = 1000;

float stepGainTowardTarget(float currentGain, float targetGain) noexcept {
  const float delta = targetGain - currentGain;
  if (std::abs(delta) <= GAIN_RAMP_STEP_PER_FRAME) {
    return targetGain;
  }
  return currentGain + (delta > 0.0f ? GAIN_RAMP_STEP_PER_FRAME : -GAIN_RAMP_STEP_PER_FRAME);
}

}  // namespace

std::optional<AudioBusId> parseAudioBusId(std::string_view channelName) noexcept {
  if (channelName == "music") {
    return AudioBusId::Music;
  }
  if (channelName == "voice" || channelName == "tts") {
    return AudioBusId::Voice;
  }
  return std::nullopt;
}

std::string_view formatAudioBusId(AudioBusId busId) noexcept {
  return busId == AudioBusId::Music ? "music" : "voice";
}

void AudioBus::startTrack(DecodedAudioBuffer track,
                          std::string title,
                          std::string url,
                          std::uint64_t startPositionMs,
                          std::uint64_t playbackId) {
  track_ = std::move(track);
  title_ = std::move(title);
  url_ = std::move(url);
  playbackId_ = playbackId;
  isPlaying_ = track_.getFrameCount() > 0;
  isPaused_ = false;
  latestLevel_ = {};
  seekTrack(startPositionMs);
}

std::optional<BusEndedNotice> AudioBus::stopTrack() {
  const bool isPreviouslyActive = isPlaying_;
  const std::uint64_t endedPlaybackId = playbackId_;
  std::string endedUrl = url_;
  isPlaying_ = false;
  isPaused_ = false;
  playbackId_ = 0;
  frameCursor_ = 0;
  latestLevel_ = {};
  track_ = {};
  title_.clear();
  url_.clear();

  if (!isPreviouslyActive) {
    return std::nullopt;
  }
  return BusEndedNotice{busId_, std::move(endedUrl), "stopped", endedPlaybackId};
}

void AudioBus::pauseTrack() noexcept {
  if (isPlaying_) {
    isPaused_ = true;
    latestLevel_ = {};
  }
}

void AudioBus::resumeTrack() noexcept {
  if (isPlaying_) {
    isPaused_ = false;
  }
}

std::uint64_t AudioBus::seekTrack(std::uint64_t positionMs) noexcept {
  const std::size_t totalFrames = track_.getFrameCount();
  if (totalFrames == 0) {
    frameCursor_ = 0;
    return 0;
  }
  const std::uint64_t targetFrame = (positionMs * MIX_SAMPLE_RATE_HZ) / MILLIS_PER_SECOND;
  frameCursor_ = static_cast<std::size_t>(std::min<std::uint64_t>(targetFrame, totalFrames));
  return computePositionMs();
}

void AudioBus::setVolumePercent(int volumePercent) noexcept {
  targetVolumePercent_ = std::clamp(volumePercent, MIN_VOLUME_PERCENT, MAX_VOLUME_PERCENT);
}

std::optional<BusEndedNotice> AudioBus::mixIntoBuffer(float* interleavedStereo,
                                                      std::size_t frameCount) noexcept {
  if (!isPlaying_ || isPaused_) {
    latestLevel_ = {};
    return std::nullopt;
  }

  const std::size_t totalFrames = track_.getFrameCount();
  const std::size_t framesRemaining = totalFrames > frameCursor_ ? (totalFrames - frameCursor_) : 0;
  const std::size_t framesToRender = std::min(frameCount, framesRemaining);
  const float targetGain = static_cast<float>(targetVolumePercent_) / VOLUME_PERCENT_DIVISOR;

  double sumSquares = 0.0;
  float peakAbs = 0.0f;

  for (std::size_t idx = 0; idx < framesToRender; ++idx) {
    currentGain_ = stepGainTowardTarget(currentGain_, targetGain);
    const std::size_t srcOffset = (frameCursor_ + idx) * MIX_CHANNEL_COUNT;
    const float leftSample = track_.stereoSamples[srcOffset] * currentGain_;
    const float rightSample = track_.stereoSamples[srcOffset + 1] * currentGain_;

    interleavedStereo[idx * 2] += leftSample;
    interleavedStereo[idx * 2 + 1] += rightSample;

    sumSquares += static_cast<double>(leftSample) * leftSample +
                  static_cast<double>(rightSample) * rightSample;
    peakAbs = std::max(peakAbs, std::max(std::abs(leftSample), std::abs(rightSample)));
  }

  frameCursor_ += framesToRender;
  if (framesToRender > 0) {
    const double sampleCount = static_cast<double>(framesToRender * MIX_CHANNEL_COUNT);
    latestLevel_.rms = std::clamp(static_cast<float>(std::sqrt(sumSquares / sampleCount)), 0.0f, 1.0f);
    latestLevel_.peak = std::clamp(peakAbs, 0.0f, 1.0f);
  } else {
    latestLevel_ = {};
  }

  if (frameCursor_ >= totalFrames) {
    BusEndedNotice notice{busId_, url_, "completed", playbackId_};
    isPlaying_ = false;
    isPaused_ = false;
    playbackId_ = 0;
    frameCursor_ = totalFrames;
    return notice;
  }
  return std::nullopt;
}

BusStatusSnapshot AudioBus::getStatusSnapshot() const {
  return BusStatusSnapshot{
      busId_,
      isPlaying_,
      isPaused_,
      playbackId_,
      title_,
      url_,
      targetVolumePercent_,
      computePositionMs(),
      track_.durationMs,
  };
}

std::uint64_t AudioBus::computePositionMs() const noexcept {
  return (static_cast<std::uint64_t>(frameCursor_) * MILLIS_PER_SECOND) / MIX_SAMPLE_RATE_HZ;
}

}  // namespace elysia::audio
