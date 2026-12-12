#pragma once

#include <condition_variable>
#include <cstddef>
#include <deque>
#include <mutex>
#include <optional>
#include <utility>

namespace elysia::common {

/** Result status for non-blocking bounded queue insertion. */
enum class QueuePushStatus {
  Enqueued,
  Full,
  Closed,
};

/**
 * Bounded, thread-safe FIFO queue supporting blocking consumers and drop-oldest producers.
 *
 * @tparam T Element value type stored in the queue.
 */
template <typename T>
class ThreadSafeQueue {
 public:
  /**
   * Creates a bounded queue with the specified maximum element capacity.
   *
   * @param maxCapacity Maximum number of queued elements (0 means unbounded).
   */
  explicit ThreadSafeQueue(std::size_t maxCapacity = 0) : maxCapacity_(maxCapacity) {}

  /**
   * Attempts to append an item without blocking.
   *
   * @param item Element to enqueue.
   * @return Enqueued on success, Full when at capacity, or Closed if shut down.
   */
  QueuePushStatus enqueue(T item) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (isClosed_) {
      return QueuePushStatus::Closed;
    }
    if (maxCapacity_ > 0 && items_.size() >= maxCapacity_) {
      return QueuePushStatus::Full;
    }
    items_.push_back(std::move(item));
    notEmptyCv_.notify_one();
    return QueuePushStatus::Enqueued;
  }

  /**
   * Appends an item, discarding the oldest queued item if capacity is reached.
   * No-op if the queue is closed.
   *
   * @param item Element to enqueue.
   */
  void enqueueDropOldest(T item) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (isClosed_) {
      return;
    }
    if (maxCapacity_ > 0 && items_.size() >= maxCapacity_) {
      items_.pop_front();
    }
    items_.push_back(std::move(item));
    notEmptyCv_.notify_one();
  }

  /**
   * Blocks until an item is available or the queue is closed and drained.
   *
   * @return The front item, or std::nullopt when closed and empty.
   */
  std::optional<T> waitDequeue() {
    std::unique_lock<std::mutex> lock(mutex_);
    notEmptyCv_.wait(lock, [this] { return isClosed_ || !items_.empty(); });
    if (items_.empty()) {
      return std::nullopt;
    }
    T item = std::move(items_.front());
    items_.pop_front();
    return item;
  }

  /**
   * Non-blocking dequeue of the front item if present.
   *
   * @return The front item, or std::nullopt if currently empty.
   */
  std::optional<T> tryDequeue() {
    std::lock_guard<std::mutex> lock(mutex_);
    if (items_.empty()) {
      return std::nullopt;
    }
    T item = std::move(items_.front());
    items_.pop_front();
    return item;
  }

  /**
   * Closes the queue, rejecting further pushes and waking all waiting consumers.
   */
  void close() {
    std::lock_guard<std::mutex> lock(mutex_);
    isClosed_ = true;
    notEmptyCv_.notify_all();
  }

  /**
   * Checks whether close() has been invoked on this queue.
   *
   * @return true iff the queue is closed.
   */
  bool isClosed() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return isClosed_;
  }

 private:
  mutable std::mutex mutex_;
  std::condition_variable notEmptyCv_;
  std::deque<T> items_;
  std::size_t maxCapacity_ = 0;
  bool isClosed_ = false;
};

}  // namespace elysia::common
