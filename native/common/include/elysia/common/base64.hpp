#pragma once

#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace elysia::common {

/**
 * Encodes arbitrary raw bytes into standard RFC 4648 Base64 text.
 *
 * @param bytes Input byte span.
 * @return Base64-encoded ASCII string with '=' padding.
 */
std::string encodeBase64(std::span<const std::uint8_t> bytes);

/**
 * Decodes standard RFC 4648 Base64 text into raw bytes.
 * Rejects invalid characters and malformed padding.
 *
 * @param encoded Base64-encoded input text.
 * @return Decoded bytes on success, or std::nullopt if malformed.
 */
std::optional<std::vector<std::uint8_t>> decodeBase64(std::string_view encoded);

}  // namespace elysia::common
