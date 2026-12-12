#include "elysia/audio/audio_rpc_handler.hpp"

#include <chrono>
#include <cmath>

namespace elysia::audio {

namespace {

constexpr std::string_view INVALID_CHANNEL_ERROR =
    "Field 'channel' must be 'music', 'voice', or 'tts'";
constexpr std::int64_t MAX_POSITION_MS = 3600LL * 1000LL * 24LL;
constexpr std::int64_t MAX_PCM_RATE_HZ = 192000;
constexpr std::int64_t MAX_PCM_CHANNELS = 2;

std::string_view getPlatformTag() noexcept {
#ifdef _WIN32
  return "win32";
#elif defined(__APPLE__)
  return "darwin";
#else
  return "linux";
#endif
}

std::int64_t getCurrentEpochMillis() noexcept {
  const auto now = std::chrono::system_clock::now().time_since_epoch();
  return std::chrono::duration_cast<std::chrono::milliseconds>(now).count();
}

std::optional<AudioBusId> extractBusFromParams(const common::JsonValue& params) {
  const common::JsonValue* channelField = params.findField("channel");
  if (channelField == nullptr) {
    return std::nullopt;
  }
  const auto channelText = channelField->asString();
  if (!channelText.has_value()) {
    return std::nullopt;
  }
  return parseAudioBusId(*channelText);
}

common::JsonValue serializeBusStatus(const BusStatusSnapshot& snapshot) {
  common::JsonObject statusMap;
  statusMap.emplace("channel", common::JsonValue(formatAudioBusId(snapshot.busId)));
  statusMap.emplace("playing", common::JsonValue(snapshot.isPlaying));
  statusMap.emplace("paused", common::JsonValue(snapshot.isPaused));
  statusMap.emplace("playbackId", common::JsonValue(snapshot.playbackId));
  statusMap.emplace("title", common::JsonValue(snapshot.title));
  statusMap.emplace("url", common::JsonValue(snapshot.url));
  statusMap.emplace("volume", common::JsonValue(snapshot.volumePercent));
  statusMap.emplace("positionMs", common::JsonValue(snapshot.positionMs));
  statusMap.emplace("durationMs", common::JsonValue(snapshot.durationMs));
  return common::JsonValue(std::move(statusMap));
}

common::JsonValue serializeLevelPair(const BusLevelReading& reading) {
  common::JsonObject levelMap;
  levelMap.emplace("rms", common::JsonValue(static_cast<double>(reading.rms)));
  levelMap.emplace("peak", common::JsonValue(static_cast<double>(reading.peak)));
  return common::JsonValue(std::move(levelMap));
}

int mapPlayErrorCode(PlayErrorKind kind) noexcept {
  switch (kind) {
    case PlayErrorKind::PathForbidden: return common::JSONRPC_PATH_FORBIDDEN;
    case PlayErrorKind::DecodeFailed: return common::JSONRPC_DECODE_ERROR;
    case PlayErrorKind::BackendFailed: return common::JSONRPC_BACKEND_ERROR;
    case PlayErrorKind::InvalidParams:
    case PlayErrorKind::None: return common::JSONRPC_INVALID_PARAMS;
  }
  return common::JSONRPC_INTERNAL_ERROR;
}

bool isOptionalStringFieldValid(const common::JsonValue& params,
                                std::string_view key,
                                std::string& targetOut,
                                std::string& errorOut) {
  const auto* field = params.findField(key);
  if (field == nullptr) {
    return true;
  }
  const auto text = field->asString();
  if (!text.has_value()) {
    errorOut = "Field '" + std::string(key) + "' must be a string";
    return false;
  }
  targetOut = std::string(*text);
  return true;
}

std::optional<int> parseRoundedVolumePercent(const common::JsonValue* field) noexcept {
  if (field == nullptr) {
    return std::nullopt;
  }
  const auto numeric = field->asNumber();
  if (!numeric.has_value() || !std::isfinite(*numeric) || *numeric < MIN_VOLUME_PERCENT ||
      *numeric > MAX_VOLUME_PERCENT) {
    return std::nullopt;
  }
  return static_cast<int>(std::lround(*numeric));
}

bool isOptionalRangedIntFieldValid(const common::JsonValue& params,
                                   std::string_view key,
                                   std::int64_t minValue,
                                   std::int64_t maxValue,
                                   std::optional<std::int64_t>& valueOut,
                                   std::string& errorOut) {
  const auto* field = params.findField(key);
  if (field == nullptr) {
    return true;
  }
  const auto numeric = field->asNumber();
  if (!numeric.has_value() || !std::isfinite(*numeric)) {
    errorOut = "Field '" + std::string(key) + "' must be a finite number";
    return false;
  }
  const auto rounded = static_cast<std::int64_t>(std::llround(*numeric));
  if (rounded < minValue || rounded > maxValue) {
    errorOut = "Field '" + std::string(key) + "' is out of valid numeric range";
    return false;
  }
  valueOut = rounded;
  return true;
}

std::optional<std::uint64_t> parseNonNegativePositionMs(const common::JsonValue* field) noexcept {
  if (field == nullptr) {
    return std::nullopt;
  }
  const auto numeric = field->asNumber();
  if (!numeric.has_value() || !std::isfinite(*numeric) || *numeric < 0.0 ||
      *numeric > static_cast<double>(MAX_POSITION_MS)) {
    return std::nullopt;
  }
  return static_cast<std::uint64_t>(std::llround(*numeric));
}

bool isOptionalPlayFieldsValid(const common::JsonValue& params,
                               PlayCommand& commandOut,
                               std::string& errorOut) {
  std::string optionalDevice;
  const bool hasValidStrings =
      isOptionalStringFieldValid(params, "url", commandOut.url, errorOut) &&
      isOptionalStringFieldValid(params, "audioBase64", commandOut.audioBase64, errorOut) &&
      isOptionalStringFieldValid(params, "format", commandOut.format, errorOut) &&
      isOptionalStringFieldValid(params, "title", commandOut.title, errorOut) &&
      isOptionalStringFieldValid(params, "device", optionalDevice, errorOut);
  if (!hasValidStrings) {
    return false;
  }
  if (params.findField("device") != nullptr) {
    commandOut.deviceId = std::move(optionalDevice);
  }

  std::optional<std::int64_t> volume;
  std::optional<std::int64_t> positionMs;
  std::optional<std::int64_t> sampleRate;
  std::optional<std::int64_t> channels;
  const bool hasValidNumbers =
      isOptionalRangedIntFieldValid(params, "volume", MIN_VOLUME_PERCENT, MAX_VOLUME_PERCENT,
                                    volume, errorOut) &&
      isOptionalRangedIntFieldValid(params, "positionMs", 0, MAX_POSITION_MS, positionMs,
                                    errorOut) &&
      isOptionalRangedIntFieldValid(params, "sampleRate", 1, MAX_PCM_RATE_HZ, sampleRate,
                                    errorOut) &&
      isOptionalRangedIntFieldValid(params, "channels", 1, MAX_PCM_CHANNELS, channels, errorOut);
  if (!hasValidNumbers) {
    return false;
  }

  if (volume.has_value()) commandOut.volumePercent = static_cast<int>(*volume);
  if (positionMs.has_value()) commandOut.startPositionMs = static_cast<std::uint64_t>(*positionMs);
  if (sampleRate.has_value()) commandOut.pcmSampleRateHz = static_cast<std::uint32_t>(*sampleRate);
  if (channels.has_value()) commandOut.pcmChannels = static_cast<std::uint16_t>(*channels);
  return true;
}

}  // namespace

AudioRpcHandler::AudioRpcHandler(AudioEngine& engine, std::function<void()> onShutdownRequested)
    : engine_(engine), onShutdownRequested_(std::move(onShutdownRequested)) {}

common::WsMessageResponse AudioRpcHandler::handleTextMessage(std::uint64_t /*sessionId*/,
                                                             std::string_view rawMessage) {
  const auto parsed = common::parseJsonRpcRequest(rawMessage);
  if (!parsed.hasRequest()) {
    return {parsed.errorResponseJson, {}};
  }
  return dispatchRequest(*parsed.request);
}

std::string AudioRpcHandler::serializeLevelsNotification(const DualBusLevels& levels) {
  common::JsonObject params;
  params.emplace("music", serializeLevelPair(levels.music));
  params.emplace("voice", serializeLevelPair(levels.voice));
  params.emplace("ts", common::JsonValue(levels.timestampMs));
  return common::buildJsonRpcNotification("player.levels", common::JsonValue(std::move(params)));
}

std::string AudioRpcHandler::serializeProgressNotification(const BusProgressNotice& progress) {
  common::JsonObject params;
  params.emplace("channel", common::JsonValue(formatAudioBusId(progress.busId)));
  params.emplace("positionMs", common::JsonValue(progress.positionMs));
  params.emplace("durationMs", common::JsonValue(progress.durationMs));
  return common::buildJsonRpcNotification("player.progress", common::JsonValue(std::move(params)));
}

std::string AudioRpcHandler::serializeEndedNotification(const BusEndedNotice& notice) {
  common::JsonObject params;
  params.emplace("channel", common::JsonValue(formatAudioBusId(notice.busId)));
  params.emplace("url", common::JsonValue(notice.url));
  params.emplace("reason", common::JsonValue(notice.reason));
  params.emplace("playbackId", common::JsonValue(notice.playbackId));
  return common::buildJsonRpcNotification("player.ended", common::JsonValue(std::move(params)));
}

common::WsMessageResponse AudioRpcHandler::dispatchRequest(const common::JsonRpcRequest& req) {
  if (req.method == "system.hello") return handleHello(req);
  if (req.method == "system.ping") return handlePing(req);
  if (req.method == "system.shutdown") return handleShutdown(req);
  if (req.method == "player.play") return handlePlay(req);
  if (req.method == "player.stop" || req.method == "player.pause" ||
      req.method == "player.resume") {
    return handleBusAction(req, req.method);
  }
  if (req.method == "player.seek") return handleSeek(req);
  if (req.method == "player.volume") return handleVolume(req);
  if (req.method == "player.device") return handleSelectDevice(req);
  if (req.method == "player.status") return handleStatus(req);
  if (req.method == "player.devices") return handleDevices(req);
  return buildErrorReply(req, common::JSONRPC_METHOD_NOT_FOUND,
                         "Unknown JSON-RPC method: " + req.method);
}

common::WsMessageResponse AudioRpcHandler::buildReply(const common::JsonRpcRequest& req,
                                                      common::JsonValue result,
                                                      std::function<void()> afterSend) {
  if (req.isNotification()) {
    return {std::nullopt, std::move(afterSend)};
  }
  return {common::buildJsonRpcResult(*req.id, std::move(result)), std::move(afterSend)};
}

common::WsMessageResponse AudioRpcHandler::buildErrorReply(const common::JsonRpcRequest& req,
                                                           int errorCode,
                                                           std::string_view message) {
  if (req.isNotification()) {
    return {std::nullopt, {}};
  }
  return {common::buildJsonRpcError(*req.id, errorCode, message), {}};
}

common::WsMessageResponse AudioRpcHandler::handleHello(const common::JsonRpcRequest& req) {
  common::JsonArray features{
      common::JsonValue("dual-bus"),
      common::JsonValue("levels-30hz"),
      common::JsonValue("progress-1hz"),
      common::JsonValue("seek"),
      common::JsonValue("device-switch"),
#ifdef ELYSIA_HAS_OS_AAC_DECODER
      common::JsonValue("aac-m4a"),
#endif
  };

  common::JsonObject payload;
  payload.emplace("protocolVersion", common::JsonValue(AUDIO_EXECUTOR_PROTOCOL_VERSION));
  payload.emplace("role", common::JsonValue(AUDIO_EXECUTOR_ROLE));
  payload.emplace("platform", common::JsonValue(getPlatformTag()));
  payload.emplace("backend", common::JsonValue(engine_.getBackendName()));
  payload.emplace("driver", common::JsonValue(engine_.getActiveDriverName()));
  payload.emplace("isFallbackNull", common::JsonValue(engine_.isUsingFallbackNullDevice()));
  payload.emplace("features", common::JsonValue(std::move(features)));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse AudioRpcHandler::handlePing(const common::JsonRpcRequest& req) {
  common::JsonObject payload;
  payload.emplace("pong", common::JsonValue(true));
  payload.emplace("ts", common::JsonValue(getCurrentEpochMillis()));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse AudioRpcHandler::handleShutdown(const common::JsonRpcRequest& req) {
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  return buildReply(req, common::JsonValue(std::move(payload)), onShutdownRequested_);
}

common::WsMessageResponse AudioRpcHandler::handlePlay(const common::JsonRpcRequest& req) {
  const auto busId = extractBusFromParams(req.params);
  if (!busId.has_value()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS, INVALID_CHANNEL_ERROR);
  }

  PlayCommand command{};
  command.busId = *busId;
  std::string fieldError;
  if (!isOptionalPlayFieldsValid(req.params, command, fieldError)) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS, fieldError);
  }

  const PlayOutcome outcome = engine_.play(command);
  if (!outcome.isOk()) {
    return buildErrorReply(req, mapPlayErrorCode(outcome.errorKind), outcome.errorMessage);
  }

  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("channel", common::JsonValue(formatAudioBusId(*busId)));
  payload.emplace("durationMs", common::JsonValue(outcome.durationMs));
  payload.emplace("playbackId", common::JsonValue(outcome.playbackId));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse AudioRpcHandler::handleBusAction(const common::JsonRpcRequest& req,
                                                           std::string_view actionName) {
  const auto busId = extractBusFromParams(req.params);
  if (!busId.has_value()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS, INVALID_CHANNEL_ERROR);
  }

  if (actionName == "player.stop") {
    engine_.stopBus(*busId);
  } else if (actionName == "player.pause") {
    engine_.pauseBus(*busId);
  } else {
    engine_.resumeBus(*busId);
  }

  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("channel", common::JsonValue(formatAudioBusId(*busId)));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse AudioRpcHandler::handleSeek(const common::JsonRpcRequest& req) {
  const auto busId = extractBusFromParams(req.params);
  if (!busId.has_value()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS, INVALID_CHANNEL_ERROR);
  }
  const auto targetPos = parseNonNegativePositionMs(req.params.findField("positionMs"));
  if (!targetPos.has_value()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                           "Field 'positionMs' must be a non-negative finite number");
  }

  const std::uint64_t actualPos = engine_.seekBus(*busId, *targetPos);
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("channel", common::JsonValue(formatAudioBusId(*busId)));
  payload.emplace("positionMs", common::JsonValue(actualPos));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse AudioRpcHandler::handleVolume(const common::JsonRpcRequest& req) {
  const auto busId = extractBusFromParams(req.params);
  if (!busId.has_value()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS, INVALID_CHANNEL_ERROR);
  }
  const auto volumeVal = parseRoundedVolumePercent(req.params.findField("volume"));
  if (!volumeVal.has_value()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                           "Field 'volume' must be a finite number between 0 and 100");
  }

  engine_.setVolume(*busId, *volumeVal);
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("channel", common::JsonValue(formatAudioBusId(*busId)));
  payload.emplace("volume", common::JsonValue(*volumeVal));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse AudioRpcHandler::handleSelectDevice(const common::JsonRpcRequest& req) {
  const auto* deviceField = req.params.findField("deviceId");
  if (deviceField == nullptr) {
    deviceField = req.params.findField("device");
  }
  const auto deviceId = deviceField != nullptr ? deviceField->asString() : std::nullopt;
  if (!deviceId.has_value()) {
    return buildErrorReply(req, common::JSONRPC_INVALID_PARAMS,
                           "Field 'deviceId' must be a string");
  }

  const std::string selectError = engine_.selectDevice(*deviceId);
  if (!selectError.empty()) {
    return buildErrorReply(req, common::JSONRPC_BACKEND_ERROR, selectError);
  }
  common::JsonObject payload;
  payload.emplace("ok", common::JsonValue(true));
  payload.emplace("deviceId", common::JsonValue(*deviceId));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse AudioRpcHandler::handleStatus(const common::JsonRpcRequest& req) {
  const DualBusStatus status = engine_.getStatus();
  common::JsonObject payload;
  payload.emplace("music", serializeBusStatus(status.music));
  payload.emplace("voice", serializeBusStatus(status.voice));
  payload.emplace("driver", common::JsonValue(engine_.getActiveDriverName()));
  payload.emplace("isFallbackNull", common::JsonValue(engine_.isUsingFallbackNullDevice()));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

common::WsMessageResponse AudioRpcHandler::handleDevices(const common::JsonRpcRequest& req) {
  const auto devices = engine_.listDevices();
  common::JsonArray list;
  list.reserve(devices.size());
  for (const auto& device : devices) {
    common::JsonObject entry;
    entry.emplace("id", common::JsonValue(device.id));
    entry.emplace("name", common::JsonValue(device.name));
    entry.emplace("isDefault", common::JsonValue(device.isDefault));
    list.emplace_back(std::move(entry));
  }

  common::JsonObject payload;
  payload.emplace("devices", common::JsonValue(std::move(list)));
  return buildReply(req, common::JsonValue(std::move(payload)));
}

}  // namespace elysia::audio
