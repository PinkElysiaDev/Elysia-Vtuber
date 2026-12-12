#include "elysia/audio/audio_backend.hpp"

#include "elysia/audio/null_audio_backend.hpp"

#ifdef ELYSIA_HAS_MINIAUDIO
#include "elysia/audio/miniaudio_backend.hpp"
#elif defined(_WIN32)
#include "elysia/audio/winmm_audio_backend.hpp"
#endif

namespace elysia::audio {

std::unique_ptr<IAudioOutputBackend> createAudioOutputBackend(bool isNullAudio) {
  if (isNullAudio) {
    return std::make_unique<NullAudioBackend>();
  }
#ifdef ELYSIA_HAS_MINIAUDIO
  return std::make_unique<MiniaudioBackend>();
#elif defined(_WIN32)
  return std::make_unique<WinmmAudioBackend>();
#else
  return std::make_unique<NullAudioBackend>();
#endif
}

}  // namespace elysia::audio
