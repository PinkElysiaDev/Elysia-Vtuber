#include "elysia/audio/audio_backend.hpp"
#include "elysia/audio/audio_decoder.hpp"
#include "elysia/audio/audio_engine.hpp"
#include "elysia/audio/audio_rpc_handler.hpp"
#include "elysia/audio/bus_state.hpp"
#include "elysia/audio/cli_options.hpp"
#ifdef ELYSIA_HAS_MINIAUDIO
#include "elysia/audio/miniaudio_backend.hpp"
#endif
#include "elysia/common/base64.hpp"
#include "elysia/common/json.hpp"
#include "elysia/common/json_rpc.hpp"
#include "elysia/common/path_guard.hpp"
#include "elysia/common/sha1.hpp"
#include "elysia/common/thread_safe_queue.hpp"
#include "elysia/common/timing_safe.hpp"
#include "elysia/common/ws_server.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <span>
#include <string>
#include <thread>
#include <vector>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#ifdef ELYSIA_HAS_OS_AAC_DECODER
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <objbase.h>
#endif
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#endif

namespace {

constexpr double PI_DOUBLE = 3.14159265358979323846;
constexpr std::uint32_t TEST_WAV_SAMPLE_RATE = 48000;
constexpr std::size_t TEST_WAV_FRAMES = 4800;
constexpr std::uint64_t EXPECTED_WAV_DURATION_MS = 100;
constexpr double TEST_TONE_HZ = 440.0;
constexpr float TEST_TONE_AMPLITUDE = 0.5f;
constexpr float INT16_SCALE_FLOAT = 32767.0f;
constexpr std::size_t WAV_HEADER_BYTES = 44;
constexpr std::size_t WAV_RIFF_PREFIX_BYTES = 8;
constexpr std::uint32_t WAV_FMT_CHUNK_BYTES = 16;
constexpr std::uint16_t WAV_PCM_FORMAT = 1;
constexpr std::uint16_t WAV_MONO_CHANNELS = 1;
constexpr std::uint16_t WAV_STEREO_CHANNELS = 2;
constexpr std::uint16_t WAV_PCM16_FRAME_BYTES = 2;
constexpr std::uint16_t WAV_STEREO_PCM16_FRAME_BYTES = 4;
constexpr std::uint16_t WAV_BITS_PER_SAMPLE = 16;
constexpr std::uint64_t MILLIS_PER_SECOND = 1000;
constexpr std::size_t LONG_WAV_DURATION_SEC = 360;
constexpr std::size_t LONG_WAV_ZERO_CHUNK_BYTES = 64 * 1024;
constexpr std::uint64_t LONG_WAV_EXPECTED_DURATION_MS = LONG_WAV_DURATION_SEC * MILLIS_PER_SECOND;
constexpr std::array<char, 4> FAKE_MP3_ID3_HEADER{'I', 'D', '3', 0x04};
constexpr std::array<char, 12> FAKE_RIFF_WAVE_HEADER{
    'R', 'I', 'F', 'F', 0, 0, 0, 0, 'W', 'A', 'V', 'E'};
constexpr std::size_t TEST_MIX_BLOCK_FRAMES = 960;
constexpr float EXPECTED_SINE_RMS_MIN = 0.30f;
constexpr float EXPECTED_SINE_RMS_MAX = 0.40f;
constexpr std::int64_t EXPECTED_JSON_ID = 42;
constexpr std::uint32_t BYTE_MASK = 0xFFU;
constexpr std::uint32_t SHIFT_8 = 8;
constexpr std::uint32_t SHIFT_16 = 16;
constexpr std::uint32_t SHIFT_24 = 24;
constexpr std::size_t TEST_QUEUE_CAPACITY = 2;
constexpr int TEST_QUEUE_ITEM_FIRST = 10;
constexpr int TEST_QUEUE_ITEM_SECOND = 20;
constexpr int TEST_QUEUE_ITEM_THIRD = 30;
constexpr int TEST_QUEUE_ITEM_ASYNC = 40;

int g_failureCount = 0;

void assertCondition(bool isPassed, const char* label) {
  if (!isPassed) {
    std::cerr << "[FAIL] " << label << "\n";
    ++g_failureCount;
  }
}

void appendUint16Le(std::vector<std::uint8_t>& out, std::uint16_t value) {
  out.push_back(static_cast<std::uint8_t>(value & BYTE_MASK));
  out.push_back(static_cast<std::uint8_t>((value >> SHIFT_8) & BYTE_MASK));
}

void appendUint32Le(std::vector<std::uint8_t>& out, std::uint32_t value) {
  out.push_back(static_cast<std::uint8_t>(value & BYTE_MASK));
  out.push_back(static_cast<std::uint8_t>((value >> SHIFT_8) & BYTE_MASK));
  out.push_back(static_cast<std::uint8_t>((value >> SHIFT_16) & BYTE_MASK));
  out.push_back(static_cast<std::uint8_t>((value >> SHIFT_24) & BYTE_MASK));
}

std::vector<std::uint8_t> buildPcm16WavHeader(std::uint16_t channelCount,
                                              std::uint32_t sampleRateHz,
                                              std::uint32_t dataBytes) {
  const auto frameBytes = static_cast<std::uint16_t>(WAV_PCM16_FRAME_BYTES * channelCount);
  std::vector<std::uint8_t> header;
  header.reserve(WAV_HEADER_BYTES);

  header.insert(header.end(), {'R', 'I', 'F', 'F'});
  appendUint32Le(header,
                 static_cast<std::uint32_t>(WAV_HEADER_BYTES - WAV_RIFF_PREFIX_BYTES + dataBytes));
  header.insert(header.end(), {'W', 'A', 'V', 'E', 'f', 'm', 't', ' '});
  appendUint32Le(header, WAV_FMT_CHUNK_BYTES);
  appendUint16Le(header, WAV_PCM_FORMAT);
  appendUint16Le(header, channelCount);
  appendUint32Le(header, sampleRateHz);
  appendUint32Le(header, sampleRateHz * frameBytes);
  appendUint16Le(header, frameBytes);
  appendUint16Le(header, WAV_BITS_PER_SAMPLE);
  header.insert(header.end(), {'d', 'a', 't', 'a'});
  appendUint32Le(header, dataBytes);
  return header;
}

std::vector<std::uint8_t> synthesizeMonoSineWav(std::size_t frameCount, float amplitude) {
  const auto dataBytes = static_cast<std::uint32_t>(frameCount * sizeof(std::int16_t));
  std::vector<std::uint8_t> wav =
      buildPcm16WavHeader(WAV_MONO_CHANNELS, TEST_WAV_SAMPLE_RATE, dataBytes);
  wav.reserve(WAV_HEADER_BYTES + dataBytes);

  for (std::size_t idx = 0; idx < frameCount; ++idx) {
    const double phase = (2.0 * PI_DOUBLE * TEST_TONE_HZ * static_cast<double>(idx)) /
                         static_cast<double>(TEST_WAV_SAMPLE_RATE);
    const auto sample =
        static_cast<std::int16_t>(std::lrint(std::sin(phase) * amplitude * INT16_SCALE_FLOAT));
    appendUint16Le(wav, static_cast<std::uint16_t>(sample));
  }
  return wav;
}

std::uint8_t computeFlacCrc8(const std::vector<std::uint8_t>& bytes) {
  std::uint8_t crc = 0;
  for (std::uint8_t byte : bytes) {
    crc ^= byte;
    for (int bit = 0; bit < 8; ++bit) {
      crc = (crc & 0x80U) != 0 ? static_cast<std::uint8_t>((crc << 1U) ^ 0x07U)
                               : static_cast<std::uint8_t>(crc << 1U);
    }
  }
  return crc;
}

std::uint16_t computeFlacCrc16(const std::vector<std::uint8_t>& bytes) {
  std::uint16_t crc = 0;
  for (std::uint8_t byte : bytes) {
    crc ^= static_cast<std::uint16_t>(static_cast<std::uint16_t>(byte) << 8U);
    for (int bit = 0; bit < 8; ++bit) {
      crc = (crc & 0x8000U) != 0 ? static_cast<std::uint16_t>((crc << 1U) ^ 0x8005U)
                                 : static_cast<std::uint16_t>(crc << 1U);
    }
  }
  return crc;
}

// Synthesizes a valid RFC 9639 lossless 24 kHz mono 16-bit FLAC (256 frames, VERBATIM subframe)
// so ma_decoder exercises both dr_flac decoding and automatic resampling to 48 kHz stereo.
std::vector<std::uint8_t> synthesizeMonoSineFlac24k() {
  constexpr std::uint32_t FLAC_SAMPLE_RATE = 24000;
  constexpr std::uint16_t FLAC_FRAMES = 256;

  std::vector<std::uint8_t> out{'f', 'L', 'a', 'C', 0x80U, 0x00U, 0x00U, 34U};
  out.push_back(static_cast<std::uint8_t>(FLAC_FRAMES >> 8U));
  out.push_back(static_cast<std::uint8_t>(FLAC_FRAMES & 0xFFU));
  out.push_back(static_cast<std::uint8_t>(FLAC_FRAMES >> 8U));
  out.push_back(static_cast<std::uint8_t>(FLAC_FRAMES & 0xFFU));
  out.insert(out.end(), 6, 0x00U);  // min/max frame size unknown

  const std::uint64_t packed = (static_cast<std::uint64_t>(FLAC_SAMPLE_RATE) << 44U) |
                               (0ULL << 41U) | (15ULL << 36U) |
                               static_cast<std::uint64_t>(FLAC_FRAMES);
  for (int shift = 56; shift >= 0; shift -= 8) {
    out.push_back(static_cast<std::uint8_t>((packed >> static_cast<unsigned>(shift)) & 0xFFU));
  }
  out.insert(out.end(), 16, 0x00U);  // MD5 unset

  std::vector<std::uint8_t> frame{
      0xFFU, 0xF8U,  // sync + fixed blocksize
      0x86U,         // blocksize=256 (0x8), sample rate=24kHz (0x6)
      0x08U,         // mono (0x0), 16-bit (0x4 << 1), reserved=0
      0x00U,         // frame 0
  };
  frame.push_back(computeFlacCrc8(frame));
  frame.push_back(0x02U);  // VERBATIM subframe, no wasted bits
  for (std::uint16_t idx = 0; idx < FLAC_FRAMES; ++idx) {
    const double phase = (2.0 * PI_DOUBLE * TEST_TONE_HZ * static_cast<double>(idx)) /
                         static_cast<double>(FLAC_SAMPLE_RATE);
    const auto sample = static_cast<std::int16_t>(
        std::lrint(std::sin(phase) * TEST_TONE_AMPLITUDE * INT16_SCALE_FLOAT));
    const auto raw = static_cast<std::uint16_t>(sample);
    frame.push_back(static_cast<std::uint8_t>((raw >> 8U) & 0xFFU));
    frame.push_back(static_cast<std::uint8_t>(raw & 0xFFU));
  }
  const std::uint16_t crc16 = computeFlacCrc16(frame);
  frame.push_back(static_cast<std::uint8_t>((crc16 >> 8U) & 0xFFU));
  frame.push_back(static_cast<std::uint8_t>(crc16 & 0xFFU));
  out.insert(out.end(), frame.begin(), frame.end());
  return out;
}

// 4 valid MPEG-1 Layer III frames (48 kHz mono, 48 kbps, 144 B/frame = 576 B) with non-zero
// MDCT spectral lines so dr_mp3 decodes 4608 stereo frames with audible non-zero energy.
std::vector<std::uint8_t> synthesizeValidTestMp3() {
  constexpr std::size_t MP3_FRAME_BYTES = 144;
  constexpr std::array<std::uint8_t, 24> FRAME_PREFIX_EVEN{
      0xFFU, 0xFBU, 0x34U, 0xC0U, 0x00U, 0x00U, 0x00U, 0x24U, 0x05U, 0x88U, 0x00U, 0x80U,
      0x1EU, 0x00U, 0x04U, 0x80U, 0xB1U, 0x00U, 0x10U, 0x03U, 0xC0U, 0x01U, 0x00U, 0x80U,
  };
  constexpr std::array<std::uint8_t, 24> FRAME_PREFIX_ODD{
      0xFFU, 0xFBU, 0x34U, 0xC0U, 0x00U, 0x00U, 0x00U, 0x24U, 0x05U, 0x88U, 0x00U, 0x80U,
      0x1EU, 0x00U, 0x04U, 0x80U, 0xB1U, 0x00U, 0x10U, 0x03U, 0xC0U, 0x19U, 0x8CU, 0xC0U,
  };
  std::vector<std::uint8_t> mp3;
  mp3.reserve(MP3_FRAME_BYTES * 4);
  for (int idx = 0; idx < 4; ++idx) {
    const auto& prefix = (idx % 2 == 0) ? FRAME_PREFIX_EVEN : FRAME_PREFIX_ODD;
    mp3.insert(mp3.end(), prefix.begin(), prefix.end());
    mp3.insert(mp3.end(), MP3_FRAME_BYTES - prefix.size(), 0x00U);
  }
  return mp3;
}

// Minimal valid Ogg Vorbis I stream (244 bytes, 48 kHz mono, 6 audio packets) with non-zero
// floor1 + VQ residue so stb_vorbis decodes 640 stereo frames with non-zero waveform energy.
const std::array<std::uint8_t, 244> VALID_TEST_OGG_VORBIS{
    0x4FU, 0x67U, 0x67U, 0x53U, 0x00U, 0x02U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x53U, 0x59U,
    0x4CU, 0x45U, 0x00U, 0x00U, 0x00U, 0x00U, 0x5DU, 0x96U, 0x6BU, 0xC5U, 0x01U, 0x1EU, 0x01U, 0x76U, 0x6FU, 0x72U,
    0x62U, 0x69U, 0x73U, 0x00U, 0x00U, 0x00U, 0x00U, 0x01U, 0x80U, 0xBBU, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U,
    0x00U, 0xFAU, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x88U, 0x01U, 0x4FU, 0x67U, 0x67U, 0x53U, 0x00U, 0x00U,
    0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x53U, 0x59U, 0x4CU, 0x45U, 0x01U, 0x00U, 0x00U, 0x00U,
    0x29U, 0xDCU, 0x0DU, 0x6DU, 0x02U, 0x1BU, 0x49U, 0x03U, 0x76U, 0x6FU, 0x72U, 0x62U, 0x69U, 0x73U, 0x0BU, 0x00U,
    0x00U, 0x00U, 0x65U, 0x6CU, 0x79U, 0x73U, 0x69U, 0x61U, 0x2DU, 0x74U, 0x65U, 0x73U, 0x74U, 0x00U, 0x00U, 0x00U,
    0x00U, 0x01U, 0x05U, 0x76U, 0x6FU, 0x72U, 0x62U, 0x69U, 0x73U, 0x01U, 0x42U, 0x43U, 0x56U, 0x01U, 0x00U, 0x02U,
    0x00U, 0x00U, 0x00U, 0x00U, 0x42U, 0x43U, 0x56U, 0x02U, 0x00U, 0x04U, 0x00U, 0x00U, 0x84U, 0x10U, 0x42U, 0x04U,
    0x00U, 0x00U, 0x8AU, 0x07U, 0x00U, 0x80U, 0x8AU, 0x01U, 0x01U, 0x00U, 0x00U, 0x20U, 0x00U, 0x00U, 0x40U, 0x00U,
    0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x02U, 0x00U, 0xC0U, 0x00U, 0x00U, 0x00U, 0x00U, 0x10U, 0x01U, 0x00U, 0x00U,
    0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x02U, 0x4FU, 0x67U, 0x67U, 0x53U, 0x00U,
    0x04U, 0x80U, 0x02U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x00U, 0x53U, 0x59U, 0x4CU, 0x45U, 0x02U, 0x00U, 0x00U,
    0x00U, 0xD2U, 0x33U, 0x6DU, 0x64U, 0x06U, 0x04U, 0x04U, 0x04U, 0x04U, 0x04U, 0x04U, 0x72U, 0x73U, 0xF3U, 0x0FU,
    0x72U, 0x73U, 0x03U, 0x00U, 0x72U, 0x73U, 0xF3U, 0x0FU, 0x72U, 0x73U, 0x03U, 0x00U, 0x72U, 0x73U, 0xF3U, 0x0FU,
    0x72U, 0x73U, 0x03U, 0x00U,
};

struct WaveformStats {
  float rms = 0.0f;
  float peak = 0.0f;
};

WaveformStats measureWaveform(const elysia::audio::DecodedAudioBuffer& audio) {
  double sumSq = 0.0;
  float peak = 0.0f;
  for (float sample : audio.stereoSamples) {
    sumSq += static_cast<double>(sample) * sample;
    peak = std::max(peak, std::abs(sample));
  }
  const float rms = audio.stereoSamples.empty()
                        ? 0.0f
                        : static_cast<float>(std::sqrt(sumSq / static_cast<double>(audio.stereoSamples.size())));
  return {rms, peak};
}

void testSha1Base64AndAuth() {
  // RFC 6455 section 1.3 normative handshake vector.
  const std::string seed = "dGhlIHNhbXBsZSBub25jZQ==258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  const auto digest = elysia::common::computeSha1(seed);
  const std::string accept = elysia::common::encodeBase64(digest);
  assertCondition(accept == "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", "RFC 6455 Sec-WebSocket-Accept vector");

  const auto roundTrip = elysia::common::decodeBase64(accept);
  assertCondition(roundTrip.has_value() && roundTrip->size() == elysia::common::SHA1_DIGEST_BYTES,
                  "Base64 decode round-trip length");
  assertCondition(!elysia::common::decodeBase64("not!valid").has_value(),
                  "Base64 rejects invalid characters");

  assertCondition(elysia::common::hasValidBearerToken("Bearer secret-token-123", "secret-token-123"),
                  "Bearer valid token matches");
  assertCondition(elysia::common::hasValidBearerToken("bearer secret-token-123", "secret-token-123"),
                  "Bearer case-insensitive scheme matches");
  assertCondition(!elysia::common::hasValidBearerToken("Bearer wrong-token", "secret-token-123"),
                  "Bearer wrong token rejected");
  assertCondition(!elysia::common::hasValidBearerToken("Bearer ", ""),
                  "Empty expected token fails closed");
}

void testJsonAndRpc() {
  const auto parsed = elysia::common::parseJson(
      R"({"jsonrpc":"2.0","id":42,"method":"player.volume","params":{"channel":"tts","volume":35}})");
  assertCondition(parsed.hasValue() && parsed.value->isObject(), "JSON object parse");
  assertCondition(parsed.value->findField("id")->asInt64() == EXPECTED_JSON_ID,
                  "JSON int64 extraction");

  const auto rpcOutcome = elysia::common::parseJsonRpcRequest(
      R"({"jsonrpc":"2.0","id":"req-1","method":"system.ping"})");
  assertCondition(rpcOutcome.hasRequest() && rpcOutcome.request->method == "system.ping",
                  "JSON-RPC 2.0 request parsing");

  const auto badRpc = elysia::common::parseJsonRpcRequest(R"({"jsonrpc":"1.0","id":1,"method":"x"})");
  assertCondition(!badRpc.hasRequest() && badRpc.errorResponseJson.has_value(),
                  "JSON-RPC 1.0 rejected");
}

void testPathGuardTraversalAndPrefixSpoofing() {
  const auto tempBase = std::filesystem::temp_directory_path() / "elysia_path_guard_test";
  const auto allowedDir = tempBase / "music";
  const auto siblingDir = tempBase / "music-evil";
  std::error_code ec;
  std::filesystem::remove_all(tempBase, ec);
  std::filesystem::create_directories(allowedDir, ec);
  std::filesystem::create_directories(siblingDir, ec);

  const auto safeFile = allowedDir / "clip.wav";
  const auto evilFile = siblingDir / "secret.wav";
  {
    std::ofstream outSafe(safeFile, std::ios::binary);
    outSafe << "RIFF";
    std::ofstream outEvil(evilFile, std::ios::binary);
    outEvil << "RIFF";
  }

  const auto toFileUrl = [](const std::filesystem::path& filePath) {
    std::string generic = filePath.generic_string();
    if (!generic.empty() && generic.front() != '/') {
      generic.insert(generic.begin(), '/');
    }
    return "file://" + generic;
  };

  const std::vector<std::filesystem::path> roots{allowedDir};
  const auto allowedResult = elysia::common::resolveControlledFileUrl(toFileUrl(safeFile), roots);
  assertCondition(allowedResult.hasResolvedPath(), "Controlled file:// inside root allowed");

  const auto spoofResult = elysia::common::resolveControlledFileUrl(toFileUrl(evilFile), roots);
  assertCondition(!spoofResult.hasResolvedPath(), "Prefix-spoof sibling directory rejected");

  const std::string traversalUrl = toFileUrl(allowedDir) + "/../music-evil/secret.wav";
  assertCondition(!elysia::common::resolveControlledFileUrl(traversalUrl, roots).hasResolvedPath(),
                  "Raw '..' traversal rejected");

  const std::string encodedTraversalUrl = toFileUrl(allowedDir) + "/%2e%2e/music-evil/secret.wav";
  assertCondition(
      !elysia::common::resolveControlledFileUrl(encodedTraversalUrl, roots).hasResolvedPath(),
      "Percent-encoded '..' traversal rejected");

  assertCondition(!elysia::common::resolveControlledFileUrl(toFileUrl(safeFile), {}).hasResolvedPath(),
                  "Empty whitelist fails closed");

  std::filesystem::remove_all(tempBase, ec);
}

void testWavDecodeAndDualBusIsolation() {
  const auto wavBytes = synthesizeMonoSineWav(TEST_WAV_FRAMES, TEST_TONE_AMPLITUDE);
  const auto decoded = elysia::audio::decodeWavBytes(wavBytes);
  assertCondition(decoded.hasAudio(), "Synthetic mono 16-bit WAV decodes cleanly");
  assertCondition(decoded.audio->getFrameCount() == TEST_WAV_FRAMES, "WAV frame count preserved");
  assertCondition(decoded.audio->durationMs == EXPECTED_WAV_DURATION_MS,
                  "WAV duration computed accurately");

  elysia::audio::AudioBus musicBus(elysia::audio::AudioBusId::Music);
  elysia::audio::AudioBus voiceBus(elysia::audio::AudioBusId::Voice);
  musicBus.startTrack(*decoded.audio, "BGM", "inline://bgm", 0);
  voiceBus.startTrack(*decoded.audio, "TTS", "inline://tts", 0);
  voiceBus.pauseTrack();

  std::vector<float> mixBuffer(TEST_MIX_BLOCK_FRAMES * elysia::audio::MIX_CHANNEL_COUNT, 0.0f);
  musicBus.mixIntoBuffer(mixBuffer.data(), TEST_MIX_BLOCK_FRAMES);
  voiceBus.mixIntoBuffer(mixBuffer.data(), TEST_MIX_BLOCK_FRAMES);

  assertCondition(musicBus.getLatestLevel().rms > EXPECTED_SINE_RMS_MIN &&
                      musicBus.getLatestLevel().rms < EXPECTED_SINE_RMS_MAX,
                  "Music bus RMS reflects active sine amplitude");
  assertCondition(voiceBus.getLatestLevel().rms == 0.0f && voiceBus.getLatestLevel().peak == 0.0f,
                  "Paused voice bus stays silent while music plays");

  const auto stopNotice = voiceBus.stopTrack();
  assertCondition(stopNotice.has_value() && stopNotice->reason == "stopped",
                  "Stopping voice bus emits stopped notice");
  assertCondition(musicBus.getStatusSnapshot().isPlaying,
                  "Stopping voice bus does not disturb music bus");
}

void testThreadSafeQueue() {
  elysia::common::ThreadSafeQueue<int> queue(TEST_QUEUE_CAPACITY);
  assertCondition(!queue.isClosed(), "New queue starts open");
  assertCondition(queue.enqueue(TEST_QUEUE_ITEM_FIRST) == elysia::common::QueuePushStatus::Enqueued,
                  "Queue accepts first bounded item");
  assertCondition(
      queue.enqueue(TEST_QUEUE_ITEM_SECOND) == elysia::common::QueuePushStatus::Enqueued,
      "Queue accepts second bounded item");
  assertCondition(queue.enqueue(TEST_QUEUE_ITEM_THIRD) == elysia::common::QueuePushStatus::Full,
                  "Queue reports Full at capacity");

  queue.enqueueDropOldest(TEST_QUEUE_ITEM_THIRD);
  assertCondition(queue.tryDequeue() == TEST_QUEUE_ITEM_SECOND,
                  "enqueueDropOldest evicts oldest element");
  assertCondition(queue.tryDequeue() == TEST_QUEUE_ITEM_THIRD,
                  "enqueueDropOldest preserves newest element");
  assertCondition(!queue.tryDequeue().has_value(), "Empty queue tryDequeue returns nullopt");

  std::optional<int> asyncItem;
  std::thread consumer([&queue, &asyncItem]() { asyncItem = queue.waitDequeue(); });
  assertCondition(
      queue.enqueue(TEST_QUEUE_ITEM_ASYNC) == elysia::common::QueuePushStatus::Enqueued,
      "Producer wakes blocked waitDequeue consumer");
  consumer.join();
  assertCondition(asyncItem == TEST_QUEUE_ITEM_ASYNC, "Blocked consumer receives produced item");

  std::optional<int> closedItem = TEST_QUEUE_ITEM_FIRST;
  std::thread closingConsumer([&queue, &closedItem]() { closedItem = queue.waitDequeue(); });
  queue.close();
  closingConsumer.join();
  assertCondition(queue.isClosed() && !closedItem.has_value(),
                  "close() wakes blocked consumer with nullopt");
  assertCondition(queue.enqueue(TEST_QUEUE_ITEM_FIRST) == elysia::common::QueuePushStatus::Closed,
                  "Closed queue rejects subsequent enqueue");
}

void testCliOptionParsing() {
  constexpr std::array<const char*, 6> VALID_ARGS{
      "elysia-audio-executor", "--port", "19277", "--token", "tok123", "--null-audio"};
  const auto parsed =
      elysia::audio::parseCliOptions(static_cast<int>(VALID_ARGS.size()), VALID_ARGS.data());
  assertCondition(parsed.hasOptions() &&
                      parsed.options->port == elysia::audio::DEFAULT_AUDIO_EXECUTOR_PORT &&
                      parsed.options->isNullAudio,
                  "CLI valid options parsed");

  constexpr std::array<const char*, 5> BAD_PORT_ARGS{
      "elysia-audio-executor", "--port", "99999", "--token", "tok123"};
  assertCondition(!elysia::audio::parseCliOptions(static_cast<int>(BAD_PORT_ARGS.size()),
                                                  BAD_PORT_ARGS.data())
                       .hasOptions(),
                  "CLI out-of-range port rejected");
}

void testMultiFormatDecodersAndMalformedInputs() {
  // 1. Raw PCM16 resampling (24 kHz mono -> 48 kHz stereo)
  std::vector<std::uint8_t> pcmBytes;
  pcmBytes.reserve(240 * sizeof(std::int16_t));
  for (std::size_t idx = 0; idx < 240; ++idx) {
    const double phase = (2.0 * PI_DOUBLE * TEST_TONE_HZ * static_cast<double>(idx)) / 24000.0;
    const auto sample = static_cast<std::int16_t>(
        std::lrint(std::sin(phase) * TEST_TONE_AMPLITUDE * INT16_SCALE_FLOAT));
    appendUint16Le(pcmBytes, static_cast<std::uint16_t>(sample));
  }
  const auto pcmResult = elysia::audio::decodeAudioPayload(pcmBytes, "pcm", 24000, 1);
  assertCondition(pcmResult.hasAudio() &&
                      pcmResult.audio->sampleRateHz == elysia::audio::MIX_SAMPLE_RATE_HZ &&
                      pcmResult.audio->getFrameCount() == 480 &&
                      measureWaveform(*pcmResult.audio).rms > 0.2f,
                  "Raw PCM16 24kHz mono resamples to 48kHz stereo with non-zero energy");

#ifdef ELYSIA_HAS_MINIAUDIO
  // 2. FLAC (24 kHz mono -> auto-resampled to 48 kHz stereo)
  const auto flacBytes = synthesizeMonoSineFlac24k();
  const auto flacResult = elysia::audio::decodeAudioPayload(flacBytes, "flac", 48000, 2);
  assertCondition(flacResult.hasAudio(), "FLAC memory decode succeeds");
  if (flacResult.hasAudio()) {
    const auto stats = measureWaveform(*flacResult.audio);
    assertCondition(flacResult.audio->sampleRateHz == elysia::audio::MIX_SAMPLE_RATE_HZ &&
                        flacResult.audio->getFrameCount() == 512 &&
                        flacResult.audio->stereoSamples.size() == 512 * elysia::audio::MIX_CHANNEL_COUNT &&
                        stats.rms > 0.25f && stats.peak > 0.40f,
                    "FLAC decoded to 48kHz stereo with expected sine amplitude");
  }
  const auto flacAuto = elysia::audio::decodeAudioPayload(flacBytes, "", 48000, 2);
  assertCondition(flacAuto.hasAudio() && flacAuto.audio->getFrameCount() == 512,
                  "FLAC auto-detect decode succeeds");

  // 3. MP3 (MPEG-1 Layer III 48 kHz mono -> 48 kHz stereo)
  const auto mp3Bytes = synthesizeValidTestMp3();
  const auto mp3Result = elysia::audio::decodeAudioPayload(mp3Bytes, "mp3", 48000, 2);
  assertCondition(mp3Result.hasAudio(), "MP3 memory decode succeeds");
  if (mp3Result.hasAudio()) {
    const auto stats = measureWaveform(*mp3Result.audio);
    assertCondition(mp3Result.audio->sampleRateHz == elysia::audio::MIX_SAMPLE_RATE_HZ &&
                        mp3Result.audio->getFrameCount() == 4608 &&
                        mp3Result.audio->stereoSamples.size() == 4608 * elysia::audio::MIX_CHANNEL_COUNT &&
                        stats.rms > 0.05f && stats.peak > 0.10f,
                    "MP3 decoded to 48kHz stereo with non-zero waveform");
  }
  const auto mp3Auto = elysia::audio::decodeAudioPayload(mp3Bytes, "", 48000, 2);
  assertCondition(mp3Auto.hasAudio() && mp3Auto.audio->getFrameCount() == 4608,
                  "MP3 auto-detect decode succeeds");

  // 4. OGG Vorbis (via stb_vorbis)
  const auto oggResult = elysia::audio::decodeAudioPayload(VALID_TEST_OGG_VORBIS, "ogg", 48000, 2);
  assertCondition(oggResult.hasAudio(), "OGG Vorbis memory decode succeeds");
  if (oggResult.hasAudio()) {
    const auto stats = measureWaveform(*oggResult.audio);
    assertCondition(oggResult.audio->sampleRateHz == elysia::audio::MIX_SAMPLE_RATE_HZ &&
                        oggResult.audio->getFrameCount() == 640 &&
                        oggResult.audio->stereoSamples.size() == 640 * elysia::audio::MIX_CHANNEL_COUNT &&
                        stats.rms > 0.05f && stats.peak > 0.10f,
                    "OGG Vorbis decoded to 48kHz stereo with non-zero waveform");
  }
  const auto oggAuto = elysia::audio::decodeAudioPayload(VALID_TEST_OGG_VORBIS, "", 48000, 2);
  assertCondition(oggAuto.hasAudio() && oggAuto.audio->getFrameCount() == 640,
                  "OGG Vorbis auto-detect decode succeeds");

  // 5. File-based decoding (including non-ASCII UTF-8 filename for Windows VFS path check)
  const auto tempDir = std::filesystem::temp_directory_path() / "elysia_decoder_files_test";
  std::error_code ec;
  std::filesystem::remove_all(tempDir, ec);
  std::filesystem::create_directories(tempDir, ec);

  const auto writeFile = [](const std::filesystem::path& p, std::span<const std::uint8_t> bytes) {
    std::ofstream f(p, std::ios::binary);
    f.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
  };
  const auto flacPath = tempDir / "tone.flac";
  const auto mp3Path = tempDir / "tone.mp3";
  const auto oggPath = tempDir / std::filesystem::path(u8"测试音轨.ogg");
  const auto pcmPath = tempDir / "tone.pcm";
  writeFile(flacPath, flacBytes);
  writeFile(mp3Path, mp3Bytes);
  writeFile(oggPath, VALID_TEST_OGG_VORBIS);
  writeFile(pcmPath, pcmBytes);

  assertCondition(elysia::audio::decodeAudioFile(flacPath, "", 48000, 2).hasAudio(),
                  "decodeAudioFile decodes .flac from disk");
  assertCondition(elysia::audio::decodeAudioFile(mp3Path, "", 48000, 2).hasAudio(),
                  "decodeAudioFile decodes .mp3 from disk");
  assertCondition(elysia::audio::decodeAudioFile(oggPath, "ogg", 48000, 2).hasAudio(),
                  "decodeAudioFile decodes non-ASCII .ogg with explicit format hint");
  assertCondition(elysia::audio::decodeAudioFile(oggPath, "", 48000, 2).hasAudio(),
                  "decodeAudioFile decodes non-ASCII .ogg with auto-detect");
  assertCondition(elysia::audio::decodeAudioFile(pcmPath, "", 24000, 1).hasAudio(),
                  "decodeAudioFile decodes .pcm from disk");

  std::filesystem::remove_all(tempDir, ec);

  // 6. Malformed / truncated / garbage packets must safely fail without crashing
  const std::vector<std::uint8_t> garbage{'N', 'O', 'T', '_', 'A', 'U', 'D', 'I', 'O', 0x13U, 0x37U};
  assertCondition(!elysia::audio::decodeAudioPayload(garbage, "", 48000, 2).hasAudio(),
                  "Garbage bytes rejected safely");
  assertCondition(!elysia::audio::decodeAudioPayload(garbage, "mp3", 48000, 2).hasAudio(),
                  "Garbage MP3 rejected safely");
  assertCondition(!elysia::audio::decodeAudioPayload(garbage, "flac", 48000, 2).hasAudio(),
                  "Garbage FLAC rejected safely");
  assertCondition(!elysia::audio::decodeAudioPayload(garbage, "ogg", 48000, 2).hasAudio(),
                  "Garbage OGG rejected safely");

  const std::span<const std::uint8_t> truncatedFlac(flacBytes.data(), 30);
  assertCondition(!elysia::audio::decodeAudioPayload(truncatedFlac, "flac", 48000, 2).hasAudio(),
                  "Truncated FLAC rejected safely");
  const std::span<const std::uint8_t> truncatedMp3(mp3Bytes.data(), 12);
  assertCondition(!elysia::audio::decodeAudioPayload(truncatedMp3, "mp3", 48000, 2).hasAudio(),
                  "Truncated MP3 rejected safely");
  const std::span<const std::uint8_t> truncatedOgg(VALID_TEST_OGG_VORBIS.data(), 48);
  assertCondition(!elysia::audio::decodeAudioPayload(truncatedOgg, "ogg", 48000, 2).hasAudio(),
                  "Truncated OGG rejected safely");
  assertCondition(!elysia::audio::decodeAudioPayload(mp3Bytes, "midi", 48000, 2).hasAudio(),
                  "Unsupported format hint rejected safely");
#endif
}

void testAudioBackendsAndNullAudio() {
  // --null-audio must always create NullAudioBackend
  auto nullBackend = elysia::audio::createAudioOutputBackend(/*isNullAudio=*/true);
  assertCondition(nullBackend != nullptr && nullBackend->getBackendName() == "null-audio",
                  "createAudioOutputBackend(true) always returns null-audio");
  std::atomic<int> nullCallbackCount{0};
  const std::string nullStartErr = nullBackend->start(
      [&nullCallbackCount](float* /*stereo*/, std::size_t frameCount) {
        if (frameCount > 0) {
          nullCallbackCount.fetch_add(1, std::memory_order_relaxed);
        }
      });
  assertCondition(nullStartErr.empty(), "NullAudioBackend starts cleanly");
  for (int waitIdx = 0; waitIdx < 30 && nullCallbackCount.load(std::memory_order_relaxed) == 0;
       ++waitIdx) {
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  assertCondition(nullCallbackCount.load(std::memory_order_relaxed) > 0,
                  "NullAudioBackend invokes render callback");
  nullBackend->stop();

#ifdef ELYSIA_HAS_MINIAUDIO
  auto defaultBackend = elysia::audio::createAudioOutputBackend(/*isNullAudio=*/false);
  assertCondition(defaultBackend != nullptr && defaultBackend->getBackendName() == "miniaudio",
                  "createAudioOutputBackend(false) returns real miniaudio backend");

  elysia::audio::MiniaudioBackend maBackend;
  const auto devices = maBackend.listDevices();
  assertCondition(!devices.empty() && devices[0].id == "default" && devices[0].isDefault,
                  "MiniaudioBackend::listDevices returns default sentinel first");
  assertCondition(maBackend.selectDevice("default").empty(),
                  "MiniaudioBackend::selectDevice('default') succeeds");
  assertCondition(!maBackend.selectDevice("nonexistent-audio-endpoint-xyz").empty(),
                  "MiniaudioBackend::selectDevice rejects unknown device id");

  std::atomic<int> maCallbackCount{0};
  const std::string maStartErr = maBackend.start(
      [&maCallbackCount](float* /*stereo*/, std::size_t frameCount) {
        if (frameCount > 0) {
          maCallbackCount.fetch_add(1, std::memory_order_relaxed);
        }
      });
  assertCondition(maStartErr.empty(), "MiniaudioBackend starts cleanly (hardware or null fallback)");
  for (int waitIdx = 0; waitIdx < 60 && maCallbackCount.load(std::memory_order_relaxed) == 0;
       ++waitIdx) {
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  assertCondition(maCallbackCount.load(std::memory_order_relaxed) > 0,
                  "MiniaudioBackend invokes real-time render callback");

  // Exercise asynchronous hot-unplug fallback recovery path without deadlock/crash
  maBackend.requestFallbackRecovery();
  std::this_thread::sleep_for(std::chrono::milliseconds(80));
  maBackend.stop();
#endif
}

#ifdef _WIN32
using TestSocket = SOCKET;
constexpr TestSocket INVALID_TEST_SOCKET = INVALID_SOCKET;
void closeTestSocket(TestSocket s) noexcept {
  if (s != INVALID_TEST_SOCKET) {
    closesocket(s);
  }
}
#else
using TestSocket = int;
constexpr TestSocket INVALID_TEST_SOCKET = -1;
void closeTestSocket(TestSocket s) noexcept {
  if (s != INVALID_TEST_SOCKET) {
    close(s);
  }
}
#endif

TestSocket connectLoopbackSocket(std::uint16_t port) {
  const TestSocket sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (sock == INVALID_TEST_SOCKET) {
    return INVALID_TEST_SOCKET;
  }
#ifdef _WIN32
  const DWORD timeoutMs = 2000;
  setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeoutMs),
             sizeof(timeoutMs));
  setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&timeoutMs),
             sizeof(timeoutMs));
#else
  timeval tv{};
  tv.tv_sec = 2;
  setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
#endif
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(port);
  inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
  if (connect(sock, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
    closeTestSocket(sock);
    return INVALID_TEST_SOCKET;
  }
  return sock;
}

std::string performRawWsUpgrade(TestSocket sock, std::string_view token) {
  const std::string req =
      "GET / HTTP/1.1\r\n"
      "Host: 127.0.0.1\r\n"
      "Upgrade: websocket\r\n"
      "Connection: Upgrade\r\n"
      "Sec-WebSocket-Version: 13\r\n"
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
      "Authorization: Bearer " +
      std::string(token) + "\r\n\r\n";
  if (send(sock, req.data(), static_cast<int>(req.size()), 0) <= 0) {
    return {};
  }
  std::string resp;
  std::array<char, 512> buf{};
  while (resp.find("\r\n\r\n") == std::string::npos && resp.size() < 4096) {
    const auto n = recv(sock, buf.data(), static_cast<int>(buf.size()), 0);
    if (n <= 0) {
      break;
    }
    resp.append(buf.data(), static_cast<std::size_t>(n));
  }
  return resp;
}

void testWsServerConcurrencyLimitAndIdleTimeout() {
  constexpr std::string_view TEST_TOKEN = "unit-test-ws-secret";
  {
    elysia::common::WsServerConfig cfg{};
    cfg.port = 0;
    cfg.expectedBearerToken = std::string(TEST_TOKEN);
    elysia::common::WsServer server(cfg);
    assertCondition(server.start().empty(), "WsServer starts for concurrency limit test");
    const std::uint16_t port = server.getBoundPort();

    std::vector<TestSocket> sockets;
    sockets.reserve(elysia::common::MAX_CONCURRENT_CLIENTS);
    bool isAllAccepted = true;
    for (std::size_t idx = 0; idx < elysia::common::MAX_CONCURRENT_CLIENTS; ++idx) {
      const TestSocket sock = connectLoopbackSocket(port);
      if (sock == INVALID_TEST_SOCKET) {
        isAllAccepted = false;
        break;
      }
      const std::string reply = performRawWsUpgrade(sock, TEST_TOKEN);
      if (reply.find("HTTP/1.1 101 ") != 0) {
        isAllAccepted = false;
        closeTestSocket(sock);
        break;
      }
      sockets.push_back(sock);
    }
    assertCondition(isAllAccepted && sockets.size() == elysia::common::MAX_CONCURRENT_CLIENTS,
                    "WsServer accepts up to MAX_CONCURRENT_CLIENTS (16) connections");

    for (int waitIdx = 0;
         waitIdx < 50 && server.getClientCount() < elysia::common::MAX_CONCURRENT_CLIENTS;
         ++waitIdx) {
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    assertCondition(server.getClientCount() == elysia::common::MAX_CONCURRENT_CLIENTS,
                    "WsServer reports 16 authenticated clients");

    // 17th client must be rejected with HTTP 503 Service Unavailable
    const TestSocket overflowSock = connectLoopbackSocket(port);
    assertCondition(overflowSock != INVALID_TEST_SOCKET, "17th client connects to receive 503");
    if (overflowSock != INVALID_TEST_SOCKET) {
      const std::string overflowReply = performRawWsUpgrade(overflowSock, TEST_TOKEN);
      assertCondition(overflowReply.find("HTTP/1.1 503 ") == 0,
                      "17th WS client beyond MAX_CONCURRENT_CLIENTS rejected with HTTP 503");
      closeTestSocket(overflowSock);
    }

    // Closing one active client frees a slot for a new connection
    closeTestSocket(sockets.back());
    sockets.pop_back();
    for (int waitIdx = 0;
         waitIdx < 50 && server.getClientCount() >= elysia::common::MAX_CONCURRENT_CLIENTS;
         ++waitIdx) {
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    const TestSocket replacementSock = connectLoopbackSocket(port);
    assertCondition(replacementSock != INVALID_TEST_SOCKET &&
                        performRawWsUpgrade(replacementSock, TEST_TOKEN).find("HTTP/1.1 101 ") == 0,
                    "WsServer accepts new connection after an existing client disconnects");
    if (replacementSock != INVALID_TEST_SOCKET) {
      sockets.push_back(replacementSock);
    }

    // Graceful stop must wake all 16 idle clients promptly without waiting for 90s SO_RCVTIMEO
    const auto stopStart = std::chrono::steady_clock::now();
    server.stop();
    const auto stopMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                            std::chrono::steady_clock::now() - stopStart)
                            .count();
    assertCondition(stopMs < 2500, "WsServer::stop() completes promptly with active idle clients");

    for (TestSocket s : sockets) {
      closeTestSocket(s);
    }
  }

  // Verify idle recv timeout actively evicts silent zombie sessions
  {
    elysia::common::WsServerConfig idleCfg{};
    idleCfg.port = 0;
    idleCfg.expectedBearerToken = std::string(TEST_TOKEN);
    idleCfg.idleRecvTimeoutMs = 200;
    elysia::common::WsServer idleServer(idleCfg);
    assertCondition(idleServer.start().empty(), "WsServer starts for idle timeout eviction test");

    const TestSocket zombieSock = connectLoopbackSocket(idleServer.getBoundPort());
    assertCondition(zombieSock != INVALID_TEST_SOCKET &&
                        performRawWsUpgrade(zombieSock, TEST_TOKEN).find("HTTP/1.1 101 ") == 0,
                    "Silent client upgrades before idle timeout test");
    for (int waitIdx = 0; waitIdx < 30 && idleServer.getClientCount() == 0; ++waitIdx) {
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    assertCondition(idleServer.getClientCount() == 1, "Idle server registered upgraded client");

    for (int waitIdx = 0; waitIdx < 80 && idleServer.getClientCount() > 0; ++waitIdx) {
      std::this_thread::sleep_for(std::chrono::milliseconds(25));
    }
    assertCondition(idleServer.getClientCount() == 0,
                    "WsServer evicts silent zombie client after idle SO_RCVTIMEO");
    closeTestSocket(zombieSock);
    idleServer.stop();
  }
}

void testHelloDriverStatusAndMonotonicPlaybackIds() {
  std::vector<elysia::audio::BusEndedNotice> endedNotices;
  elysia::audio::AudioNotificationSink sink{};
  sink.onEnded = [&endedNotices](const elysia::audio::BusEndedNotice& notice) {
    endedNotices.push_back(notice);
  };

  auto backend = elysia::audio::createAudioOutputBackend(true);
  elysia::audio::AudioEngine engine(std::move(backend), {}, std::move(sink));
  assertCondition(engine.start().empty(), "AudioEngine starts with NullAudioBackend");

  elysia::audio::AudioRpcHandler handler(engine, []() {});
  const auto helloResp = handler.handleTextMessage(
      1, R"({"jsonrpc":"2.0","id":1,"method":"system.hello","params":{}})");
  assertCondition(helloResp.replyText.has_value(), "system.hello produces JSON-RPC reply");
  if (helloResp.replyText.has_value()) {
    const auto parsed = elysia::common::parseJson(*helloResp.replyText);
    const auto* result = parsed.hasValue() ? parsed.value->findField("result") : nullptr;
    const auto* driverField = result != nullptr ? result->findField("driver") : nullptr;
    const auto* fallbackField = result != nullptr ? result->findField("isFallbackNull") : nullptr;
    assertCondition(driverField != nullptr && driverField->asString() == "Null",
                    "system.hello exposes active driver name");
    assertCondition(fallbackField != nullptr && fallbackField->asBool() == false,
                    "system.hello exposes isFallbackNull=false for explicit null-audio");
  }

  const auto wavBytes = synthesizeMonoSineWav(TEST_WAV_FRAMES, TEST_TONE_AMPLITUDE);
  const std::string wavB64 = elysia::common::encodeBase64(wavBytes);

  const auto play1Resp = handler.handleTextMessage(
      1,
      std::string(R"({"jsonrpc":"2.0","id":2,"method":"player.play","params":{"channel":"voice","format":"wav","audioBase64":")") +
          wavB64 + R"("}})");
  const auto stopResp = handler.handleTextMessage(
      1, R"({"jsonrpc":"2.0","id":3,"method":"player.stop","params":{"channel":"voice"}})");
  const auto play2Resp = handler.handleTextMessage(
      1,
      std::string(R"({"jsonrpc":"2.0","id":4,"method":"player.play","params":{"channel":"voice","format":"wav","audioBase64":")") +
          wavB64 + R"("}})");
  (void)stopResp;

  std::int64_t id1 = 0;
  std::int64_t id2 = 0;
  if (play1Resp.replyText.has_value()) {
    const auto parsed = elysia::common::parseJson(*play1Resp.replyText);
    const auto* result = parsed.hasValue() ? parsed.value->findField("result") : nullptr;
    const auto* pb = result != nullptr ? result->findField("playbackId") : nullptr;
    if (pb != nullptr && pb->asNumber().has_value()) id1 = static_cast<std::int64_t>(*pb->asNumber());
  }
  if (play2Resp.replyText.has_value()) {
    const auto parsed = elysia::common::parseJson(*play2Resp.replyText);
    const auto* result = parsed.hasValue() ? parsed.value->findField("result") : nullptr;
    const auto* pb = result != nullptr ? result->findField("playbackId") : nullptr;
    if (pb != nullptr && pb->asNumber().has_value()) id2 = static_cast<std::int64_t>(*pb->asNumber());
  }
  assertCondition(id1 >= 1 && id2 == id1 + 1,
                  "player.play allocates strictly monotonic playbackId across consecutive plays");

  for (int waitIdx = 0; waitIdx < 30 && endedNotices.empty(); ++waitIdx) {
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  assertCondition(!endedNotices.empty() && endedNotices.front().playbackId == static_cast<std::uint64_t>(id1),
                  "player.ended(stopped) carries the exact playbackId of the stopped track");

  const auto statusResp = handler.handleTextMessage(
      1, R"({"jsonrpc":"2.0","id":5,"method":"player.status","params":{}})");
  if (statusResp.replyText.has_value()) {
    const auto parsed = elysia::common::parseJson(*statusResp.replyText);
    const auto* result = parsed.hasValue() ? parsed.value->findField("result") : nullptr;
    const auto* driverField = result != nullptr ? result->findField("driver") : nullptr;
    assertCondition(driverField != nullptr && driverField->asString() == "Null",
                    "player.status exposes active driver status");
  }

  engine.stop();
}

#if defined(_WIN32) && defined(ELYSIA_HAS_OS_AAC_DECODER)
bool synthesizeRealAacM4aWithMediaFoundation(const std::filesystem::path& outputM4aPath) {
  const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  const bool shouldUninitCom = (comHr == S_OK || comHr == S_FALSE);
  if (FAILED(comHr) && comHr != RPC_E_CHANGED_MODE) {
    return false;
  }
  if (FAILED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET))) {
    if (shouldUninitCom) CoUninitialize();
    return false;
  }

  bool isOk = false;
  IMFSinkWriter* writer = nullptr;
  IMFMediaType* outType = nullptr;
  IMFMediaType* inType = nullptr;
  IMFSample* sample = nullptr;
  IMFMediaBuffer* mediaBuffer = nullptr;

  do {
    if (FAILED(MFCreateSinkWriterFromURL(outputM4aPath.c_str(), nullptr, nullptr, &writer)) ||
        writer == nullptr) {
      break;
    }

    if (FAILED(MFCreateMediaType(&outType)) || outType == nullptr) break;
    outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
    outType->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_AAC);
    outType->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
    outType->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, TEST_WAV_SAMPLE_RATE);
    outType->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2);
    outType->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 16000);
    outType->SetUINT32(MF_MT_AAC_PAYLOAD_TYPE, 0);

    DWORD streamIndex = 0;
    if (FAILED(writer->AddStream(outType, &streamIndex))) break;

    if (FAILED(MFCreateMediaType(&inType)) || inType == nullptr) break;
    inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
    inType->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
    inType->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
    inType->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, TEST_WAV_SAMPLE_RATE);
    inType->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2);
    inType->SetUINT32(MF_MT_AUDIO_BLOCK_ALIGNMENT, 4);
    inType->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, TEST_WAV_SAMPLE_RATE * 4);

    if (FAILED(writer->SetInputMediaType(streamIndex, inType, nullptr))) break;
    if (FAILED(writer->BeginWriting())) break;

    constexpr std::size_t AAC_TEST_FRAMES = 9600;  // 200 ms at 48 kHz
    const DWORD pcmByteLength = static_cast<DWORD>(AAC_TEST_FRAMES * 2 * sizeof(std::int16_t));
    if (FAILED(MFCreateMemoryBuffer(pcmByteLength, &mediaBuffer)) || mediaBuffer == nullptr) break;

    BYTE* rawPtr = nullptr;
    if (FAILED(mediaBuffer->Lock(&rawPtr, nullptr, nullptr)) || rawPtr == nullptr) break;
    auto* pcmOut = reinterpret_cast<std::int16_t*>(rawPtr);
    for (std::size_t idx = 0; idx < AAC_TEST_FRAMES; ++idx) {
      const double phase = (2.0 * PI_DOUBLE * TEST_TONE_HZ * static_cast<double>(idx)) /
                           static_cast<double>(TEST_WAV_SAMPLE_RATE);
      const auto sampleValue = static_cast<std::int16_t>(
          std::lrint(std::sin(phase) * TEST_TONE_AMPLITUDE * INT16_SCALE_FLOAT));
      pcmOut[idx * 2] = sampleValue;
      pcmOut[(idx * 2) + 1] = sampleValue;
    }
    mediaBuffer->Unlock();
    mediaBuffer->SetCurrentLength(pcmByteLength);

    if (FAILED(MFCreateSample(&sample)) || sample == nullptr) break;
    sample->AddBuffer(mediaBuffer);
    sample->SetSampleTime(0);
    sample->SetSampleDuration(2000000LL);  // 200 ms in 100-ns units

    if (FAILED(writer->WriteSample(streamIndex, sample))) break;
    if (FAILED(writer->Finalize())) break;
    isOk = true;
  } while (false);

  if (sample != nullptr) sample->Release();
  if (mediaBuffer != nullptr) mediaBuffer->Release();
  if (inType != nullptr) inType->Release();
  if (outType != nullptr) outType->Release();
  if (writer != nullptr) writer->Release();
  MFShutdown();
  if (shouldUninitCom) CoUninitialize();
  return isOk;
}
#endif

void testOsAacM4aAndDashM4sDecoding() {
  auto backend = elysia::audio::createAudioOutputBackend(true);
  elysia::audio::AudioEngine engine(std::move(backend), {}, {});
  assertCondition(engine.start().empty(), "AudioEngine starts for OS AAC feature check");
  elysia::audio::AudioRpcHandler handler(engine, []() {});
  const auto helloResp = handler.handleTextMessage(
      1, R"({"jsonrpc":"2.0","id":11,"method":"system.hello","params":{}})");
  assertCondition(helloResp.replyText.has_value(), "system.hello returns reply for feature check");
#ifdef ELYSIA_HAS_OS_AAC_DECODER
  if (helloResp.replyText.has_value()) {
    assertCondition(helloResp.replyText->find("\"aac-m4a\"") != std::string::npos,
                    "system.hello advertises aac-m4a feature when OS AAC decoder is compiled in");
  }
#endif
  engine.stop();

#if defined(_WIN32) && defined(ELYSIA_HAS_OS_AAC_DECODER)
  const auto tempDir = std::filesystem::temp_directory_path() / "elysia_mf_aac_m4s_test";
  std::error_code ec;
  std::filesystem::remove_all(tempDir, ec);
  std::filesystem::create_directories(tempDir, ec);

  const auto m4aPath = tempDir / "bilibili_track.m4a";
  const auto m4sPath = tempDir / "bilibili_dash_audio.m4s";
  const auto chineseM4sPath = tempDir / std::filesystem::path(u8"B站音频测试.m4s");

  const bool isEncoded = synthesizeRealAacM4aWithMediaFoundation(m4aPath);
  assertCondition(isEncoded, "Windows Media Foundation encodes synthetic AAC-LC .m4a test fixture");
  if (isEncoded) {
    std::filesystem::copy_file(m4aPath, m4sPath, std::filesystem::copy_options::overwrite_existing,
                               ec);
    std::filesystem::copy_file(m4aPath, chineseM4sPath,
                               std::filesystem::copy_options::overwrite_existing, ec);

    const auto m4aDecoded = elysia::audio::decodeAudioFile(m4aPath, "m4a", 48000, 2);
    assertCondition(m4aDecoded.hasAudio(), "decodeAudioFile decodes real .m4a via Media Foundation");
    if (m4aDecoded.hasAudio()) {
      const auto stats = measureWaveform(*m4aDecoded.audio);
      assertCondition(m4aDecoded.audio->sampleRateHz == elysia::audio::MIX_SAMPLE_RATE_HZ &&
                          m4aDecoded.audio->durationMs >= 150 && stats.rms > 0.15f &&
                          stats.peak > 0.30f,
                      "Decoded .m4a preserves canonical 48kHz stereo waveform and duration");
    }

    const auto m4sExplicit = elysia::audio::decodeAudioFile(m4sPath, "m4s", 48000, 2);
    assertCondition(m4sExplicit.hasAudio() && m4sExplicit.audio->durationMs >= 150,
                    "decodeAudioFile decodes Bilibili DASH .m4s with explicit m4s hint");

    const auto m4sAuto = elysia::audio::decodeAudioFile(m4sPath, "", 48000, 2);
    assertCondition(m4sAuto.hasAudio() && m4sAuto.audio->durationMs >= 150,
                    "decodeAudioFile auto-detects and decodes .m4s via ISO BMFF ftyp sniffing");

    const auto chineseM4s = elysia::audio::decodeAudioFile(chineseM4sPath, "", 48000, 2);
    assertCondition(chineseM4s.hasAudio() && chineseM4s.audio->durationMs >= 150,
                    "decodeAudioFile decodes non-ASCII Chinese filename .m4s on Windows");

    std::string ioErr;
    const auto rawBytes = elysia::audio::readBoundedAudioFile(m4aPath, ioErr);
    assertCondition(rawBytes.has_value(), "Read .m4a fixture bytes for in-memory decode");
    if (rawBytes.has_value()) {
      const auto memAuto = elysia::audio::decodeAudioPayload(*rawBytes, "", 48000, 2);
      assertCondition(memAuto.hasAudio() && memAuto.audio->durationMs >= 150 &&
                          measureWaveform(*memAuto.audio).rms > 0.15f,
                      "decodeAudioPayload decodes in-memory AAC/MP4 bytes via Media Foundation");
    }
  }

  const std::vector<std::uint8_t> corruptMp4{
      0x00U, 0x00U, 0x00U, 0x10U, 'f', 't', 'y', 'p', 'M', '4', 'A', ' ', 0xDEU, 0xADU, 0xBEU, 0xEFU};
  assertCondition(!elysia::audio::decodeAudioPayload(corruptMp4, "m4s", 48000, 2).hasAudio(),
                  "Corrupt ISO BMFF ftyp payload fails closed without crashing");

  std::filesystem::remove_all(tempDir, ec);
#endif
}

void writeSilentStereoWavFile(const std::filesystem::path& filePath, std::size_t durationSeconds) {
  const std::uint64_t totalFrames =
      static_cast<std::uint64_t>(TEST_WAV_SAMPLE_RATE) * durationSeconds;
  const std::uint64_t totalDataBytes = totalFrames * WAV_STEREO_PCM16_FRAME_BYTES;
  const std::vector<std::uint8_t> header = buildPcm16WavHeader(
      WAV_STEREO_CHANNELS, TEST_WAV_SAMPLE_RATE, static_cast<std::uint32_t>(totalDataBytes));

  std::ofstream out(filePath, std::ios::binary | std::ios::trunc);
  out.write(reinterpret_cast<const char*>(header.data()), static_cast<std::streamsize>(header.size()));

  const std::vector<char> zeroChunk(LONG_WAV_ZERO_CHUNK_BYTES, 0);
  std::uint64_t remaining = totalDataBytes;
  while (remaining > 0) {
    const std::size_t chunkBytes =
        static_cast<std::size_t>(std::min<std::uint64_t>(remaining, zeroChunk.size()));
    out.write(zeroChunk.data(), static_cast<std::streamsize>(chunkBytes));
    remaining -= chunkBytes;
  }
}

bool createOversizedHeaderFile(const std::filesystem::path& filePath,
                               std::span<const char> headerBytes,
                               std::uintmax_t targetSize) {
  {
    std::ofstream out(filePath, std::ios::binary | std::ios::trunc);
    out.write(headerBytes.data(), static_cast<std::streamsize>(headerBytes.size()));
    if (!out) {
      return false;
    }
  }
  std::error_code ec;
  std::filesystem::resize_file(filePath, targetSize, ec);
  return !ec;
}

void testLargeWavFileSizeGate() {
  const auto tempDir = std::filesystem::temp_directory_path() / "elysia_large_wav_gate_test";
  std::error_code ec;
  std::filesystem::remove_all(tempDir, ec);
  std::filesystem::create_directories(tempDir, ec);

  const auto longWavPath = tempDir / "track_360s.wav";
  writeSilentStereoWavFile(longWavPath, LONG_WAV_DURATION_SEC);
  const std::uintmax_t longWavSize = std::filesystem::file_size(longWavPath, ec);
  assertCondition(!ec && longWavSize > elysia::audio::MAX_AUDIO_FILE_BYTES &&
                      longWavSize <= elysia::audio::MAX_UNCOMPRESSED_AUDIO_FILE_BYTES,
                  "Synthetic 360s stereo PCM16 WAV exceeds 64 MiB and fits within 256 MiB");

  const auto longWavDecoded = elysia::audio::decodeAudioFile(longWavPath, "", TEST_WAV_SAMPLE_RATE,
                                                             WAV_STEREO_CHANNELS);
  assertCondition(longWavDecoded.hasAudio() &&
                      longWavDecoded.audio->durationMs == LONG_WAV_EXPECTED_DURATION_MS,
                  "decodeAudioFile decodes 360s (>64 MiB) PCM16 WAV cleanly");

  const auto compressedPath = tempDir / "oversized_compressed.mp3";
  assertCondition(createOversizedHeaderFile(compressedPath, FAKE_MP3_ID3_HEADER,
                                            elysia::audio::MAX_AUDIO_FILE_BYTES + 1),
                  "Resize synthetic >64 MiB .mp3 file");
  const auto compressedResult = elysia::audio::decodeAudioFile(
      compressedPath, "", TEST_WAV_SAMPLE_RATE, WAV_STEREO_CHANNELS);
  assertCondition(!compressedResult.hasAudio() &&
                      compressedResult.errorMessage.find("64 MiB") != std::string::npos,
                  "decodeAudioFile still rejects >64 MiB compressed .mp3 files");

  const auto oversizedWavPath = tempDir / "oversized_256mib.wav";
  assertCondition(createOversizedHeaderFile(oversizedWavPath, FAKE_RIFF_WAVE_HEADER,
                                            elysia::audio::MAX_UNCOMPRESSED_AUDIO_FILE_BYTES + 1),
                  "Resize synthetic >256 MiB .wav file");
  const auto oversizedWavResult = elysia::audio::decodeAudioFile(
      oversizedWavPath, "", TEST_WAV_SAMPLE_RATE, WAV_STEREO_CHANNELS);
  assertCondition(!oversizedWavResult.hasAudio() &&
                      oversizedWavResult.errorMessage.find("256 MiB") != std::string::npos,
                  "decodeAudioFile rejects >256 MiB uncompressed .wav files");

  std::filesystem::remove_all(tempDir, ec);
}

}  // namespace

int main() {
  testSha1Base64AndAuth();
  testJsonAndRpc();
  testPathGuardTraversalAndPrefixSpoofing();
  testWavDecodeAndDualBusIsolation();
  testThreadSafeQueue();
  testCliOptionParsing();
  testMultiFormatDecodersAndMalformedInputs();
  testLargeWavFileSizeGate();
  testAudioBackendsAndNullAudio();
  testWsServerConcurrencyLimitAndIdleTimeout();
  testHelloDriverStatusAndMonotonicPlaybackIds();
  testOsAacM4aAndDashM4sDecoding();

  if (g_failureCount > 0) {
    std::cerr << "[elysia-audio-unit-tests] FAILED with " << g_failureCount << " error(s).\n";
    return 1;
  }
  std::cout << "[elysia-audio-unit-tests] ALL PASSED.\n";
  return 0;
}
