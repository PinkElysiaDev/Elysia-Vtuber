#include "elysia/common/sha1.hpp"

#include <cstdint>
#include <vector>

namespace elysia::common {

namespace {

constexpr std::size_t SHA1_BLOCK_BYTES = 64;
constexpr std::size_t SHA1_LENGTH_FIELD_BYTES = 8;
constexpr std::size_t SHA1_INITIAL_WORDS = 16;
constexpr std::size_t SHA1_SCHEDULE_WORDS = 80;
constexpr std::size_t SHA1_STATE_WORDS = 5;
constexpr std::size_t SHA1_WORD_BYTES = 4;
constexpr std::uint8_t SHA1_PADDING_MARKER = 0x80;
constexpr std::uint32_t BITS_PER_BYTE = 8;

constexpr std::uint32_t SHA1_INIT_H0 = 0x67452301U;
constexpr std::uint32_t SHA1_INIT_H1 = 0xEFCDAB89U;
constexpr std::uint32_t SHA1_INIT_H2 = 0x98BADCFEU;
constexpr std::uint32_t SHA1_INIT_H3 = 0x10325476U;
constexpr std::uint32_t SHA1_INIT_H4 = 0xC3D2E1F0U;

constexpr std::uint32_t SHA1_ROUND_K0 = 0x5A827999U;
constexpr std::uint32_t SHA1_ROUND_K1 = 0x6ED9EBA1U;
constexpr std::uint32_t SHA1_ROUND_K2 = 0x8F1BBCDCU;
constexpr std::uint32_t SHA1_ROUND_K3 = 0xCA62C1D6U;

constexpr std::size_t ROUND_1_END = 20;
constexpr std::size_t ROUND_2_END = 40;
constexpr std::size_t ROUND_3_END = 60;

constexpr std::uint32_t WORD_BITS = 32;
constexpr std::uint32_t SHIFT_BYTE_3 = 24;
constexpr std::uint32_t SHIFT_BYTE_2 = 16;
constexpr std::uint32_t SHIFT_BYTE_1 = 8;
constexpr std::uint32_t ROTATE_A_BITS = 5;
constexpr std::uint32_t ROTATE_B_BITS = 30;
constexpr std::uint8_t BYTE_MASK = 0xFFU;

using Sha1State = std::array<std::uint32_t, SHA1_STATE_WORDS>;

constexpr std::uint32_t rotateLeft32(std::uint32_t value, std::uint32_t shiftBits) noexcept {
  return (value << shiftBits) | (value >> (WORD_BITS - shiftBits));
}

std::array<std::uint32_t, SHA1_SCHEDULE_WORDS> buildWordSchedule(const std::uint8_t* block) {
  std::array<std::uint32_t, SHA1_SCHEDULE_WORDS> schedule{};
  for (std::size_t idx = 0; idx < SHA1_INITIAL_WORDS; ++idx) {
    const std::size_t offset = idx * SHA1_WORD_BYTES;
    schedule[idx] = (static_cast<std::uint32_t>(block[offset]) << SHIFT_BYTE_3) |
                    (static_cast<std::uint32_t>(block[offset + 1]) << SHIFT_BYTE_2) |
                    (static_cast<std::uint32_t>(block[offset + 2]) << SHIFT_BYTE_1) |
                    static_cast<std::uint32_t>(block[offset + 3]);
  }
  for (std::size_t idx = SHA1_INITIAL_WORDS; idx < SHA1_SCHEDULE_WORDS; ++idx) {
    const std::uint32_t mixed =
        schedule[idx - 3] ^ schedule[idx - 8] ^ schedule[idx - 14] ^ schedule[idx - 16];
    schedule[idx] = rotateLeft32(mixed, 1);
  }
  return schedule;
}

std::pair<std::uint32_t, std::uint32_t> evaluateRoundFunction(
    std::size_t roundIdx, std::uint32_t wordB, std::uint32_t wordC, std::uint32_t wordD) noexcept {
  if (roundIdx < ROUND_1_END) {
    return {(wordB & wordC) | ((~wordB) & wordD), SHA1_ROUND_K0};
  }
  if (roundIdx < ROUND_2_END) {
    return {wordB ^ wordC ^ wordD, SHA1_ROUND_K1};
  }
  if (roundIdx < ROUND_3_END) {
    return {(wordB & wordC) | (wordB & wordD) | (wordC & wordD), SHA1_ROUND_K2};
  }
  return {wordB ^ wordC ^ wordD, SHA1_ROUND_K3};
}

void compressSha1Block(Sha1State& state, const std::uint8_t* block) {
  const auto schedule = buildWordSchedule(block);
  std::uint32_t regA = state[0];
  std::uint32_t regB = state[1];
  std::uint32_t regC = state[2];
  std::uint32_t regD = state[3];
  std::uint32_t regE = state[4];

  for (std::size_t roundIdx = 0; roundIdx < SHA1_SCHEDULE_WORDS; ++roundIdx) {
    const auto [mixedF, roundConst] = evaluateRoundFunction(roundIdx, regB, regC, regD);
    const std::uint32_t nextA =
        rotateLeft32(regA, ROTATE_A_BITS) + mixedF + regE + roundConst + schedule[roundIdx];
    regE = regD;
    regD = regC;
    regC = rotateLeft32(regB, ROTATE_B_BITS);
    regB = regA;
    regA = nextA;
  }

  state[0] += regA;
  state[1] += regB;
  state[2] += regC;
  state[3] += regD;
  state[4] += regE;
}

std::vector<std::uint8_t> buildPaddedMessage(std::string_view input) {
  std::vector<std::uint8_t> padded(input.begin(), input.end());
  padded.push_back(SHA1_PADDING_MARKER);

  while ((padded.size() % SHA1_BLOCK_BYTES) != (SHA1_BLOCK_BYTES - SHA1_LENGTH_FIELD_BYTES)) {
    padded.push_back(0);
  }

  const std::uint64_t bitLength = static_cast<std::uint64_t>(input.size()) * BITS_PER_BYTE;
  for (std::size_t shiftIndex = SHA1_LENGTH_FIELD_BYTES; shiftIndex > 0; --shiftIndex) {
    const std::uint32_t shiftBits = static_cast<std::uint32_t>((shiftIndex - 1) * BITS_PER_BYTE);
    padded.push_back(static_cast<std::uint8_t>((bitLength >> shiftBits) & BYTE_MASK));
  }
  return padded;
}

}  // namespace

std::array<std::uint8_t, SHA1_DIGEST_BYTES> computeSha1(std::string_view input) {
  Sha1State state{SHA1_INIT_H0, SHA1_INIT_H1, SHA1_INIT_H2, SHA1_INIT_H3, SHA1_INIT_H4};
  const std::vector<std::uint8_t> padded = buildPaddedMessage(input);

  for (std::size_t offset = 0; offset < padded.size(); offset += SHA1_BLOCK_BYTES) {
    compressSha1Block(state, padded.data() + offset);
  }

  std::array<std::uint8_t, SHA1_DIGEST_BYTES> digest{};
  for (std::size_t wordIdx = 0; wordIdx < SHA1_STATE_WORDS; ++wordIdx) {
    const std::size_t byteBase = wordIdx * SHA1_WORD_BYTES;
    digest[byteBase] = static_cast<std::uint8_t>((state[wordIdx] >> SHIFT_BYTE_3) & BYTE_MASK);
    digest[byteBase + 1] = static_cast<std::uint8_t>((state[wordIdx] >> SHIFT_BYTE_2) & BYTE_MASK);
    digest[byteBase + 2] = static_cast<std::uint8_t>((state[wordIdx] >> SHIFT_BYTE_1) & BYTE_MASK);
    digest[byteBase + 3] = static_cast<std::uint8_t>(state[wordIdx] & BYTE_MASK);
  }
  return digest;
}

}  // namespace elysia::common
