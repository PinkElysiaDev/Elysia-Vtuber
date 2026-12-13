cmake_minimum_required(VERSION 3.20)

project(elysia_native VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

find_package(Threads REQUIRED)

option(ELYSIA_BUILD_AUDIO "Build elysia-audio-executor dual-bus native audio daemon" ON)
option(ELYSIA_USE_MINIAUDIO "Enable miniaudio backend and multi-format audio decoders" ON)
option(ELYSIA_BUILD_NATIVE_TESTS "Build native C++ unit tests" ON)

if(ELYSIA_BUILD_NATIVE_TESTS)
  include(CTest)
  enable_testing()
endif()

function(elysia_configure_target target_name)
  target_compile_features(${target_name} PUBLIC cxx_std_20)
  if(MSVC)
    target_compile_options(${target_name} PRIVATE /W4 /permissive- /utf-8 /EHsc)
  else()
    target_compile_options(${target_name} PRIVATE -Wall -Wextra -Wpedantic -Wshadow)
  endif()
  if(WIN32)
    target_compile_definitions(${target_name} PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN _CRT_SECURE_NO_WARNINGS)
  endif()
endfunction()

add_subdirectory(common)

if(ELYSIA_BUILD_AUDIO)
  add_subdirectory(audio-executor)
endif()
