#pragma once

#include <filesystem>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace elysia::common {

/** Result of resolving and validating a controlled file:// URL against whitelisted roots. */
struct PathResolutionResult {
  std::optional<std::filesystem::path> resolvedPath;
  std::string errorMessage;

  /** Returns true iff the file URL resolved safely within an allowed root. */
  bool hasResolvedPath() const noexcept { return resolvedPath.has_value(); }
};

/**
 * Parses a file:// URL, rejects traversal/UNC/NUL/symlink-escape attempts, and verifies
 * the canonicalized target file resides inside at least one allowed root directory.
 * Fails closed when allowedRoots is empty.
 *
 * @param fileUrl Incoming file:// URL string.
 * @param allowedRoots Whitelisted root directories permitted for local file access.
 * @return Canonical path to an existing regular file, or a rejection error message.
 */
PathResolutionResult resolveControlledFileUrl(
    std::string_view fileUrl, const std::vector<std::filesystem::path>& allowedRoots);

}  // namespace elysia::common
