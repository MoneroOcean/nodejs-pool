"use strict";
const test = require("node:test");

const {
    assert,
    fs,
    MAIN_PORT,
    ETH_PORT,
    MAIN_WALLET,
    VALID_RESULT,
    startHarness,
    flushTimers,
    invokePoolMethod,
    createBaseTemplate,
    poolModule,
    RX0_MAIN_SHARE_VECTORS,
    ZERO_RESULT,
    buildMainShareResult,
    createMainPowVectorMap,
    disableBlockSubmitTestMode,
    createBlockSubmitTemplates,
    createFrozenTime,
    setBlockSubmitTestMarker,
    withBlockSubmitTestMode,
    getLoginJobId,
    loginMainMiner,
    submitMainBlockCandidate,
    authorizeEthMiner,
    submitEthBlockCandidate
} = require("../common/runtime-helpers.js");

const HIGH_DIFF_ETH_RESULT = `${"00".repeat(31)  }01`;

test.describe("pool runtime: block submit", { concurrency: false }, () => {
test("successful main-chain block candidates are stored as blocks", async () => {
    const { runtime, database } = await startHarness({
        templates: [
            {
                ...createBaseTemplate({ coin: "", port: MAIN_PORT, idHash: "main-block-store", height: 101 }),
                difficulty: 1,
                xmr_difficulty: 1,
                xtm_difficulty: Number.MAX_SAFE_INTEGER
            },
            createBaseTemplate({ coin: "ETH", port: ETH_PORT, idHash: "eth-template-1", height: 201 })
        ]
    });
    const socket = {};

    try {
        const loginReply = invokePoolMethod({
            socket,
            id: 199,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-block-main"
            }
        });

        const submitReply = invokePoolMethod({
            socket,
            id: 200,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: loginReply.replies[0].result.job.job_id,
                nonce: "0000000d",
                result: VALID_RESULT
            }
        });

        await flushTimers();
        assert.deepEqual(submitReply.replies, [{ error: null, result: { status: "OK" } }]);
        assert.equal(database.blocks.length, 1);
        assert.equal(database.blocks[0].height, 101);
        assert.equal(global.support.rpcPortDaemonCalls.length >= 1, true);
    } finally {
        await runtime.stop();
    }
});

test("main-chain block storage can use the real blob constructor and block-id calculation", async () => {
    const { runtime, database } = await startHarness({
        templates: [
            {
                ...createBaseTemplate({ coin: "", port: MAIN_PORT, idHash: "main-block-real-id", height: 101 }),
                difficulty: 1,
                xmr_difficulty: 1,
                xtm_difficulty: Number.MAX_SAFE_INTEGER
            },
            createBaseTemplate({ coin: "ETH", port: ETH_PORT, idHash: "eth-template-1", height: 201 })
        ]
    });
    const socket = {};
    const originalConstructNewBlob = global.coinFuncs.constructNewBlob;
    const originalGetBlockID = global.coinFuncs.getBlockID;

    try {
        global.coinFuncs.constructNewBlob = global.coinFuncs.__realCoinFuncs.constructNewBlob.bind(global.coinFuncs);
        global.coinFuncs.getBlockID = global.coinFuncs.__realCoinFuncs.getBlockID.bind(global.coinFuncs);

        const loginReply = invokePoolMethod({
            socket,
            id: 1991,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-block-real-id"
            }
        });

        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const jobId = loginReply.replies[0].result.job.job_id;
        const job = miner.validJobs.toarray().find((entry) => entry.id === jobId);
        const activeTemplate = runtime.getState().activeBlockTemplates[""];

        const expectedTemplateBuffer = Buffer.alloc(activeTemplate.buffer.length);
        activeTemplate.buffer.copy(expectedTemplateBuffer);
        expectedTemplateBuffer.writeUInt32BE(job.extraNonce, activeTemplate.reserved_offset);

        const expectedBlockData = global.coinFuncs.__realCoinFuncs.constructNewBlob.call(
            global.coinFuncs,
            expectedTemplateBuffer,
            { nonce: "00000017", result: VALID_RESULT },
            MAIN_PORT
        );
        const expectedBlockHash = global.coinFuncs.__realCoinFuncs
            .getBlockID.call(global.coinFuncs, expectedBlockData, MAIN_PORT)
            .toString("hex");

        const submitReply = invokePoolMethod({
            socket,
            id: 1992,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: jobId,
                nonce: "00000017",
                result: VALID_RESULT
            }
        });

        await flushTimers();
        assert.deepEqual(submitReply.replies, [{ error: null, result: { status: "OK" } }]);
        assert.equal(database.blocks.length, 1);
        assert.equal(database.blocks[0].payload.hash, expectedBlockHash);
    } finally {
        global.coinFuncs.constructNewBlob = originalConstructNewBlob;
        global.coinFuncs.getBlockID = originalGetBlockID;
        await runtime.stop();
    }
});

test("main-algo shares are accepted when the submitted nonce matches the real RandomX hash", async () => {
    const mainPowVectors = createMainPowVectorMap();
    const { runtime, database } = await startHarness({ realMainPow: true, mainPowVectors });
    const socket = {};
    const validVector = RX0_MAIN_SHARE_VECTORS[0];

    try {
        const loginReply = invokePoolMethod({
            socket,
            id: 1993,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-real-main-valid"
            }
        });

        const jobId = loginReply.replies[0].result.job.job_id;
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const job = miner.validJobs.toarray().find((entry) => entry.id === jobId);
        const blockTemplate = runtime.getState().activeBlockTemplates[""];
        const result = buildMainShareResult(runtime, socket, jobId, validVector.nonce);

        job.difficulty = 1;
        job.rewarded_difficulty = 1;
        job.rewarded_difficulty2 = 1;
        job.norm_diff = 1;
        blockTemplate.difficulty = 1000;

        const submitReply = invokePoolMethod({
            socket,
            id: 1994,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: jobId,
                nonce: validVector.nonce,
                result
            }
        });

        await flushTimers();
        assert.equal(result, validVector.expected);
        assert.deepEqual(submitReply.replies, [{ error: null, result: { status: "OK" } }]);
        assert.equal(database.invalidShares.length, 0);
        assert.equal(runtime.getState().shareStats.normalShares, 1);
    } finally {
        await runtime.stop();
    }
});

test("main-algo shares are rejected when the submitted nonce does not match the real RandomX hash", async () => {
    const mainPowVectors = createMainPowVectorMap();
    const { runtime, database } = await startHarness({ realMainPow: true, mainPowVectors });
    const socket = {};
    const mismatchedVector = RX0_MAIN_SHARE_VECTORS[1];

    try {
        const loginReply = invokePoolMethod({
            socket,
            id: 1995,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-real-main-invalid"
            }
        });

        const jobId = loginReply.replies[0].result.job.job_id;
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const job = miner.validJobs.toarray().find((entry) => entry.id === jobId);
        const blockTemplate = runtime.getState().activeBlockTemplates[""];
        const result = buildMainShareResult(runtime, socket, jobId, mismatchedVector.nonce);

        job.difficulty = 1;
        job.rewarded_difficulty = 1;
        job.rewarded_difficulty2 = 1;
        job.norm_diff = 1;
        blockTemplate.difficulty = 1000;

        const submitReply = invokePoolMethod({
            socket,
            id: 1996,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: jobId,
                nonce: "0000001b",
                result
            }
        });

        await flushTimers();
        assert.equal(result, mismatchedVector.expected);
        assert.deepEqual(submitReply.replies, [{ error: "Low difficulty share", result: undefined }]);
        assert.equal(database.shares.length, 0);
        assert.equal(database.invalidShares.length, 0);
        assert.equal(runtime.getState().shareStats.invalidShares, 1);
    } finally {
        await runtime.stop();
    }
});

test("first-share bogus block candidates are verified locally before any daemon submit", async () => {
    const mainPowVectors = createMainPowVectorMap();
    const { runtime, database } = await startHarness({ realMainPow: true, mainPowVectors });
    const socket = {};
    const mismatchedVector = RX0_MAIN_SHARE_VECTORS[1];

    try {
        const loginReply = invokePoolMethod({
            socket,
            id: 1997,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-first-block-candidate-check"
            }
        });

        const jobId = loginReply.replies[0].result.job.job_id;
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const job = miner.validJobs.toarray().find((entry) => entry.id === jobId);
        const blockTemplate = runtime.getState().activeBlockTemplates[""];
        const result = buildMainShareResult(runtime, socket, jobId, mismatchedVector.nonce);

        job.difficulty = 2;
        job.rewarded_difficulty = 2;
        job.rewarded_difficulty2 = 2;
        job.norm_diff = 2;
        blockTemplate.difficulty = 1;
        blockTemplate.xmr_difficulty = 1;
        blockTemplate.xtm_difficulty = Number.MAX_SAFE_INTEGER;

        const submitReply = invokePoolMethod({
            socket,
            id: 1998,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: jobId,
                nonce: "0000001b",
                result
            }
        });

        await flushTimers();
        assert.equal(result, mismatchedVector.expected);
        assert.deepEqual(submitReply.replies, [{ error: "Low difficulty share", result: undefined }]);
        assert.equal(global.support.rpcPortDaemonCalls.length, 0);
        assert.equal(global.support.rpcPortDaemon2Calls.length, 0);
        assert.equal(global.support.emails.length, 0);
        assert.equal(database.invalidShares.length, 0);
        assert.equal(runtime.getState().shareStats.invalidShares, 1);
    } finally {
        await runtime.stop();
    }
});

test("first-share block candidates submit to daemon when remote verifier is unavailable", async () => {
    const { runtime, database } = await startHarness({
        templates: [
            {
                ...createBaseTemplate({ coin: "", port: MAIN_PORT, idHash: "main-verifier-unavailable", height: 101 }),
                difficulty: 1,
                xmr_difficulty: 1,
                xtm_difficulty: Number.MAX_SAFE_INTEGER
            },
            createBaseTemplate({ coin: "ETH", port: ETH_PORT, idHash: "eth-template-1", height: 201 })
        ]
    });
    const socket = {};
    const originalSlowHashAsync = global.coinFuncs.slowHashAsync;
    const originalSlowHashBuff = global.coinFuncs.slowHashBuff;
    const originalVerifyRetry = global.config.pool.verifyShareRetry;
    let verifierCalls = 0;

    try {
        global.config.pool.verifyShareRetry = { maxRetries: 1, retryDelayMs: 0 };
        global.coinFuncs.slowHashAsync = function verifierHostError(_buffer, _blockTemplate, _wallet, callback) {
            verifierCalls += 1;
            callback(false, "verify-host-error");
        };
        global.coinFuncs.slowHashBuff = function localHashShouldNotRun() {
            throw new Error("local slowHashBuff should not run when verifier is unavailable");
        };

        const loginReply = invokePoolMethod({
            socket,
            id: 1999,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-block-verifier-unavailable"
            }
        });

        const submitReply = invokePoolMethod({
            socket,
            id: 2000,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: loginReply.replies[0].result.job.job_id,
                nonce: "0000000d",
                result: VALID_RESULT
            }
        });

        await new Promise((resolve) => setTimeout(resolve, 5));
        await flushTimers();

        assert.equal(verifierCalls, 2);
        assert.deepEqual(submitReply.replies, [{ error: null, result: { status: "OK" } }]);
        assert.equal(global.support.rpcPortDaemonCalls.length >= 1, true);
        assert.equal(database.blocks.length, 1);
    } finally {
        global.coinFuncs.slowHashAsync = originalSlowHashAsync;
        global.coinFuncs.slowHashBuff = originalSlowHashBuff;
        global.config.pool.verifyShareRetry = originalVerifyRetry;
        await runtime.stop();
    }
});

test("block-submit test mode caches marker changes for five seconds", async () => {
    const { runtime } = await startHarness();
    const markerPath = poolModule.getBlockSubmitTestModeState().markerPath;
    const clock = createFrozenTime(1700000000000);

    try {
        await disableBlockSubmitTestMode(markerPath);
        assert.equal(poolModule.refreshBlockSubmitTestMode(), false);
        await setBlockSubmitTestMarker(markerPath, true);
        assert.equal(poolModule.refreshBlockSubmitTestMode(), false);
        clock.advance(5001);
        assert.equal(poolModule.refreshBlockSubmitTestMode(), true);
        await setBlockSubmitTestMarker(markerPath, false);
        assert.equal(poolModule.refreshBlockSubmitTestMode(), true);
        clock.advance(5001);
        assert.equal(poolModule.refreshBlockSubmitTestMode(), false);
    } finally {
        clock.restore();
        await disableBlockSubmitTestMode(markerPath);
        await runtime.stop();
    }
});

test("startTestRuntime removes a stale block-submit marker file on startup", async () => {
    const markerPath = poolModule.getBlockSubmitTestModeState().markerPath;
    const clock = createFrozenTime(1700000205000);
    let runtime;

    try {
        await setBlockSubmitTestMarker(markerPath, true);
        clock.advance(5001);
        assert.equal(poolModule.refreshBlockSubmitTestMode(), true);
        ({ runtime } = await startHarness());
        assert.equal(fs.existsSync(markerPath), false);
        const modeState = poolModule.getBlockSubmitTestModeState();
        assert.equal(modeState.enabled, false);
        assert.equal(modeState.lastCheckAt, 0);
        assert.equal(poolModule.refreshBlockSubmitTestMode(), false);
    } finally {
        clock.restore();
        await disableBlockSubmitTestMode(markerPath);
        if (runtime) await runtime.stop();
    }
});

test("block-submit test mode lets a fresh wallet reach daemon submit without sending failure email", async () => {
    const { runtime, database } = await startHarness({
        templates: createBlockSubmitTemplates("main-block-submit-test-mode")
    });
    const socket = {};
    const originalRpcPortDaemon = global.support.rpcPortDaemon;

    try {
        await withBlockSubmitTestMode(async () => {
            global.support.rpcPortDaemon = function rpcPortDaemonFailure(port, method, params, callback) {
                this.rpcPortDaemonCalls.push({ port, method, params });
                callback({ result: "high-hash" }, 200);
            };

            const loginReply = loginMainMiner(socket, 3001, "worker-block-submit-test-mode");
            const submitReply = submitMainBlockCandidate(socket, 3002, getLoginJobId(loginReply), { result: VALID_RESULT });

            await flushTimers();
            await new Promise((resolve) => setTimeout(resolve, 120));
            await flushTimers();
            assert.deepEqual(submitReply.replies, [{ error: null, result: { status: "OK" } }]);
            assert.equal(global.support.rpcPortDaemonCalls.length, 2);
            assert.equal(global.support.rpcPortDaemonCalls[0].method, "submitblock");
            assert.equal(global.support.emails.length, 0);
            assert.equal(database.blocks.length, 0);
            assert.equal(database.altBlocks.length, 0);
            assert.equal(database.shares.length, 0);
            assert.equal(MAIN_WALLET in runtime.getState().walletTrust, false);
        });
    } finally {
        global.support.rpcPortDaemon = originalRpcPortDaemon;
        await runtime.stop();
    }
});

test("block-submit test mode lets eth-style submits reach daemon with an appended synthetic result", async () => {
    const { runtime } = await startHarness();
    const socket = {};
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const originalRpcPortDaemon2 = global.support.rpcPortDaemon2;

    try {
        await withBlockSubmitTestMode(async () => {
            global.coinFuncs.portBlobType = function patchedPortBlobType(port) {
                if (port === ETH_PORT) return 102;
                return originalPortBlobType.call(this, port);
            };
            runtime.getState().activeBlockTemplates.ETH.hash = "34".repeat(32);
            global.support.rpcPortDaemon2 = function rpcPortDaemonFailure(port, method, params, callback) {
                this.rpcPortDaemon2Calls.push({ port, method, params });
                callback({ error: "test-fail" }, 200);
            };

            const notifyPush = authorizeEthMiner(socket, 3004, "worker-block-submit-eth");
            const submitReply = submitEthBlockCandidate(socket, 3005, notifyPush, HIGH_DIFF_ETH_RESULT);

            await flushTimers();
            assert.deepEqual(submitReply.replies, [{ error: null, result: true }]);
            assert.equal(global.support.rpcPortDaemon2Calls.length, 1);
            assert.equal(global.support.rpcPortDaemon2Calls[0].params.method, "eth_submitWork");
            assert.equal(global.support.emails.length, 0);
        });
    } finally {
        global.coinFuncs.portBlobType = originalPortBlobType;
        global.support.rpcPortDaemon2 = originalRpcPortDaemon2;
        await runtime.stop();
    }
});

test("block-submit test mode ignores synthetic-result bypass requests from non-loopback miners", async () => {
    const { runtime } = await startHarness({
        templates: createBlockSubmitTemplates("main-block-submit-test-non-loopback")
    });
    const socket = {};

    try {
        await withBlockSubmitTestMode(async () => {
            const loginReply = loginMainMiner(socket, 30055, "worker-block-submit-remote", { ip: "10.9.8.7" });
            const submitReply = submitMainBlockCandidate(socket, 30056, getLoginJobId(loginReply), {
                ip: "10.9.8.7",
                nonce: "0000002d",
                extraParams: { block_submit_test_result: ZERO_RESULT }
            });

            await flushTimers();
            assert.deepEqual(submitReply.replies, [{ error: "Low difficulty share", result: undefined }]);
            assert.equal(global.support.rpcPortDaemonCalls.length, 0);
            assert.equal(global.support.emails.length, 0);
        });
    } finally {
        await runtime.stop();
    }
});

test("forged RTM block candidate rejected with submitblock string reason falls back to PoW verify and credits nothing", async () => {
    const { runtime, database } = await startHarness({
        templates: [
            createBaseTemplate({ coin: "", port: MAIN_PORT, idHash: "main-rtm-test", height: 101 }),
            {
                ...createBaseTemplate({ coin: "ETH", port: ETH_PORT, idHash: "rtm-invalid-submit", height: 1506716 }),
                difficulty: 1000
            }
        ]
    });
    const socket = {};
    const realCoinFuncs = global.coinFuncs.__realCoinFuncs;
    const rtmProfile = realCoinFuncs.getPoolProfile("RTM");
    const originalRpcPortDaemon2 = global.support.rpcPortDaemon2;
    const originalSlowHashAsync = global.coinFuncs.slowHashAsync;
    const originalGetPoolProfile = global.coinFuncs.getPoolProfile;
    const originalGetPoolSettings = global.coinFuncs.getPoolSettings;
    const originalGetJobProfile = global.coinFuncs.getJobProfile;
    const originalAlgoShortTypeStr = global.coinFuncs.algoShortTypeStr;
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const originalConstructNewBlob = global.coinFuncs.constructNewBlob;
    const originalConvertBlob = global.coinFuncs.convertBlob;
    const originalEnableAlgoSwitching = global.config.daemon.enableAlgoSwitching;
    const originalTrustedMiners = global.config.pool.trustedMiners;

    try {
        global.config.daemon.enableAlgoSwitching = true;
        global.config.pool.trustedMiners = true;
        global.coinFuncs.getPoolProfile = (key) => (key === "ETH" || key === ETH_PORT ? rtmProfile : originalGetPoolProfile.call(global.coinFuncs, key));
        global.coinFuncs.getPoolSettings = (key) => (key === "ETH" || key === ETH_PORT ? rtmProfile.pool : originalGetPoolSettings.call(global.coinFuncs, key));
        global.coinFuncs.getJobProfile = (job) => (job && job.coin === "ETH" ? rtmProfile : originalGetJobProfile.call(global.coinFuncs, job));
        global.coinFuncs.algoShortTypeStr = (port) => (port === ETH_PORT ? "ghostrider" : originalAlgoShortTypeStr.call(global.coinFuncs, port));
        global.coinFuncs.portBlobType = (port, version) => (port === ETH_PORT ? 104 : originalPortBlobType.call(global.coinFuncs, port, version));
        global.coinFuncs.constructNewBlob = (template, params, port) => (port === ETH_PORT ? Buffer.from(template) : originalConstructNewBlob.call(global.coinFuncs, template, params, port));
        global.coinFuncs.convertBlob = (blob, port) => (port === ETH_PORT ? Buffer.from(blob) : originalConvertBlob.call(global.coinFuncs, blob, port));
        global.support.rpcPortDaemon2 = function rpcPortDaemon2Invalid(port, method, params, callback) {
            this.rpcPortDaemon2Calls.push({ port, method, params });
            callback({ result: "invalid", error: null, id: null }, 200);
        };
        global.coinFuncs.slowHashAsync = function slowHashMismatch(_blob, _bt, _payout, callback) {
            setImmediate(() => callback("ff".repeat(32)));
        };

        const loginReply = invokePoolMethod({
            socket,
            id: 4001,
            method: "login",
            params: {
                login: `${MAIN_WALLET}+500`,
                pass: "worker~ghostrider",
                algo: ["ghostrider"],
                "algo-perf": { ghostrider: 1 }
            }
        });

        assert.equal(loginReply.replies.length, 1, JSON.stringify(loginReply));
        assert.equal(loginReply.replies[0].error, null);
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        assert.ok(miner);
        miner.validShares = 1;
        miner.trust = { trust: 100000, check_height: 0 };
        runtime.getState().walletTrust[miner.trust_key || miner.payout] = 1000000;

        const submitReply = invokePoolMethod({
            socket,
            id: 4002,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: loginReply.replies[0].result.job.job_id,
                nonce: "00000001",
                result: `01${"00".repeat(31)}`
            }
        });

        await flushTimers();
        assert.deepEqual(submitReply.replies, [{ error: "Low difficulty share", result: undefined }]);
        assert.equal(global.support.rpcPortDaemon2Calls.length, 1);
        assert.equal(global.support.rpcPortDaemon2Calls[0].params.method, "submitblock");
        assert.equal(database.altBlocks.length, 0);
        assert.equal(database.shares.length, 0);
        assert.equal(miner.trust.trust, 0);
        assert.equal(runtime.getState().walletTrust[miner.trust_key || miner.payout], 0);
    } finally {
        global.config.daemon.enableAlgoSwitching = originalEnableAlgoSwitching;
        global.config.pool.trustedMiners = originalTrustedMiners;
        global.support.rpcPortDaemon2 = originalRpcPortDaemon2;
        global.coinFuncs.slowHashAsync = originalSlowHashAsync;
        global.coinFuncs.getPoolProfile = originalGetPoolProfile;
        global.coinFuncs.getPoolSettings = originalGetPoolSettings;
        global.coinFuncs.getJobProfile = originalGetJobProfile;
        global.coinFuncs.algoShortTypeStr = originalAlgoShortTypeStr;
        global.coinFuncs.portBlobType = originalPortBlobType;
        global.coinFuncs.constructNewBlob = originalConstructNewBlob;
        global.coinFuncs.convertBlob = originalConvertBlob;
        await runtime.stop();
    }
});

test("parallel PoW verification rejects forged trusted block candidate even if daemon falsely accepts", async () => {
    const { runtime, database } = await startHarness({
        templates: createBlockSubmitTemplates("main-parallel-verify-defense")
    });
    const socket = {};
    const originalSlowHashAsync = global.coinFuncs.slowHashAsync;
    const originalTrustedMiners = global.config.pool.trustedMiners;

    try {
        global.config.pool.trustedMiners = true;
        global.coinFuncs.slowHashAsync = function slowHashMismatch(_blob, _bt, _payout, callback) {
            setImmediate(() => callback("ff".repeat(32)));
        };

        const loginReply = loginMainMiner(socket, 4101, "worker-parallel-verify");
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        assert.ok(miner);
        miner.validShares = 20;
        miner.trust = { trust: 100000, check_height: 0 };
        runtime.getState().walletTrust[miner.trust_key || miner.payout] = 1000000;

        // Default rpcPortDaemon mock returns status: "OK", simulating a misbehaving daemon
        // that falsely accepts an invalid block. Parallel PoW verify must still reject the share.
        const submitReply = submitMainBlockCandidate(socket, 4102, getLoginJobId(loginReply), {
            nonce: "00000002",
            result: `01${"00".repeat(31)}`
        });

        await flushTimers();
        assert.deepEqual(submitReply.replies, [{ error: "Low difficulty share", result: undefined }]);
        assert.equal(global.support.rpcPortDaemonCalls.length >= 1, true);
        assert.equal(database.shares.length, 0);
        assert.equal(miner.trust.trust, 0);
        assert.equal(runtime.getState().walletTrust[miner.trust_key || miner.payout], 0);

        // Once trust has been reset, hasBlockSubmitTrust must stay revoked even on a session with validShares > 0.
        const callsAfterFirst = global.support.rpcPortDaemonCalls.length;
        const socket2 = {};
        const loginReply2 = loginMainMiner(socket2, 4103, "worker-parallel-verify-2");
        const miner2 = runtime.getState().activeMiners.get(socket2.miner_id);
        assert.ok(miner2);
        miner2.validShares = 20;
        miner2.trust = { trust: 0, check_height: 0 };
        const secondReply = submitMainBlockCandidate(socket2, 4104, getLoginJobId(loginReply2), {
            nonce: "00000003",
            result: `01${"00".repeat(31)}`
        });
        await flushTimers();
        assert.deepEqual(secondReply.replies, [{ error: "Low difficulty share", result: undefined }]);
        assert.equal(global.support.rpcPortDaemonCalls.length, callsAfterFirst);
    } finally {
        global.config.pool.trustedMiners = originalTrustedMiners;
        global.coinFuncs.slowHashAsync = originalSlowHashAsync;
        await runtime.stop();
    }
});

test("verify-rate-limit never triggers unverified daemon block submission", async () => {
    const { runtime, database } = await startHarness({
        templates: createBlockSubmitTemplates("main-rate-limit-no-daemon-submit")
    });
    const socket = {};
    const originalSlowHashAsync = global.coinFuncs.slowHashAsync;

    try {
        global.coinFuncs.slowHashAsync = function slowHashRateLimited(_blob, _bt, _payout, callback) {
            setImmediate(() => callback(null, "verify-rate-limit"));
        };

        const loginReply = loginMainMiner(socket, 4201, "worker-rate-limit");
        const submitReply = submitMainBlockCandidate(socket, 4202, getLoginJobId(loginReply), {
            nonce: "00000004",
            result: `01${"00".repeat(31)}`
        });

        await flushTimers();
        assert.equal(global.support.rpcPortDaemonCalls.length, 0);
        assert.equal(database.blocks.length, 0);
        assert.equal(database.shares.length, 0);
        assert.equal(submitReply.replies.length, 1);
        assert.match(String(submitReply.replies[0].error), /Throttled/);
    } finally {
        global.coinFuncs.slowHashAsync = originalSlowHashAsync;
        await runtime.stop();
    }
});

test("Pearl submitBlock accepts status='accepted' via acceptSubmittedBlock instead of failing on status !== 'OK'", async () => {
    const createShareBlockHelpers = require("../../../lib/pool/share_blocks.js");
    const { runtime, database } = await startHarness({
        templates: createBlockSubmitTemplates("pearl-status-accepted-regression")
    });
    const realPearlProfile = global.coinFuncs.__realCoinFuncs.getPoolProfile(44109);
    const originalGetPoolProfile = global.coinFuncs.getPoolProfile;
    const originalGetPoolWorkDifficulty = global.coinFuncs.getPoolWorkDifficulty;

    try {
        const expectedHash = "98".repeat(32);
        let replyPayload = { jsonrpc: "2.0", result: { status: "accepted", block_hash: expectedHash }, id: 1 };
        const pearlProfileWithStubSubmit = {
            ...realPearlProfile,
            pool: {
                ...realPearlProfile.pool,
                submitBlockRpc(ctx) {
                    return ctx.replyFn(replyPayload, 200);
                }
            }
        };
        global.coinFuncs.getPoolProfile = (port) => (port === 44109 ? pearlProfileWithStubSubmit : originalGetPoolProfile.call(global.coinFuncs, port));
        global.coinFuncs.getPoolWorkDifficulty = (_port, diff) => diff;

        const helpers = createShareBlockHelpers({
            crypto: require("node:crypto"),
            debug: () => {},
            divideBaseDiff: () => 1,
            bigIntFromBuffer: () => 1n,
            toBigInt: (v) => BigInt(v),
            baseRavenDiff: 1,
            anchorState: { current: 3841256, previous: 3841255 },
            activeBlockTemplates: { PRL: { coin: "PRL", port: 44109, height: 165348, difficulty: 19891519913639310 } },
            walletTrust: {},
            processSend: () => {},
            clearWalletSessionTrust: () => {},
            getThreadName: () => "[T] ",
            formatCoinPort: () => "PRL/44109",
            isBlockSubmitTestModeEnabled: () => true,
            getLastMinerLogTime: () => ({}),
            setLastMinerLogTime: () => {}
        });

        const miner = { payout: MAIN_WALLET, logString: "test-prl", poolTypeEnum: 0, trust: { trust: 100 } };
        const job = { id: "job-1", coin: "PRL", difficulty: 100000 };
        const bt = { coin: "PRL", port: 44109, height: 165348, difficulty: 19891519913639310 };

        let acceptedOutcome = null;
        helpers.submitBlock(miner, job, bt, "proof-b64", null, 19891519913639310, false, true, undefined, (ok) => {
            acceptedOutcome = ok;
        });
        await flushTimers();
        assert.equal(acceptedOutcome, true);
        assert.equal(database.altBlocks.length, 1);
        assert.equal(database.altBlocks[0].payload.port, 44109);
        assert.equal(database.altBlocks[0].payload.height, 165348);
        assert.equal(database.altBlocks[0].payload.hash, expectedHash);
        assert.equal(database.altBlocks[0].payload.anchor_height, 3841256);

        replyPayload = { jsonrpc: "2.0", result: { status: "rejected" }, id: 2 };
        let rejectedOutcome = null;
        helpers.submitBlock(miner, job, bt, "proof-b64", null, 19891519913639310, false, true, undefined, (ok) => {
            rejectedOutcome = ok;
        });
        await flushTimers();
        assert.equal(rejectedOutcome, false);
        assert.equal(database.altBlocks.length, 1);
    } finally {
        global.coinFuncs.getPoolProfile = originalGetPoolProfile;
        global.coinFuncs.getPoolWorkDifficulty = originalGetPoolWorkDifficulty;
        await runtime.stop();
    }
});
});
