"use strict";
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const process = require("node:process");
const test = require("node:test");
const blockTemplateLib = require("node-blocktemplate");

const loadRegistry = require("../../../lib/coins/core/registry.js");
const createMinerJobs = require("../../../lib/pool/jobs.js");
const {
    MAIN_PORT,
    createBaseTemplate,
    installTestGlobals
} = require("../common/harness.js");

const REAL_ETH_STYLE_PORT = 8645;
const INSTANCE_ID_PID_MASK = (1 << 22) - 1;

function withPatchedPid(pid, fn) {
    const originalDescriptor = Object.getOwnPropertyDescriptor(process, "pid");
    Object.defineProperty(process, "pid", {
        configurable: true,
        value: pid
    });

    try {
        return fn();
    } finally {
        Object.defineProperty(process, "pid", originalDescriptor);
    }
}

function createInstanceIdWord(poolId, pid) {
    const Coin = require("../../../lib/coins/index.js");
    const previousPoolId = global.config.pool_id;
    const realMainPort = global.coinFuncs.__realCoinFuncs.COIN2PORT("");
    const template = {
        ...createBaseTemplate({
            coin: "",
            port: MAIN_PORT,
            idHash: `instance-id-${  poolId  }-${  pid}`,
            height: 501
        }),
        port: realMainPort
    };

    try {
        global.config.pool_id = poolId;
        return withPatchedPid(pid, function buildInstanceIdWord() {
            const realCoinFuncs = new Coin({});
            const blockTemplate = new realCoinFuncs.BlockTemplate(template);
            return blockTemplate.buffer.readUInt32LE(blockTemplate.reserved_offset + 4);
        });
    } finally {
        global.config.pool_id = previousPoolId;
    }
}

test.describe("pool coin helpers: basics", { concurrency: false }, () => {
test.beforeEach(() => {
    installTestGlobals();
});

test("hasTemplateBlob distinguishes hash-only extra-nonce templates from missing standard blobs", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;

    assert.equal(
        coinFuncs.hasTemplateBlob({ hash: "34".repeat(32) }, REAL_ETH_STYLE_PORT),
        true
    );
    assert.equal(
        coinFuncs.hasTemplateBlob({ reserved_offset: 17 }, MAIN_PORT),
        false
    );
});

test("fixDaemonIssue invokes fix_daemon with structured arguments", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const originalExecFile = childProcess.execFile;
    const calls = [];
    childProcess.execFile = function execFile(file, args, callback) {
        calls.push({ file, args });
        callback(null, "ok", "");
    };

    try {
        coinFuncs.fixDaemonIssue({
            reason: "xtm-lag",
            port: 18081,
            xmrHeight: 500,
            xtmHeight: 700,
            expectedXtmHeight: 706
        });

        assert.equal(calls.length, 1);
        assert.equal(calls[0].file, "./fix_daemon.sh");
        assert.deepEqual(calls[0].args, [
            "xtm-lag",
            "--port", "18081",
            "--xmr-height", "500",
            "--xtm-height", "700",
            "--expected-xtm-height", "706"
        ]);
        assert.match(global.support.emails[0].subject, /xtm-lag/);
        assert.match(global.support.emails[0].body, /XMR height 500 expected unknown/);
        assert.match(global.support.emails[0].body, /XTM height 700 expected 706/);
    } finally {
        childProcess.execFile = originalExecFile;
    }
});

test("getPortLastBlockHeaderMM labels merged-mining header failures", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const mainPort = coinFuncs.COIN2PORT("");
    const mmPort = coinFuncs.COIN2PORT("XTM-T");
    const originalPort = global.config.daemon.port;
    const originalHeader = global.coinFuncs.getPortLastBlockHeader;
    global.config.daemon.port = mainPort;
    global.coinFuncs.getPortLastBlockHeader = function (port, callback) {
        if (port === mainPort) return callback(null, { height: 501 });
        if (port === mmPort) return callback(new Error("getlastblockheader timeout"));
        return callback(new Error(`unexpected port ${  port}`));
    };

    try {
        coinFuncs.getPortLastBlockHeaderMM(mainPort, function (error, body) {
            assert.match(error.message, /merged mining XTM-T/);
            assert.match(error.message, new RegExp(String(mmPort)));
            assert.match(error.message, /getlastblockheader timeout/);
            assert.deepEqual(body, { height: 501 });
        });
    } finally {
        global.config.daemon.port = originalPort;
        global.coinFuncs.getPortLastBlockHeader = originalHeader;
    }
});

test("XTM-T tip headers accept protobuf byte-array block hashes", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const originalRpcPortDaemon = global.support.rpcPortDaemon;
    const rawHash = Array.from({ length: 32 }, (_value, index) => index);
    let outcome = null;

    try {
        global.support.rpcPortDaemon = function rpcPortDaemon(port, method, params, callback) {
            assert.equal(port, 18146);
            assert.equal(method, "GetTipInfo");
            assert.equal(params, null);
            callback({ result: { metadata: { best_block_height: "1234", best_block_hash: rawHash } } });
        };

        coinFuncs.getPortLastBlockHeader(18146, (error, body) => {
            outcome = { error, body };
        });

        assert.equal(outcome.error, null);
        assert.equal(outcome.body.height, 1234);
        assert.equal(outcome.body.hash, Buffer.from(rawHash).toString("hex"));
        assert.equal(outcome.body.best_block_hash, Buffer.from(rawHash).toString("hex"));
    } finally {
        global.support.rpcPortDaemon = originalRpcPortDaemon;
    }
});

test("BlockTemplate keeps main-template nonce layout stable across nextBlobHex calls", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const template = createBaseTemplate({
        coin: "",
        port: MAIN_PORT,
        idHash: "coin-helper-main-template",
        height: 301
    });
    const blockTemplate = new coinFuncs.BlockTemplate(template);
    const initialBuffer = Buffer.from(blockTemplate.buffer);
    const expectedIdHash = crypto
        .createHash("md5")
        .update(template.blocktemplate_blob)
        .digest("hex");

    assert.equal(blockTemplate.idHash, expectedIdHash);
    assert.equal(blockTemplate.reserved_offset, template.reserved_offset);
    assert.equal(blockTemplate.clientPoolLocation, template.reserved_offset + 8);
    assert.equal(blockTemplate.clientNonceLocation, template.reserved_offset + 12);

    blockTemplate.nextBlobHex();
    const firstBuffer = Buffer.from(blockTemplate.buffer);
    blockTemplate.nextBlobHex();
    const secondBuffer = Buffer.from(blockTemplate.buffer);

    assert.equal(blockTemplate.extraNonce, 2);
    assert.equal(firstBuffer.readUInt32BE(blockTemplate.reserved_offset), 1);
    assert.equal(secondBuffer.readUInt32BE(blockTemplate.reserved_offset), 2);
    assert.equal(
        firstBuffer.subarray(blockTemplate.reserved_offset + 4, blockTemplate.reserved_offset + 8).equals(
            initialBuffer.subarray(blockTemplate.reserved_offset + 4, blockTemplate.reserved_offset + 8)
        ),
        true
    );
    assert.equal(
        secondBuffer.subarray(blockTemplate.clientPoolLocation, blockTemplate.clientPoolLocation + 4).equals(
            initialBuffer.subarray(blockTemplate.clientPoolLocation, blockTemplate.clientPoolLocation + 4)
        ),
        true
    );
});

test("BlockTemplate keeps XTM-T pool/proxy nonce inside RandomXT pow_data", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const blob = Buffer.concat([
        Buffer.alloc(3),
        Buffer.alloc(32, 0x11),
        Buffer.alloc(8),
        Buffer.from([0x02]),
        Buffer.alloc(32)
    ]);
    const blockTemplate = new coinFuncs.BlockTemplate({
        blocktemplate_blob: blob.toString("hex"),
        coin: "XTM-T",
        difficulty: 1,
        height: 302,
        port: 18146,
        reserved_offset: 44,
        reward: 1,
        seed_hash: "22".repeat(32),
        xtm_block: { header: { nonce: "0", pow: { pow_data: [] } } }
    });

    const nextBlob = Buffer.from(blockTemplate.nextBlobHex(), "hex");

    assert.equal(blockTemplate.extraNonce, 1);
    assert.equal(nextBlob.subarray(35, 43).equals(Buffer.alloc(8)), true);
    assert.equal(nextBlob[43], 0x02);
    assert.equal(nextBlob.readUInt32BE(44), 1);
    assert.equal(blockTemplate.disableProxyNonce, false);
    assert.equal(blockTemplate.clientPoolLocation, 52);
    assert.equal(blockTemplate.clientNonceLocation, 56);
});

test("proxy miners use standard jobs when proxy nonce layout is disabled", () => {
    const originalGetPoolProfile = global.coinFuncs.getPoolProfile;
    const calls = [];
    const validJobs = [];
    const poolSettings = {
        sharedTemplateNonces: false,
        disableProxyNonce: true,
        useEthJobId: false,
        buildJobPayload(ctx) {
            calls.push("standard");
            assert.equal(ctx.newJob.usesProxyNonce, false);
            return { blob: ctx.blobHex, job_id: ctx.newJob.id };
        },
        buildProxyJobPayload() {
            calls.push("proxy");
            return {};
        }
    };
    const miner = {
        proxy: true,
        jobLastBlockHash: null,
        newDiffToSet: null,
        newDiffRecommendation: null,
        difficulty: 50,
        curr_coin_min_diff: 1,
        cachedJob: null,
        validJobs: {
            enq(job) {
                validJobs.push(job);
            }
        }
    };
    let nextBlobCalls = 0;
    let childBlobCalls = 0;
    const blockTemplate = {
        idHash: "xtm-t-no-proxy",
        difficulty: 100,
        height: 302,
        seed_hash: "22".repeat(32),
        port: 18146,
        block_version: 0,
        extraNonce: 0,
        disableProxyNonce: true,
        clientPoolLocation: 43,
        clientNonceLocation: 47,
        nextBlobHex() {
            nextBlobCalls += 1;
            this.extraNonce += 1;
            return "aa";
        },
        nextBlobWithChildNonceHex() {
            childBlobCalls += 1;
            return "bb";
        }
    };

    try {
        global.coinFuncs.getPoolProfile = function getPoolProfile() {
            return { blobType: 106, pool: poolSettings };
        };
        createMinerJobs({})(miner, {
            protoVersion: 1,
            getCoinJobParams() {},
            getNewId() { return "job-1"; },
            getNewEthJobId() { return "eth-job-1"; },
            getTargetHex() { return "00".repeat(32); },
            getRavenTargetHex() { return "00".repeat(32); },
            toBigInt(value) { return BigInt(value); },
            divideBaseDiff() { return 1; }
        });

        const payload = miner.getCoinJob("XTM-T", { bt: blockTemplate, algo_name: "rx/0", coinHashFactor: 1 });

        assert.deepEqual(payload, { blob: "aa", job_id: "job-1" });
        assert.deepEqual(calls, ["standard"]);
        assert.equal(nextBlobCalls, 1);
        assert.equal(childBlobCalls, 0);
        assert.equal(validJobs.length, 1);
        assert.equal(validJobs[0].usesProxyNonce, false);
        assert.equal(validJobs[0].clientPoolLocation, undefined);
        assert.equal(validJobs[0].clientNonceLocation, undefined);
    } finally {
        global.coinFuncs.getPoolProfile = originalGetPoolProfile;
    }
});

test("XTM-C jobs use the whole-cycle difficulty represented by their target", () => {
    const originalGetPoolProfile = global.coinFuncs.getPoolProfile;
    const realCoinFuncs = global.coinFuncs.__realCoinFuncs;
    const xtmCPort = realCoinFuncs.COIN2PORT("XTM-C");
    const xtmCPoolSettings = realCoinFuncs.getPoolProfile(xtmCPort).pool;
    const validJobs = [];
    let targetDifficulty;
    const miner = {
        proxy: false,
        jobLastBlockHash: null,
        newDiffToSet: null,
        newDiffRecommendation: null,
        difficulty: 63,
        curr_coin_min_diff: 1,
        cachedJob: null,
        eth_extranonce: "0001",
        validJobs: { enq(job) { validJobs.push(job); } }
    };
    const blockTemplate = {
        idHash: "xtm-c-integer-difficulty",
        difficulty: 100,
        height: 303,
        seed_hash: "33".repeat(32),
        port: xtmCPort,
        block_version: 0,
        extraNonce: 0,
        nextBlobHex() { return "aa"; }
    };

    try {
        assert.equal(xtmCPoolSettings.integerDifficulty, true);
        global.coinFuncs.getPoolProfile = function getPoolProfile() {
            return {
                blobType: 105,
                pool: {
                    ...xtmCPoolSettings,
                    buildJobPayload(ctx) {
                        targetDifficulty = ctx.coinDiff;
                        return xtmCPoolSettings.buildJobPayload(ctx);
                    }
                }
            };
        };
        createMinerJobs({})(miner, {
            protoVersion: 1,
            getCoinJobParams() {},
            getNewId() { return "job-xtm-c"; },
            getNewEthJobId() { return "eth-job-xtm-c"; },
            getTargetHex(diff) { return `target-${  diff}`; },
            getRavenTargetHex() { return ""; },
            toBigInt(value) { return BigInt(value); }
        });

        const payload = miner.getCoinJob("XTM-C", {
            bt: blockTemplate,
            algo_name: "c29",
            coinHashFactor: 1,
            hashesPerDifficulty: 42
        });

        assert.equal(payload.target, "target-1");
        assert.equal(payload.xn, "0001");
        assert.equal(targetDifficulty, 1);
        assert.equal(validJobs[0].difficulty, 1);
        assert.equal(validJobs[0].norm_diff, 42);
    } finally {
        global.coinFuncs.getPoolProfile = originalGetPoolProfile;
    }
});

test("BlockTemplate uses the SAL blob marker when daemon reserved offset is stale", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const marker = Buffer.concat([Buffer.from([0x02, 17]), Buffer.alloc(17, 0)]);
    const prefix = Buffer.alloc(42, 0x44);
    const suffix = Buffer.alloc(8, 0x55);
    const blob = Buffer.concat([prefix, marker, suffix]);
    const template = {
        blocktemplate_blob: blob.toString("hex"),
        coin: "SAL",
        difficulty: 1,
        height: 303,
        port: 19081,
        reserved_offset: 12,
        reward: 1
    };
    const blockTemplate = new coinFuncs.BlockTemplate(template);

    assert.equal(blockTemplate.reserved_offset, prefix.length + 2);
});

test("BTC-style block rewards only credit coinbase outputs paid to the pool address", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const cases = [
        { coin: "RTM", port: 9998, addressKey: "address_9998", multiplier: 0xFFFFFFFF },
        { coin: "BTRM", port: 10225, addressKey: "address_10225", multiplier: 0xFFFFFFFF },
        { coin: "RVN", port: 8766, addressKey: "address_8766" },
        { coin: "XNA", port: 19001, addressKey: "address_19001" }
    ];
    const originalRpcPortDaemon2 = global.support.rpcPortDaemon2;

    try {
        for (const entry of cases) {
            const poolAddress = `POOL_${  entry.coin  }_ADDRESS`;
            global.config.pool[entry.addressKey] = poolAddress;
            global.support.rpcPortDaemon2 = function rpcPortDaemon2(port, method, params, callback) {
                assert.equal(port, entry.port);
                assert.equal(method, "");
                assert.deepEqual(params, { method: "getblock", params: [`${entry.coin.toLowerCase()  }-block`, 2] });
                callback({
                    result: {
                        difficulty: 2,
                        tx: [{
                            vout: [
                                { n: 0, value: 12.5, scriptPubKey: { addresses: [poolAddress] } },
                                { n: 1, value: 1.25, scriptPubKey: { addresses: ["NON_POOL_REWARD"] } },
                                { n: 2, value: 3, scriptPubKey: { address: poolAddress } },
                                { n: 3, value: 100, scriptPubKey: { addresses: ["GOVERNANCE_ADDRESS"] } }
                            ]
                        }]
                    }
                });
            };

            try {
                const header = await new Promise((resolve, reject) => {
                    coinFuncs.getPortAnyBlockHeaderByHash(entry.port, `${entry.coin.toLowerCase()  }-block`, true, (err, body) => {
                        if (err) return reject(new Error(`unexpected ${  entry.coin  } block header error`));
                        return resolve(body);
                    });
                });

                assert.equal(header.reward, 1550000000);
                if (entry.multiplier) assert.equal(header.difficulty, 2 * entry.multiplier);
            } finally {
                delete global.config.pool[entry.addressKey];
            }
        }
    } finally {
        global.support.rpcPortDaemon2 = originalRpcPortDaemon2;
        cases.forEach(function clearAddress(entry) {
            delete global.config.pool[entry.addressKey];
        });
    }
});

test("BTC-style block headers retain identity metadata during reward normalization", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const originalRpcPortDaemon2 = global.support.rpcPortDaemon2;
    const block = {
        hash: "rvn-header-hash",
        height: 456,
        time: 1700000000,
        difficulty: 2,
        tx: [{
            vout: [{ value: 12.5, scriptPubKey: { addresses: ["RVN_POOL_ADDRESS"] } }]
        }]
    };

    try {
        global.support.rpcPortDaemon2 = function rpcPortDaemon2(port, method, params, callback) {
            assert.equal(port, 8766);
            assert.equal(method, "");
            assert.deepEqual(params, { method: "getblock", params: ["rvn-header-hash", 2] });
            callback({ result: block });
        };

        const outcome = await new Promise((resolve) => {
            coinFuncs.getPortAnyBlockHeaderByHash(8766, "rvn-header-hash", false, (error, body) => {
                resolve({ error, body });
            });
        });

        assert.equal(outcome.error, null);
        assert.equal(outcome.body.hash, block.hash);
        assert.equal(outcome.body.height, block.height);
        assert.equal(outcome.body.time, block.time);
        assert.equal(outcome.body.reward, 1250000000);
    } finally {
        global.support.rpcPortDaemon2 = originalRpcPortDaemon2;
    }
});

test("BTC-style network tip rewards fall back to max coinbase output for history sampling", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const cases = [
        { coin: "RVN", port: 8766, addressKey: "address_8766" },
        { coin: "XNA", port: 19001, addressKey: "address_19001" }
    ];
    const originalRpcPortDaemon2 = global.support.rpcPortDaemon2;

    try {
        for (const entry of cases) {
            const poolAddress = `POOL_${  entry.coin  }_ADDRESS`;
            global.config.pool[entry.addressKey] = poolAddress;
            global.support.rpcPortDaemon2 = function rpcPortDaemon2(port, method, params, callback) {
                assert.equal(port, entry.port);
                assert.equal(method, "");
                assert.deepEqual(params, { method: "getblock", params: [`${entry.coin.toLowerCase()  }-tip`, 2] });
                callback({
                    result: {
                        difficulty: 2,
                        tx: [{
                            vout: [
                                { n: 0, value: 12.5, scriptPubKey: { addresses: ["OTHER_MINER"] } },
                                { n: 1, value: 3, scriptPubKey: { address: poolAddress } },
                                { n: 2, value: 1.25, scriptPubKey: { addresses: ["GOVERNANCE_ADDRESS"] } }
                            ]
                        }]
                    }
                });
            };

            try {
                const header = await new Promise((resolve, reject) => {
                    coinFuncs.getPortAnyBlockHeaderByHash(entry.port, `${entry.coin.toLowerCase()  }-tip`, false, (err, body) => {
                        if (err) return reject(new Error(`unexpected ${  entry.coin  } network tip header error`));
                        return resolve(body);
                    });
                });

                assert.equal(header.reward, 1250000000);
            } finally {
                delete global.config.pool[entry.addressKey];
            }
        }
    } finally {
        global.support.rpcPortDaemon2 = originalRpcPortDaemon2;
        cases.forEach(function clearAddress(entry) {
            delete global.config.pool[entry.addressKey];
        });
    }
});

test("coin RPC adapters fail closed on malformed reward data", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const originalRpcPortDaemon2 = global.support.rpcPortDaemon2;
    const malformedReply = { result: { difficulty: 2, tx: [{ vout: [{ value: "not-a-number" }] }] } };

    try {
        global.support.rpcPortDaemon2 = function rpcPortDaemon2(_port, _method, _params, callback) {
            callback(malformedReply);
        };
        const outcome = await new Promise((resolve) => {
            coinFuncs.getPortAnyBlockHeaderByHash(8766, "malformed-block", false, (error, header) => {
                resolve({ error, header });
            });
        });

        assert.equal(outcome.error, true);
        assert.equal(outcome.header, malformedReply);
    } finally {
        global.support.rpcPortDaemon2 = originalRpcPortDaemon2;
    }
});

test("BlockTemplate derives dual-main candidate difficulty from the lowest chain difficulty", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const originalGetAuxChainXTM = global.coinFuncs.getAuxChainXTM;
    const template = {
        ...createBaseTemplate({
            coin: "",
            port: MAIN_PORT,
            idHash: "dual-main-min-difficulty",
            height: 302
        }),
        difficulty: 999,
        _aux: {
            base_difficulty: 100,
            chains: [{
                id: "xtr",
                difficulty: 25,
                height: 12
            }]
        }
    };

    try {
        global.coinFuncs.getAuxChainXTM = coinFuncs.getAuxChainXTM.bind(coinFuncs);
        const blockTemplate = new coinFuncs.BlockTemplate(template);

        assert.equal(blockTemplate.xmr_difficulty, 100);
        assert.equal(blockTemplate.xtm_difficulty, 25);
        assert.equal(blockTemplate.difficulty, 25);
    } finally {
        global.coinFuncs.getAuxChainXTM = originalGetAuxChainXTM;
    }
});

test("BlockTemplate instanceId encodes pool_id and pid into separate bit ranges", () => {
    const poolId = 513;
    const pid = 0x2abcde;
    const instanceIdWord = createInstanceIdWord(poolId, pid);

    assert.equal(instanceIdWord >>> 22, poolId);
    assert.equal(instanceIdWord & INSTANCE_ID_PID_MASK, pid);
});

test("BlockTemplate instanceId stays unique across pool nodes and cluster threads within supported bit ranges", () => {
    const pairs = [
        [1, 1001],
        [1, 1002],
        [2, 1001],
        [1023, INSTANCE_ID_PID_MASK]
    ];
    const instanceIds = pairs.map(function buildInstanceId(pair) {
        return createInstanceIdWord(pair[0], pair[1]);
    });

    assert.equal(new Set(instanceIds).size, instanceIds.length);
});

test("BlockTemplate uses hash-only fast path for extra-nonce templates without a blob payload", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const hash = "56".repeat(32);
    const blockTemplate = new coinFuncs.BlockTemplate({
        coin: "ETH",
        port: REAL_ETH_STYLE_PORT,
        height: 401,
        difficulty: 100,
        seed_hash: "78".repeat(32),
        hash,
        hash2: "9a".repeat(32)
    });

    assert.equal(blockTemplate.idHash, hash);
    assert.equal(blockTemplate.block_version, 0);
    assert.equal(blockTemplate.nextBlobHex(), hash);
});

test("registered profiles either issue unique per-job work or enable template-wide deduplication", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const registry = loadRegistry();
    const originalConvertBlob = global.coinFuncs.convertBlob;

    // This test is about the bytes handed to miners, not native parsing for
    // each coin's block format. Returning a copy lets every registered profile
    // exercise the common BlockTemplate nonce-allocation branch uniformly.
    global.coinFuncs.convertBlob = function identityConvertBlob(buffer) {
        return Buffer.from(buffer);
    };

    try {
        for (const profile of registry.profiles) {
            const coin = typeof profile.coin === "string" ? profile.coin : profile.displayCoin;
            const poolSettings = profile.pool || {};
            const templateSettings = profile.template || {};
            const template = {
                blockhashing_blob: "11".repeat(96),
                blocktemplate_blob: "11".repeat(96),
                coin,
                difficulty: 100,
                hash: "22".repeat(32),
                height: 500,
                port: profile.port,
                reserved_offset: 16,
                seed_hash: "33".repeat(32)
            };

            if (templateSettings.hashOnly) {
                delete template.blockhashing_blob;
                delete template.blocktemplate_blob;
            }

            if (profile.coin === "PRL") {
                const coinbase = Buffer.from([1, 2, 3, 0]);
                const header = blockTemplateLib.derivePearlWorkerHeader(Buffer.alloc(76), coinbase, 3, Buffer.alloc(0), 0);
                const encoded = header.toString("base64");
                Object.assign(template, {
                    hash: encoded,
                    header: encoded,
                    incomplete_header_bytes: encoded,
                    worker_coinbase_bytes: coinbase.toString("base64"),
                    worker_coinbase_offset: 3,
                    worker_merkle_branch: ""
                });
            }

            // XTM-C's daemon adapter is the only compact-nonce template source.
            if (profile.coin === "XTM-C") template.bt_nonce_size = 8;

            const blockTemplate = new coinFuncs.BlockTemplate(template);
            const firstWork = blockTemplate.nextBlobHex();
            const secondWork = blockTemplate.nextBlobHex();
            const sharesWorkAcrossJobs = firstWork === secondWork;
            const hasTemplateGuard = poolSettings.sharedTemplateNonces === true ||
                poolSettings.sharedTemplateSubmissions === true;

            assert.equal(
                sharesWorkAcrossJobs && !hasTemplateGuard,
                false,
                `${profile.displayCoin} reuses work across job IDs without template-wide deduplication`
            );

            if (templateSettings.hashOnly || profile.coin === "XTM-C") {
                assert.equal(sharesWorkAcrossJobs, true, `${profile.displayCoin} should exercise the constant-work test path`);
                assert.equal(hasTemplateGuard, true, `${profile.displayCoin} constant work must be template-deduplicated`);
            } else {
                assert.equal(sharesWorkAcrossJobs, false, `${profile.displayCoin} should issue unique work for each job`);
            }
        }
    } finally {
        global.coinFuncs.convertBlob = originalConvertBlob;
    }
});

test("Pearl workers derive distinct assigned headers from one base template", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const previousId = global.coinFuncs.uniqueWorkerId;
    const coinbase = Buffer.from([1, 2, 3, 0]);
    const baseHeader = blockTemplateLib.derivePearlWorkerHeader(Buffer.alloc(76), coinbase, 3, Buffer.alloc(0), 0);
    const encoded = baseHeader.toString("base64");
    const template = {
        coin: "PRL", port: 44109, height: 500, difficulty: 100,
        hash: encoded, header: encoded, incomplete_header_bytes: encoded,
        worker_coinbase_bytes: coinbase.toString("base64"), worker_coinbase_offset: 3,
        worker_merkle_branch: ""
    };
    try {
        const headers = [0, 1, 255].map((id) => {
            global.coinFuncs.uniqueWorkerId = id;
            const work = new coinFuncs.BlockTemplate(template);
            assert.equal(work.header, work.nextBlobHex());
            assert.equal(work.hash, work.idHash);
            return work.header;
        });
        assert.equal(headers[0], encoded);
        assert.equal(new Set(headers).size, 3);
        global.coinFuncs.uniqueWorkerId = 256;
        assert.throws(() => new coinFuncs.BlockTemplate(template), /worker ID/);
    } finally {
        global.coinFuncs.uniqueWorkerId = previousId;
    }
});

test("compact nonce templates stay covered by the work-identity profile matrix", () => {
    const coinsDirectory = path.resolve(__dirname, "../../../lib/coins");
    const sourceFiles = [
        path.join(coinsDirectory, "core/factories.js"),
        ...fs.readdirSync(coinsDirectory)
            .filter(function keepCoinSource(filename) { return filename.endsWith(".js"); })
            .map(function resolveCoinSource(filename) { return path.join(coinsDirectory, filename); })
    ];
    const declarations = [];

    for (const sourceFile of sourceFiles) {
        const source = fs.readFileSync(sourceFile, "utf8");
        for (const match of source.matchAll(/bt_nonce_size:\s*(\d+)/g)) {
            declarations.push({
                file: path.relative(coinsDirectory, sourceFile),
                nonceSize: Number(match[1])
            });
        }
    }

    assert.deepEqual(declarations, [
        { file: "core/factories.js", nonceSize: 8 }
    ]);
});

test("convertAlgosToCoinPerf preserves the expected per-coin algo aliases", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const hashesPerDifficulty = coinFuncs.getPoolHashesPerDifficulty(19001);
    const xtmCHashesPerDifficulty = coinFuncs.getPoolHashesPerDifficulty(18148);
    const legacyPerf = coinFuncs.convertAlgosToCoinPerf({
        "rx/0": 100,
        "argon2/chukwav2": 200,
        c29: 300,
        kawpow4: 400,
        etchash: 500
    });
    const rawPerf = coinFuncs.convertAlgosToCoinPerf({ kawpow1: 400 });
    const equivalentRawPerf = coinFuncs.convertAlgosToCoinPerf({ kawpow1: 400 * hashesPerDifficulty });
    const pearlPerf = coinFuncs.convertAlgosToCoinPerf({ pearl: 1 });
    const pearlHashesPerDifficulty = coinFuncs.getPoolHashesPerDifficulty(44109);
    const legacyFactor = 12345;
    const perHashFactor = legacyFactor / hashesPerDifficulty;

    assert.ok(hashesPerDifficulty > 0x100000000);
    assert.equal(xtmCHashesPerDifficulty, 42);
    assert.equal(coinFuncs.getPoolWorkDifficulty(19001, 100), Math.round(100 * hashesPerDifficulty));
    assert.equal(coinFuncs.getPoolWorkDifficulty(18148, 100), 4200);
    assert.equal(pearlHashesPerDifficulty, 1_000_000);
    assert.equal(coinFuncs.getPoolWorkDifficulty(44109, 100), 100_000_000);
    assert.equal(coinFuncs.getPoolWorkDifficulty(18081, 100), 100);
    assert.equal(legacyPerf[""], 100);
    assert.equal(legacyPerf.TRTL, 200);
    assert.equal(legacyPerf.LTHN, 200);
    assert.equal(legacyPerf["SAL"], 100);
    assert.equal(legacyPerf["XTM-C"], 300 * xtmCHashesPerDifficulty);
    assert.equal(legacyPerf.RVN, 400 * hashesPerDifficulty);
    assert.equal(legacyPerf.XNA, 400 * hashesPerDifficulty);
    assert.equal(legacyPerf["ETC"], 500);
    assert.equal(rawPerf.RVN, 400);
    assert.equal(rawPerf.XNA, 400);
    assert.equal(pearlPerf.PRL, 1);
    assert.equal(legacyPerf.RVN * perHashFactor, equivalentRawPerf.RVN * perHashFactor);
    assert.ok(Math.abs(2 * hashesPerDifficulty * perHashFactor - 2 * legacyFactor) < 1e-9);
    // Scaling the advertised c29 speed and inversely scaling its profit factor
    // leaves coin selection and normalized share rewards unchanged.
    assert.equal(legacyPerf["XTM-C"] * (legacyFactor / xtmCHashesPerDifficulty), 300 * legacyFactor);
    assert.equal(2 * xtmCHashesPerDifficulty * (legacyFactor / xtmCHashesPerDifficulty), 2 * legacyFactor);
    assert.equal(coinFuncs.normalizeMinerAlgos({ kawpow1: 1 }).kawpow, 1);
    assert.equal(coinFuncs.normalizeMinerAlgos({ pearl: 1 }).pearlhash, 1);
});

test("TRTL profile verifies shares with Argon2/Chukwa variant 2", () => {
    const profile = loadRegistry().profilesByPort[11898];
    const calls = [];
    const runtime = {
        powHash: {
            argon2(buffer, variant) {
                calls.push({ algorithm: "argon2", buffer: Buffer.from(buffer), variant });
                return Buffer.from("11".repeat(32), "hex");
            },
            cryptonight_pico() {
                throw new Error("TRTL must not verify shares with cryptonight_pico");
            }
        }
    };

    assert.equal(profile.algo, "argon2/chukwav2");
    assert.equal(profile.pow.variant, 2);
    assert.deepEqual(profile.perf.aliases, ["argon2/chukwav2", "chukwav2"]);

    const convertedBlob = Buffer.from("aabbccdd", "hex");
    const hash = profile.pow.hashBuff({ convertedBlob, runtime });

    assert.equal(hash.toString("hex"), "11".repeat(32));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].algorithm, "argon2");
    assert.equal(calls[0].variant, 2);
    assert.deepEqual(calls[0].buffer, convertedBlob);
});

test("shared blob types no longer collapse to the last loaded coin profile", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;

    assert.equal(coinFuncs.getProfilesByBlobType(0).some((profile) => profile.coin === "SUMO"), true);
    assert.equal(coinFuncs.getProfilesByBlobType(0).some((profile) => profile.coin === "XTM"), true);
    assert.deepEqual(
        coinFuncs.getProfilesByBlobType(101).map((profile) => profile.coin).sort(),
        ["RVN", "XNA"]
    );
    assert.equal(coinFuncs.getJobProfile({ coin: "SUMO", blob_type_num: 0 }).coin, "SUMO");
    assert.equal(coinFuncs.getJobProfile({ coin: "XTM", blob_type_num: 0 }).coin, "XTM");
});

test("pool profiles expose direct handlers instead of mode labels", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const ravenPool = coinFuncs.getPoolSettings("RVN");
    const mainPool = coinFuncs.getPoolSettings("");
    const turtlePool = coinFuncs.getPoolSettings("TRTL");

    assert.equal(typeof ravenPool.buildJobPayload, "function");
    assert.equal(typeof ravenPool.pushJob, "function");
    assert.equal(typeof ravenPool.parseMiningSubmitParams, "function");
    assert.equal(typeof turtlePool.acceptSubmittedBlock, "function");
    assert.equal(typeof mainPool.submitBlockRpc, "function");
    assert.equal("jobFormat" in ravenPool, false);
    assert.equal("submitFormat" in ravenPool, false);
    assert.equal("blockSubmitMode" in turtlePool, false);
    assert.equal("blockHashMode" in mainPool, false);
});

test("registry ignores untagged top-level helper modules in lib/coins", () => {
    const helperPath = path.resolve(__dirname, "../../../lib/coins/__registry-helper.test.js");

    try {
        fs.writeFileSync(helperPath, "\"use strict\";\nmodule.exports = { port: 1, coin: \"__HELPER__\" };\n");
        const registry = loadRegistry();

        assert.equal(registry.profiles.some((profile) => profile.coin === "__HELPER__"), false);
    } finally {
        delete require.cache[helperPath];
        if (fs.existsSync(helperPath)) fs.unlinkSync(helperPath);
    }
});

test("wallet reward selectors stay on the coin profiles for asset-aware chains", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const xhvSelector = coinFuncs.getRpcSettings("XHV").selectWalletTransferReward;
    const zephSelector = coinFuncs.getRpcSettings("ZEPH").selectWalletTransferReward;

    assert.equal(xhvSelector({
        transfer: { amount: 5 },
        transfers: [
            { asset_type: "XUSD", amount: 100 },
            { asset_type: "XHV", amount: 17 }
        ]
    }), 17);
    assert.equal(xhvSelector({ transfer: { amount: 5 }, transfers: [] }), 5);

    assert.equal(zephSelector({
        transfer: { amount: 7 },
        transfers: [
            { asset_type: "ZEPH", amounts: [19] }
        ]
    }), 19);
    assert.equal(zephSelector({
        transfer: { amount: 7 },
        transfers: [
            { asset_type: "ZEPH", amounts: [] }
        ]
    }), 7);
});

test("wallet reward lookup rejects absent and coercible non-numeric amounts", async () => {
    const rpc = global.coinFuncs.__realCoinFuncs.getRpcSettings("");
    for (const amount of [undefined, null, false, "", [], {}]) {
        const result = await new Promise(resolve => rpc.getAnyBlockHeaderByHash({
            blockHash: "hash", isOurBlock: true, port: MAIN_PORT,
            callback: (error, header) => resolve({ error, header }),
            runtime: { support: {
                rpcPortDaemon(_port, _method, _params, callback) {
                    callback({ result: { miner_tx_hash: "tx", block_header: { hash: "hash", height: 1, difficulty: 10, reward: 25 }, json: JSON.stringify({ miner_tx: { vout: [{ amount: 25 }] } }) } });
                },
                rpcPortWalletShort(_port, _method, _params, callback) {
                    callback({ result: { transfer: { amount } } });
                }
            } }
        }));
        assert.equal(result.error, true);
        assert.equal(result.header.errorSource, "wallet_reward_lookup");
    }
});

test("cryptonote wallet reward lookup errors keep wallet source markers", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const rpc = coinFuncs.getRpcSettings("");
    const profile = coinFuncs.getPoolProfile("");
    const calls = [];

    const result = await new Promise((resolve) => {
        rpc.getAnyBlockHeaderByHash({
            blockHash: "aa".repeat(32),
            callback(err, header) {
                resolve({ err, header });
            },
            isOurBlock: true,
            noErrorReport: true,
            port: MAIN_PORT,
            profile,
            runtime: {
                support: {
                    rpcPortDaemon(port, method, params, callback, suppressErrorLog) {
                        calls.push({ port, method, params, suppressErrorLog });
                        callback({
                            result: {
                                miner_tx_hash: "bb".repeat(32),
                                block_header: {
                                    hash: "aa".repeat(32),
                                    height: 100,
                                    difficulty: 10,
                                    reward: 0
                                },
                                json: JSON.stringify({
                                    miner_tx: {
                                        vout: [{ amount: 25 }]
                                    }
                                })
                            }
                        });
                    },
                    rpcPortWalletShort(port, method, params, callback, suppressErrorLog) {
                        calls.push({ port, method, params, suppressErrorLog });
                        callback({ error: { code: -8, message: "Transaction not found." } });
                    }
                }
            }
        });
    });

    assert.equal(result.err, true);
    assert.equal(result.header.errorSource, "wallet_reward_lookup");
    assert.deepEqual(result.header.error, { code: -8, message: "Transaction not found." });
    assert.deepEqual(calls, [
        {
            port: MAIN_PORT,
            method: "get_block",
            params: { hash: "aa".repeat(32) },
            suppressErrorLog: true
        },
        {
            port: MAIN_PORT + 1,
            method: "get_transfer_by_txid",
            params: { txid: "bb".repeat(32) },
            suppressErrorLog: true
        }
    ]);
});

test("eth-style hash lookups preserve hex block heights when deriving canonical headers", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const etcRpc = coinFuncs.getRpcSettings("ETC");
    const seenHeights = [];
    let callbackArgs = null;

    await new Promise((resolve) => {
        etcRpc.getAnyBlockHeaderByHash({
            blockHash: "9c571133e4a54f922fd497d1b80bf0e964dd799faa5dd1f24926359b57a62dea",
            callback(err, body) {
                callbackArgs = { err, body };
                resolve();
            },
            isOurBlock: true,
            noErrorReport: true,
            port: REAL_ETH_STYLE_PORT,
            runtime: {
                coinFuncs: {
                    getPortBlockHeaderByID(_port, blockHeight, callback) {
                        seenHeights.push(blockHeight);
                        callback(true, null);
                    }
                },
                support: {
                    rpcPortDaemon2(_port, _method, _params, callback) {
                        callback({
                            jsonrpc: "2.0",
                            id: 1,
                            result: {
                                number: "0x1403059",
                                hash: "0x9c571133e4a54f922fd497d1b80bf0e964dd799faa5dd1f24926359b57a62dea",
                                transactions: [],
                                uncles: []
                            }
                        });
                    }
                }
            }
        });
    });

    assert.deepEqual(seenHeights, [20983897]);
    assert.equal(callbackArgs.err, true);
    assert.equal(callbackArgs.body.result.number, "0x1403059");
});

test("eth-style block submit acceptance requires an explicit true result", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const etcPool = coinFuncs.getPoolSettings("ETC");

    assert.equal(etcPool.acceptSubmittedBlock({ rpcResult: { result: true } }), true);
    assert.equal(etcPool.acceptSubmittedBlock({ rpcResult: { result: false } }), false);
    assert.equal(etcPool.acceptSubmittedBlock({ rpcResult: { result: "true" } }), false);
    assert.equal(etcPool.acceptSubmittedBlock({ rpcResult: {} }), false);
});

test("eth-style hash lookups propagate nested callback stalls as errors", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const etcRpc = coinFuncs.getRpcSettings("ETC");
    const originalSetTimeout = global.setTimeout;

    try {
        global.setTimeout = function patchedSetTimeout(fn, delay, ...args) {
            return originalSetTimeout(fn, delay === 30 * 1000 ? 10 : delay, ...args);
        };

        const result = await new Promise((resolve) => {
            etcRpc.getAnyBlockHeaderByHash({
                blockHash: "9c571133e4a54f922fd497d1b80bf0e964dd799faa5dd1f24926359b57a62dea",
                callback(err, body) {
                    resolve({ err, body });
                },
                isOurBlock: true,
                noErrorReport: true,
                port: REAL_ETH_STYLE_PORT,
                runtime: {
                    coinFuncs: {
                        getPortBlockHeaderByID() {}
                    },
                    support: {
                        rpcPortDaemon2(_port, _method, _params, callback) {
                            callback({
                                jsonrpc: "2.0",
                                id: 1,
                                result: {
                                    number: "0x1403059",
                                    hash: "0x9c571133e4a54f922fd497d1b80bf0e964dd799faa5dd1f24926359b57a62dea",
                                    transactions: [],
                                    uncles: []
                                }
                            });
                        }
                    }
                }
            });
        });

        assert.equal(result.err, true);
        assert.match(result.body.error.message, /timed out/);
    } finally {
        global.setTimeout = originalSetTimeout;
    }
});

test("eth-family true orphan is tagged confirmations=-1 (not canonical, no uncle reference)", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const etcRpc = coinFuncs.getRpcSettings("ETC");
    const ORPHAN = "aa".repeat(32);
    const CANON = "bb".repeat(32);
    const result = await new Promise((resolve) => {
        etcRpc.getAnyBlockHeaderByHash({
            blockHash: ORPHAN,
            callback(err, body) { resolve({ err, body }); },
            isOurBlock: true,
            noErrorReport: true,
            port: REAL_ETH_STYLE_PORT,
            runtime: {
                coinFuncs: {
                    // canonical at every scanned height differs from the orphan, and no block lists it as an uncle
                    getPortBlockHeaderByID(_port, _height, callback) { callback(null, { hash: `0x${  CANON}`, uncles: [] }); }
                },
                support: {
                    rpcPortDaemon2(_port, _method, _params, callback) {
                        callback({ jsonrpc: "2.0", id: 1, result: { number: "0x10", hash: `0x${  ORPHAN}`, transactions: [], uncles: [] } });
                    }
                }
            }
        });
    });
    assert.equal(result.err, null);
    assert.equal(result.body.confirmations, -1);
    assert.equal(result.body.reward, null);
});

test("etc rewards follow the current five-million-block emission era", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const etcRpc = coinFuncs.getRpcSettings("ETC");
    const result = await new Promise((resolve) => {
        etcRpc.getBlockHeaderById({
            blockId: 25000001,
            callback(err, header) { resolve({ err, header }); },
            noErrorReport: true,
            port: 8645,
            runtime: {
                support: {
                    rpcPortDaemon2(_port, _method, body, callback) {
                        assert.equal(body.method, "eth_getBlockByNumber");
                        callback({
                            result: {
                                baseFeePerGas: null,
                                gasUsed: "0x0",
                                hash: "0xcanonical",
                                number: "0x17d7841",
                                transactions: [],
                                uncles: []
                            }
                        });
                    }
                }
            }
        });
    });
    assert.equal(result.err, null);
    assert.equal(result.header.reward, 1638400000000000000);
});

test("etc uncle rewards use one thirty-second of the current era reward", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const etcRpc = coinFuncs.getRpcSettings("ETC");
    let headerLookups = 0;
    const result = await new Promise((resolve) => {
        etcRpc.getAnyBlockHeaderByHash({
            blockHash: "uncle",
            callback(err, header) { resolve({ err, header }); },
            isOurBlock: true,
            noErrorReport: true,
            port: 8645,
            runtime: {
                coinFuncs: {
                    getPortBlockHeaderByID(_port, _height, callback) {
                        headerLookups += 1;
                        callback(null, {
                            hash: "0xcanonical",
                            number: "0x17d7842",
                            uncles: headerLookups > 1 ? ["0xuncle"] : []
                        });
                    }
                },
                support: {
                    rpcPortDaemon2(_port, _method, body, callback) {
                        if (body.method === "eth_getUncleByBlockNumberAndIndex") {
                            return callback({ result: { number: "0x17d7841" } });
                        }
                        return callback({
                            result: {
                                hash: "0xuncle",
                                number: "0x17d7841",
                                transactions: [],
                                uncles: []
                            }
                        });
                    }
                }
            }
        });
    });
    assert.equal(result.err, null);
    assert.equal(result.header.reward, 51200000000000000);
});

test("erg true orphan is tagged confirmations=-1 (a different canonical id holds the height)", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const ergRpc = coinFuncs.getRpcSettings("ERG");
    const result = await new Promise((resolve) => {
        ergRpc.getAnyBlockHeaderByHash({
            blockHash: "orphan-id",
            callback(err, header) { resolve({ err, header }); },
            noErrorReport: true,
            port: 9053,
            runtime: {
                support: {
                    rpcPortDaemon2(_port, rpcPath, _body, callback) {
                        if (String(rpcPath).startsWith("blocks/at/")) return callback(["canonical-id"]);
                        return callback({ header: { id: "orphan-id", height: 100 }, blockTransactions: { transactions: [] } });
                    }
                }
            }
        });
    });
    assert.equal(result.err, null);
    assert.equal(result.header.confirmations, -1);
    assert.equal(result.header.reward, null);
});

test("erg reward validation fails closed when daemon re-emission data disagrees", async () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;
    const ergRpc = coinFuncs.getRpcSettings("ERG");
    const result = await new Promise((resolve) => {
        ergRpc.getAnyBlockHeaderByHash({
            blockHash: "canonical-id",
            callback(err, header) { resolve({ err, header }); },
            noErrorReport: true,
            port: 9053,
            runtime: {
                support: {
                    rpcPortDaemon2(_port, rpcPath, _body, callback) {
                        if (String(rpcPath).startsWith("blocks/at/")) return callback(["canonical-id"]);
                        return callback({
                            header: { id: "canonical-id", height: 100 },
                            blockTransactions: {
                                transactions: [{
                                    outputs: [{}, {
                                        assets: [{
                                            amount: 3000000000,
                                            tokenId: "d9a2cc8a09abfaed87afacfbb7daee79a6b26f10c6613fc13d3f3953e5521d1a"
                                        }],
                                        creationHeight: 100,
                                        value: 12000000000
                                    }]
                                }]
                            }
                        });
                    }
                }
            }
        });
    });
    assert.equal(result.err, true);
    assert.equal(result.header.reward, null);
    assert.equal(result.header.errorSource, "erg_reward_validation");
});

test("blob helpers preserve special nonce sizes, proof sizes, and wire names for pool families", () => {
    const coinFuncs = global.coinFuncs.__realCoinFuncs;

    assert.equal(coinFuncs.nonceSize(coinFuncs.portBlobType(18081)), 4);
    assert.equal(coinFuncs.nonceSize(coinFuncs.portBlobType(8645)), 8);
    assert.equal(coinFuncs.nonceSize(coinFuncs.portBlobType(18148)), 8);

    assert.equal(coinFuncs.c29ProofSize(coinFuncs.portBlobType(19281)), 32);
    assert.equal(coinFuncs.c29ProofSize(coinFuncs.portBlobType(25182)), 40);
    assert.equal(coinFuncs.c29ProofSize(coinFuncs.portBlobType(18148)), 42);

    assert.equal(coinFuncs.blobTypeStr(8766), "raven");
    assert.equal(coinFuncs.blobTypeStr(8645), "eth");
    assert.equal(coinFuncs.blobTypeStr(9053), "erg");
    assert.equal(coinFuncs.blobTypeStr(18148), "xtm-c");

    assert.equal(coinFuncs.algoShortTypeStr(8766), "kawpow");
    assert.equal(coinFuncs.algoShortTypeStr(9053), "autolykos2");
    assert.equal(coinFuncs.algoShortTypeStr(18146), "rx/0");
});
});


test("Ergo reward validation rejects malformed outputs and unsafe totals", () => {
    const { calcErgReward } = require("../../../lib/coins/helpers.js");
    const height = 100;
    const emission = { outputs: [{}, { creationHeight: height, value: 15e9, assets: [
        { tokenId: "d9a2cc8a09abfaed87afacfbb7daee79a6b26f10c6613fc13d3f3953e5521d1a", amount: 12e9 }
    ] }] };
    assert.equal(calcErgReward(height, [emission]), 3e9);
    for (const transactions of [undefined, [], [null], [{ outputs: [null, null] }], [emission, null],
        [emission, { outputs: [null] }],
        [emission, { outputs: [{ creationHeight: height, value: Number.MAX_SAFE_INTEGER }] }]]) {
        assert.equal(calcErgReward(height, transactions), null);
    }
    assert.equal(calcErgReward(height, [emission, { outputs: [{ creationHeight: height, value: 100 }] }]), 3e9 + 100);
});


test("coin profile creation normalizes sections and keeps mutable aliases independent", () => {
    const { createProfile } = require("../../../lib/coins/core/factories.js");
    const spec = { port: 123, coin: "TEST", displayCoin: "Test coin", algo: "test", blobType: 0, blobTypeName: "test", aliases: ["TEST", "alias", ""] };
    const first = createProfile(spec);
    const second = createProfile(spec);
    assert.deepEqual(first.aliases, ["TEST", "Test coin", "alias"]);
    assert.equal(first.blob.nonceSize, 4);
    assert.equal(first.blob.proofSize, 32);
    for (const section of ["blob", "pool", "pow", "rpc", "template", "perf"]) {
        assert.equal(typeof first[section], "object");
        assert.notEqual(first[section], second[section]);
    }
    first.aliases.push("private");
    assert.equal(second.aliases.includes("private"), false);
    assert.equal(spec.aliases.includes("private"), false);
    assert.throws(() => createProfile({ port: 123, coin: "TEST" }), /requires an algorithm/);
});


test("remote verifier failures release timers and route the next share to a healthy host", () => {
    const vm = require("node:vm");
    const { createRequire } = require("node:module");
    const { EventEmitter } = require("node:events");
    const filename = require.resolve("../../../lib/coins/index.js");
    const nativeRequire = createRequire(filename);
    const sockets = [];
    const timers = new Set();
    class Socket extends EventEmitter {
        constructor() { super(); sockets.push(this); }
        connect(_port, host, callback) { this.host = host; callback(); }
        write() {}
        destroy() {}
    }
    const sandbox = {
        Buffer, process, console: { log() {}, error() {} }, module: { exports: {} },
        require(name) { return name === "net" ? { Socket } : nativeRequire(name); },
        setInterval() {},
        setTimeout(callback) { timers.add(callback); return callback; },
        clearTimeout(timer) { timers.delete(timer); },
        global: {
            config: { ...global.config, daemon: { ...global.config.daemon, port: 18081 }, verify_shares_host: ["host-a", "host-b"] },
            support: { sendAdminFyi() {} }, database: {}
        }
    };
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), sandbox, { filename });
    const coin = new sandbox.module.exports({});
    const results = [];
    const template = { port: 18081, height: 1, seed_hash: "00".repeat(32) };
    coin.slowHashAsync(Buffer.alloc(32), template, "miner", (...args) => results.push(args));
    assert.equal(sockets[0].host, "host-a");
    assert.equal(timers.size, 1);
    sockets[0].emit("error", new Error("connection failed"));
    assert.equal(timers.size, 0);
    assert.deepEqual(results, [[false, "verify-host-error"]]);
    coin.slowHashAsync(Buffer.alloc(32), template, "miner", (...args) => results.push(args));
    assert.equal(sockets[1].host, "host-b");
    sockets[1].emit("data", Buffer.from(JSON.stringify({ result: "ab".repeat(32) })));
    sockets[1].emit("end");
    assert.equal(timers.size, 0);
    assert.deepEqual(results[1], ["ab".repeat(32), undefined]);
    coin.slowHashAsync(Buffer.alloc(32), template, "miner", (...args) => results.push(args));
    sockets[2].emit("data", Buffer.from(JSON.stringify({ result: ["ab", "cd"] })));
    sockets[2].emit("end");
    assert.deepEqual(Array.from(results[2][0]), ["ab", "cd"]);
    coin.slowHashAsync(Buffer.alloc(32), template, "miner", (...args) => results.push(args));
    sockets[3].emit("data", Buffer.from(JSON.stringify({ result: { invalid: true } })));
    sockets[3].emit("end");
    assert.deepEqual(results[3], [false, "verify-host-error"]);
    assert.equal(timers.size, 0);
});

test("Pearl verifier admission bounds aggregate retained proof bytes", () => {
    const vm = require("node:vm");
    const { createRequire } = require("node:module");
    const { EventEmitter } = require("node:events");
    const filename = require.resolve("../../../lib/coins/index.js");
    const nativeRequire = createRequire(filename);
    const sockets = [];
    const timers = new Set();
    class Socket extends EventEmitter {
        constructor() { super(); this.writes = []; sockets.push(this); }
        connect(_port, host, callback) { this.host = host; this.connectCallback = callback; }
        cork() {}
        uncork() {}
        write(value) { this.writes.push(value); }
        destroy() {}
    }
    const sandbox = {
        Buffer, process, console: { log() {}, error() {} }, module: { exports: {} },
        require(name) { return name === "net" ? { Socket } : nativeRequire(name); },
        setInterval() {},
        setTimeout(callback) { timers.add(callback); return callback; },
        clearTimeout(timer) { timers.delete(timer); },
        global: {
            config: { ...global.config, daemon: { ...global.config.daemon, port: 18081 }, verify_shares_host: ["127.0.0.1"] },
            support: { sendAdminFyi() {} }, database: {}
        }
    };
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), sandbox, { filename });
    const coin = new sandbox.module.exports({});
    const proof = Buffer.alloc(8 * 1024 * 1024);
    const results = [];
    const submit = miner => coin.verifyPearlAsync("00".repeat(76), proof, "ff".repeat(32), miner,
        (...args) => results.push({ miner, args }));

    submit("miner-a");
    submit("miner-b");
    submit("miner-c");
    submit("miner-d");
    assert.equal(sockets.length, 3);
    assert.deepEqual(results, [{ miner: "miner-d", args: [null, "verify-host-overload"] }]);

    sockets[0].connectCallback();
    const header = JSON.parse(sockets[0].writes[0]);
    assert.equal(header.proof, undefined);
    assert.equal(header.proof_bytes, proof.length);
    assert.strictEqual(sockets[0].writes[1], proof);

    sockets[0].emit("error", new Error("connection failed"));
    submit("miner-e");
    assert.equal(sockets.length, 4);
    sockets[1].emit("error", new Error("connection failed"));
    sockets[2].emit("error", new Error("connection failed"));
    sockets[3].emit("error", new Error("connection failed"));
    assert.equal(timers.size, 0);
});

test("Pearl verifier compression uses remote transport and reuses miner gzip", async () => {
    const vm = require("node:vm");
    const zlib = require("node:zlib");
    const { createRequire } = require("node:module");
    const { EventEmitter } = require("node:events");
    const filename = require.resolve("../../../lib/coins/index.js");
    const nativeRequire = createRequire(filename);
    const pearl = nativeRequire("./core/pearl.js");
    const rawProof = Buffer.alloc(64 * 1024, 0x42);
    // A non-default gzip header makes byte-for-byte reuse distinguishable from recompression.
    const originalGzip = zlib.gzipSync(rawProof, { level: 9 });
    originalGzip.writeUInt32LE(123, 4);

    for (const scenario of [
        { host: "verifier.example", compressed: true },
        { host: "verifier.example", compressed: true, minerGzip: true },
        { host: "127.0.0.1", compressed: false },
        { host: "127.0.0.2", compressed: false },
        { host: "localhost", compressed: false },
        { host: "LOCALHOST", compressed: false, minerGzip: true },
        { host: "::1", compressed: false },
        { host: "verifier.example", compressed: false, gzipError: true },
        { host: "verifier.example", compressed: false, incompressible: true },
        { host: "verifier.example", cancelCompression: true }
    ]) {
        const sockets = [];
        const timers = new Set();
        let pendingCompression;
        let resolveWrites;
        const written = new Promise(resolve => { resolveWrites = resolve; });
        class Socket extends EventEmitter {
            constructor() { super(); this.writes = []; sockets.push(this); }
            connect(_port, host, callback) { this.host = host; this.connectCallback = callback; }
            cork() {}
            uncork() {}
            write(value) { this.writes.push(value); if (this.writes.length === 2) resolveWrites(); }
            destroy() {}
        }
        const sandbox = {
            Buffer, process, console: { log() {}, error() {} }, module: { exports: {} },
            require(name) {
                if (name === "net") return { Socket };
                if (name === "node:zlib" && scenario.cancelCompression) return { gzip(_proof, _options, callback) { pendingCompression = callback; } };
                if (name === "node:zlib" && scenario.gzipError) return { gzip(_proof, _options, callback) { callback(new Error("gzip failed")); } };
                return nativeRequire(name);
            },
            setInterval() {},
            setTimeout(callback) { timers.add(callback); return callback; },
            clearTimeout(timer) { timers.delete(timer); },
            global: {
                config: { ...global.config, daemon: { ...global.config.daemon, port: 18081 },
                    verify_shares_host: [scenario.host] },
                support: { sendAdminFyi() {} }, database: {}
            }
        };
        vm.runInNewContext(fs.readFileSync(filename, "utf8"), sandbox, { filename });
        const coin = new sandbox.module.exports({});
        const proof = scenario.minerGzip
            ? pearl.decodePearlProof(originalGzip.toString("base64"), "gzip", false, true)
            : scenario.cancelCompression ? Buffer.alloc(8 * 1024 * 1024)
                : scenario.incompressible ? crypto.randomBytes(rawProof.length) : Buffer.from(rawProof);
        const results = [];
        const submit = () => coin.verifyPearlAsync("00".repeat(76), proof, "ff".repeat(32), "miner", (...args) => results.push(args));
        submit();
        sockets[0].connectCallback();
        if (scenario.cancelCompression) {
            sockets[0].emit("error", new Error("connection failed during compression"));
            submit();
            assert.equal(sockets.length, 1);
            assert.deepEqual(results[1], [null, "verify-host-overload"]);
            pendingCompression(null, zlib.gzipSync(proof));
            assert.deepEqual(sockets[0].writes, []);
            assert.equal(timers.size, 0);
            submit();
            assert.equal(sockets.length, 2);
            sockets[1].emit("error", new Error("test cleanup"));
            continue;
        }
        await written;
        const header = JSON.parse(sockets[0].writes[0]);
        const body = sockets[0].writes[1];
        assert.equal(header.proof_bytes, body.length);
        if (scenario.compressed) {
            assert.equal(header.proof_encoding, "gzip");
            assert.equal(header.proof_raw_bytes, proof.length);
            assert.deepEqual(zlib.gunzipSync(body), rawProof);
            assert.ok(body.length < rawProof.length);
            assert.strictEqual(pearl.getPearlProofGzip(proof), body, "gateway forwarding can reuse verifier gzip");
            if (scenario.minerGzip) assert.deepEqual(body, originalGzip);
        } else {
            assert.equal(header.proof_encoding, undefined);
            assert.equal(header.proof_raw_bytes, undefined);
            assert.strictEqual(body, proof);
        }
        sockets[0].emit("error", new Error("test cleanup"));
        assert.equal(timers.size, 0);
    }
});


test("ETH reward lookup requires one valid receipt per transaction", () => {
    const { rpc } = require("../../../lib/coins/core/factories.js");
    const validReceipt = { result: { gasUsed: "0x1", transactionHash: "tx-one" } };
    for (const receipts of [[], [{}], [null], [{ result: { gasUsed: "", transactionHash: "tx-one" } }],
        [{ result: { gasUsed: "0x1", transactionHash: "unknown" } }], [validReceipt, validReceipt], [validReceipt]]) {
        let outcome = null;
        rpc.eth().getBlockHeaderById({
            port: 8645, blockId: 100,
            runtime: { support: { rpcPortDaemon2(_port, _path, request, callback) {
                if (Array.isArray(request)) return callback(receipts);
                callback({ result: { number: "0x64", hash: "block", transactions: [{ hash: "tx-one", gasPrice: "0x2" }], uncles: [], gasUsed: "0x1" } });
            } } },
            callback(error, body) { outcome = { error, body }; }
        });
        assert.notEqual(outcome, null);
        if (receipts.length === 1 && receipts[0] === validReceipt) {
            assert.equal(outcome.error, null);
            assert.equal(Number.isFinite(outcome.body.reward), true);
        } else assert.equal(outcome.error, true);
    }
});

test("auxiliary chain lookup handles absent and malformed boundary objects", () => {
    const coin = global.coinFuncs.__realCoinFuncs;
    for (const value of [null, undefined, {}, { _aux: null }, { _aux: { chains: [] } },
        { _aux: { chains: [null] } }, { _aux: { chains: [[], {}] } }]) {
        assert.equal(coin.getAuxChainXTM(value), null);
    }
    const chain = { height: "100", difficulty: "200" };
    assert.equal(coin.getAuxChainXTM({ _aux: { chains: [chain] } }), chain);
});


test("local multi-hash results retain each hexadecimal hash", () => {
    const coin = global.coinFuncs.__realCoinFuncs;
    const original = coin.slowHashBuff;
    coin.slowHashBuff = () => [Buffer.from("ab", "hex"), Buffer.from("cd", "hex")];
    try {
        assert.deepEqual(coin.slowHash(Buffer.alloc(0), {}), ["ab", "cd"]);
    } finally {
        coin.slowHashBuff = original;
    }
});

test("ETH block lookup rejects incomplete header replies without scanning uncles", () => {
    const coin = global.coinFuncs.__realCoinFuncs;
    const original = global.support.rpcPortDaemon2;
    try {
        for (const reply of [null, {}, { result: {} }, { result: { number: "invalid", uncles: [] } }, { result: { number: "0x64", uncles: null } }]) {
            let requests = 0;
            let result = null;
            global.support.rpcPortDaemon2 = (_port, _path, _request, callback) => { requests++; callback(reply); };
            coin.ethBlockCheck(8645, "miner", "nonce", "latest", (...args) => { result = args; });
            assert.deepEqual(result, [null, null]);
            assert.equal(requests, 1);
        }
    } finally {
        global.support.rpcPortDaemon2 = original;
    }
});

test("low-difficulty grin/c29 coin profiles enforce integerDifficulty", () => {
    const coin = global.coinFuncs.__realCoinFuncs;
    for (const symbol of ["XMV", "XWP", "TUBE", "XTM-C"]) {
        const profile = coin.getPoolProfile(symbol);
        assert.ok(profile && profile.pool, `${symbol} profile should exist`);
        assert.equal(profile.pool.integerDifficulty, true, `${symbol} must floor share difficulty to integers`);
    }
});
