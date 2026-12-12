#pragma once

#include "elysia/common/json.hpp"

#include <optional>
#include <string>
#include <string_view>

namespace elysia::common {

/** Standard JSON-RPC 2.0 error codes and executor domain error codes. */
inline constexpr int JSONRPC_PARSE_ERROR = -32700;
inline constexpr int JSONRPC_INVALID_REQUEST = -32600;
inline constexpr int JSONRPC_METHOD_NOT_FOUND = -32601;
inline constexpr int JSONRPC_INVALID_PARAMS = -32602;
inline constexpr int JSONRPC_INTERNAL_ERROR = -32603;
inline constexpr int JSONRPC_PATH_FORBIDDEN = -32001;
inline constexpr int JSONRPC_DECODE_ERROR = -32002;
inline constexpr int JSONRPC_BACKEND_ERROR = -32003;

/** Parsed JSON-RPC 2.0 request or notification envelope. */
struct JsonRpcRequest {
  std::optional<JsonValue> id;
  std::string method;
  JsonValue params;

  /** Returns true iff this envelope is a notification without an id. */
  bool isNotification() const noexcept { return !id.has_value(); }
};

/** Result of parsing a raw JSON-RPC 2.0 wire frame. */
struct JsonRpcParseOutcome {
  std::optional<JsonRpcRequest> request;
  std::optional<std::string> errorResponseJson;

  /** Returns true iff a valid request/notification envelope was parsed. */
  bool hasRequest() const noexcept { return request.has_value(); }
};

/**
 * Parses and validates a raw JSON-RPC 2.0 request text message.
 *
 * @param rawMessage Incoming WebSocket text payload.
 * @return Parsed request on success, or a pre-serialized JSON-RPC 2.0 error reply on failure.
 */
JsonRpcParseOutcome parseJsonRpcRequest(std::string_view rawMessage);

/**
 * Serializes a JSON-RPC 2.0 success response message.
 *
 * @param id Request identifier echoed back to the caller.
 * @param result Result JSON value.
 * @return Compact serialized JSON-RPC 2.0 response string.
 */
std::string buildJsonRpcResult(const JsonValue& id, JsonValue result);

/**
 * Serializes a JSON-RPC 2.0 error response message.
 *
 * @param id Request identifier (or JsonValue(nullptr) when unknown).
 * @param code JSON-RPC integer error code.
 * @param message Human-readable diagnostic message.
 * @return Compact serialized JSON-RPC 2.0 error response string.
 */
std::string buildJsonRpcError(const JsonValue& id, int code, std::string_view message);

/**
 * Serializes a JSON-RPC 2.0 server-initiated notification (no id field).
 *
 * @param method Notification method name.
 * @param params Notification payload object.
 * @return Compact serialized JSON-RPC 2.0 notification string.
 */
std::string buildJsonRpcNotification(std::string_view method, JsonValue params);

}  // namespace elysia::common
