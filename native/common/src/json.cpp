#include "elysia/common/json.hpp"

#include <charconv>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <limits>

namespace elysia::common {

namespace {

constexpr std::uint32_t CONTROL_CHAR_LIMIT = 0x20U;
constexpr std::size_t HEX_ESCAPE_DIGITS = 4;
constexpr std::uint32_t HEX_BASE = 16;
constexpr std::uint32_t HEX_ALPHA_OFFSET = 10;
constexpr std::size_t UNICODE_ESCAPE_PREFIX_LEN = 2;
constexpr std::uint32_t UTF16_HIGH_SURROGATE_MIN = 0xD800U;
constexpr std::uint32_t UTF16_HIGH_SURROGATE_MAX = 0xDBFFU;
constexpr std::uint32_t UTF16_LOW_SURROGATE_MIN = 0xDC00U;
constexpr std::uint32_t UTF16_LOW_SURROGATE_MAX = 0xDFFFU;
constexpr std::uint32_t UTF16_SURROGATE_BASE = 0x10000U;
constexpr std::uint32_t UTF16_SURROGATE_SHIFT = 10;

constexpr std::uint32_t UTF8_1BYTE_MAX = 0x7FU;
constexpr std::uint32_t UTF8_2BYTE_MAX = 0x7FFU;
constexpr std::uint32_t UTF8_3BYTE_MAX = 0xFFFFU;
constexpr std::uint32_t UTF8_CONT_MASK = 0x3FU;
constexpr std::uint32_t UTF8_CONT_PREFIX = 0x80U;
constexpr std::uint32_t UTF8_2BYTE_PREFIX = 0xC0U;
constexpr std::uint32_t UTF8_3BYTE_PREFIX = 0xE0U;
constexpr std::uint32_t UTF8_4BYTE_PREFIX = 0xF0U;
constexpr std::uint32_t SHIFT_6 = 6;
constexpr std::uint32_t SHIFT_12 = 12;
constexpr std::uint32_t SHIFT_18 = 18;

constexpr std::size_t NUMBER_FORMAT_BUFFER_SIZE = 64;
constexpr std::size_t HEX_ESCAPE_BUFFER_SIZE = 8;
constexpr double MAX_SAFE_INT_DOUBLE = 9007199254740991.0;

void appendUtf8CodePoint(std::string& output, std::uint32_t codePoint) {
  if (codePoint <= UTF8_1BYTE_MAX) {
    output.push_back(static_cast<char>(codePoint));
    return;
  }
  if (codePoint <= UTF8_2BYTE_MAX) {
    output.push_back(static_cast<char>(UTF8_2BYTE_PREFIX | (codePoint >> SHIFT_6)));
    output.push_back(static_cast<char>(UTF8_CONT_PREFIX | (codePoint & UTF8_CONT_MASK)));
    return;
  }
  if (codePoint <= UTF8_3BYTE_MAX) {
    output.push_back(static_cast<char>(UTF8_3BYTE_PREFIX | (codePoint >> SHIFT_12)));
    output.push_back(
        static_cast<char>(UTF8_CONT_PREFIX | ((codePoint >> SHIFT_6) & UTF8_CONT_MASK)));
    output.push_back(static_cast<char>(UTF8_CONT_PREFIX | (codePoint & UTF8_CONT_MASK)));
    return;
  }
  output.push_back(static_cast<char>(UTF8_4BYTE_PREFIX | (codePoint >> SHIFT_18)));
  output.push_back(
      static_cast<char>(UTF8_CONT_PREFIX | ((codePoint >> SHIFT_12) & UTF8_CONT_MASK)));
  output.push_back(
      static_cast<char>(UTF8_CONT_PREFIX | ((codePoint >> SHIFT_6) & UTF8_CONT_MASK)));
  output.push_back(static_cast<char>(UTF8_CONT_PREFIX | (codePoint & UTF8_CONT_MASK)));
}

std::optional<std::uint32_t> parseHexDigit(char ch) noexcept {
  if (ch >= '0' && ch <= '9') {
    return static_cast<std::uint32_t>(ch - '0');
  }
  if (ch >= 'a' && ch <= 'f') {
    return static_cast<std::uint32_t>(HEX_ALPHA_OFFSET + (ch - 'a'));
  }
  if (ch >= 'A' && ch <= 'F') {
    return static_cast<std::uint32_t>(HEX_ALPHA_OFFSET + (ch - 'A'));
  }
  return std::nullopt;
}

class JsonParser {
 public:
  explicit JsonParser(std::string_view input) : input_(input) {}

  JsonParseResult parseDocument() {
    if (input_.size() > MAX_JSON_PAYLOAD_BYTES) {
      return {std::nullopt, "JSON payload exceeds maximum size"};
    }
    skipWhitespace();
    JsonParseResult rootResult = parseValue(0);
    if (!rootResult.hasValue()) {
      return rootResult;
    }
    skipWhitespace();
    if (cursor_ != input_.size()) {
      return {std::nullopt, "Unexpected trailing characters after JSON document"};
    }
    return rootResult;
  }

 private:
  bool isAtEnd() const noexcept { return cursor_ >= input_.size(); }

  char peekChar() const noexcept { return input_[cursor_]; }

  void skipWhitespace() noexcept {
    while (!isAtEnd()) {
      const char ch = peekChar();
      if (ch != ' ' && ch != '\t' && ch != '\r' && ch != '\n') {
        return;
      }
      ++cursor_;
    }
  }

  JsonParseResult parseValue(std::size_t depth) {
    if (depth > MAX_JSON_NESTING_DEPTH) {
      return {std::nullopt, "JSON nesting depth limit exceeded"};
    }
    skipWhitespace();
    if (isAtEnd()) {
      return {std::nullopt, "Unexpected end of JSON input"};
    }

    const char ch = peekChar();
    if (ch == 'n') return parseLiteral("null", JsonValue(nullptr));
    if (ch == 't') return parseLiteral("true", JsonValue(true));
    if (ch == 'f') return parseLiteral("false", JsonValue(false));
    if (ch == '"') return parseStringValue();
    if (ch == '[') return parseArray(depth + 1);
    if (ch == '{') return parseObject(depth + 1);
    if (ch == '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    return {std::nullopt, "Unexpected token in JSON value"};
  }

  JsonParseResult parseLiteral(std::string_view literal, JsonValue value) {
    if (input_.substr(cursor_, literal.size()) != literal) {
      return {std::nullopt, "Invalid JSON literal"};
    }
    cursor_ += literal.size();
    return {std::move(value), {}};
  }

  std::optional<std::uint32_t> parseFourHexDigits() {
    if (cursor_ + HEX_ESCAPE_DIGITS > input_.size()) {
      return std::nullopt;
    }
    std::uint32_t value = 0;
    for (std::size_t idx = 0; idx < HEX_ESCAPE_DIGITS; ++idx) {
      const auto digit = parseHexDigit(input_[cursor_ + idx]);
      if (!digit.has_value()) {
        return std::nullopt;
      }
      value = (value * HEX_BASE) + *digit;
    }
    cursor_ += HEX_ESCAPE_DIGITS;
    return value;
  }

  std::string parseUnicodeEscape(std::string& output) {
    const auto firstUnit = parseFourHexDigits();
    if (!firstUnit.has_value()) {
      return "Invalid \\uXXXX unicode escape";
    }
    if (*firstUnit >= UTF16_LOW_SURROGATE_MIN && *firstUnit <= UTF16_LOW_SURROGATE_MAX) {
      return "Unexpected trailing UTF-16 surrogate";
    }
    if (*firstUnit < UTF16_HIGH_SURROGATE_MIN || *firstUnit > UTF16_HIGH_SURROGATE_MAX) {
      appendUtf8CodePoint(output, *firstUnit);
      return {};
    }
    if (cursor_ + UNICODE_ESCAPE_PREFIX_LEN > input_.size() || input_[cursor_] != '\\' ||
        input_[cursor_ + 1] != 'u') {
      return "Missing low surrogate after high surrogate";
    }
    cursor_ += UNICODE_ESCAPE_PREFIX_LEN;
    const auto secondUnit = parseFourHexDigits();
    if (!secondUnit.has_value() || *secondUnit < UTF16_LOW_SURROGATE_MIN ||
        *secondUnit > UTF16_LOW_SURROGATE_MAX) {
      return "Invalid low UTF-16 surrogate";
    }
    const std::uint32_t combined =
        UTF16_SURROGATE_BASE +
        (((*firstUnit - UTF16_HIGH_SURROGATE_MIN) << UTF16_SURROGATE_SHIFT) |
         (*secondUnit - UTF16_LOW_SURROGATE_MIN));
    appendUtf8CodePoint(output, combined);
    return {};
  }

  std::string parseEscapeChar(std::string& output) {
    if (isAtEnd()) {
      return "Unterminated escape sequence in JSON string";
    }
    const char escaped = input_[cursor_++];
    switch (escaped) {
      case '"': output.push_back('"'); return {};
      case '\\': output.push_back('\\'); return {};
      case '/': output.push_back('/'); return {};
      case 'b': output.push_back('\b'); return {};
      case 'f': output.push_back('\f'); return {};
      case 'n': output.push_back('\n'); return {};
      case 'r': output.push_back('\r'); return {};
      case 't': output.push_back('\t'); return {};
      case 'u': return parseUnicodeEscape(output);
      default: return "Invalid escape character in JSON string";
    }
  }

  std::optional<std::string> parseRawString(std::string& errorOut) {
    if (isAtEnd() || peekChar() != '"') {
      errorOut = "Expected '\"' to start JSON string";
      return std::nullopt;
    }
    ++cursor_;
    std::string decoded;
    while (!isAtEnd()) {
      const unsigned char ch = static_cast<unsigned char>(input_[cursor_++]);
      if (ch == '"') {
        return decoded;
      }
      if (ch < CONTROL_CHAR_LIMIT) {
        errorOut = "Unescaped control character in JSON string";
        return std::nullopt;
      }
      if (ch != '\\') {
        decoded.push_back(static_cast<char>(ch));
        continue;
      }
      errorOut = parseEscapeChar(decoded);
      if (!errorOut.empty()) {
        return std::nullopt;
      }
    }
    errorOut = "Unterminated JSON string";
    return std::nullopt;
  }

  JsonParseResult parseStringValue() {
    std::string error;
    auto text = parseRawString(error);
    if (!text.has_value()) {
      return {std::nullopt, std::move(error)};
    }
    return {JsonValue(std::move(*text)), {}};
  }

  bool hasDigitsAtCursor() noexcept {
    const std::size_t start = cursor_;
    while (!isAtEnd() && peekChar() >= '0' && peekChar() <= '9') {
      ++cursor_;
    }
    return cursor_ > start;
  }

  JsonParseResult parseNumber() {
    const std::size_t start = cursor_;
    if (peekChar() == '-') {
      ++cursor_;
    }
    if (isAtEnd()) {
      return {std::nullopt, "Incomplete JSON number"};
    }
    if (peekChar() == '0') {
      ++cursor_;
    } else if (!hasDigitsAtCursor()) {
      return {std::nullopt, "Invalid JSON number digits"};
    }
    if (!isAtEnd() && peekChar() == '.') {
      ++cursor_;
      if (!hasDigitsAtCursor()) {
        return {std::nullopt, "Missing fractional digits in JSON number"};
      }
    }
    if (!isAtEnd() && (peekChar() == 'e' || peekChar() == 'E')) {
      ++cursor_;
      if (!isAtEnd() && (peekChar() == '+' || peekChar() == '-')) {
        ++cursor_;
      }
      if (!hasDigitsAtCursor()) {
        return {std::nullopt, "Missing exponent digits in JSON number"};
      }
    }

    const std::string token(input_.substr(start, cursor_ - start));
    char* endPtr = nullptr;
    const double parsed = std::strtod(token.c_str(), &endPtr);
    if (endPtr != token.c_str() + token.size() || !std::isfinite(parsed)) {
      return {std::nullopt, "JSON number out of range"};
    }
    return {JsonValue(parsed), {}};
  }

  JsonParseResult parseArray(std::size_t nextDepth) {
    ++cursor_;
    skipWhitespace();
    JsonArray elements;
    if (!isAtEnd() && peekChar() == ']') {
      ++cursor_;
      return {JsonValue(std::move(elements)), {}};
    }

    while (true) {
      JsonParseResult item = parseValue(nextDepth);
      if (!item.hasValue()) {
        return item;
      }
      elements.push_back(std::move(*item.value));
      skipWhitespace();
      if (isAtEnd()) {
        return {std::nullopt, "Unterminated JSON array"};
      }
      const char sep = input_[cursor_++];
      if (sep == ']') {
        return {JsonValue(std::move(elements)), {}};
      }
      if (sep != ',') {
        return {std::nullopt, "Expected ',' or ']' in JSON array"};
      }
    }
  }

  JsonParseResult parseObject(std::size_t nextDepth) {
    ++cursor_;
    skipWhitespace();
    JsonObject members;
    if (!isAtEnd() && peekChar() == '}') {
      ++cursor_;
      return {JsonValue(std::move(members)), {}};
    }

    while (true) {
      skipWhitespace();
      std::string keyError;
      auto key = parseRawString(keyError);
      if (!key.has_value()) {
        return {std::nullopt, std::move(keyError)};
      }
      skipWhitespace();
      if (isAtEnd() || input_[cursor_++] != ':') {
        return {std::nullopt, "Expected ':' after JSON object key"};
      }
      JsonParseResult fieldValue = parseValue(nextDepth);
      if (!fieldValue.hasValue()) {
        return fieldValue;
      }
      members.insert_or_assign(std::move(*key), std::move(*fieldValue.value));
      skipWhitespace();
      if (isAtEnd()) {
        return {std::nullopt, "Unterminated JSON object"};
      }
      const char sep = input_[cursor_++];
      if (sep == '}') {
        return {JsonValue(std::move(members)), {}};
      }
      if (sep != ',') {
        return {std::nullopt, "Expected ',' or '}' in JSON object"};
      }
    }
  }

  std::string_view input_;
  std::size_t cursor_ = 0;
};

void appendEscapedJsonString(std::string& output, std::string_view text) {
  output.push_back('"');
  for (unsigned char ch : text) {
    switch (ch) {
      case '"': output.append("\\\""); break;
      case '\\': output.append("\\\\"); break;
      case '\b': output.append("\\b"); break;
      case '\f': output.append("\\f"); break;
      case '\n': output.append("\\n"); break;
      case '\r': output.append("\\r"); break;
      case '\t': output.append("\\t"); break;
      default:
        if (ch < CONTROL_CHAR_LIMIT) {
          char escaped[HEX_ESCAPE_BUFFER_SIZE];
          std::snprintf(escaped, sizeof(escaped), "\\u%04x", static_cast<unsigned int>(ch));
          output.append(escaped);
        } else {
          output.push_back(static_cast<char>(ch));
        }
        break;
    }
  }
  output.push_back('"');
}

void appendJsonNumber(std::string& output, double number) {
  if (!std::isfinite(number)) {
    output.push_back('0');
    return;
  }
  char buffer[NUMBER_FORMAT_BUFFER_SIZE];
  const double truncated = std::trunc(number);
  if (number == truncated && std::abs(number) <= MAX_SAFE_INT_DOUBLE) {
    const auto intVal = static_cast<std::int64_t>(number);
    const auto conv = std::to_chars(buffer, buffer + sizeof(buffer), intVal);
    output.append(buffer, static_cast<std::size_t>(conv.ptr - buffer));
    return;
  }
  const auto conv = std::to_chars(buffer, buffer + sizeof(buffer), number);
  output.append(buffer, static_cast<std::size_t>(conv.ptr - buffer));
}

void appendSerializedValue(std::string& output, const JsonValue& value) {
  const auto& storage = value.getStorage();
  if (std::holds_alternative<std::nullptr_t>(storage)) {
    output.append("null");
    return;
  }
  if (const auto* boolPtr = std::get_if<bool>(&storage)) {
    output.append(*boolPtr ? "true" : "false");
    return;
  }
  if (const auto* numPtr = std::get_if<double>(&storage)) {
    appendJsonNumber(output, *numPtr);
    return;
  }
  if (const auto* strPtr = std::get_if<std::string>(&storage)) {
    appendEscapedJsonString(output, *strPtr);
    return;
  }
  if (const auto* arrPtr = std::get_if<JsonArray>(&storage)) {
    output.push_back('[');
    for (std::size_t idx = 0; idx < arrPtr->size(); ++idx) {
      if (idx > 0) {
        output.push_back(',');
      }
      appendSerializedValue(output, (*arrPtr)[idx]);
    }
    output.push_back(']');
    return;
  }
  const auto& objectMap = std::get<JsonObject>(storage);
  output.push_back('{');
  bool isFirst = true;
  for (const auto& [key, entryValue] : objectMap) {
    if (!isFirst) {
      output.push_back(',');
    }
    isFirst = false;
    appendEscapedJsonString(output, key);
    output.push_back(':');
    appendSerializedValue(output, entryValue);
  }
  output.push_back('}');
}

}  // namespace

JsonValue::JsonValue(const JsonValue& other) = default;
JsonValue::JsonValue(JsonValue&& other) noexcept = default;
JsonValue& JsonValue::operator=(const JsonValue& other) = default;
JsonValue& JsonValue::operator=(JsonValue&& other) noexcept = default;
JsonValue::~JsonValue() = default;

bool JsonValue::isNull() const noexcept {
  return std::holds_alternative<std::nullptr_t>(storage_);
}

bool JsonValue::isBool() const noexcept {
  return std::holds_alternative<bool>(storage_);
}

bool JsonValue::isNumber() const noexcept {
  return std::holds_alternative<double>(storage_);
}

bool JsonValue::isString() const noexcept {
  return std::holds_alternative<std::string>(storage_);
}

bool JsonValue::isArray() const noexcept {
  return std::holds_alternative<JsonArray>(storage_);
}

bool JsonValue::isObject() const noexcept {
  return std::holds_alternative<JsonObject>(storage_);
}

std::optional<bool> JsonValue::asBool() const noexcept {
  if (const auto* ptr = std::get_if<bool>(&storage_)) {
    return *ptr;
  }
  return std::nullopt;
}

std::optional<double> JsonValue::asNumber() const noexcept {
  if (const auto* ptr = std::get_if<double>(&storage_)) {
    return *ptr;
  }
  return std::nullopt;
}

std::optional<std::int64_t> JsonValue::asInt64() const noexcept {
  const auto* ptr = std::get_if<double>(&storage_);
  if (ptr == nullptr || !std::isfinite(*ptr) || std::abs(*ptr) > MAX_SAFE_INT_DOUBLE) {
    return std::nullopt;
  }
  if (std::trunc(*ptr) != *ptr) {
    return std::nullopt;
  }
  return static_cast<std::int64_t>(*ptr);
}

std::optional<std::string_view> JsonValue::asString() const noexcept {
  if (const auto* ptr = std::get_if<std::string>(&storage_)) {
    return std::string_view(*ptr);
  }
  return std::nullopt;
}

const JsonArray* JsonValue::asArray() const noexcept {
  return std::get_if<JsonArray>(&storage_);
}

const JsonObject* JsonValue::asObject() const noexcept {
  return std::get_if<JsonObject>(&storage_);
}

const JsonValue* JsonValue::findField(std::string_view key) const noexcept {
  const auto* objectMap = asObject();
  if (objectMap == nullptr) {
    return nullptr;
  }
  const auto it = objectMap->find(key);
  return it != objectMap->end() ? &it->second : nullptr;
}

JsonParseResult parseJson(std::string_view input) {
  JsonParser parser(input);
  return parser.parseDocument();
}

std::string serializeJson(const JsonValue& value) {
  std::string output;
  appendSerializedValue(output, value);
  return output;
}

}  // namespace elysia::common
