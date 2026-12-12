#include "elysia/audio/audio_backend.hpp"
#include "elysia/audio/audio_engine.hpp"
#include "elysia/audio/audio_rpc_handler.hpp"
#include "elysia/audio/cli_options.hpp"
#include "elysia/common/shutdown_signal.hpp"
#include "elysia/common/ws_server.hpp"

#include <atomic>
#include <chrono>
#include <iostream>
#include <string>

namespace {

constexpr int EXIT_SUCCESS_CODE = 0;
constexpr int EXIT_FAILURE_CODE = 1;
constexpr int SHUTDOWN_POLL_INTERVAL_MS = 50;

elysia::audio::AudioNotificationSink buildNotificationSink(
    std::atomic<elysia::common::WsServer*>& activeServer) {
  elysia::audio::AudioNotificationSink sink{};
  sink.hasListeners = [&activeServer]() -> bool {
    auto* server = activeServer.load(std::memory_order_acquire);
    return server != nullptr && server->getClientCount() > 0;
  };
  sink.onLevels = [&activeServer](const elysia::audio::DualBusLevels& levels) {
    if (auto* server = activeServer.load(std::memory_order_acquire)) {
      server->broadcastText(elysia::audio::AudioRpcHandler::serializeLevelsNotification(levels));
    }
  };
  sink.onProgress = [&activeServer](const elysia::audio::BusProgressNotice& progress) {
    if (auto* server = activeServer.load(std::memory_order_acquire)) {
      server->broadcastText(
          elysia::audio::AudioRpcHandler::serializeProgressNotification(progress));
    }
  };
  sink.onEnded = [&activeServer](const elysia::audio::BusEndedNotice& notice) {
    if (auto* server = activeServer.load(std::memory_order_acquire)) {
      server->broadcastText(elysia::audio::AudioRpcHandler::serializeEndedNotification(notice));
    }
  };
  return sink;
}

std::unique_ptr<elysia::audio::IAudioOutputBackend> initConfiguredBackend(
    const elysia::audio::CliOptions& options) {
  auto backend = elysia::audio::createAudioOutputBackend(options.isNullAudio);
  if (!options.initialDeviceId.empty()) {
    const std::string deviceError = backend->selectDevice(options.initialDeviceId);
    if (!deviceError.empty()) {
      std::cerr << "[elysia-audio-executor] " << deviceError << "\n";
      return nullptr;
    }
  }
  return backend;
}

int runExecutorServer(const elysia::audio::CliOptions& options) {
  elysia::common::installShutdownSignalHandlers();

  auto backend = initConfiguredBackend(options);
  if (backend == nullptr) {
    return EXIT_FAILURE_CODE;
  }

  std::atomic<elysia::common::WsServer*> activeServer{nullptr};
  elysia::audio::AudioEngine engine(std::move(backend), options.allowedFileRoots,
                                    buildNotificationSink(activeServer));
  const std::string engineError = engine.start();
  if (!engineError.empty()) {
    std::cerr << "[elysia-audio-executor] Audio engine failed to start: " << engineError << "\n";
    return EXIT_FAILURE_CODE;
  }

  elysia::audio::AudioRpcHandler rpcHandler(engine, elysia::common::requestGracefulShutdown);
  elysia::common::WsServerConfig wsConfig{
      options.port,
      options.bearerToken,
      [&rpcHandler](std::uint64_t sessionId, std::string_view message) {
        return rpcHandler.handleTextMessage(sessionId, message);
      },
  };

  elysia::common::WsServer wsServer(std::move(wsConfig));
  activeServer.store(&wsServer, std::memory_order_release);
  const std::string wsError = wsServer.start();
  if (!wsError.empty()) {
    activeServer.store(nullptr, std::memory_order_release);
    engine.stop();
    std::cerr << "[elysia-audio-executor] WebSocket server failed to start: " << wsError << "\n";
    return EXIT_FAILURE_CODE;
  }

  const std::string readyLine = "[elysia-audio-executor] listening on 127.0.0.1:" +
                                std::to_string(wsServer.getBoundPort()) +
                                " backend=" + engine.getBackendName() + "\n";
  std::cerr << readyLine << std::flush;
  while (!elysia::common::hasShutdownBeenRequested()) {
    elysia::common::waitForShutdownRequest(std::chrono::milliseconds(SHUTDOWN_POLL_INTERVAL_MS));
  }

  engine.stop();
  activeServer.store(nullptr, std::memory_order_release);
  wsServer.stop();
  return EXIT_SUCCESS_CODE;
}

}  // namespace

int main(int argc, char* argv[]) {
  const auto cliResult = elysia::audio::parseCliOptions(argc, argv);
  if (!cliResult.hasOptions()) {
    std::cerr << "[elysia-audio-executor] " << cliResult.errorMessage << "\n"
              << elysia::audio::formatCliUsage();
    return EXIT_FAILURE_CODE;
  }
  if (cliResult.options->isHelpRequested) {
    std::cout << elysia::audio::formatCliUsage();
    return EXIT_SUCCESS_CODE;
  }
  return runExecutorServer(*cliResult.options);
}
