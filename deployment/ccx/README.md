# Large wallet caches in Conceal 6.8.0

A stock wallet can save a local cache that exceeds the generic 128 MiB
array limit. When loading fails, WalletGreen rebuilds its history from the
chain. The patch raises the decoded limit for the local encrypted cache
to 512 MiB and checks the length against the encoded suffix before
allocating. The file format and network limits stay unchanged.

## Build and test

Run from the pool repository root with Git, CMake, a C++11 toolchain and
the [Conceal build dependencies](https://github.com/ConcealNetwork/conceal-core/tree/6.8.0).
Use a build environment compatible with the target wallet runtime.

```bash
set -eu
work=$(mktemp -d)
git clone --depth 1 --branch 6.8.0 https://github.com/ConcealNetwork/conceal-core.git "$work/core"
test "$(git -C "$work/core" rev-parse HEAD)" = 6fe7d5a95cf27c20bda46681d373cc3828a7cafc
git -C "$work/core" apply "$PWD/deployment/ccx/wallet-cache.patch"
src="$work/core/src"
c++ -std=c++11 -O2 -I"$src" deployment/ccx/cache_test.cpp \
    "$src/Common/MemoryInputStream.cpp" "$src/Common/StreamTools.cpp" \
    -o "$work/cache_test"
"$work/cache_test"
cmake -S "$work/core" -B "$work/build" -DCMAKE_BUILD_TYPE=Release -DSTATIC=ON -DARCH=x86-64
cmake --build "$work/build" --target ConcealWalletd --parallel 4
"$work/build/src/conceal-walletd" --version
```

The version should include `[wallet-cache-1]`. Before replacing walletd,
test a protected copy of the wallet offline, keep a backup and confirm
the log reports `Container cache loaded`. After startup, compare the wallet
block count and tip hash with the daemon. Recheck the upstream reader
before carrying the patch to another release.
