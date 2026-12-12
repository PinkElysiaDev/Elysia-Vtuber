#include "elysia/common/json_rpc.hpp"

namespace elysia::common {

namespace {

constexpr std::string_view JSONRPC_VERSION = "2.0";

bool isValidRpcId(const JsonValue& candidate) noexcept {
  return candidate.isString() || candidate.isNumber() || candidate.isNull();
}

bool isValidParamsField(const JsonValue& envelope, JsonValue& paramsOut) {
  const JsonValue* paramsField = envelope.findField("params");
  if (paramsField == nullptr) {
    return true;
  }
  if (!paramsField->isObject() && !paramsField->isArray()) {
    return false;
  }
  paramsOut = *paramsField;
  return true;
}

}  // namespace

JsonRpcParseOutcome parseJsonRpcRequest(std::string_view rawMessage) {
  JsonParseResult parsed = parseJson(rawMessage);
  if (!parsed.hasValue()) {
    return {std::nullopt,
            buildJsonRpcError(JsonValue(nullptr), JSONRPC_PARSE_ERROR, parsed.errorMessage)};
  }

  const JsonValue& envelope = *parsed.value;
  if (!envelope.isObject()) {
    return {std::nullopt,
            buildJsonRpcError(JsonValue(nullptr), JSONRPC_INVALID_REQUEST,
                              "JSON-RPC request must be an object")};
  }

  std::optional<JsonValue> requestId;
  if (const JsonValue* idField = envelope.findField("id")) {
    if (!isValidRpcId(*idField)) {
      return {std::nullopt,
              buildJsonRpcError(JsonValue(nullptr), JSONRPC_INVALID_REQUEST,
                                "JSON-RPC id must be a string, number, or null")};
    }
    requestId = *idField;
  }
  const JsonValue replyId = requestId.value_or(JsonValue(nullptr));

  const JsonValue* versionField = envelope.findField("jsonrpc");
  if (versionField == nullptr || versionField->asString() != JSONRPC_VERSION) {
    return {std::nullopt,
            buildJsonRpcError(replyId, JSONRPC_INVALID_REQUEST, "Field 'jsonrpc' must be '2.0'")};
  }

  const JsonValue* methodField = envelope.findField("method");
  const auto methodName = methodField != nullptr ? methodField->asString() : std::nullopt;
  if (!methodName.has_value() || methodName->empty()) {
    return {std::nullopt,
            buildJsonRpcError(replyId, JSONRPC_INVALID_REQUEST,
                              "Field 'method' must be a non-empty string")};
  }

  JsonValue params(JsonObject{});
  if (!isValidParamsField(envelope, params)) {
    return {std::nullopt,
            buildJsonRpcError(replyId, JSONRPC_INVALID_PARAMS,
                              "Field 'params' must be an object or array")};
  }
  return {JsonRpcRequest{std::move(requestId), std::string(*methodName), std::move(params)},
          std::nullopt};
}

std::string buildJsonRpcResult(const JsonValue& id, JsonValue result) {
  JsonObject envelope;
  envelope.emplace("jsonrpc", JsonValue(JSONRPC_VERSION));
  envelope.emplace("id", id);
  envelope.emplace("result", std::move(result));
  return serializeJson(JsonValue(std::move(envelope)));
}

std::string buildJsonRpcError(const JsonValue& id, int code, std::string_view message) {
  JsonObject errorObj;
  errorObj.emplace("code", JsonValue(code));
  errorObj.emplace("message", JsonValue(message));

  JsonObject envelope;
  envelope.emplace("jsonrpc", JsonValue(JSONRPC_VERSION));
  envelope.emplace("id", id);
  envelope.emplace("error", JsonValue(std::move(errorObj)));
  return serializeJson(JsonValue(std::move(envelope)));
}

std::string buildJsonRpcNotification(std::string_view method, JsonValue params) {
  JsonObject envelope;
  envelope.emplace("jsonrpc", JsonValue(JSONRPC_VERSION));
  envelope.emplace("method", JsonValue(method));
  envelope.emplace("params", std::move(params));
  return serializeJson(JsonValue(std::move(envelope)));
}

}  // namespace elysia::common
