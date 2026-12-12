#pragma once

#include "elysia/audio/audio_engine.hpp"
#include "elysia/common/json_rpc.hpp"
#include "elysia/common/ws_server.hpp"

#include <cstdint>
#include <functional>
#include <string>
#include <string_view>

namespace elysia::audio {

/** Protocol version advertised in system.hello per 62-plugin-audio.md. */
inline constexpr int AUDIO_EXECUTOR_PROTOCOL_VERSION = 1;

/** Canonical role string advertised in system.hello per 62-plugin-audio.md. */
inline constexpr std::string_view AUDIO_EXECUTOR_ROLE = "audio-executor";

/**
 * JSON-RPC 2.0 method router translating wire requests into AudioEngine operations
 * and serializing asynchronous player.* notifications.
 */
class AudioRpcHandler {
 public:
  /**
   * Creates an RPC handler backed by engine and a shutdown callback.
   *
   * @param engine Dual-bus audio engine instance.
   * @param onShutdownRequested Callback executed after sending system.shutdown reply.
   */
  AudioRpcHandler(AudioEngine& engine, std::function<void()> onShutdownRequested);

  /**
   * Parses and executes a single incoming JSON-RPC 2.0 WebSocket text message.
   *
   * @param sessionId Authenticated WebSocket session identifier.
   * @param rawMessage Raw UTF-8 JSON-RPC request text.
   * @return Optional reply payload and post-send action (used by system.shutdown).
   */
  common::WsMessageResponse handleTextMessage(std::uint64_t sessionId, std::string_view rawMessage);

  /** Serializes a 30 Hz player.levels JSON-RPC 2.0 notification. */
  static std::string serializeLevelsNotification(const DualBusLevels& levels);

  /** Serializes a 1 Hz player.progress JSON-RPC 2.0 notification. */
  static std::string serializeProgressNotification(const BusProgressNotice& progress);

  /** Serializes a player.ended JSON-RPC 2.0 notification. */
  static std::string serializeEndedNotification(const BusEndedNotice& notice);

 private:
  common::WsMessageResponse dispatchRequest(const common::JsonRpcRequest& req);
  common::WsMessageResponse buildReply(const common::JsonRpcRequest& req,
                                       common::JsonValue result,
                                       std::function<void()> afterSend = {});
  common::WsMessageResponse buildErrorReply(const common::JsonRpcRequest& req,
                                            int errorCode,
                                            std::string_view message);

  common::WsMessageResponse handleHello(const common::JsonRpcRequest& req);
  common::WsMessageResponse handlePing(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleShutdown(const common::JsonRpcRequest& req);
  common::WsMessageResponse handlePlay(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleBusAction(const common::JsonRpcRequest& req,
                                            std::string_view actionName);
  common::WsMessageResponse handleSeek(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleVolume(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleSelectDevice(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleStatus(const common::JsonRpcRequest& req);
  common::WsMessageResponse handleDevices(const common::JsonRpcRequest& req);

  AudioEngine& engine_;
  std::function<void()> onShutdownRequested_;
};

}  // namespace elysia::audio
