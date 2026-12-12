add_library(elysia_audio_core STATIC
  src/audio_backend_factory.cpp
  src/audio_decoder.cpp
  src/audio_engine.cpp
  src/audio_rpc_handler.cpp
  src/bus_state.cpp
  src/cli_options.cpp
  src/null_audio_backend.cpp
)

if(WIN32)
  target_sources(elysia_audio_core PRIVATE src/winmm_audio_backend.cpp)
  target_link_libraries(elysia_audio_core PUBLIC winmm ole32 shlwapi mfplat mfreadwrite mfuuid)
  target_compile_definitions(elysia_audio_core PUBLIC ELYSIA_HAS_OS_AAC_DECODER=1)
elseif(APPLE)
  find_library(ELYSIA_AUDIOTOOLBOX_FRAMEWORK AudioToolbox REQUIRED)
  find_library(ELYSIA_COREFOUNDATION_FRAMEWORK CoreFoundation REQUIRED)
  target_link_libraries(elysia_audio_core PUBLIC
    ${ELYSIA_AUDIOTOOLBOX_FRAMEWORK}
    ${ELYSIA_COREFOUNDATION_FRAMEWORK}
  )
  target_compile_definitions(elysia_audio_core PUBLIC ELYSIA_HAS_OS_AAC_DECODER=1)
endif()

if(ELYSIA_USE_MINIAUDIO)
  find_path(ELYSIA_MINIAUDIO_INCLUDE_DIR miniaudio.h
    PATHS
      "${CMAKE_SOURCE_DIR}/third_party"
      "${CMAKE_CURRENT_SOURCE_DIR}/../third_party"
      "${CMAKE_CURRENT_SOURCE_DIR}/third_party"
      ENV MINIAUDIO_INCLUDE_DIR
  )
  if(NOT ELYSIA_MINIAUDIO_INCLUDE_DIR)
    message(FATAL_ERROR "ELYSIA_USE_MINIAUDIO=ON but miniaudio.h was not found locally.")
  endif()

  find_path(ELYSIA_STB_VORBIS_INCLUDE_DIR stb_vorbis.c
    PATHS
      "${ELYSIA_MINIAUDIO_INCLUDE_DIR}"
      "${CMAKE_SOURCE_DIR}/third_party"
      "${CMAKE_CURRENT_SOURCE_DIR}/../third_party"
      "${CMAKE_CURRENT_SOURCE_DIR}/third_party"
      ENV STB_VORBIS_INCLUDE_DIR
  )

  add_library(elysia_miniaudio STATIC src/miniaudio_impl.cpp)
  target_compile_features(elysia_miniaudio PUBLIC cxx_std_20)
  if(MSVC)
    target_compile_options(elysia_miniaudio PRIVATE /W0 /utf-8 /EHsc)
  else()
    target_compile_options(elysia_miniaudio PRIVATE -w)
  endif()
  if(WIN32)
    target_compile_definitions(elysia_miniaudio PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN _CRT_SECURE_NO_WARNINGS)
  endif()
  target_include_directories(elysia_miniaudio SYSTEM PUBLIC "${ELYSIA_MINIAUDIO_INCLUDE_DIR}")
  target_compile_definitions(elysia_miniaudio PUBLIC
    MA_NO_ENCODING
    MA_NO_ENGINE
    MA_NO_NODE_GRAPH
    MA_NO_RESOURCE_MANAGER
    MA_NO_GENERATION
  )
  if(ELYSIA_STB_VORBIS_INCLUDE_DIR)
    if(NOT ELYSIA_STB_VORBIS_INCLUDE_DIR STREQUAL ELYSIA_MINIAUDIO_INCLUDE_DIR)
      target_include_directories(elysia_miniaudio SYSTEM PUBLIC "${ELYSIA_STB_VORBIS_INCLUDE_DIR}")
    endif()
    target_compile_definitions(elysia_miniaudio PUBLIC ELYSIA_HAS_STB_VORBIS=1)
  endif()

  target_sources(elysia_audio_core PRIVATE src/miniaudio_backend.cpp)
  target_link_libraries(elysia_audio_core PRIVATE elysia_miniaudio)
  target_compile_definitions(elysia_audio_core PUBLIC ELYSIA_HAS_MINIAUDIO=1)

  if(WIN32)
    target_link_libraries(elysia_audio_core PUBLIC ole32 winmm)
  elseif(APPLE)
    find_library(ELYSIA_COREAUDIO_FRAMEWORK CoreAudio REQUIRED)
    target_link_libraries(elysia_audio_core PUBLIC
      ${ELYSIA_COREAUDIO_FRAMEWORK}
      m
    )
  elseif(UNIX)
    target_link_libraries(elysia_audio_core PUBLIC Threads::Threads ${CMAKE_DL_LIBS} m)
  endif()
endif()

target_include_directories(elysia_audio_core
  PUBLIC
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
)

target_link_libraries(elysia_audio_core PUBLIC elysia_common)
elysia_configure_target(elysia_audio_core)

add_executable(elysia-audio-executor
  src/main.cpp
)

if(WIN32)
  target_sources(elysia-audio-executor PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/../common/win32_utf8.manifest"
  )
endif()

target_link_libraries(elysia-audio-executor PRIVATE elysia_audio_core)
elysia_configure_target(elysia-audio-executor)

if(ELYSIA_BUILD_NATIVE_TESTS)
  add_executable(elysia-audio-unit-tests
    tests/unit_tests.cpp
  )
  if(WIN32)
    target_sources(elysia-audio-unit-tests PRIVATE
      "${CMAKE_CURRENT_SOURCE_DIR}/../common/win32_utf8.manifest"
    )
  endif()
  target_link_libraries(elysia-audio-unit-tests PRIVATE elysia_audio_core)
  elysia_configure_target(elysia-audio-unit-tests)
  add_test(NAME elysia_audio_unit_tests COMMAND elysia-audio-unit-tests)
endif()
