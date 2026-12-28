#include "Common/MemoryInputStream.h"
#include "Wallet/WalletCacheReader.h"

#include <algorithm>
#include <cassert>
#include <cstdint>
#include <stdexcept>
#include <vector>

namespace {

void appendVarint(std::vector<uint8_t>& bytes, uint64_t value) {
  while (value >= 0x80) {
    bytes.push_back(static_cast<uint8_t>((value & 0x7f) | 0x80));
    value >>= 7;
  }
  bytes.push_back(static_cast<uint8_t>(value));
}

std::vector<uint8_t> encodeCache(const std::vector<uint8_t>& values) {
  std::vector<uint8_t> encoded;
  encoded.reserve(values.size() + 10);
  appendVarint(encoded, static_cast<uint64_t>(values.size()));
  for (size_t i = 0; i < values.size(); ++i) {
    appendVarint(encoded, values[i]);
  }
  return encoded;
}

void expectSuccess(const std::vector<uint8_t>& encoded, size_t remainingSize,
                   const std::vector<uint8_t>& expected) {
  assert(remainingSize <= encoded.size());
  common::MemoryInputStream stream(encoded.data(), encoded.size());
  std::vector<uint8_t> output;
  cn::readWalletCacheBytes(stream, remainingSize, output);
  assert(output == expected);
  assert(stream.getPosition() == remainingSize);
}

void expectFailure(const std::vector<uint8_t>& encoded, size_t remainingSize) {
  assert(remainingSize <= encoded.size());
  common::MemoryInputStream stream(encoded.data(), encoded.size());
  std::vector<uint8_t> output;
  bool failed = false;
  try {
    cn::readWalletCacheBytes(stream, remainingSize, output);
  } catch (const std::runtime_error&) {
    failed = true;
  }
  assert(failed);
}

void testSmallValues() {
  const std::vector<uint8_t> values = {0, 1, 127, 128, 255};
  const std::vector<uint8_t> encoded = encodeCache(values);
  expectSuccess(encoded, encoded.size(), values);

  const std::vector<uint8_t> empty = encodeCache(std::vector<uint8_t>());
  expectSuccess(empty, empty.size(), std::vector<uint8_t>());
}

void testMalformedAndBoundaries() {
  expectFailure({}, 0);
  expectFailure({0x80}, 1);
  expectFailure({1, 0x80}, 2);
  // A byte value of 256 cannot be represented by varint<uint8_t>.
  expectFailure(std::vector<uint8_t>{1, 0x80, 0x02}, 3);

  // The count declares two elements, but only one element is present.
  expectFailure(std::vector<uint8_t>{2, 0x2a}, 2);

  // The decoded count is one past the 512 MiB limit; do not provide a payload.
  std::vector<uint8_t> tooLarge;
  appendVarint(tooLarge, 512ULL * 1024 * 1024 + 1);
  expectFailure(tooLarge, tooLarge.size());

  // Bytes within the declared region after the elements are rejected.
  std::vector<uint8_t> trailing = encodeCache(std::vector<uint8_t>{7});
  trailing.push_back(9);
  expectFailure(trailing, trailing.size());

  // A following record outside remainingSize must be left untouched.
  const size_t firstRecordSize = encodeCache(std::vector<uint8_t>{7}).size();
  expectSuccess(trailing, firstRecordSize, std::vector<uint8_t>{7});
}

void testLargeZeroCache() {
  const size_t count = static_cast<size_t>(128ULL * 1024 * 1024 + 1);
  std::vector<uint8_t> encoded;
  appendVarint(encoded, static_cast<uint64_t>(count));
  const size_t prefixSize = encoded.size();
  encoded.resize(prefixSize + count, 0);

  common::MemoryInputStream stream(encoded.data(), encoded.size());
  std::vector<uint8_t> output;
  cn::readWalletCacheBytes(stream, encoded.size(), output);
  assert(output.size() == count);
  assert(!output.empty());
  assert(output.front() == 0 && output.back() == 0);
  assert(std::equal(output.begin(), output.end(), encoded.begin() + prefixSize));
  assert(stream.getPosition() == encoded.size());
}

} // namespace

int main() {
  testSmallValues();
  testMalformedAndBoundaries();
  testLargeZeroCache();
  return 0;
}
