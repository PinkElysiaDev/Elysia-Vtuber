#pragma once

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

namespace elysia::audio {

/** Default TCP port for elysia-audio-executor per 62-plugin-audio.md. */
inline constexpr std::uint16_t DEFAULT_AUDIO_EXECUTOR_PORT = 19277;

/** Environment variable fallback for the WebSocket Bearer authentication token. */
inline constexpr const char* AUDIO_TOKEN_ENV_VAR = "ELYSIA_AUDIO_TOKEN";

/** Parsed command-line configuration for elysia-audio-executor. */
struct CliOptions {
  std::uint16_t port = DEFAULT_AUDIO_EXECUTOR_PORT;
  std::string bearerToken;
  std::vector<std::filesystem::path> allowedFileRoots;
  std::string initialDeviceId;
  bool isNullAudio = false;
  bool isHelpRequested = false;
};

/** Outcome of parsing process CLI arguments. */
struct CliParseResult {
  std::optional<CliOptions> options;
  std::string errorMessage;

  /** Returns true iff CLI arguments were valid. */
  bool hasOptions() const noexcept { return options.has_value(); }
};

/**
 * Parses command-line options for elysia-audio-executor.
 * Supports --port, --token, --allow-dir (repeatable), --device, --null-audio, and --help.
 *
 * @param argc Argument count from main().
 * @param argv Argument vector from main().
 * @return Validated CliOptions or descriptive error message.
 */
CliParseResult parseCliOptions(int argc, const char* const* argv);

/**
 * Formats CLI usage documentation suitable for stdout/stderr output.
 *
 * @return Multi-line help text.
 */
std::string formatCliUsage();

}  // namespace elysia::audio
