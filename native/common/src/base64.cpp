#include "elysia/common/base64.hpp"

#include <array>

namespace elysia::common {

namespace {

constexpr std::string_view BASE64_ALPHABET =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
constexpr char BASE64_PADDING_CHAR = '=';
constexpr std::size_t RAW_GROUP_BYTES = 3;
constexpr std::size_t ENCODED_GROUP_CHARS = 4;
constexpr std::size_t ASCII_TABLE_SIZE = 256;
constexpr std::uint8_t INVALID_SEXTET = 0xFFU;
constexpr std::uint8_t SEXTET_MASK = 0x3FU;
constexpr std::uint8_t BYTE_MASK = 0xFFU;
constexpr std::uint32_t SHIFT_18 = 18;
constexpr std::uint32_t SHIFT_16 = 16;
constexpr std::uint32_t SHIFT_12 = 12;
constexpr std::uint32_t SHIFT_8 = 8;
constexpr std::uint32_t SHIFT_6 = 6;
constexpr std::size_t MAX_PADDING_CHARS = 2;

constexpr std::array<std::uint8_t, ASCII_TABLE_SIZE> buildDecodeTable() {
  std::array<std::uint8_t, ASCII_TABLE_SIZE> table{};
  table.fill(INVALID_SEXTET);
  for (std::size_t idx = 0; idx < BASE64_ALPHABET.size(); ++idx) {
    table[static_cast<std::uint8_t>(BASE64_ALPHABET[idx])] = static_cast<std::uint8_t>(idx);
  }
  return table;
}

constexpr auto BASE64_DECODE_TABLE = buildDecodeTable();

bool isAsciiWhitespace(char ch) noexcept {
  return ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n';
}

std::string stripWhitespace(std::string_view encoded) {
  std::string compact;
  compact.reserve(encoded.size());
  for (char ch : encoded) {
    if (!isAsciiWhitespace(ch)) {
      compact.push_back(ch);
    }
  }
  return compact;
}

bool isValidDecodedQuartet(std::string_view quartet,
                           bool isFinalQuartet,
                           std::vector<std::uint8_t>& decodedOut) {
  std::size_t paddingCount = 0;
  std::array<std::uint8_t, ENCODED_GROUP_CHARS> sextets{};

  for (std::size_t idx = 0; idx < ENCODED_GROUP_CHARS; ++idx) {
    const char ch = quartet[idx];
    if (ch == BASE64_PADDING_CHAR) {
      if (!isFinalQuartet || idx < ENCODED_GROUP_CHARS - MAX_PADDING_CHARS) {
        return false;
      }
      ++paddingCount;
      sextets[idx] = 0;
      continue;
    }
    if (paddingCount > 0) {
      return false;
    }
    const std::uint8_t value = BASE64_DECODE_TABLE[static_cast<std::uint8_t>(ch)];
    if (value == INVALID_SEXTET) {
      return false;
    }
    sextets[idx] = value;
  }

  const std::uint32_t combined = (static_cast<std::uint32_t>(sextets[0]) << SHIFT_18) |
                                 (static_cast<std::uint32_t>(sextets[1]) << SHIFT_12) |
                                 (static_cast<std::uint32_t>(sextets[2]) << SHIFT_6) |
                                 static_cast<std::uint32_t>(sextets[3]);

  decodedOut.push_back(static_cast<std::uint8_t>((combined >> SHIFT_16) & BYTE_MASK));
  if (paddingCount < MAX_PADDING_CHARS) {
    decodedOut.push_back(static_cast<std::uint8_t>((combined >> SHIFT_8) & BYTE_MASK));
  }
  if (paddingCount == 0) {
    decodedOut.push_back(static_cast<std::uint8_t>(combined & BYTE_MASK));
  }
  return true;
}

}  // namespace

std::string encodeBase64(std::span<const std::uint8_t> bytes) {
  std::string encoded;
  encoded.reserve(((bytes.size() + RAW_GROUP_BYTES - 1) / RAW_GROUP_BYTES) * ENCODED_GROUP_CHARS);

  std::size_t index = 0;
  while (index < bytes.size()) {
    const std::size_t remaining = bytes.size() - index;
    const std::uint32_t octetA = bytes[index];
    const std::uint32_t octetB = remaining > 1 ? bytes[index + 1] : 0;
    const std::uint32_t octetC = remaining > 2 ? bytes[index + 2] : 0;
    const std::uint32_t triple = (octetA << SHIFT_16) | (octetB << SHIFT_8) | octetC;

    encoded.push_back(BASE64_ALPHABET[(triple >> SHIFT_18) & SEXTET_MASK]);
    encoded.push_back(BASE64_ALPHABET[(triple >> SHIFT_12) & SEXTET_MASK]);
    encoded.push_back(remaining > 1 ? BASE64_ALPHABET[(triple >> SHIFT_6) & SEXTET_MASK]
                                    : BASE64_PADDING_CHAR);
    encoded.push_back(remaining > 2 ? BASE64_ALPHABET[triple & SEXTET_MASK] : BASE64_PADDING_CHAR);
    index += RAW_GROUP_BYTES;
  }
  return encoded;
}

std::optional<std::vector<std::uint8_t>> decodeBase64(std::string_view encoded) {
  const std::string compact = stripWhitespace(encoded);
  if (compact.empty()) {
    return std::vector<std::uint8_t>{};
  }
  if ((compact.size() % ENCODED_GROUP_CHARS) != 0) {
    return std::nullopt;
  }

  std::vector<std::uint8_t> decoded;
  decoded.reserve((compact.size() / ENCODED_GROUP_CHARS) * RAW_GROUP_BYTES);

  for (std::size_t offset = 0; offset < compact.size(); offset += ENCODED_GROUP_CHARS) {
    const bool isFinalQuartet = (offset + ENCODED_GROUP_CHARS) == compact.size();
    const std::string_view quartet(compact.data() + offset, ENCODED_GROUP_CHARS);
    if (!isValidDecodedQuartet(quartet, isFinalQuartet, decoded)) {
      return std::nullopt;
    }
  }
  return decoded;
}

}  // namespace elysia::common
