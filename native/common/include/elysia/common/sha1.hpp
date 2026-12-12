#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <string_view>

namespace elysia::common {

/** Length in bytes of a standard RFC 3174 SHA-1 message digest. */
inline constexpr std::size_t SHA1_DIGEST_BYTES = 20;

/**
 * Computes the RFC 3174 SHA-1 digest of the given byte sequence.
 * Used exclusively for RFC 6455 WebSocket Sec-WebSocket-Accept handshakes.
 *
 * @param input Raw input bytes to hash.
 * @return 20-byte SHA-1 digest.
 */
std::array<std::uint8_t, SHA1_DIGEST_BYTES> computeSha1(std::string_view input);

}  // namespace elysia::common
