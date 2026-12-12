#include "elysia/common/shutdown_signal.hpp"

#include <atomic>
#include <condition_variable>
#include <csignal>
#include <mutex>

#ifdef _WIN32
#include <windows.h>
#endif

namespace elysia::common {

namespace {

std::atomic<bool> g_hasShutdownRequested{false};
std::mutex g_shutdownMutex;
std::condition_variable g_shutdownCv;

void handlePosixSignal(int /*signalNumber*/) noexcept {
  g_hasShutdownRequested.store(true, std::memory_order_release);
}

#ifdef _WIN32
BOOL WINAPI handleWindowsConsoleCtrl(DWORD ctrlType) {
  const bool isStopEvent = ctrlType == CTRL_C_EVENT || ctrlType == CTRL_BREAK_EVENT ||
                           ctrlType == CTRL_CLOSE_EVENT || ctrlType == CTRL_SHUTDOWN_EVENT;
  if (!isStopEvent) {
    return FALSE;
  }
  requestGracefulShutdown();
  return TRUE;
}
#endif

}  // namespace

void installShutdownSignalHandlers() {
  std::signal(SIGINT, handlePosixSignal);
  std::signal(SIGTERM, handlePosixSignal);
#ifdef _WIN32
  SetConsoleCtrlHandler(handleWindowsConsoleCtrl, TRUE);
#endif
}

void requestGracefulShutdown() noexcept {
  g_hasShutdownRequested.store(true, std::memory_order_release);
  g_shutdownCv.notify_all();
}

bool hasShutdownBeenRequested() noexcept {
  return g_hasShutdownRequested.load(std::memory_order_acquire);
}

void waitForShutdownRequest(std::chrono::milliseconds waitDuration) {
  std::unique_lock<std::mutex> lock(g_shutdownMutex);
  g_shutdownCv.wait_for(lock, waitDuration, [] {
    return g_hasShutdownRequested.load(std::memory_order_acquire);
  });
}

void resetShutdownSignalForTest() noexcept {
  g_hasShutdownRequested.store(false, std::memory_order_release);
}

}  // namespace elysia::common
