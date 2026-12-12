#include "elysia/audio/cli_options.hpp"

#include <charconv>
#include <cstdlib>
#include <limits>
#include <string_view>

namespace elysia::audio {

namespace {

constexpr std::uint32_t MAX_TCP_PORT = 65535;

std::optional<std::uint16_t> parsePortNumber(std::string_view rawPort) noexcept {
  if (rawPort.empty()) {
    return std::nullopt;
  }
  std::uint32_t parsed = 0;
  const char* beginPtr = rawPort.data();
  const char* endPtr = rawPort.data() + rawPort.size();
  const auto result = std::from_chars(beginPtr, endPtr, parsed);
  if (result.ec != std::errc{} || result.ptr != endPtr || parsed > MAX_TCP_PORT) {
    return std::nullopt;
  }
  return static_cast<std::uint16_t>(parsed);
}

std::optional<std::string_view> readFlagValue(int argc,
                                              const char* const* argv,
                                              int& index,
                                              std::string_view flagName,
                                              std::string& errorOut) {
  const std::string_view currentArg(argv[index]);
  const std::string prefix = std::string(flagName) + "=";
  if (currentArg.starts_with(prefix)) {
    return currentArg.substr(prefix.size());
  }
  if (currentArg != flagName) {
    return std::nullopt;
  }
  if (index + 1 >= argc) {
    errorOut = "Missing value for option " + std::string(flagName);
    return std::nullopt;
  }
  ++index;
  return std::string_view(argv[index]);
}

bool isOptionMatch(std::string_view arg, std::string_view flagName) noexcept {
  return arg == flagName ||
         (arg.size() > flagName.size() && arg.starts_with(flagName) && arg[flagName.size()] == '=');
}

std::string readEnvToken() {
  const char* rawEnv = std::getenv(AUDIO_TOKEN_ENV_VAR);
  return rawEnv != nullptr ? std::string(rawEnv) : std::string{};
}

bool isCliOptionApplied(int argc,
                        const char* const* argv,
                        int& idx,
                        CliOptions& parsed,
                        std::string& errorOut) {
  const std::string_view arg(argv[idx]);
  if (arg == "--null-audio") {
    parsed.isNullAudio = true;
    return true;
  }
  if (isOptionMatch(arg, "--port")) {
    const auto value = readFlagValue(argc, argv, idx, "--port", errorOut);
    if (!value.has_value()) return false;
    const auto portNumber = parsePortNumber(*value);
    if (!portNumber.has_value()) {
      errorOut = "Invalid --port value (expected 0..65535)";
      return false;
    }
    parsed.port = *portNumber;
    return true;
  }
  if (isOptionMatch(arg, "--token")) {
    const auto value = readFlagValue(argc, argv, idx, "--token", errorOut);
    if (!value.has_value()) return false;
    parsed.bearerToken = std::string(*value);
    return true;
  }
  if (isOptionMatch(arg, "--allow-dir")) {
    const auto value = readFlagValue(argc, argv, idx, "--allow-dir", errorOut);
    if (!value.has_value()) return false;
    if (value->empty()) {
      errorOut = "--allow-dir must not be empty";
      return false;
    }
    parsed.allowedFileRoots.emplace_back(std::u8string(value->begin(), value->end()));
    return true;
  }
  if (isOptionMatch(arg, "--device")) {
    const auto value = readFlagValue(argc, argv, idx, "--device", errorOut);
    if (!value.has_value()) return false;
    parsed.initialDeviceId = std::string(*value);
    return true;
  }
  errorOut = "Unknown CLI option: " + std::string(arg);
  return false;
}

}  // namespace

CliParseResult parseCliOptions(int argc, const char* const* argv) {
  CliOptions parsed;
  std::string error;

  for (int idx = 1; idx < argc; ++idx) {
    const std::string_view arg(argv[idx]);
    if (arg == "--help" || arg == "-h") {
      parsed.isHelpRequested = true;
      return {std::move(parsed), {}};
    }
    if (!isCliOptionApplied(argc, argv, idx, parsed, error)) {
      return {std::nullopt, std::move(error)};
    }
  }

  if (parsed.bearerToken.empty()) {
    parsed.bearerToken = readEnvToken();
  }
  if (parsed.bearerToken.empty()) {
    return {std::nullopt,
            "Authentication token required: pass --token <secret> or set ELYSIA_AUDIO_TOKEN"};
  }
  return {std::move(parsed), {}};
}

std::string formatCliUsage() {
  return "Usage: elysia-audio-executor --token <secret> [options]\n"
         "Options:\n"
         "  --port <0..65535>    Loopback TCP port on 127.0.0.1 (default: 19277)\n"
         "  --token <secret>     Required Bearer token (or ELYSIA_AUDIO_TOKEN env)\n"
         "  --allow-dir <path>   Whitelisted root directory for file:// URLs (repeatable)\n"
         "  --device <id>        Initial audio output device id\n"
         "  --null-audio         Use headless software-clock audio backend\n"
         "  --help, -h           Show this usage message\n";
}

}  // namespace elysia::audio
