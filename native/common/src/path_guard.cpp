#include "elysia/common/path_guard.hpp"

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cwctype>
#include <system_error>

#ifdef _WIN32
#include <windows.h>
#endif

namespace elysia::common {

namespace {

constexpr std::string_view FILE_SCHEME_PREFIX = "file://";
constexpr std::string_view LOCALHOST_AUTHORITY = "localhost";
constexpr std::size_t PERCENT_SEQUENCE_LEN = 3;
constexpr std::uint32_t HEX_BASE = 16;
constexpr std::uint32_t HEX_ALPHA_OFFSET = 10;
constexpr std::size_t WINDOWS_DRIVE_PREFIX_LEN = 3;

#ifdef _WIN32
constexpr std::wstring_view WIN32_EXTENDED_PREFIX = L"\\\\?\\";
constexpr std::wstring_view WIN32_UNC_EXTENDED_PREFIX = L"\\\\?\\UNC\\";
#endif

bool isAsciiCaseInsensitiveEqual(std::string_view left, std::string_view right) noexcept {
  if (left.size() != right.size()) {
    return false;
  }
  for (std::size_t idx = 0; idx < left.size(); ++idx) {
    const auto lhs = static_cast<char>(std::tolower(static_cast<unsigned char>(left[idx])));
    const auto rhs = static_cast<char>(std::tolower(static_cast<unsigned char>(right[idx])));
    if (lhs != rhs) {
      return false;
    }
  }
  return true;
}

std::optional<std::uint8_t> decodeHexNibble(char ch) noexcept {
  if (ch >= '0' && ch <= '9') {
    return static_cast<std::uint8_t>(ch - '0');
  }
  if (ch >= 'a' && ch <= 'f') {
    return static_cast<std::uint8_t>(HEX_ALPHA_OFFSET + (ch - 'a'));
  }
  if (ch >= 'A' && ch <= 'F') {
    return static_cast<std::uint8_t>(HEX_ALPHA_OFFSET + (ch - 'A'));
  }
  return std::nullopt;
}

std::optional<std::string> decodePercentEncodedPath(std::string_view rawPath,
                                                    std::string& errorOut) {
  std::string decoded;
  decoded.reserve(rawPath.size());

  std::size_t idx = 0;
  while (idx < rawPath.size()) {
    const char ch = rawPath[idx];
    if (ch == '\0') {
      errorOut = "Path contains NUL byte";
      return std::nullopt;
    }
    if (ch != '%') {
      decoded.push_back(ch);
      ++idx;
      continue;
    }
    if (idx + PERCENT_SEQUENCE_LEN > rawPath.size()) {
      errorOut = "Truncated percent-encoding in file URL";
      return std::nullopt;
    }
    const auto high = decodeHexNibble(rawPath[idx + 1]);
    const auto low = decodeHexNibble(rawPath[idx + 2]);
    if (!high.has_value() || !low.has_value()) {
      errorOut = "Invalid hex escape in file URL";
      return std::nullopt;
    }
    const auto byteValue = static_cast<std::uint8_t>((*high * HEX_BASE) + *low);
    if (byteValue == 0) {
      errorOut = "Encoded NUL byte forbidden in file URL";
      return std::nullopt;
    }
    decoded.push_back(static_cast<char>(byteValue));
    idx += PERCENT_SEQUENCE_LEN;
  }
  return decoded;
}

std::optional<std::string_view> extractLocalUrlPath(std::string_view fileUrl,
                                                    std::string& errorOut) {
  if (fileUrl.size() <= FILE_SCHEME_PREFIX.size() ||
      !isAsciiCaseInsensitiveEqual(fileUrl.substr(0, FILE_SCHEME_PREFIX.size()),
                                   FILE_SCHEME_PREFIX)) {
    errorOut = "URL must start with file://";
    return std::nullopt;
  }

  std::string_view remainder = fileUrl.substr(FILE_SCHEME_PREFIX.size());
  const std::size_t queryOrFragment = remainder.find_first_of("?#");
  if (queryOrFragment != std::string_view::npos) {
    remainder = remainder.substr(0, queryOrFragment);
  }

  if (remainder.starts_with('/')) {
    return remainder;
  }
  const std::size_t firstSlash = remainder.find('/');
  if (firstSlash != std::string_view::npos &&
      isAsciiCaseInsensitiveEqual(remainder.substr(0, firstSlash), LOCALHOST_AUTHORITY)) {
    return remainder.substr(firstSlash);
  }

  errorOut = "Remote or UNC host in file:// URL is forbidden";
  return std::nullopt;
}

bool hasParentTraversalSegment(std::string_view pathText) noexcept {
  std::size_t start = 0;
  while (start < pathText.size()) {
    const std::size_t end = pathText.find_first_of("/\\", start);
    const std::size_t segLen =
        end == std::string_view::npos ? (pathText.size() - start) : (end - start);
    if (pathText.substr(start, segLen) == "..") {
      return true;
    }
    if (end == std::string_view::npos) {
      break;
    }
    start = end + 1;
  }
  return false;
}

std::optional<std::filesystem::path> convertToNativePath(std::string decodedPath,
                                                         std::string& errorOut) {
  if (hasParentTraversalSegment(decodedPath)) {
    errorOut = "Path traversal segment '..' is forbidden";
    return std::nullopt;
  }

#ifdef _WIN32
  if (decodedPath.size() >= WINDOWS_DRIVE_PREFIX_LEN && decodedPath[0] == '/' &&
      std::isalpha(static_cast<unsigned char>(decodedPath[1])) != 0 && decodedPath[2] == ':') {
    decodedPath.erase(decodedPath.begin());
  }
  if (decodedPath.starts_with("//") || decodedPath.starts_with("\\\\")) {
    errorOut = "UNC and Windows device paths are forbidden";
    return std::nullopt;
  }
#endif

  return std::filesystem::path(std::u8string(decodedPath.begin(), decodedPath.end()));
}

#ifdef _WIN32
struct ScopedWin32Handle {
  HANDLE nativeHandle = INVALID_HANDLE_VALUE;

  ~ScopedWin32Handle() {
    if (nativeHandle != INVALID_HANDLE_VALUE) {
      CloseHandle(nativeHandle);
    }
  }
};

bool hasWidePrefixCaseInsensitive(std::wstring_view text, std::wstring_view prefix) noexcept {
  if (text.size() < prefix.size()) {
    return false;
  }
  for (std::size_t idx = 0; idx < prefix.size(); ++idx) {
    const auto lhs = static_cast<wchar_t>(std::towlower(text[idx]));
    const auto rhs = static_cast<wchar_t>(std::towlower(prefix[idx]));
    if (lhs != rhs) {
      return false;
    }
  }
  return true;
}

bool isValidWin32HandleKind(HANDLE nativeHandle,
                            bool shouldRequireRegularFile,
                            std::string& errorOut) {
  BY_HANDLE_FILE_INFORMATION fileMetadata{};
  if (GetFileInformationByHandle(nativeHandle, &fileMetadata) == 0 ||
      GetFileType(nativeHandle) != FILE_TYPE_DISK) {
    errorOut = "Target path is not a regular disk filesystem entry";
    return false;
  }
  const bool isDirectory = (fileMetadata.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
  if (shouldRequireRegularFile && isDirectory) {
    errorOut = "Target path must be a regular file";
    return false;
  }
  if (!shouldRequireRegularFile && !isDirectory) {
    errorOut = "Allowed root must be a directory";
    return false;
  }
  return true;
}

std::optional<std::filesystem::path> resolveCanonicalOsPath(
    const std::filesystem::path& inputPath, bool shouldRequireRegularFile, std::string& errorOut) {
  // Resolve via kernel handle so NTFS junctions and directory symlinks are canonicalized
  // identically under both MSVC and MinGW libstdc++.
  const std::wstring wideInput = inputPath.wstring();
  ScopedWin32Handle guard{CreateFileW(
      wideInput.c_str(), 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
      OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr)};
  if (guard.nativeHandle == INVALID_HANDLE_VALUE) {
    errorOut = "Target audio file does not exist or cannot be resolved";
    return std::nullopt;
  }
  if (!isValidWin32HandleKind(guard.nativeHandle, shouldRequireRegularFile, errorOut)) {
    return std::nullopt;
  }

  const DWORD requiredChars = GetFinalPathNameByHandleW(
      guard.nativeHandle, nullptr, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (requiredChars == 0) {
    errorOut = "Failed to resolve canonical path via OS kernel";
    return std::nullopt;
  }
  std::wstring finalBuffer(requiredChars, L'\0');
  const DWORD writtenChars = GetFinalPathNameByHandleW(
      guard.nativeHandle, finalBuffer.data(), requiredChars,
      FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (writtenChars == 0 || writtenChars >= requiredChars) {
    errorOut = "Failed to read canonical path from OS kernel";
    return std::nullopt;
  }
  finalBuffer.resize(writtenChars);

  if (hasWidePrefixCaseInsensitive(finalBuffer, WIN32_UNC_EXTENDED_PREFIX)) {
    errorOut = "UNC target resolved from symlink or junction is forbidden";
    return std::nullopt;
  }
  if (finalBuffer.starts_with(WIN32_EXTENDED_PREFIX)) {
    finalBuffer.erase(0, WIN32_EXTENDED_PREFIX.size());
  }
  return std::filesystem::path(finalBuffer);
}
#else
std::optional<std::filesystem::path> resolveCanonicalOsPath(
    const std::filesystem::path& inputPath, bool shouldRequireRegularFile, std::string& errorOut) {
  std::error_code ec;
  const std::filesystem::path canonicalPath = std::filesystem::canonical(inputPath, ec);
  if (ec) {
    errorOut = "Target audio file does not exist or cannot be resolved";
    return std::nullopt;
  }
  if (shouldRequireRegularFile && (!std::filesystem::is_regular_file(canonicalPath, ec) || ec)) {
    errorOut = "Target path must be a regular file";
    return std::nullopt;
  }
  if (!shouldRequireRegularFile && (!std::filesystem::is_directory(canonicalPath, ec) || ec)) {
    errorOut = "Allowed root must be a directory";
    return std::nullopt;
  }
  return canonicalPath;
}
#endif

bool isComponentEqual(const std::filesystem::path& lhs, const std::filesystem::path& rhs) {
#ifdef _WIN32
  const auto leftUtf8 = lhs.u8string();
  const auto rightUtf8 = rhs.u8string();
  const std::string_view leftView(reinterpret_cast<const char*>(leftUtf8.data()), leftUtf8.size());
  const std::string_view rightView(reinterpret_cast<const char*>(rightUtf8.data()),
                                   rightUtf8.size());
  return isAsciiCaseInsensitiveEqual(leftView, rightView);
#else
  return lhs == rhs;
#endif
}

bool isPathWithinCanonicalRoot(const std::filesystem::path& canonicalTarget,
                               const std::filesystem::path& canonicalRoot) {
  auto rootIt = canonicalRoot.begin();
  auto targetIt = canonicalTarget.begin();
  while (rootIt != canonicalRoot.end()) {
    if (targetIt == canonicalTarget.end() || !isComponentEqual(*rootIt, *targetIt)) {
      return false;
    }
    ++rootIt;
    ++targetIt;
  }
  return targetIt != canonicalTarget.end();
}

}  // namespace

PathResolutionResult resolveControlledFileUrl(
    std::string_view fileUrl, const std::vector<std::filesystem::path>& allowedRoots) {
  if (allowedRoots.empty()) {
    return {std::nullopt, "No allowed local file directories are configured"};
  }

  std::string error;
  const auto rawUrlPath = extractLocalUrlPath(fileUrl, error);
  if (!rawUrlPath.has_value()) {
    return {std::nullopt, std::move(error)};
  }

  auto decodedPath = decodePercentEncodedPath(*rawUrlPath, error);
  if (!decodedPath.has_value()) {
    return {std::nullopt, std::move(error)};
  }

  const auto nativePath = convertToNativePath(std::move(*decodedPath), error);
  if (!nativePath.has_value()) {
    return {std::nullopt, std::move(error)};
  }

  const auto canonicalTarget = resolveCanonicalOsPath(*nativePath, true, error);
  if (!canonicalTarget.has_value()) {
    return {std::nullopt, std::move(error)};
  }

  for (const auto& root : allowedRoots) {
    std::string rootError;
    const auto canonicalRoot = resolveCanonicalOsPath(root, false, rootError);
    if (canonicalRoot.has_value() && isPathWithinCanonicalRoot(*canonicalTarget, *canonicalRoot)) {
      return {*canonicalTarget, {}};
    }
  }

  return {std::nullopt, "Target file is outside allowed directories"};
}

}  // namespace elysia::common
