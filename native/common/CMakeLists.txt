add_library(elysia_common STATIC
  src/base64.cpp
  src/json.cpp
  src/json_rpc.cpp
  src/path_guard.cpp
  src/sha1.cpp
  src/shutdown_signal.cpp
  src/timing_safe.cpp
  src/ws_server.cpp
)

target_include_directories(elysia_common
  PUBLIC
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
)

elysia_configure_target(elysia_common)

find_package(Threads REQUIRED)
target_link_libraries(elysia_common PUBLIC Threads::Threads)

if(WIN32)
  target_link_libraries(elysia_common PUBLIC ws2_32)
endif()
