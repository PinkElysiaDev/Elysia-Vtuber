#include "elysia/audio/audio_decoder.hpp"

#ifdef ELYSIA_HAS_MINIAUDIO
#include <miniaudio.h>
#endif

#if defined(_WIN32) && defined(ELYSIA_HAS_OS_AAC_DECODER)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <objbase.h>
#include <shlwapi.h>
#elif defined(__APPLE__) && defined(ELYSIA_HAS_OS_AAC_DECODER)
#include <AudioToolbox/AudioToolbox.h>
#endif

#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>
#include <cstring>
#include <fstream>
#include <system_error>
#include <utility>

namespace elysia::audio {

namespace {

constexpr std::size_t RIFF_HEADER_BYTES = 12;
constexpr std::size_t CHUNK_HEADER_BYTES = 8;
constexpr std::size_t MIN_FMT_CHUNK_BYTES = 16;
constexpr std::uint16_t WAV_FORMAT_PCM = 1;
constexpr std::uint16_t WAV_FORMAT_IEEE_FLOAT = 3;

constexpr std::uint32_t MIN_SAMPLE_RATE_HZ = 8000;
constexpr std::uint32_t MAX_SAMPLE_RATE_HZ = 192000;
constexpr std::uint16_t MONO_CHANNELS = 1;
constexpr std::uint16_t STEREO_CHANNELS = 2;

constexpr std::uint16_t BITS_8 = 8;
constexpr std::uint16_t BITS_16 = 16;
constexpr std::uint16_t BITS_24 = 24;
constexpr std::uint16_t BITS_32 = 32;
constexpr std::size_t FOURCC_BYTES = 4;
constexpr std::size_t FMT_CHANNELS_OFFSET = 2;
constexpr std::size_t FMT_SAMPLE_RATE_OFFSET = 4;
constexpr std::size_t FMT_BITS_PER_SAMPLE_OFFSET = 14;
constexpr std::size_t BYTES_PER_PCM16_SAMPLE = 2;
constexpr std::size_t BYTES_PER_PCM32_SAMPLE = 4;

constexpr float PCM8_OFFSET = 128.0f;
constexpr float PCM8_SCALE = 128.0f;
constexpr float PCM16_SCALE = 32768.0f;
constexpr float PCM24_SCALE = 8388608.0f;
constexpr float PCM32_SCALE = 2147483648.0f;
constexpr std::int32_t INT24_SIGN_BIT = 0x00800000;
constexpr std::int32_t INT24_SIGN_EXTEND = static_cast<std::int32_t>(0xFF000000U);
constexpr std::uint32_t SHIFT_8 = 8;
constexpr std::uint32_t SHIFT_16 = 16;
constexpr std::uint32_t SHIFT_24 = 24;
constexpr std::uint64_t MILLIS_PER_SECOND = 1000;
constexpr std::size_t HEADER_PEEK_BYTES = 16;
constexpr std::size_t ISO_BMFF_FTYP_OFFSET = 4;
constexpr std::size_t MIN_ISO_BMFF_BYTES = 12;
constexpr std::size_t MIN_ADTS_BYTES = 7;
constexpr std::uint8_t ADTS_SYNC_FIRST_BYTE = 0xFFU;
constexpr std::uint8_t ADTS_SYNC_SECOND_MASK = 0xF6U;
constexpr std::uint8_t ADTS_SYNC_SECOND_VALUE = 0xF0U;
constexpr std::size_t BYTES_PER_MEBIBYTE = 1024 * 1024;
constexpr std::uint16_t MAX_OS_DECODER_CHANNELS = 8;
constexpr float MIN_NORMALIZED_SAMPLE = -1.0f;
constexpr float MAX_NORMALIZED_SAMPLE = 1.0f;
constexpr char FOURCC_RIFF[FOURCC_BYTES] = {'R', 'I', 'F', 'F'};
constexpr char FOURCC_WAVE[FOURCC_BYTES] = {'W', 'A', 'V', 'E'};
constexpr char FOURCC_FMT[FOURCC_BYTES] = {'f', 'm', 't', ' '};
constexpr char FOURCC_DATA[FOURCC_BYTES] = {'d', 'a', 't', 'a'};
constexpr char FOURCC_FTYP[FOURCC_BYTES] = {'f', 't', 'y', 'p'};
#ifdef ELYSIA_HAS_MINIAUDIO
constexpr ma_uint64 DECODE_CHUNK_FRAMES = 4096;
constexpr std::size_t MAX_INITIAL_RESERVE_SECONDS = 60;
constexpr std::size_t MAX_INITIAL_RESERVE_FRAMES =
    static_cast<std::size_t>(MIX_SAMPLE_RATE_HZ) * MAX_INITIAL_RESERVE_SECONDS;
#endif
#if defined(__APPLE__) && defined(ELYSIA_HAS_OS_AAC_DECODER)
constexpr UInt32 APPLE_DECODE_CHUNK_FRAMES = 4096;
#endif

enum class OsAudioContainerKind {
  None,
  Mp4M4a,
  AdtsAac,
};

AudioDecodeResult resampleToCanonicalStereo(const std::vector<float>& sourceStereo,
                                            std::uint32_t sourceSampleRateHz);
bool hasFourCc(const std::uint8_t* ptr, const char tag[FOURCC_BYTES]) noexcept;

float sanitizeFloatSample(float sample) noexcept {
  return std::isfinite(sample) ? std::clamp(sample, MIN_NORMALIZED_SAMPLE, MAX_NORMALIZED_SAMPLE)
                               : 0.0f;
}

std::uint64_t computeCanonicalDurationMs(std::size_t frameCount) noexcept {
  return (static_cast<std::uint64_t>(frameCount) * MILLIS_PER_SECOND) / MIX_SAMPLE_RATE_HZ;
}

bool isUncompressedFormatHint(std::string_view normalizedHint) noexcept {
  return normalizedHint == "wav" || normalizedHint == "wave" || normalizedHint == "pcm";
}

bool isRiffWaveHeader(std::span<const std::uint8_t> headerBytes) noexcept {
  return headerBytes.size() >= RIFF_HEADER_BYTES && hasFourCc(headerBytes.data(), FOURCC_RIFF) &&
         hasFourCc(headerBytes.data() + CHUNK_HEADER_BYTES, FOURCC_WAVE);
}

std::optional<std::uintmax_t> inspectAudioFileSize(const std::filesystem::path& validatedPath,
                                                   std::string& errorOut) {
  std::error_code ec;
  const std::uintmax_t fileSize = std::filesystem::file_size(validatedPath, ec);
  if (ec) {
    errorOut = "Unable to inspect audio file size";
    return std::nullopt;
  }
  if (fileSize == 0) {
    errorOut = "Audio file is empty";
    return std::nullopt;
  }
  return fileSize;
}

std::uintmax_t resolveAudioFileSizeLimit(std::string_view extHint,
                                         std::span<const std::uint8_t> headerSpan) noexcept {
  if (isUncompressedFormatHint(extHint) || isRiffWaveHeader(headerSpan)) {
    return MAX_UNCOMPRESSED_AUDIO_FILE_BYTES;
  }
  return MAX_AUDIO_FILE_BYTES;
}

std::string formatFileSizeLimitError(std::uintmax_t maxBytes) {
  return "Audio file size exceeds " + std::to_string(maxBytes / BYTES_PER_MEBIBYTE) + " MiB limit";
}

OsAudioContainerKind resolveOsContainerFromHint(std::string_view normalizedHint) noexcept {
  if (normalizedHint == "m4a" || normalizedHint == "m4s" || normalizedHint == "mp4") {
    return OsAudioContainerKind::Mp4M4a;
  }
  if (normalizedHint == "aac" || normalizedHint == "adts") {
    return OsAudioContainerKind::AdtsAac;
  }
  return OsAudioContainerKind::None;
}

OsAudioContainerKind sniffOsAudioContainer(std::span<const std::uint8_t> headerBytes) noexcept {
  if (headerBytes.size() >= MIN_ISO_BMFF_BYTES &&
      hasFourCc(headerBytes.data() + ISO_BMFF_FTYP_OFFSET, FOURCC_FTYP)) {
    return OsAudioContainerKind::Mp4M4a;
  }
  // ADTS syncword is 12 bits of 1s followed by layer bits == 00 (MP3 has layer != 00).
  if (headerBytes.size() >= MIN_ADTS_BYTES && headerBytes[0] == ADTS_SYNC_FIRST_BYTE &&
      (headerBytes[1] & ADTS_SYNC_SECOND_MASK) == ADTS_SYNC_SECOND_VALUE) {
    return OsAudioContainerKind::AdtsAac;
  }
  return OsAudioContainerKind::None;
}

OsAudioContainerKind resolveOsAudioContainerKind(
    std::string_view normalizedHint, std::span<const std::uint8_t> headerBytes) noexcept {
  const auto fromHint = resolveOsContainerFromHint(normalizedHint);
  if (fromHint != OsAudioContainerKind::None) {
    return fromHint;
  }
  if (!normalizedHint.empty()) {
    return OsAudioContainerKind::None;
  }
  return sniffOsAudioContainer(headerBytes);
}

OsAudioContainerKind resolveFileOsAudioContainerKind(
    std::string_view normalizedHint, std::string_view extHint,
    std::span<const std::uint8_t> headerBytes) noexcept {
  const auto fromHint = resolveOsContainerFromHint(extHint);
  if (fromHint != OsAudioContainerKind::None) {
    return fromHint;
  }
  return normalizedHint.empty() ? sniffOsAudioContainer(headerBytes) : OsAudioContainerKind::None;
}

std::size_t peekFileHeaderBytes(const std::filesystem::path& filePath,
                                std::array<std::uint8_t, HEADER_PEEK_BYTES>& outHeader) {
  std::ifstream stream(filePath, std::ios::binary);
  if (!stream.is_open()) {
    return 0;
  }
  stream.read(reinterpret_cast<char*>(outHeader.data()),
              static_cast<std::streamsize>(outHeader.size()));
  return static_cast<std::size_t>(std::max<std::streamsize>(0, stream.gcount()));
}

#if defined(_WIN32) && defined(ELYSIA_HAS_OS_AAC_DECODER)
template <typename T>
class ComPtr {
 public:
  ComPtr() = default;
  ~ComPtr() { reset(); }
  ComPtr(const ComPtr&) = delete;
  ComPtr& operator=(const ComPtr&) = delete;
  ComPtr(ComPtr&& other) noexcept : ptr_(other.ptr_) { other.ptr_ = nullptr; }
  ComPtr& operator=(ComPtr&& other) noexcept {
    if (this != &other) {
      reset();
      ptr_ = other.ptr_;
      other.ptr_ = nullptr;
    }
    return *this;
  }

  T* get() const noexcept { return ptr_; }
  T* operator->() const noexcept { return ptr_; }
  explicit operator bool() const noexcept { return ptr_ != nullptr; }
  T** put() noexcept {
    reset();
    return &ptr_;
  }
  void attach(T* raw) noexcept {
    reset();
    ptr_ = raw;
  }
  void reset() noexcept {
    if (ptr_ != nullptr) {
      ptr_->Release();
      ptr_ = nullptr;
    }
  }

 private:
  T* ptr_ = nullptr;
};

struct ScopedComAndMf {
  bool shouldUninitCom = false;
  bool isMfStarted = false;

  bool init(std::string& errorOut) {
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (comHr == S_OK || comHr == S_FALSE) {
      shouldUninitCom = true;
    } else if (comHr != RPC_E_CHANGED_MODE) {
      errorOut = "Windows COM initialization failed for Media Foundation audio decoder";
      return false;
    }
    const HRESULT mfHr = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
    if (FAILED(mfHr)) {
      errorOut = "Windows Media Foundation startup failed";
      return false;
    }
    isMfStarted = true;
    return true;
  }

  ~ScopedComAndMf() {
    if (isMfStarted) {
      MFShutdown();
    }
    if (shouldUninitCom) {
      CoUninitialize();
    }
  }
};

struct MfDecodedFormat {
  std::uint32_t sampleRateHz = 0;
  std::uint16_t channels = 0;
  bool isFloat32 = true;
};

bool applyMfByteStreamContainerHints(IMFByteStream* byteStream,
                                     OsAudioContainerKind containerKind) {
  ComPtr<IMFAttributes> attrs;
  if (FAILED(byteStream->QueryInterface(IID_PPV_ARGS(attrs.put()))) || !attrs) {
    return false;
  }
  const wchar_t* mime =
      containerKind == OsAudioContainerKind::AdtsAac ? L"audio/aac" : L"audio/mp4";
  const wchar_t* originName =
      containerKind == OsAudioContainerKind::AdtsAac ? L"track.aac" : L"track.m4a";
  attrs->SetString(MF_BYTESTREAM_CONTENT_TYPE, mime);
  attrs->SetString(MF_BYTESTREAM_ORIGIN_NAME, originName);
  return true;
}

bool readMfCurrentAudioFormat(IMFSourceReader* reader,
                              MfDecodedFormat& formatOut,
                              std::string& errorOut) {
  ComPtr<IMFMediaType> actualType;
  if (FAILED(reader->GetCurrentMediaType(
          static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM), actualType.put())) ||
      !actualType) {
    errorOut = "Unable to inspect Media Foundation decoded audio format";
    return false;
  }

  GUID subtype{};
  UINT32 sampleRate = 0;
  UINT32 channels = 0;
  if (FAILED(actualType->GetGUID(MF_MT_SUBTYPE, &subtype)) ||
      FAILED(actualType->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &sampleRate)) ||
      FAILED(actualType->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &channels))) {
    errorOut = "Media Foundation output type missing sample rate or channel count";
    return false;
  }
  if (sampleRate < MIN_SAMPLE_RATE_HZ || sampleRate > MAX_SAMPLE_RATE_HZ || channels == 0 ||
      channels > MAX_OS_DECODER_CHANNELS) {
    errorOut = "Media Foundation decoded audio sample rate or channel count is unsupported";
    return false;
  }
  if (subtype == MFAudioFormat_Float) {
    formatOut = {sampleRate, static_cast<std::uint16_t>(channels), true};
    return true;
  }
  if (subtype == MFAudioFormat_PCM) {
    UINT32 bitsPerSample = BITS_16;
    actualType->GetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, &bitsPerSample);
    if (bitsPerSample != BITS_16) {
      errorOut = "Unsupported Media Foundation PCM bit depth";
      return false;
    }
    formatOut = {sampleRate, static_cast<std::uint16_t>(channels), false};
    return true;
  }
  errorOut = "Unsupported Media Foundation output subtype";
  return false;
}

bool configureMfSourceReaderOutput(IMFSourceReader* reader,
                                   MfDecodedFormat& formatOut,
                                   std::string& errorOut) {
  reader->SetStreamSelection(static_cast<DWORD>(MF_SOURCE_READER_ALL_STREAMS), FALSE);
  if (FAILED(reader->SetStreamSelection(
          static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM), TRUE))) {
    errorOut = "Media container contains no selectable audio stream";
    return false;
  }

  const std::array<GUID, 2> preferredSubtypes{MFAudioFormat_Float, MFAudioFormat_PCM};
  bool isOutputConfigured = false;
  for (const GUID& subtype : preferredSubtypes) {
    ComPtr<IMFMediaType> partialType;
    if (FAILED(MFCreateMediaType(partialType.put())) || !partialType) {
      continue;
    }
    partialType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
    partialType->SetGUID(MF_MT_SUBTYPE, subtype);
    if (subtype == MFAudioFormat_PCM) {
      partialType->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, BITS_16);
    }
    if (SUCCEEDED(reader->SetCurrentMediaType(
            static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM), nullptr,
            partialType.get()))) {
      isOutputConfigured = true;
      break;
    }
  }
  if (!isOutputConfigured) {
    errorOut = "Media Foundation could not configure PCM/Float audio decoding for this stream";
    return false;
  }
  return readMfCurrentAudioFormat(reader, formatOut, errorOut);
}

std::pair<float, float> decodeMfStereoFrame(const std::uint8_t* framePtr,
                                            const MfDecodedFormat& format) noexcept {
  if (format.isFloat32) {
    float rawLeft = 0.0f;
    std::memcpy(&rawLeft, framePtr, sizeof(float));
    const float left = sanitizeFloatSample(rawLeft);
    if (format.channels < STEREO_CHANNELS) {
      return {left, left};
    }
    float rawRight = 0.0f;
    std::memcpy(&rawRight, framePtr + sizeof(float), sizeof(float));
    return {left, sanitizeFloatSample(rawRight)};
  }

  std::int16_t rawLeft = 0;
  std::memcpy(&rawLeft, framePtr, sizeof(std::int16_t));
  const float left = sanitizeFloatSample(static_cast<float>(rawLeft) / PCM16_SCALE);
  if (format.channels < STEREO_CHANNELS) {
    return {left, left};
  }
  std::int16_t rawRight = 0;
  std::memcpy(&rawRight, framePtr + sizeof(std::int16_t), sizeof(std::int16_t));
  return {left, sanitizeFloatSample(static_cast<float>(rawRight) / PCM16_SCALE)};
}

bool appendMfBufferFrames(const std::uint8_t* rawBytes,
                          std::size_t byteLength,
                          const MfDecodedFormat& format,
                          std::size_t maxSourceFrames,
                          std::vector<float>& stereoOut,
                          std::string& errorOut) {
  const std::size_t sampleBytes =
      format.isFloat32 ? BYTES_PER_PCM32_SAMPLE : BYTES_PER_PCM16_SAMPLE;
  const std::size_t frameStride = sampleBytes * format.channels;
  if (frameStride == 0) {
    return true;
  }
  const std::size_t chunkFrames = byteLength / frameStride;
  const std::size_t existingFrames = stereoOut.size() / MIX_CHANNEL_COUNT;
  if (chunkFrames > maxSourceFrames || existingFrames > maxSourceFrames - chunkFrames) {
    errorOut = "Decoded audio exceeds maximum permitted duration";
    return false;
  }

  const std::size_t baseOffset = stereoOut.size();
  stereoOut.resize(baseOffset + (chunkFrames * MIX_CHANNEL_COUNT));
  for (std::size_t frameIndex = 0; frameIndex < chunkFrames; ++frameIndex) {
    const auto [left, right] =
        decodeMfStereoFrame(rawBytes + (frameIndex * frameStride), format);
    stereoOut[baseOffset + (frameIndex * MIX_CHANNEL_COUNT)] = left;
    stereoOut[baseOffset + (frameIndex * MIX_CHANNEL_COUNT) + 1] = right;
  }
  return true;
}

AudioDecodeResult decodeFromMediaFoundationByteStream(IMFByteStream* byteStream,
                                                      OsAudioContainerKind containerKind) {
  applyMfByteStreamContainerHints(byteStream, containerKind);

  ComPtr<IMFSourceReader> reader;
  const HRESULT readerHr = MFCreateSourceReaderFromByteStream(byteStream, nullptr, reader.put());
  if (FAILED(readerHr) || !reader) {
    return {std::nullopt, "Windows Media Foundation failed to open AAC/MP4/M4S audio container"};
  }

  MfDecodedFormat format{};
  std::string formatError;
  if (!configureMfSourceReaderOutput(reader.get(), format, formatError)) {
    return {std::nullopt, std::move(formatError)};
  }

  const double rateScale =
      static_cast<double>(format.sampleRateHz) / static_cast<double>(MIX_SAMPLE_RATE_HZ);
  const auto maxSourceFrames = static_cast<std::size_t>(
      std::ceil(static_cast<double>(MAX_DECODED_TRACK_FRAMES) * std::max(1.0, rateScale)));

  std::vector<float> stereoSamples;
  while (true) {
    DWORD streamFlags = 0;
    ComPtr<IMFSample> sample;
    const HRESULT readHr = reader->ReadSample(
        static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM), 0, nullptr, &streamFlags,
        nullptr, sample.put());
    if (FAILED(readHr)) {
      return {std::nullopt, "Windows Media Foundation failed while decoding audio samples"};
    }
    if ((streamFlags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED) != 0 &&
        !readMfCurrentAudioFormat(reader.get(), format, formatError)) {
      return {std::nullopt, std::move(formatError)};
    }
    if ((streamFlags & MF_SOURCE_READERF_ENDOFSTREAM) != 0) {
      break;
    }
    if (!sample) {
      continue;
    }

    ComPtr<IMFMediaBuffer> buffer;
    if (FAILED(sample->ConvertToContiguousBuffer(buffer.put())) || !buffer) {
      return {std::nullopt, "Windows Media Foundation failed to extract decoded audio buffer"};
    }

    BYTE* rawBuffer = nullptr;
    DWORD byteLength = 0;
    if (FAILED(buffer->Lock(&rawBuffer, nullptr, &byteLength)) || rawBuffer == nullptr) {
      return {std::nullopt, "Windows Media Foundation failed to lock decoded audio buffer"};
    }
    std::string appendError;
    const bool isAppended = appendMfBufferFrames(rawBuffer, byteLength, format, maxSourceFrames,
                                                 stereoSamples, appendError);
    buffer->Unlock();
    if (!isAppended) {
      return {std::nullopt, std::move(appendError)};
    }
  }

  if (stereoSamples.empty()) {
    return {std::nullopt, "AAC/MP4 audio payload contains zero decodable frames"};
  }
  return resampleToCanonicalStereo(stereoSamples, format.sampleRateHz);
}

AudioDecodeResult decodeOsAacPayload(std::span<const std::uint8_t> payloadBytes,
                                     OsAudioContainerKind containerKind) {
  ScopedComAndMf mfScope;
  std::string initError;
  if (!mfScope.init(initError)) {
    return {std::nullopt, std::move(initError)};
  }

  ComPtr<IStream> memStream;
  memStream.attach(
      SHCreateMemStream(payloadBytes.data(), static_cast<UINT>(payloadBytes.size())));
  if (!memStream) {
    return {std::nullopt, "Failed to create in-memory stream for AAC/MP4 audio payload"};
  }

  ComPtr<IMFByteStream> byteStream;
  if (FAILED(MFCreateMFByteStreamOnStream(memStream.get(), byteStream.put())) || !byteStream) {
    return {std::nullopt, "Failed to wrap in-memory AAC/MP4 payload as Media Foundation stream"};
  }
  return decodeFromMediaFoundationByteStream(byteStream.get(), containerKind);
}

AudioDecodeResult decodeOsAacFile(const std::filesystem::path& validatedPath,
                                  OsAudioContainerKind containerKind) {
  ScopedComAndMf mfScope;
  std::string initError;
  if (!mfScope.init(initError)) {
    return {std::nullopt, std::move(initError)};
  }

  ComPtr<IMFByteStream> byteStream;
  const HRESULT openHr = MFCreateFile(MF_ACCESSMODE_READ, MF_OPENMODE_FAIL_IF_NOT_EXIST,
                                      MF_FILEFLAGS_NONE, validatedPath.c_str(), byteStream.put());
  if (FAILED(openHr) || !byteStream) {
    return {std::nullopt, "Windows Media Foundation failed to open local audio file"};
  }
  return decodeFromMediaFoundationByteStream(byteStream.get(), containerKind);
}
#elif defined(__APPLE__) && defined(ELYSIA_HAS_OS_AAC_DECODER)
struct AppleMemoryAudioContext {
  std::span<const std::uint8_t> bytes;
};

OSStatus appleReadAudioCallback(void* clientData,
                                SInt64 inPosition,
                                UInt32 requestCount,
                                void* buffer,
                                UInt32* actualCount) {
  const auto* ctx = static_cast<const AppleMemoryAudioContext*>(clientData);
  if (inPosition < 0 || static_cast<std::size_t>(inPosition) >= ctx->bytes.size()) {
    *actualCount = 0;
    return noErr;
  }
  const std::size_t start = static_cast<std::size_t>(inPosition);
  const std::size_t available = ctx->bytes.size() - start;
  const std::size_t toCopy = std::min<std::size_t>(requestCount, available);
  std::memcpy(buffer, ctx->bytes.data() + start, toCopy);
  *actualCount = static_cast<UInt32>(toCopy);
  return noErr;
}

SInt64 appleGetAudioSizeCallback(void* clientData) {
  const auto* ctx = static_cast<const AppleMemoryAudioContext*>(clientData);
  return static_cast<SInt64>(ctx->bytes.size());
}

AudioDecodeResult decodeOsAacPayload(std::span<const std::uint8_t> payloadBytes,
                                     OsAudioContainerKind containerKind) {
  AppleMemoryAudioContext memCtx{payloadBytes};
  AudioFileID audioFileId = nullptr;
  const AudioFileTypeID typeHint = containerKind == OsAudioContainerKind::AdtsAac
                                       ? kAudioFileAAC_ADTSType
                                       : kAudioFileM4AType;
  if (AudioFileOpenWithCallbacks(&memCtx, appleReadAudioCallback, nullptr,
                                 appleGetAudioSizeCallback, nullptr, typeHint,
                                 &audioFileId) != noErr ||
      audioFileId == nullptr) {
    return {std::nullopt, "macOS AudioToolbox failed to open AAC/MP4/M4S audio container"};
  }

  ExtAudioFileRef extFile = nullptr;
  const OSStatus wrapStatus = ExtAudioFileWrapAudioFileID(audioFileId, false, &extFile);
  if (wrapStatus != noErr || extFile == nullptr) {
    AudioFileClose(audioFileId);
    return {std::nullopt, "macOS AudioToolbox failed to wrap AAC/MP4 audio stream"};
  }

  AudioStreamBasicDescription clientFormat{};
  clientFormat.mSampleRate = static_cast<Float64>(MIX_SAMPLE_RATE_HZ);
  clientFormat.mFormatID = kAudioFormatLinearPCM;
  clientFormat.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
  clientFormat.mBitsPerChannel = BITS_32;
  clientFormat.mChannelsPerFrame = MIX_CHANNEL_COUNT;
  clientFormat.mBytesPerFrame = MIX_CHANNEL_COUNT * sizeof(float);
  clientFormat.mFramesPerPacket = 1;
  clientFormat.mBytesPerPacket = clientFormat.mBytesPerFrame;

  if (ExtAudioFileSetProperty(extFile, kExtAudioFileProperty_ClientDataFormat,
                              sizeof(clientFormat), &clientFormat) != noErr) {
    ExtAudioFileDispose(extFile);
    AudioFileClose(audioFileId);
    return {std::nullopt, "macOS AudioToolbox failed to configure canonical 48kHz stereo output"};
  }

  std::vector<float> outputSamples;
  std::vector<float> chunkBuffer(static_cast<std::size_t>(APPLE_DECODE_CHUNK_FRAMES) *
                                 MIX_CHANNEL_COUNT);
  std::size_t totalFrames = 0;

  while (true) {
    AudioBufferList bufferList{};
    bufferList.mNumberBuffers = 1;
    bufferList.mBuffers[0].mNumberChannels = MIX_CHANNEL_COUNT;
    bufferList.mBuffers[0].mDataByteSize = static_cast<UInt32>(chunkBuffer.size() * sizeof(float));
    bufferList.mBuffers[0].mData = chunkBuffer.data();

    UInt32 frameCount = APPLE_DECODE_CHUNK_FRAMES;
    if (ExtAudioFileRead(extFile, &frameCount, &bufferList) != noErr) {
      ExtAudioFileDispose(extFile);
      AudioFileClose(audioFileId);
      return {std::nullopt, "macOS AudioToolbox failed while decoding audio frames"};
    }
    if (frameCount == 0) {
      break;
    }

    const auto chunkFrames = static_cast<std::size_t>(frameCount);
    if (chunkFrames > MAX_DECODED_TRACK_FRAMES ||
        totalFrames > MAX_DECODED_TRACK_FRAMES - chunkFrames) {
      ExtAudioFileDispose(extFile);
      AudioFileClose(audioFileId);
      return {std::nullopt, "Decoded audio exceeds maximum permitted duration"};
    }

    const std::size_t sampleCount = chunkFrames * MIX_CHANNEL_COUNT;
    const std::size_t baseOffset = outputSamples.size();
    outputSamples.resize(baseOffset + sampleCount);
    for (std::size_t idx = 0; idx < sampleCount; ++idx) {
      outputSamples[baseOffset + idx] = sanitizeFloatSample(chunkBuffer[idx]);
    }
    totalFrames += chunkFrames;
  }

  ExtAudioFileDispose(extFile);
  AudioFileClose(audioFileId);

  if (totalFrames == 0) {
    return {std::nullopt, "AAC/MP4 audio payload contains zero decodable frames"};
  }
  return {DecodedAudioBuffer{std::move(outputSamples), MIX_SAMPLE_RATE_HZ,
                             computeCanonicalDurationMs(totalFrames)},
          {}};
}

AudioDecodeResult decodeOsAacFile(const std::filesystem::path& validatedPath,
                                  OsAudioContainerKind containerKind) {
  std::string ioError;
  const auto fileBytes = readBoundedAudioFile(validatedPath, ioError);
  if (!fileBytes.has_value()) {
    return {std::nullopt, std::move(ioError)};
  }
  return decodeOsAacPayload(*fileBytes, containerKind);
}
#endif

std::string normalizeFormatHint(std::string_view rawHint) {
  while (!rawHint.empty() &&
         (rawHint.front() == ' ' || rawHint.front() == '\t' || rawHint.front() == '.')) {
    rawHint.remove_prefix(1);
  }
  while (!rawHint.empty() && (rawHint.back() == ' ' || rawHint.back() == '\t')) {
    rawHint.remove_suffix(1);
  }
  std::string normalized;
  normalized.reserve(rawHint.size());
  for (unsigned char ch : rawHint) {
    normalized.push_back(static_cast<char>(std::tolower(ch)));
  }
  return normalized;
}

#ifdef ELYSIA_HAS_MINIAUDIO
struct MiniaudioDecoderGuard {
  ma_decoder* decoder = nullptr;
  ~MiniaudioDecoderGuard() {
    if (decoder != nullptr) {
      ma_decoder_uninit(decoder);
    }
  }
};

std::optional<ma_encoding_format> resolveMiniaudioEncodingFormat(std::string_view normalizedHint) {
  if (normalizedHint.empty()) {
    return ma_encoding_format_unknown;
  }
  if (normalizedHint == "wav" || normalizedHint == "wave") {
    return ma_encoding_format_wav;
  }
  if (normalizedHint == "mp3" || normalizedHint == "mpeg") {
    return ma_encoding_format_mp3;
  }
  if (normalizedHint == "flac") {
    return ma_encoding_format_flac;
  }
  if (normalizedHint == "ogg" || normalizedHint == "oga" || normalizedHint == "vorbis") {
    return ma_encoding_format_vorbis;
  }
  return std::nullopt;
}

std::string formatDecoderInitError(std::string_view context, ma_result result) {
  const char* desc = ma_result_description(result);
  std::string msg(context);
  msg += " (ma_result=";
  msg += std::to_string(static_cast<int>(result));
  if (desc != nullptr && desc[0] != '\0') {
    msg += ": ";
    msg += desc;
  }
  msg += ")";
  return msg;
}

AudioDecodeResult drainMiniaudioDecoder(ma_decoder& decoder) {
  ma_uint64 estimatedFrames = 0;
  if (ma_decoder_get_length_in_pcm_frames(&decoder, &estimatedFrames) == MA_SUCCESS &&
      estimatedFrames > MAX_DECODED_TRACK_FRAMES) {
    return {std::nullopt, "Decoded audio exceeds maximum permitted duration"};
  }

  std::vector<float> outputSamples;
  if (estimatedFrames > 0) {
    const std::size_t reserveFrames =
        std::min<std::size_t>(static_cast<std::size_t>(estimatedFrames), MAX_INITIAL_RESERVE_FRAMES);
    outputSamples.reserve(reserveFrames * MIX_CHANNEL_COUNT);
  }

  std::vector<float> chunkBuffer(static_cast<std::size_t>(DECODE_CHUNK_FRAMES) * MIX_CHANNEL_COUNT);
  std::size_t totalFrames = 0;

  while (true) {
    ma_uint64 framesRead = 0;
    const ma_result readResult = ma_decoder_read_pcm_frames(
        &decoder, chunkBuffer.data(), DECODE_CHUNK_FRAMES, &framesRead);
    if (readResult != MA_SUCCESS && readResult != MA_AT_END) {
      return {std::nullopt, formatDecoderInitError("Failed while decoding audio frames", readResult)};
    }
    if (framesRead == 0) {
      break;
    }

    const auto chunkFrames = static_cast<std::size_t>(framesRead);
    if (chunkFrames > MAX_DECODED_TRACK_FRAMES ||
        totalFrames > MAX_DECODED_TRACK_FRAMES - chunkFrames) {
      return {std::nullopt, "Decoded audio exceeds maximum permitted duration"};
    }

    const std::size_t sampleCount = chunkFrames * MIX_CHANNEL_COUNT;
    const std::size_t baseOffset = outputSamples.size();
    outputSamples.resize(baseOffset + sampleCount);
    for (std::size_t idx = 0; idx < sampleCount; ++idx) {
      outputSamples[baseOffset + idx] = sanitizeFloatSample(chunkBuffer[idx]);
    }

    totalFrames += chunkFrames;
    if (readResult == MA_AT_END) {
      break;
    }
  }

  if (totalFrames == 0) {
    return {std::nullopt, "Audio payload contains zero decodable frames"};
  }

  return {DecodedAudioBuffer{std::move(outputSamples), MIX_SAMPLE_RATE_HZ,
                             computeCanonicalDurationMs(totalFrames)},
          {}};
}

AudioDecodeResult decodeAudioFileWithMiniaudio(const std::filesystem::path& validatedPath,
                                               std::string_view formatHint,
                                               std::string_view normalizedHint) {
  ma_encoding_format encodingFormat = ma_encoding_format_unknown;
  if (!normalizedHint.empty()) {
    const auto resolved = resolveMiniaudioEncodingFormat(normalizedHint);
    if (!resolved.has_value()) {
      return {std::nullopt, "Unsupported audio format '" + std::string(formatHint) +
                                "' (supported: wav, mp3, flac, ogg, m4a, m4s, mp4, aac, pcm)"};
    }
    encodingFormat = *resolved;
  }

  ma_decoder_config config =
      ma_decoder_config_init(ma_format_f32, MIX_CHANNEL_COUNT, MIX_SAMPLE_RATE_HZ);
  config.encodingFormat = encodingFormat;

  ma_decoder decoder{};
  ma_result initResult = MA_ERROR;
#ifdef _WIN32
  if (encodingFormat == ma_encoding_format_vorbis) {
    // stb_vorbis has no native wchar_t file opener; route explicit Vorbis files through miniaudio's
    // built-in UTF-16 VFS so non-ASCII Windows paths decode reliably.
    initResult = ma_decoder_init_vfs_w(nullptr, validatedPath.c_str(), &config, &decoder);
  } else {
    initResult = ma_decoder_init_file_w(validatedPath.c_str(), &config, &decoder);
  }
#else
  initResult = ma_decoder_init_file(validatedPath.c_str(), &config, &decoder);
#endif
  if (initResult != MA_SUCCESS) {
    return {std::nullopt, formatDecoderInitError("Failed to decode audio file", initResult)};
  }
  MiniaudioDecoderGuard guard{&decoder};
  return drainMiniaudioDecoder(decoder);
}
#endif

std::uint16_t readUint16Le(const std::uint8_t* ptr) noexcept {
  return static_cast<std::uint16_t>(ptr[0] | (static_cast<std::uint16_t>(ptr[1]) << SHIFT_8));
}

std::uint32_t readUint32Le(const std::uint8_t* ptr) noexcept {
  return static_cast<std::uint32_t>(ptr[0]) |
         (static_cast<std::uint32_t>(ptr[1]) << SHIFT_8) |
         (static_cast<std::uint32_t>(ptr[2]) << SHIFT_16) |
         (static_cast<std::uint32_t>(ptr[3]) << SHIFT_24);
}

bool hasFourCc(const std::uint8_t* ptr, const char tag[FOURCC_BYTES]) noexcept {
  return std::memcmp(ptr, tag, FOURCC_BYTES) == 0;
}

float decodeSampleToFloat(const std::uint8_t* samplePtr,
                          std::uint16_t audioFormat,
                          std::uint16_t bitsPerSample) noexcept {
  if (audioFormat == WAV_FORMAT_IEEE_FLOAT && bitsPerSample == BITS_32) {
    float rawFloat = 0.0f;
    std::memcpy(&rawFloat, samplePtr, sizeof(rawFloat));
    return sanitizeFloatSample(rawFloat);
  }
  if (bitsPerSample == BITS_8) {
    return (static_cast<float>(samplePtr[0]) - PCM8_OFFSET) / PCM8_SCALE;
  }
  if (bitsPerSample == BITS_16) {
    const auto rawInt16 = static_cast<std::int16_t>(readUint16Le(samplePtr));
    return sanitizeFloatSample(static_cast<float>(rawInt16) / PCM16_SCALE);
  }
  if (bitsPerSample == BITS_24) {
    std::int32_t rawInt24 = static_cast<std::int32_t>(samplePtr[0]) |
                            (static_cast<std::int32_t>(samplePtr[1]) << SHIFT_8) |
                            (static_cast<std::int32_t>(samplePtr[2]) << SHIFT_16);
    if ((rawInt24 & INT24_SIGN_BIT) != 0) {
      rawInt24 |= INT24_SIGN_EXTEND;
    }
    return sanitizeFloatSample(static_cast<float>(rawInt24) / PCM24_SCALE);
  }
  const auto rawInt32 = static_cast<std::int32_t>(readUint32Le(samplePtr));
  return sanitizeFloatSample(static_cast<float>(rawInt32) / PCM32_SCALE);
}

AudioDecodeResult resampleToCanonicalStereo(const std::vector<float>& sourceStereo,
                                            std::uint32_t sourceSampleRateHz) {
  const std::size_t sourceFrames = sourceStereo.size() / MIX_CHANNEL_COUNT;
  if (sourceFrames == 0) {
    return {std::nullopt, "Audio payload contains zero frames"};
  }

  std::vector<float> outputSamples;
  if (sourceSampleRateHz == MIX_SAMPLE_RATE_HZ) {
    if (sourceFrames > MAX_DECODED_TRACK_FRAMES) {
      return {std::nullopt, "Decoded audio exceeds maximum permitted duration"};
    }
    outputSamples = sourceStereo;
  } else {
    const double ratio =
        static_cast<double>(MIX_SAMPLE_RATE_HZ) / static_cast<double>(sourceSampleRateHz);
    const auto targetFrames = static_cast<std::size_t>(std::llround(sourceFrames * ratio));
    if (targetFrames == 0 || targetFrames > MAX_DECODED_TRACK_FRAMES) {
      return {std::nullopt, "Resampled audio frame count is out of permitted bounds"};
    }
    outputSamples.resize(targetFrames * MIX_CHANNEL_COUNT);
    const double step = static_cast<double>(sourceSampleRateHz) /
                        static_cast<double>(MIX_SAMPLE_RATE_HZ);
    for (std::size_t frameIdx = 0; frameIdx < targetFrames; ++frameIdx) {
      const double srcPos = static_cast<double>(frameIdx) * step;
      const auto index0 = std::min<std::size_t>(static_cast<std::size_t>(srcPos), sourceFrames - 1);
      const auto index1 = std::min<std::size_t>(index0 + 1, sourceFrames - 1);
      const float frac = static_cast<float>(srcPos - static_cast<double>(index0));
      const float left = sourceStereo[index0 * MIX_CHANNEL_COUNT] * (1.0f - frac) +
                         sourceStereo[index1 * MIX_CHANNEL_COUNT] * frac;
      const float right = sourceStereo[(index0 * MIX_CHANNEL_COUNT) + 1] * (1.0f - frac) +
                          sourceStereo[(index1 * MIX_CHANNEL_COUNT) + 1] * frac;
      outputSamples[frameIdx * MIX_CHANNEL_COUNT] = left;
      outputSamples[(frameIdx * MIX_CHANNEL_COUNT) + 1] = right;
    }
  }

  const std::size_t finalFrames = outputSamples.size() / MIX_CHANNEL_COUNT;
  return {DecodedAudioBuffer{std::move(outputSamples), MIX_SAMPLE_RATE_HZ,
                             computeCanonicalDurationMs(finalFrames)},
          {}};
}

struct WavFormatDescriptor {
  bool isFound = false;
  std::uint16_t audioFormat = 0;
  std::uint16_t channelCount = 0;
  std::uint32_t sampleRateHz = 0;
  std::uint16_t bitsPerSample = 0;
};

bool isSupportedWavFormat(const WavFormatDescriptor& format) noexcept {
  if (format.channelCount != MONO_CHANNELS && format.channelCount != STEREO_CHANNELS) {
    return false;
  }
  if (format.sampleRateHz < MIN_SAMPLE_RATE_HZ || format.sampleRateHz > MAX_SAMPLE_RATE_HZ) {
    return false;
  }
  if (format.audioFormat == WAV_FORMAT_PCM) {
    return format.bitsPerSample == BITS_8 || format.bitsPerSample == BITS_16 ||
           format.bitsPerSample == BITS_24 || format.bitsPerSample == BITS_32;
  }
  return format.audioFormat == WAV_FORMAT_IEEE_FLOAT && format.bitsPerSample == BITS_32;
}

std::vector<float> convertRawFramesToStereo(std::span<const std::uint8_t> pcmSlice,
                                            const WavFormatDescriptor& format) {
  const std::size_t bytesPerSample = format.bitsPerSample / BITS_8;
  const std::size_t frameStride = bytesPerSample * format.channelCount;
  const std::size_t frameCount = pcmSlice.size() / frameStride;

  std::vector<float> stereo(frameCount * MIX_CHANNEL_COUNT);
  for (std::size_t frameIdx = 0; frameIdx < frameCount; ++frameIdx) {
    const std::uint8_t* framePtr = pcmSlice.data() + (frameIdx * frameStride);
    const float left = decodeSampleToFloat(framePtr, format.audioFormat, format.bitsPerSample);
    const float right = format.channelCount == STEREO_CHANNELS
                            ? decodeSampleToFloat(framePtr + bytesPerSample, format.audioFormat,
                                                  format.bitsPerSample)
                            : left;
    stereo[frameIdx * MIX_CHANNEL_COUNT] = left;
    stereo[(frameIdx * MIX_CHANNEL_COUNT) + 1] = right;
  }
  return stereo;
}

}  // namespace

AudioDecodeResult decodeWavBytes(std::span<const std::uint8_t> wavBytes) {
  if (!isRiffWaveHeader(wavBytes)) {
    return {std::nullopt, "Invalid WAV header (missing RIFF/WAVE signature)"};
  }

  WavFormatDescriptor format{};
  std::span<const std::uint8_t> pcmChunk{};
  std::size_t offset = RIFF_HEADER_BYTES;

  while (offset + CHUNK_HEADER_BYTES <= wavBytes.size()) {
    const std::uint8_t* headerPtr = wavBytes.data() + offset;
    const std::uint32_t chunkSize = readUint32Le(headerPtr + BYTES_PER_PCM32_SAMPLE);
    offset += CHUNK_HEADER_BYTES;
    if (chunkSize > wavBytes.size() - offset) {
      return {std::nullopt, "Truncated WAV chunk exceeds buffer length"};
    }

    if (hasFourCc(headerPtr, FOURCC_FMT) && chunkSize >= MIN_FMT_CHUNK_BYTES) {
      const std::uint8_t* fmtPtr = wavBytes.data() + offset;
      format.isFound = true;
      format.audioFormat = readUint16Le(fmtPtr);
      format.channelCount = readUint16Le(fmtPtr + FMT_CHANNELS_OFFSET);
      format.sampleRateHz = readUint32Le(fmtPtr + FMT_SAMPLE_RATE_OFFSET);
      format.bitsPerSample = readUint16Le(fmtPtr + FMT_BITS_PER_SAMPLE_OFFSET);
    } else if (hasFourCc(headerPtr, FOURCC_DATA)) {
      pcmChunk = wavBytes.subspan(offset, chunkSize);
    }

    offset += chunkSize;
    if ((chunkSize & 1U) != 0 && offset < wavBytes.size()) {
      ++offset;
    }
  }

  if (!format.isFound || pcmChunk.empty()) {
    return {std::nullopt, "WAV payload missing fmt or audio data chunk"};
  }
  if (!isSupportedWavFormat(format)) {
    return {std::nullopt, "Unsupported WAV encoding, channel count, or sample rate"};
  }

  const std::vector<float> stereo = convertRawFramesToStereo(pcmChunk, format);
  return resampleToCanonicalStereo(stereo, format.sampleRateHz);
}

AudioDecodeResult decodeRawPcm16Bytes(std::span<const std::uint8_t> pcmBytes,
                                      std::uint32_t sourceSampleRateHz,
                                      std::uint16_t sourceChannels) {
  if (sourceChannels != MONO_CHANNELS && sourceChannels != STEREO_CHANNELS) {
    return {std::nullopt, "Raw PCM channel count must be 1 or 2"};
  }
  if (sourceSampleRateHz < MIN_SAMPLE_RATE_HZ || sourceSampleRateHz > MAX_SAMPLE_RATE_HZ) {
    return {std::nullopt, "Raw PCM sample rate must be between 8000 and 192000 Hz"};
  }
  const std::size_t frameStride = BYTES_PER_PCM16_SAMPLE * sourceChannels;
  if (pcmBytes.size() < frameStride || (pcmBytes.size() % frameStride) != 0) {
    return {std::nullopt, "Raw PCM16 payload size must be a positive multiple of frame size"};
  }

  WavFormatDescriptor format{true, WAV_FORMAT_PCM, sourceChannels, sourceSampleRateHz, BITS_16};
  const std::vector<float> stereo = convertRawFramesToStereo(pcmBytes, format);
  return resampleToCanonicalStereo(stereo, sourceSampleRateHz);
}

AudioDecodeResult decodeAudioPayload(std::span<const std::uint8_t> payloadBytes,
                                     std::string_view formatHint,
                                     std::uint32_t pcmSampleRateHz,
                                     std::uint16_t pcmChannels) {
  if (payloadBytes.empty()) {
    return {std::nullopt, "Audio payload is empty"};
  }
  if (payloadBytes.size() > MAX_AUDIO_FILE_BYTES) {
    return {std::nullopt, "Audio payload exceeds 64 MiB limit"};
  }

  const std::string normalizedHint = normalizeFormatHint(formatHint);
  if (normalizedHint == "pcm") {
    return decodeRawPcm16Bytes(payloadBytes, pcmSampleRateHz, pcmChannels);
  }

  const auto osContainer = resolveOsAudioContainerKind(normalizedHint, payloadBytes);
  if (osContainer != OsAudioContainerKind::None) {
#ifdef ELYSIA_HAS_OS_AAC_DECODER
    return decodeOsAacPayload(payloadBytes, osContainer);
#else
    return {std::nullopt,
            "Audio format requires an OS AAC/MP4 decoder or configured ffmpegPath transcoding"};
#endif
  }

#ifdef ELYSIA_HAS_MINIAUDIO
  const auto encodingFormat = resolveMiniaudioEncodingFormat(normalizedHint);
  if (!encodingFormat.has_value()) {
    return {std::nullopt, "Unsupported audio format '" + std::string(formatHint) +
                              "' (supported: wav, mp3, flac, ogg, m4a, m4s, mp4, aac, pcm)"};
  }

  ma_decoder_config config =
      ma_decoder_config_init(ma_format_f32, MIX_CHANNEL_COUNT, MIX_SAMPLE_RATE_HZ);
  config.encodingFormat = *encodingFormat;

  ma_decoder decoder{};
  const ma_result initResult =
      ma_decoder_init_memory(payloadBytes.data(), payloadBytes.size(), &config, &decoder);
  if (initResult != MA_SUCCESS) {
    return {std::nullopt, formatDecoderInitError("Failed to decode audio payload", initResult)};
  }
  MiniaudioDecoderGuard guard{&decoder};
  return drainMiniaudioDecoder(decoder);
#else
  if (normalizedHint.empty() || normalizedHint == "wav" || normalizedHint == "wave") {
    return decodeWavBytes(payloadBytes);
  }
  return {std::nullopt,
          "Unsupported audio format '" + std::string(formatHint) + "' (supported: wav, pcm)"};
#endif
}

AudioDecodeResult decodeAudioFile(const std::filesystem::path& validatedPath,
                                  std::string_view formatHint,
                                  std::uint32_t pcmSampleRateHz,
                                  std::uint16_t pcmChannels) {
  std::string sizeError;
  const auto fileSize = inspectAudioFileSize(validatedPath, sizeError);
  if (!fileSize.has_value()) {
    return {std::nullopt, std::move(sizeError)};
  }

  const std::string normalizedHint = normalizeFormatHint(formatHint);
  const std::string extHint =
      normalizedHint.empty() ? normalizeFormatHint(validatedPath.extension().string())
                             : normalizedHint;

  std::array<std::uint8_t, HEADER_PEEK_BYTES> headerBuf{};
  const std::size_t headerRead = peekFileHeaderBytes(validatedPath, headerBuf);
  const std::span<const std::uint8_t> headerSpan(headerBuf.data(), headerRead);
  const std::uintmax_t maxFileBytes = resolveAudioFileSizeLimit(extHint, headerSpan);
  if (*fileSize > maxFileBytes) {
    return {std::nullopt, formatFileSizeLimitError(maxFileBytes)};
  }

  if (extHint == "pcm") {
    std::string ioError;
    auto fileBytes = readBoundedAudioFile(validatedPath, ioError, maxFileBytes);
    if (!fileBytes.has_value()) {
      return {std::nullopt, std::move(ioError)};
    }
    return decodeRawPcm16Bytes(*fileBytes, pcmSampleRateHz, pcmChannels);
  }

  const auto osContainer = resolveFileOsAudioContainerKind(normalizedHint, extHint, headerSpan);
  if (osContainer != OsAudioContainerKind::None) {
#ifdef ELYSIA_HAS_OS_AAC_DECODER
    return decodeOsAacFile(validatedPath, osContainer);
#else
    return {std::nullopt,
            "Audio format requires an OS AAC/MP4 decoder or configured ffmpegPath transcoding"};
#endif
  }

#ifdef ELYSIA_HAS_MINIAUDIO
  return decodeAudioFileWithMiniaudio(validatedPath, formatHint, normalizedHint);
#else
  std::string ioError;
  auto fileBytes = readBoundedAudioFile(validatedPath, ioError, maxFileBytes);
  if (!fileBytes.has_value()) {
    return {std::nullopt, std::move(ioError)};
  }
  if (isUncompressedFormatHint(extHint) || isRiffWaveHeader(headerSpan)) {
    return decodeWavBytes(*fileBytes);
  }
  return decodeAudioPayload(*fileBytes, formatHint, pcmSampleRateHz, pcmChannels);
#endif
}

std::optional<std::vector<std::uint8_t>> readBoundedAudioFile(
    const std::filesystem::path& validatedPath, std::string& errorOut, std::uintmax_t maxBytes) {
  const auto fileSize = inspectAudioFileSize(validatedPath, errorOut);
  if (!fileSize.has_value()) {
    return std::nullopt;
  }
  if (*fileSize > maxBytes) {
    errorOut = formatFileSizeLimitError(maxBytes);
    return std::nullopt;
  }

  std::ifstream stream(validatedPath, std::ios::binary);
  if (!stream.is_open()) {
    errorOut = "Unable to open audio file for reading";
    return std::nullopt;
  }

  std::vector<std::uint8_t> fileBytes(static_cast<std::size_t>(*fileSize));
  stream.read(reinterpret_cast<char*>(fileBytes.data()),
              static_cast<std::streamsize>(fileBytes.size()));
  if (!stream || static_cast<std::size_t>(stream.gcount()) != fileBytes.size()) {
    errorOut = "Failed while reading audio file contents";
    return std::nullopt;
  }
  return fileBytes;
}

}  // namespace elysia::audio
