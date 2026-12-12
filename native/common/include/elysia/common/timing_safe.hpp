#pragma once

#include <string_view>

namespace elysia::common {

/**
 * Compares two secret byte sequences in constant time to prevent timing side-channels.
 *
 * @param left First string to compare.
 * @param right Second string to compare.
 * @return true iff lengths and every byte match identically.
 */
bool isConstantTimeEqual(std::string_view left, std::string_view right) noexcept;

/**
 * Validates an HTTP Authorization header containing a Bearer token using constant-time equality.
 * Fails closed when expectedToken is empty.
 *
 * @param authorizationHeader Raw value of the HTTP Authorization header.
 * @param expectedToken Expected shared secret token.
 * @return true iff the header presents a matching Bearer token.
 */
bool hasValidBearerToken(std::string_view authorizationHeader,
                         std::string_view expectedToken) noexcept;

}  // namespace elysia::common
