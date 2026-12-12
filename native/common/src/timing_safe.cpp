#include "elysia/common/timing_safe.hpp"

#include <algorithm>
#include <cctype>
#include <cstddef>
#include <cstdint>

namespace elysia::common {

namespace {

constexpr std::string_view BEARER_SCHEME_LOWER = "bearer";

bool isAsciiSpaceOrTab(char ch) noexcept {
  return ch == ' ' || ch == '\t';
}

std::string_view trimAsciiHorizontalSpace(std::string_view input) noexcept {
  while (!input.empty() && isAsciiSpaceOrTab(input.front())) {
    input.remove_prefix(1);
  }
  while (!input.empty() && isAsciiSpaceOrTab(input.back())) {
    input.remove_suffix(1);
  }
  return input;
}

bool isBearerSchemeMatch(std::string_view candidateScheme) noexcept {
  if (candidateScheme.size() != BEARER_SCHEME_LOWER.size()) {
    return false;
  }
  for (std::size_t idx = 0; idx < BEARER_SCHEME_LOWER.size(); ++idx) {
    const auto lowered =
        static_cast<char>(std::tolower(static_cast<unsigned char>(candidateScheme[idx])));
    if (lowered != BEARER_SCHEME_LOWER[idx]) {
      return false;
    }
  }
  return true;
}

}  // namespace

bool isConstantTimeEqual(std::string_view left, std::string_view right) noexcept {
  const std::size_t maxLen = std::max(left.size(), right.size());
  volatile std::uint8_t diffAccumulator = left.size() == right.size() ? 0U : 1U;

  for (std::size_t idx = 0; idx < maxLen; ++idx) {
    const std::uint8_t leftByte = idx < left.size() ? static_cast<std::uint8_t>(left[idx]) : 0U;
    const std::uint8_t rightByte = idx < right.size() ? static_cast<std::uint8_t>(right[idx]) : 0U;
    diffAccumulator = static_cast<std::uint8_t>(diffAccumulator | (leftByte ^ rightByte));
  }
  return diffAccumulator == 0U;
}

bool hasValidBearerToken(std::string_view authorizationHeader,
                         std::string_view expectedToken) noexcept {
  if (expectedToken.empty()) {
    return false;
  }
  const std::string_view trimmed = trimAsciiHorizontalSpace(authorizationHeader);
  if (trimmed.size() <= BEARER_SCHEME_LOWER.size() ||
      !isAsciiSpaceOrTab(trimmed[BEARER_SCHEME_LOWER.size()])) {
    return false;
  }
  if (!isBearerSchemeMatch(trimmed.substr(0, BEARER_SCHEME_LOWER.size()))) {
    return false;
  }

  const std::string_view presentedToken =
      trimAsciiHorizontalSpace(trimmed.substr(BEARER_SCHEME_LOWER.size() + 1));
  return isConstantTimeEqual(presentedToken, expectedToken);
}

}  // namespace elysia::common
