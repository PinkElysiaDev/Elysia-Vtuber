#pragma once

#include <cstddef>
#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace elysia::common {

class JsonValue;

/** Ordered JSON array container. */
using JsonArray = std::vector<JsonValue>;

/** Lexicographically ordered JSON object map. */
using JsonObject = std::map<std::string, JsonValue, std::less<>>;

/** Maximum permitted JSON nesting depth during parsing. */
inline constexpr std::size_t MAX_JSON_NESTING_DEPTH = 64;

/** Maximum permitted JSON input payload size in bytes (24 MiB to cover base64 audio). */
inline constexpr std::size_t MAX_JSON_PAYLOAD_BYTES = 24 * 1024 * 1024;

/**
 * Lightweight RFC 8259 JSON value representation.
 */
class JsonValue {
 public:
  using Storage =
      std::variant<std::nullptr_t, bool, double, std::string, JsonArray, JsonObject>;

  /** Constructs a JSON null value. */
  JsonValue() noexcept : storage_(nullptr) {}

  /** Constructs a JSON null value explicitly. */
  JsonValue(std::nullptr_t) noexcept : storage_(nullptr) {}

  /** Constructs a JSON boolean value. */
  JsonValue(bool isTrue) noexcept : storage_(isTrue) {}

  /** Constructs a JSON number from a signed 32-bit integer. */
  JsonValue(int value) noexcept : storage_(static_cast<double>(value)) {}

  /** Constructs a JSON number from a signed 64-bit integer. */
  JsonValue(std::int64_t value) noexcept : storage_(static_cast<double>(value)) {}

  /** Constructs a JSON number from an unsigned 64-bit integer. */
  JsonValue(std::uint64_t value) noexcept : storage_(static_cast<double>(value)) {}

  /** Constructs a JSON number from a double-precision float. */
  JsonValue(double value) noexcept : storage_(value) {}

  /** Constructs a JSON string from a null-terminated C string. */
  JsonValue(const char* value) : storage_(std::string(value)) {}

  /** Constructs a JSON string from a string view. */
  JsonValue(std::string_view value) : storage_(std::string(value)) {}

  /** Constructs a JSON string from an owned std::string. */
  JsonValue(std::string value) noexcept : storage_(std::move(value)) {}

  /** Constructs a JSON array. */
  JsonValue(JsonArray value) noexcept : storage_(std::move(value)) {}

  /** Constructs a JSON object. */
  JsonValue(JsonObject value) noexcept : storage_(std::move(value)) {}

  /** Copy-constructs a JSON value tree. */
  JsonValue(const JsonValue& other);

  /** Move-constructs a JSON value tree. */
  JsonValue(JsonValue&& other) noexcept;

  /** Copy-assigns a JSON value tree. */
  JsonValue& operator=(const JsonValue& other);

  /** Move-assigns a JSON value tree. */
  JsonValue& operator=(JsonValue&& other) noexcept;

  /** Destroys the JSON value tree. */
  ~JsonValue();

  /** Returns true iff the value holds JSON null. */
  bool isNull() const noexcept;

  /** Returns true iff the value holds a JSON boolean. */
  bool isBool() const noexcept;

  /** Returns true iff the value holds a JSON number. */
  bool isNumber() const noexcept;

  /** Returns true iff the value holds a JSON string. */
  bool isString() const noexcept;

  /** Returns true iff the value holds a JSON array. */
  bool isArray() const noexcept;

  /** Returns true iff the value holds a JSON object. */
  bool isObject() const noexcept;

  /** Returns the boolean value if present, otherwise std::nullopt. */
  std::optional<bool> asBool() const noexcept;

  /** Returns the floating-point number if present, otherwise std::nullopt. */
  std::optional<double> asNumber() const noexcept;

  /** Returns an exact integer value if present and representable, otherwise std::nullopt. */
  std::optional<std::int64_t> asInt64() const noexcept;

  /** Returns a non-owning view of the string if present, otherwise std::nullopt. */
  std::optional<std::string_view> asString() const noexcept;

  /** Returns a pointer to the underlying array, or nullptr if not an array. */
  const JsonArray* asArray() const noexcept;

  /** Returns a pointer to the underlying object, or nullptr if not an object. */
  const JsonObject* asObject() const noexcept;

  /** Looks up a member field by key on an object value; returns nullptr if absent or not an object. */
  const JsonValue* findField(std::string_view key) const noexcept;

  /** Exposes read-only access to the underlying variant storage for serialization. */
  const Storage& getStorage() const noexcept { return storage_; }

 private:
  Storage storage_;
};

/** Result of parsing a JSON text document. */
struct JsonParseResult {
  std::optional<JsonValue> value;
  std::string errorMessage;

  /** Returns true iff parsing succeeded and value is populated. */
  bool hasValue() const noexcept { return value.has_value(); }
};

/**
 * Parses a UTF-8 RFC 8259 JSON string into a JsonValue tree.
 * Enforces nesting depth and payload byte limits.
 *
 * @param input UTF-8 JSON document text.
 * @return Parsed value on success, or descriptive error message on failure.
 */
JsonParseResult parseJson(std::string_view input);

/**
 * Serializes a JsonValue tree into compact RFC 8259 JSON text.
 *
 * @param value Value to serialize.
 * @return Compact JSON string.
 */
std::string serializeJson(const JsonValue& value);

}  // namespace elysia::common
