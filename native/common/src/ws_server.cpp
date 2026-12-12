#include "elysia/common/ws_server.hpp"

#include "elysia/common/base64.hpp"
#include "elysia/common/sha1.hpp"
#include "elysia/common/timing_safe.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <chrono>
#include <climits>
#include <cstring>
#include <map>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#endif

namespace elysia::common {

namespace {

constexpr const char* LOOPBACK_IPV4_ADDRESS = "127.0.0.1";
constexpr int LISTEN_BACKLOG = 16;
constexpr int HANDSHAKE_TIMEOUT_MS = 5000;
constexpr int POLL_SLICE_MS = 100;
constexpr int OVERLOAD_SEND_TIMEOUT_MS = 500;
constexpr int OVERLOAD_DRAIN_TIMEOUT_MS = 100;
constexpr std::size_t OVERLOAD_DRAIN_LIMIT_BYTES = 4096;
constexpr std::size_t HTTP_READ_CHUNK_BYTES = 1024;

constexpr std::string_view WS_HANDSHAKE_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
constexpr std::string_view WS_PROTOCOL_VERSION = "13";
constexpr std::string_view HTTP_HEADER_TERMINATOR = "\r\n\r\n";
constexpr std::size_t CRLF_BYTES = 2;
constexpr std::size_t WS_BASE_HEADER_BYTES = 2;
constexpr std::size_t MAX_SERVER_FRAME_HEADER_BYTES = 10;

constexpr std::string_view HTTP_400_RESPONSE =
    "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
constexpr std::string_view HTTP_401_RESPONSE =
    "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer\r\nContent-Length: 0\r\n"
    "Connection: close\r\n\r\n";
constexpr std::string_view HTTP_503_RESPONSE =
    "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 5\r\nContent-Length: 0\r\n"
    "Connection: close\r\n\r\n";

constexpr std::uint8_t WS_FIN_BIT = 0x80U;
constexpr std::uint8_t WS_MASK_BIT = 0x80U;
constexpr std::uint8_t WS_OPCODE_MASK = 0x0FU;
constexpr std::uint8_t WS_LEN_MASK = 0x7FU;
constexpr std::uint8_t WS_OPCODE_CONTINUATION = 0x00U;
constexpr std::uint8_t WS_OPCODE_TEXT = 0x01U;
constexpr std::uint8_t WS_OPCODE_CLOSE = 0x08U;
constexpr std::uint8_t WS_OPCODE_PING = 0x09U;
constexpr std::uint8_t WS_OPCODE_PONG = 0x0AU;

constexpr std::uint8_t WS_LEN_16BIT_MARKER = 126U;
constexpr std::uint8_t WS_LEN_64BIT_MARKER = 127U;
constexpr std::size_t WS_LEN_7BIT_MAX = 125;
constexpr std::size_t WS_LEN_16BIT_MAX = 65535;
constexpr std::size_t WS_MASK_KEY_BYTES = 4;
constexpr std::size_t WS_EXT_LEN16_BYTES = 2;
constexpr std::size_t WS_EXT_LEN64_BYTES = 8;
constexpr std::size_t MAX_CONTROL_FRAME_BYTES = 125;
constexpr std::uint32_t BITS_PER_BYTE = 8;
constexpr std::uint8_t BYTE_MASK = 0xFFU;
constexpr std::uint8_t HIGH_BIT_MASK = 0x80U;
constexpr int MILLIS_PER_SECOND = 1000;
constexpr int MICROS_PER_MILLI = 1000;

#ifdef _WIN32
using NativeSocket = SOCKET;
constexpr NativeSocket INVALID_NATIVE_SOCKET = INVALID_SOCKET;

class WinsockRuntimeGuard {
 public:
  WinsockRuntimeGuard() {
    WSADATA wsaState{};
    isInitialized_ = (WSAStartup(MAKEWORD(2, 2), &wsaState) == 0);
  }
  ~WinsockRuntimeGuard() {
    if (isInitialized_) {
      WSACleanup();
    }
  }
  bool isReady() const noexcept { return isInitialized_; }

 private:
  bool isInitialized_ = false;
};

bool isSocketPlatformReady() {
  static const WinsockRuntimeGuard guard;
  return guard.isReady();
}
#else
using NativeSocket = int;
constexpr NativeSocket INVALID_NATIVE_SOCKET = -1;

bool isSocketPlatformReady() {
  return true;
}
#endif

NativeSocket toNativeSocket(std::intptr_t rawHandle) noexcept {
  return static_cast<NativeSocket>(rawHandle);
}

void shutdownSocketOnly(NativeSocket sock) noexcept {
  if (sock == INVALID_NATIVE_SOCKET) {
    return;
  }
#ifdef _WIN32
  shutdown(sock, SD_BOTH);
#else
  shutdown(sock, SHUT_RDWR);
#endif
}

void shutdownSocketWriteOnly(NativeSocket sock) noexcept {
  if (sock == INVALID_NATIVE_SOCKET) {
    return;
  }
#ifdef _WIN32
  shutdown(sock, SD_SEND);
#else
  shutdown(sock, SHUT_WR);
#endif
}

void closeSocketOnly(NativeSocket sock) noexcept {
  if (sock == INVALID_NATIVE_SOCKET) {
    return;
  }
#ifdef _WIN32
  closesocket(sock);
#else
  close(sock);
#endif
}

void shutdownAndCloseSocket(NativeSocket sock) noexcept {
  shutdownSocketOnly(sock);
  closeSocketOnly(sock);
}

void configureSocketRecvTimeout(NativeSocket sock, int timeoutMs) noexcept {
  const int clampedMs = std::max(0, timeoutMs);
#ifdef _WIN32
  const DWORD timeoutValue = static_cast<DWORD>(clampedMs);
  setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeoutValue),
             sizeof(timeoutValue));
#else
  timeval tv{};
  tv.tv_sec = clampedMs / MILLIS_PER_SECOND;
  tv.tv_usec = (clampedMs % MILLIS_PER_SECOND) * MICROS_PER_MILLI;
  setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
#endif
}

void configureSocketSendTimeout(NativeSocket sock, int timeoutMs) noexcept {
  const int clampedMs = std::max(0, timeoutMs);
#ifdef _WIN32
  const DWORD timeoutValue = static_cast<DWORD>(clampedMs);
  setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&timeoutValue),
             sizeof(timeoutValue));
#else
  timeval tv{};
  tv.tv_sec = clampedMs / MILLIS_PER_SECOND;
  tv.tv_usec = (clampedMs % MILLIS_PER_SECOND) * MICROS_PER_MILLI;
  setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
#endif
}

void enableTcpNoDelay(NativeSocket sock) noexcept {
  const int flagValue = 1;
  setsockopt(sock, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&flagValue),
             sizeof(flagValue));
}

bool isAllBytesSent(NativeSocket sock, const std::uint8_t* bytes, std::size_t length) {
  std::size_t totalSent = 0;
  while (totalSent < length) {
    const std::size_t remaining = length - totalSent;
#ifdef _WIN32
    const int chunkSize = static_cast<int>(
        std::min<std::size_t>(remaining, static_cast<std::size_t>(INT_MAX)));
    const int written =
        send(sock, reinterpret_cast<const char*>(bytes + totalSent), chunkSize, 0);
#else
    const ssize_t written = send(sock, bytes + totalSent, remaining, MSG_NOSIGNAL);
#endif
    if (written <= 0) {
      return false;
    }
    totalSent += static_cast<std::size_t>(written);
  }
  return true;
}

enum class PollReadState {
  Ready,
  Timeout,
  Error,
};

PollReadState waitSocketReadable(NativeSocket sock, int timeoutMs) noexcept {
  const int clampedMs = std::max(0, timeoutMs);
#ifdef _WIN32
  fd_set readSet;
  FD_ZERO(&readSet);
  FD_SET(sock, &readSet);
  timeval tv{};
  tv.tv_sec = clampedMs / MILLIS_PER_SECOND;
  tv.tv_usec = (clampedMs % MILLIS_PER_SECOND) * MICROS_PER_MILLI;
  const int res = select(0, &readSet, nullptr, nullptr, &tv);
  if (res > 0) {
    return PollReadState::Ready;
  }
  return res == 0 ? PollReadState::Timeout : PollReadState::Error;
#else
  pollfd pfd{};
  pfd.fd = sock;
  pfd.events = POLLIN;
  const int res = poll(&pfd, 1, clampedMs);
  if (res < 0) {
    return PollReadState::Error;
  }
  if (res == 0) {
    return PollReadState::Timeout;
  }
  if ((pfd.revents & (POLLERR | POLLNVAL)) != 0) {
    return PollReadState::Error;
  }
  return PollReadState::Ready;
#endif
}

bool isExactBytesRead(NativeSocket sock,
                      std::uint8_t* buffer,
                      std::size_t length,
                      int idleTimeoutMs,
                      const std::atomic<bool>& isServerRunning,
                      const std::atomic<bool>& isSessionActive) {
  std::size_t totalRead = 0;
  auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(std::max(1, idleTimeoutMs));
  while (totalRead < length) {
    if (!isServerRunning.load(std::memory_order_acquire) ||
        !isSessionActive.load(std::memory_order_acquire)) {
      return false;
    }
    const auto now = std::chrono::steady_clock::now();
    if (now >= deadline) {
      return false;
    }
    const auto remainingMs =
        std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
    const int waitSliceMs = static_cast<int>(
        std::min<long long>(std::max<long long>(1, remainingMs), POLL_SLICE_MS));
    const PollReadState pollState = waitSocketReadable(sock, waitSliceMs);
    if (pollState == PollReadState::Timeout) {
      continue;
    }
    if (pollState == PollReadState::Error) {
      return false;
    }

    const std::size_t remaining = length - totalRead;
#ifdef _WIN32
    const int chunkSize = static_cast<int>(
        std::min<std::size_t>(remaining, static_cast<std::size_t>(INT_MAX)));
    const int received =
        recv(sock, reinterpret_cast<char*>(buffer + totalRead), chunkSize, 0);
#else
    const ssize_t received = recv(sock, buffer + totalRead, remaining, 0);
#endif
    if (received <= 0) {
      return false;
    }
    totalRead += static_cast<std::size_t>(received);
    deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(std::max(1, idleTimeoutMs));
  }
  return true;
}

std::string toLowerAscii(std::string_view text) {
  std::string lowered;
  lowered.reserve(text.size());
  for (unsigned char ch : text) {
    lowered.push_back(static_cast<char>(std::tolower(ch)));
  }
  return lowered;
}

std::string_view trimAsciiWhitespace(std::string_view text) noexcept {
  while (!text.empty() && (text.front() == ' ' || text.front() == '\t' || text.front() == '\r')) {
    text.remove_prefix(1);
  }
  while (!text.empty() && (text.back() == ' ' || text.back() == '\t' || text.back() == '\r')) {
    text.remove_suffix(1);
  }
  return text;
}

bool hasHeaderToken(std::string_view headerValue, std::string_view expectedTokenLower) {
  const std::string lowered = toLowerAscii(headerValue);
  std::size_t pos = 0;
  while (pos < lowered.size()) {
    const std::size_t comma = lowered.find(',', pos);
    const std::size_t len = comma == std::string::npos ? (lowered.size() - pos) : (comma - pos);
    if (trimAsciiWhitespace(std::string_view(lowered.data() + pos, len)) == expectedTokenLower) {
      return true;
    }
    if (comma == std::string::npos) {
      break;
    }
    pos = comma + 1;
  }
  return false;
}

struct ParsedHttpUpgrade {
  std::string method;
  std::map<std::string, std::string, std::less<>> headers;
};

std::optional<ParsedHttpUpgrade> readHttpUpgradeRequest(
    NativeSocket sock,
    const std::atomic<bool>& isServerRunning,
    const std::atomic<bool>& isSessionActive) {
  std::string rawRequest;
  rawRequest.reserve(HTTP_READ_CHUNK_BYTES);
  std::array<char, HTTP_READ_CHUNK_BYTES> chunk{};
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(HANDSHAKE_TIMEOUT_MS);

  while (rawRequest.find(HTTP_HEADER_TERMINATOR) == std::string::npos) {
    if (rawRequest.size() >= MAX_HTTP_HEADER_BYTES ||
        !isServerRunning.load(std::memory_order_acquire) ||
        !isSessionActive.load(std::memory_order_acquire)) {
      return std::nullopt;
    }
    const auto now = std::chrono::steady_clock::now();
    if (now >= deadline) {
      return std::nullopt;
    }
    const auto remainingMs =
        std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
    const int waitSliceMs = static_cast<int>(
        std::min<long long>(std::max<long long>(1, remainingMs), POLL_SLICE_MS));
    const PollReadState pollState = waitSocketReadable(sock, waitSliceMs);
    if (pollState == PollReadState::Timeout) {
      continue;
    }
    if (pollState == PollReadState::Error) {
      return std::nullopt;
    }

    const auto received = recv(sock, chunk.data(), static_cast<int>(chunk.size()), 0);
    if (received <= 0) {
      return std::nullopt;
    }
    rawRequest.append(chunk.data(), static_cast<std::size_t>(received));
  }

  const std::size_t headerEnd = rawRequest.find(HTTP_HEADER_TERMINATOR);
  const std::string_view headerBlock(rawRequest.data(), headerEnd);
  const std::size_t firstLineEnd = headerBlock.find("\r\n");
  if (firstLineEnd == std::string_view::npos) {
    return std::nullopt;
  }

  ParsedHttpUpgrade parsed;
  const std::string_view requestLine = headerBlock.substr(0, firstLineEnd);
  const std::size_t firstSpace = requestLine.find(' ');
  if (firstSpace == std::string_view::npos) {
    return std::nullopt;
  }
  parsed.method = std::string(requestLine.substr(0, firstSpace));

  std::size_t lineStart = firstLineEnd + CRLF_BYTES;
  while (lineStart < headerBlock.size()) {
    const std::size_t lineEnd = headerBlock.find("\r\n", lineStart);
    const std::size_t lineLen =
        lineEnd == std::string_view::npos ? (headerBlock.size() - lineStart) : (lineEnd - lineStart);
    const std::string_view line = headerBlock.substr(lineStart, lineLen);
    const std::size_t colonPos = line.find(':');
    if (colonPos != std::string_view::npos) {
      const std::string key = toLowerAscii(trimAsciiWhitespace(line.substr(0, colonPos)));
      const std::string val(trimAsciiWhitespace(line.substr(colonPos + 1)));
      parsed.headers.insert_or_assign(key, val);
    }
    if (lineEnd == std::string_view::npos) {
      break;
    }
    lineStart = lineEnd + CRLF_BYTES;
  }
  return parsed;
}

bool hasRequiredWsUpgradeHeaders(const ParsedHttpUpgrade& upgrade, std::string& wsKeyOut) {
  const auto upgradeIt = upgrade.headers.find("upgrade");
  const auto connectionIt = upgrade.headers.find("connection");
  const auto versionIt = upgrade.headers.find("sec-websocket-version");
  const auto keyIt = upgrade.headers.find("sec-websocket-key");
  const bool isUpgradeValid =
      upgrade.method == "GET" && upgradeIt != upgrade.headers.end() &&
      toLowerAscii(upgradeIt->second) == "websocket" && connectionIt != upgrade.headers.end() &&
      hasHeaderToken(connectionIt->second, "upgrade") && versionIt != upgrade.headers.end() &&
      versionIt->second == WS_PROTOCOL_VERSION && keyIt != upgrade.headers.end() &&
      !keyIt->second.empty();
  if (isUpgradeValid) {
    wsKeyOut = keyIt->second;
  }
  return isUpgradeValid;
}

bool isValidHandshakeCompleted(NativeSocket sock,
                               std::string_view expectedToken,
                               int idleRecvTimeoutMs,
                               const std::atomic<bool>& isServerRunning,
                               const std::atomic<bool>& isSessionActive) {
  configureSocketRecvTimeout(sock, HANDSHAKE_TIMEOUT_MS);
  const auto upgrade = readHttpUpgradeRequest(sock, isServerRunning, isSessionActive);
  if (!upgrade.has_value()) {
    return false;
  }

  const auto authIt = upgrade->headers.find("authorization");
  const std::string_view authValue =
      authIt != upgrade->headers.end() ? std::string_view(authIt->second) : std::string_view{};
  if (!hasValidBearerToken(authValue, expectedToken)) {
    isAllBytesSent(sock, reinterpret_cast<const std::uint8_t*>(HTTP_401_RESPONSE.data()),
                   HTTP_401_RESPONSE.size());
    return false;
  }

  std::string clientWsKey;
  if (!hasRequiredWsUpgradeHeaders(*upgrade, clientWsKey)) {
    isAllBytesSent(sock, reinterpret_cast<const std::uint8_t*>(HTTP_400_RESPONSE.data()),
                   HTTP_400_RESPONSE.size());
    return false;
  }

  const std::string acceptKey =
      encodeBase64(computeSha1(clientWsKey + std::string(WS_HANDSHAKE_GUID)));
  const std::string response =
      "HTTP/1.1 101 Switching Protocols\r\n"
      "Upgrade: websocket\r\n"
      "Connection: Upgrade\r\n"
      "Sec-WebSocket-Accept: " +
      acceptKey + "\r\n\r\n";

  if (!isAllBytesSent(sock, reinterpret_cast<const std::uint8_t*>(response.data()),
                      response.size())) {
    return false;
  }
  configureSocketRecvTimeout(sock, idleRecvTimeoutMs);
  return true;
}

void rejectOverloadedClient(NativeSocket sock) noexcept {
  configureSocketSendTimeout(sock, OVERLOAD_SEND_TIMEOUT_MS);
  configureSocketRecvTimeout(sock, OVERLOAD_DRAIN_TIMEOUT_MS);
  isAllBytesSent(sock, reinterpret_cast<const std::uint8_t*>(HTTP_503_RESPONSE.data()),
                 HTTP_503_RESPONSE.size());
  shutdownSocketWriteOnly(sock);

  std::array<char, HTTP_READ_CHUNK_BYTES> drainBuf{};
  std::size_t drainedBytes = 0;
  while (drainedBytes < OVERLOAD_DRAIN_LIMIT_BYTES) {
    const auto received = recv(sock, drainBuf.data(), static_cast<int>(drainBuf.size()), 0);
    if (received <= 0) {
      break;
    }
    drainedBytes += static_cast<std::size_t>(received);
  }
  closeSocketOnly(sock);
}

std::vector<std::uint8_t> buildServerFrame(std::uint8_t opcode, std::string_view payload) {
  std::vector<std::uint8_t> frame;
  frame.reserve(payload.size() + MAX_SERVER_FRAME_HEADER_BYTES);
  frame.push_back(static_cast<std::uint8_t>(WS_FIN_BIT | (opcode & WS_OPCODE_MASK)));

  const std::size_t payloadLen = payload.size();
  if (payloadLen <= WS_LEN_7BIT_MAX) {
    frame.push_back(static_cast<std::uint8_t>(payloadLen));
  } else if (payloadLen <= WS_LEN_16BIT_MAX) {
    frame.push_back(WS_LEN_16BIT_MARKER);
    frame.push_back(static_cast<std::uint8_t>((payloadLen >> BITS_PER_BYTE) & BYTE_MASK));
    frame.push_back(static_cast<std::uint8_t>(payloadLen & BYTE_MASK));
  } else {
    frame.push_back(WS_LEN_64BIT_MARKER);
    const std::uint64_t len64 = static_cast<std::uint64_t>(payloadLen);
    for (std::size_t idx = WS_EXT_LEN64_BYTES; idx > 0; --idx) {
      const std::uint32_t shiftBits = static_cast<std::uint32_t>((idx - 1) * BITS_PER_BYTE);
      frame.push_back(static_cast<std::uint8_t>((len64 >> shiftBits) & BYTE_MASK));
    }
  }

  frame.insert(frame.end(), payload.begin(), payload.end());
  return frame;
}

struct DecodedWsFrame {
  bool isFinal = true;
  std::uint8_t opcode = 0;
  std::string payload;
};

std::optional<std::uint64_t> readExtendedPayloadLength(
    NativeSocket sock,
    std::uint8_t lenCode,
    int idleTimeoutMs,
    const std::atomic<bool>& isServerRunning,
    const std::atomic<bool>& isSessionActive) {
  if (lenCode < WS_LEN_16BIT_MARKER) {
    return static_cast<std::uint64_t>(lenCode);
  }
  if (lenCode == WS_LEN_16BIT_MARKER) {
    std::array<std::uint8_t, WS_EXT_LEN16_BYTES> ext{};
    if (!isExactBytesRead(sock, ext.data(), ext.size(), idleTimeoutMs, isServerRunning,
                          isSessionActive)) {
      return std::nullopt;
    }
    return (static_cast<std::uint64_t>(ext[0]) << BITS_PER_BYTE) | ext[1];
  }

  std::array<std::uint8_t, WS_EXT_LEN64_BYTES> ext{};
  if (!isExactBytesRead(sock, ext.data(), ext.size(), idleTimeoutMs, isServerRunning,
                        isSessionActive) ||
      (ext[0] & HIGH_BIT_MASK) != 0) {
    return std::nullopt;
  }
  std::uint64_t decodedLen = 0;
  for (std::uint8_t octet : ext) {
    decodedLen = (decodedLen << BITS_PER_BYTE) | octet;
  }
  return decodedLen;
}

std::optional<DecodedWsFrame> readClientFrame(NativeSocket sock,
                                              int idleTimeoutMs,
                                              const std::atomic<bool>& isServerRunning,
                                              const std::atomic<bool>& isSessionActive) {
  std::array<std::uint8_t, WS_BASE_HEADER_BYTES> header{};
  if (!isExactBytesRead(sock, header.data(), header.size(), idleTimeoutMs, isServerRunning,
                        isSessionActive)) {
    return std::nullopt;
  }

  const bool isFinal = (header[0] & WS_FIN_BIT) != 0;
  const std::uint8_t opcode = static_cast<std::uint8_t>(header[0] & WS_OPCODE_MASK);
  const bool isMasked = (header[1] & WS_MASK_BIT) != 0;
  if (!isMasked) {
    return std::nullopt;
  }

  const auto payloadLen = readExtendedPayloadLength(
      sock, static_cast<std::uint8_t>(header[1] & WS_LEN_MASK), idleTimeoutMs, isServerRunning,
      isSessionActive);
  if (!payloadLen.has_value() || *payloadLen > MAX_WS_MESSAGE_BYTES) {
    return std::nullopt;
  }

  std::array<std::uint8_t, WS_MASK_KEY_BYTES> maskKey{};
  if (!isExactBytesRead(sock, maskKey.data(), maskKey.size(), idleTimeoutMs, isServerRunning,
                        isSessionActive)) {
    return std::nullopt;
  }

  std::string payload(static_cast<std::size_t>(*payloadLen), '\0');
  if (*payloadLen > 0 &&
      !isExactBytesRead(sock, reinterpret_cast<std::uint8_t*>(payload.data()), payload.size(),
                        idleTimeoutMs, isServerRunning, isSessionActive)) {
    return std::nullopt;
  }
  for (std::size_t idx = 0; idx < payload.size(); ++idx) {
    payload[idx] = static_cast<char>(static_cast<std::uint8_t>(payload[idx]) ^
                                     maskKey[idx % WS_MASK_KEY_BYTES]);
  }
  return DecodedWsFrame{isFinal, opcode, std::move(payload)};
}

}  // namespace

struct WsServer::ClientSession {
  const std::uint64_t sessionId;
  const NativeSocket socketHandle;
  std::mutex sendMutex;
  std::atomic<bool> isActive{true};
  std::atomic<bool> isUpgraded{false};

  ClientSession(std::uint64_t id, NativeSocket sock) noexcept
      : sessionId(id), socketHandle(sock) {}

  ~ClientSession() { closeSocketOnly(socketHandle); }

  bool isFrameSent(std::uint8_t opcode, std::string_view payload) {
    std::lock_guard<std::mutex> lock(sendMutex);
    if (!isActive.load(std::memory_order_acquire) || socketHandle == INVALID_NATIVE_SOCKET) {
      return false;
    }
    const auto frame = buildServerFrame(opcode, payload);
    const bool isSent = isAllBytesSent(socketHandle, frame.data(), frame.size());
    if (!isSent) {
      // Slow or broken consumer timed out / errored on write: tear down socket so its reader
      // thread exits promptly and future broadcasts do not stall on this session.
      isActive.store(false, std::memory_order_release);
      shutdownSocketOnly(socketHandle);
    }
    return isSent;
  }

  bool isFrameProcessed(const DecodedWsFrame& frame,
                        std::string& messageBuffer,
                        bool& isReadingFragment,
                        const WsTextMessageHandler& onTextMessage) {
    if (frame.opcode == WS_OPCODE_PING && frame.payload.size() <= MAX_CONTROL_FRAME_BYTES) {
      isFrameSent(WS_OPCODE_PONG, frame.payload);
      return true;
    }
    if (frame.opcode == WS_OPCODE_PONG) {
      return true;
    }
    if (frame.opcode == WS_OPCODE_CLOSE) {
      return false;
    }

    if (frame.opcode == WS_OPCODE_TEXT) {
      messageBuffer = frame.payload;
      isReadingFragment = !frame.isFinal;
    } else if (frame.opcode == WS_OPCODE_CONTINUATION && isReadingFragment) {
      if (messageBuffer.size() + frame.payload.size() > MAX_WS_MESSAGE_BYTES) {
        return false;
      }
      messageBuffer.append(frame.payload);
      isReadingFragment = !frame.isFinal;
    } else {
      return false;
    }

    if (!isReadingFragment && onTextMessage) {
      const WsMessageResponse response = onTextMessage(sessionId, messageBuffer);
      if (response.replyText.has_value()) {
        isFrameSent(WS_OPCODE_TEXT, *response.replyText);
      }
      if (response.afterSend) {
        response.afterSend();
      }
      messageBuffer.clear();
    }
    return true;
  }

  void requestClose(bool shouldSendWsCloseFrame) {
    std::lock_guard<std::mutex> lock(sendMutex);
    const bool isPreviouslyActive = isActive.exchange(false, std::memory_order_acq_rel);
    if (!isPreviouslyActive || socketHandle == INVALID_NATIVE_SOCKET) {
      return;
    }
    if (shouldSendWsCloseFrame && isUpgraded.load(std::memory_order_acquire)) {
      const auto closeFrame = buildServerFrame(WS_OPCODE_CLOSE, {});
      isAllBytesSent(socketHandle, closeFrame.data(), closeFrame.size());
    }
    // Wake any blocking recv() on the reader thread without closing/recycling the FD early;
    // ~ClientSession closes the socket once all references and the reader thread have exited.
    shutdownSocketOnly(socketHandle);
  }
};

struct WsServer::ClientWorker {
  std::shared_ptr<ClientSession> session;
  std::shared_ptr<std::atomic<bool>> isFinished;
  std::thread thread;
};

WsServer::WsServer(WsServerConfig config) : config_(std::move(config)) {}

WsServer::~WsServer() {
  stop();
}

std::string WsServer::start() {
  if (isRunning_.load(std::memory_order_acquire)) {
    return "WebSocket server is already running";
  }
  if (config_.expectedBearerToken.empty()) {
    return "WebSocket server requires a non-empty Bearer token";
  }
  if (!isSocketPlatformReady()) {
    return "Failed to initialize platform socket runtime";
  }

  const NativeSocket sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (sock == INVALID_NATIVE_SOCKET) {
    return "Failed to allocate listening TCP socket";
  }

#ifdef _WIN32
  const BOOL exclusiveOpt = TRUE;
  setsockopt(sock, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char*>(&exclusiveOpt),
             sizeof(exclusiveOpt));
#else
  const int reuseOpt = 1;
  setsockopt(sock, SOL_SOCKET, SO_REUSEADDR, &reuseOpt, sizeof(reuseOpt));
#endif

  sockaddr_in bindAddr{};
  bindAddr.sin_family = AF_INET;
  bindAddr.sin_port = htons(config_.port);
  inet_pton(AF_INET, LOOPBACK_IPV4_ADDRESS, &bindAddr.sin_addr);

  if (bind(sock, reinterpret_cast<sockaddr*>(&bindAddr), sizeof(bindAddr)) != 0) {
    shutdownAndCloseSocket(sock);
    return "Failed to bind 127.0.0.1:" + std::to_string(config_.port);
  }
  if (listen(sock, LISTEN_BACKLOG) != 0) {
    shutdownAndCloseSocket(sock);
    return "Failed to listen on loopback socket";
  }

  sockaddr_in resolvedAddr{};
  socklen_t resolvedLen = sizeof(resolvedAddr);
  if (getsockname(sock, reinterpret_cast<sockaddr*>(&resolvedAddr), &resolvedLen) == 0) {
    boundPort_.store(ntohs(resolvedAddr.sin_port), std::memory_order_release);
  }

  listenSocket_ = static_cast<std::intptr_t>(sock);
  isRunning_.store(true, std::memory_order_release);
  acceptThread_ = std::thread(&WsServer::runAcceptLoop, this);
  return {};
}

void WsServer::stop() {
  const bool isPreviouslyRunning = isRunning_.exchange(false, std::memory_order_acq_rel);
  if (!isPreviouslyRunning) {
    return;
  }

  const NativeSocket sock = toNativeSocket(listenSocket_);
  listenSocket_ = static_cast<std::intptr_t>(INVALID_NATIVE_SOCKET);
  shutdownAndCloseSocket(sock);

  if (acceptThread_.joinable()) {
    acceptThread_.join();
  }

  std::vector<ClientWorker> workersToStop;
  {
    std::lock_guard<std::mutex> lock(clientsMutex_);
    authenticatedClients_.clear();
    workersToStop.swap(clientWorkers_);
  }

  for (auto& worker : workersToStop) {
    worker.session->requestClose(true);
  }
  for (auto& worker : workersToStop) {
    if (worker.thread.joinable()) {
      worker.thread.join();
    }
  }
}

std::size_t WsServer::getClientCount() const {
  std::lock_guard<std::mutex> lock(clientsMutex_);
  return authenticatedClients_.size();
}

void WsServer::broadcastText(std::string_view text) {
  std::vector<std::shared_ptr<ClientSession>> snapshot;
  {
    std::lock_guard<std::mutex> lock(clientsMutex_);
    snapshot.reserve(authenticatedClients_.size());
    for (const auto& [id, session] : authenticatedClients_) {
      (void)id;
      snapshot.push_back(session);
    }
  }
  for (const auto& session : snapshot) {
    session->isFrameSent(WS_OPCODE_TEXT, text);
  }
}

void WsServer::sendText(std::uint64_t sessionId, std::string_view text) {
  std::shared_ptr<ClientSession> target;
  {
    std::lock_guard<std::mutex> lock(clientsMutex_);
    const auto it = authenticatedClients_.find(sessionId);
    if (it != authenticatedClients_.end()) {
      target = it->second;
    }
  }
  if (target != nullptr) {
    target->isFrameSent(WS_OPCODE_TEXT, text);
  }
}

void WsServer::runAcceptLoop() {
  const std::size_t maxClients =
      config_.maxConcurrentClients > 0 ? config_.maxConcurrentClients : MAX_CONCURRENT_CLIENTS;
  const int sendTimeoutMs =
      config_.sendTimeoutMs > 0 ? config_.sendTimeoutMs : WS_SEND_TIMEOUT_MS;

  while (isRunning_.load(std::memory_order_acquire)) {
    sockaddr_in peerAddr{};
    socklen_t peerLen = sizeof(peerAddr);
    const NativeSocket clientSock =
        accept(toNativeSocket(listenSocket_), reinterpret_cast<sockaddr*>(&peerAddr), &peerLen);
    if (clientSock == INVALID_NATIVE_SOCKET) {
      continue;
    }
    enableTcpNoDelay(clientSock);

    bool isAccepted = false;
    {
      std::lock_guard<std::mutex> lock(clientsMutex_);
      reapFinishedWorkersLocked();
      if (activeConnections_ < maxClients) {
        ++activeConnections_;
        const std::uint64_t nextId = nextSessionId_.fetch_add(1, std::memory_order_relaxed);
        auto session = std::make_shared<ClientSession>(nextId, clientSock);
        auto isFinished = std::make_shared<std::atomic<bool>>(false);
        configureSocketSendTimeout(clientSock, sendTimeoutMs);
        ClientWorker worker{session, isFinished,
                            std::thread(&WsServer::runClientSession, this, session, isFinished)};
        clientWorkers_.push_back(std::move(worker));
        isAccepted = true;
      }
    }

    if (!isAccepted) {
      rejectOverloadedClient(clientSock);
    }
  }
}

void WsServer::runClientSession(std::shared_ptr<ClientSession> session,
                                std::shared_ptr<std::atomic<bool>> isFinished) {
  struct SessionExitGuard {
    WsServer* server;
    std::uint64_t sessionId;
    std::shared_ptr<ClientSession> sessionRef;
    std::shared_ptr<std::atomic<bool>> finishedFlag;
    bool shouldSendClose = false;

    ~SessionExitGuard() {
      server->removeClientSession(sessionId);
      sessionRef->requestClose(shouldSendClose);
      server->decrementActiveConnections();
      finishedFlag->store(true, std::memory_order_release);
    }
  };

  SessionExitGuard exitGuard{this, session->sessionId, session, isFinished, false};
  const NativeSocket clientSock = session->socketHandle;
  const int idleRecvTimeoutMs =
      config_.idleRecvTimeoutMs > 0 ? config_.idleRecvTimeoutMs : WS_IDLE_RECV_TIMEOUT_MS;
  if (!isValidHandshakeCompleted(clientSock, config_.expectedBearerToken, idleRecvTimeoutMs,
                                 isRunning_, session->isActive)) {
    return;
  }

  exitGuard.shouldSendClose = true;
  session->isUpgraded.store(true, std::memory_order_release);
  {
    std::lock_guard<std::mutex> lock(clientsMutex_);
    authenticatedClients_.emplace(session->sessionId, session);
  }

  std::string messageBuffer;
  bool isReadingFragment = false;

  while (isRunning_.load(std::memory_order_acquire) &&
         session->isActive.load(std::memory_order_acquire)) {
    const auto frame =
        readClientFrame(clientSock, idleRecvTimeoutMs, isRunning_, session->isActive);
    if (!frame.has_value() ||
        !session->isFrameProcessed(*frame, messageBuffer, isReadingFragment,
                                   config_.onTextMessage)) {
      break;
    }
  }
}

void WsServer::removeClientSession(std::uint64_t sessionId) {
  std::lock_guard<std::mutex> lock(clientsMutex_);
  authenticatedClients_.erase(sessionId);
}

void WsServer::decrementActiveConnections() {
  std::lock_guard<std::mutex> lock(clientsMutex_);
  if (activeConnections_ > 0) {
    --activeConnections_;
  }
}

void WsServer::reapFinishedWorkersLocked() {
  auto writeIt = clientWorkers_.begin();
  for (auto readIt = clientWorkers_.begin(); readIt != clientWorkers_.end(); ++readIt) {
    if (readIt->isFinished->load(std::memory_order_acquire)) {
      if (readIt->thread.joinable()) {
        readIt->thread.join();
      }
      continue;
    }
    if (writeIt != readIt) {
      *writeIt = std::move(*readIt);
    }
    ++writeIt;
  }
  clientWorkers_.erase(writeIt, clientWorkers_.end());
}

}  // namespace elysia::common
