#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace elysia::audio {

/** Internal canonical mixing sample rate in Hz. */
inline constexpr std::uint32_t MIX_SAMPLE_RATE_HZ = 48000;

/** Internal canonical mixing channel count (stereo interleaved L/R). */
inline constexpr std::uint16_t MIX_CHANNEL_COUNT = 2;

/** Maximum local compressed audio file size permitted for reading (64 MiB). */
inline constexpr std::size_t MAX_AUDIO_FILE_BYTES = 64 * 1024 * 1024;

/** Maximum local uncompressed WAV/PCM audio file size permitted for reading (256 MiB). */
inline constexpr std::uintmax_t MAX_UNCOMPRESSED_AUDIO_FILE_BYTES =
    256ULL * 1024ULL * 1024ULL;

/** Maximum decoded playback frames permitted per track (1 hour at 48 kHz). */
inline constexpr std::size_t MAX_DECODED_TRACK_FRAMES =
    static_cast<std::size_t>(MIX_SAMPLE_RATE_HZ) * 3600;

/** Normalized stereo float PCM audio ready for real-time bus mixing. */
struct DecodedAudioBuffer {
  std::vector<float> stereoSamples;
  std::uint32_t sampleRateHz = MIX_SAMPLE_RATE_HZ;
  std::uint64_t durationMs = 0;

  /** Returns the total number of stereo frames contained in stereoSamples. */
  std::size_t getFrameCount() const noexcept { return stereoSamples.size() / MIX_CHANNEL_COUNT; }
};

/** Outcome of decoding an audio payload or loading a controlled file. */
struct AudioDecodeResult {
  std::optional<DecodedAudioBuffer> audio;
  std::string errorMessage;

  /** Returns true iff decoding produced a playable buffer. */
  bool hasAudio() const noexcept { return audio.has_value(); }
};

/**
 * Decodes a RIFF/WAVE payload (PCM 8/16/24/32-bit or IEEE 32-bit float, mono or stereo)
 * and resamples it to the canonical 48 kHz stereo float format.
 *
 * @param wavBytes Raw WAV file bytes.
 * @return Decoded canonical stereo buffer or a descriptive error message.
 */
AudioDecodeResult decodeWavBytes(std::span<const std::uint8_t> wavBytes);

/**
 * Decodes raw little-endian 16-bit signed PCM bytes and resamples to 48 kHz stereo float.
 *
 * @param pcmBytes Raw signed 16-bit PCM byte buffer.
 * @param sourceSampleRateHz Source sampling rate in Hz (8000..192000).
 * @param sourceChannels Source channel count (1 or 2).
 * @return Decoded canonical stereo buffer or a descriptive error message.
 */
AudioDecodeResult decodeRawPcm16Bytes(std::span<const std::uint8_t> pcmBytes,
                                      std::uint32_t sourceSampleRateHz,
                                      std::uint16_t sourceChannels);

/**
 * Decodes an audio payload according to format hint ("wav", "mp3", "flac", "ogg", "pcm",
 * or empty auto-detect) and resamples to canonical 48 kHz stereo float.
 *
 * @param payloadBytes Raw binary audio bytes (must not exceed MAX_AUDIO_FILE_BYTES).
 * @param formatHint Optional format name from player.play.
 * @param pcmSampleRateHz Sample rate used when formatHint is "pcm".
 * @param pcmChannels Channel count used when formatHint is "pcm".
 * @return Decoded canonical stereo buffer or error message.
 */
AudioDecodeResult decodeAudioPayload(std::span<const std::uint8_t> payloadBytes,
                                     std::string_view formatHint,
                                     std::uint32_t pcmSampleRateHz,
                                     std::uint16_t pcmChannels);

/**
 * Decodes a validated regular audio file (.wav/.mp3/.flac/.ogg/.pcm) while enforcing
 * MAX_UNCOMPRESSED_AUDIO_FILE_BYTES for uncompressed WAV/PCM files, MAX_AUDIO_FILE_BYTES
 * for compressed formats, and MAX_DECODED_TRACK_FRAMES bounds.
 *
 * @param validatedPath Canonical regular file path already validated by path_guard.
 * @param formatHint Optional format override ("wav", "mp3", "flac", "ogg", "pcm", or empty).
 * @param pcmSampleRateHz Sample rate used when decoding raw PCM16.
 * @param pcmChannels Channel count used when decoding raw PCM16.
 * @return Decoded canonical stereo buffer or error message.
 */
AudioDecodeResult decodeAudioFile(const std::filesystem::path& validatedPath,
                                  std::string_view formatHint,
                                  std::uint32_t pcmSampleRateHz,
                                  std::uint16_t pcmChannels);

/**
 * Reads raw bytes from a validated regular file while enforcing a bounded byte ceiling.
 *
 * @param validatedPath Canonical regular file path.
 * @param errorOut Populated on I/O or size limit failure.
 * @param maxBytes Maximum permitted file size in bytes (defaults to MAX_AUDIO_FILE_BYTES).
 * @return File contents on success, or std::nullopt on failure.
 */
std::optional<std::vector<std::uint8_t>> readBoundedAudioFile(
    const std::filesystem::path& validatedPath, std::string& errorOut,
    std::uintmax_t maxBytes = MAX_AUDIO_FILE_BYTES);

}  // namespace elysia::audio
