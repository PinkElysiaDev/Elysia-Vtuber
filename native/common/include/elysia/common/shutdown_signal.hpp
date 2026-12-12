#pragma once

#include <chrono>

namespace elysia::common {

/**
 * Installs OS signal handlers (SIGINT, SIGTERM, and Windows console control handler)
 * that trigger a graceful shutdown request.
 */
void installShutdownSignalHandlers();

/**
 * Marks graceful shutdown as requested and wakes any threads waiting in waitForShutdownRequest.
 */
void requestGracefulShutdown() noexcept;

/**
 * Checks whether a graceful shutdown has been requested by OS signal or RPC command.
 *
 * @return true iff graceful shutdown has been requested.
 */
bool hasShutdownBeenRequested() noexcept;

/**
 * Blocks until a graceful shutdown is requested or the specified poll timeout elapses.
 *
 * @param waitDuration Maximum wait interval before returning.
 */
void waitForShutdownRequest(std::chrono::milliseconds waitDuration);

/**
 * Resets the process-wide shutdown flag; intended exclusively for unit tests.
 */
void resetShutdownSignalForTest() noexcept;

}  // namespace elysia::common
