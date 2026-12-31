"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");

const {
    MAIN_PORT,
    ETH_PORT,
    ERG_PORT,
    MAIN_WALLET,
    ETH_WALLET,
    startHarness,
    flushShareAccumulator,
    invokePoolMethod,
    createBaseTemplate
} = require("../common/harness.js");

test.describe("pool protocol: eth direct", { concurrency: false }, () => {
test("grin protocol miners receive pushed getjobtemplate updates", async () => {
    const { runtime } = await startHarness();
    const socket = {};

    try {
        const loginReply = invokePoolMethod({
            socket,
            id: "Stratum",
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-push-grin"
            }
        });

        assert.deepEqual(loginReply.replies, [{ error: null, result: "ok" }]);

        runtime.setTemplate(createBaseTemplate({
            coin: "",
            port: MAIN_PORT,
            idHash: "main-template-push-grin-2",
            height: 151
        }));

        assert.equal(loginReply.pushes.length, 1);
        assert.equal(loginReply.pushes[0].method, "getjobtemplate");
        assert.ok(loginReply.pushes[0].result.job_id);
    } finally {
        await runtime.stop();
    }
});

test("eth-style direct miners receive mining.set_difficulty and mining.notify pushes", async () => {
    const { runtime } = await startHarness();
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const socket = {};

    try {
        global.coinFuncs.portBlobType = function patchedPortBlobType(port) {
            if (port === ETH_PORT) return 102;
            return originalPortBlobType.call(this, port);
        };
        runtime.getState().activeBlockTemplates.ETH.hash = "34".repeat(32);

        const subscribeReply = invokePoolMethod({
            socket,
            id: 110,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });

        assert.equal(subscribeReply.replies[0].error, null);
        assert.equal(subscribeReply.replies[0].result.length, 3);
        assert.equal(subscribeReply.replies[0].result[0][2], "EthereumStratum/1.0.0");
        assert.equal(/^[0-9a-f]+$/.test(subscribeReply.replies[0].result[1]), true);
        assert.equal(subscribeReply.replies[0].result[2], 6);

        const authorizeReply = invokePoolMethod({
            socket,
            id: 111,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-style-worker"],
            portData: global.config.ports[1]
        });
        const miner = runtime.getState().activeMiners.get(socket.miner_id);

        assert.deepEqual(authorizeReply.replies, [{ error: null, result: true }]);
        assert.equal(authorizeReply.pushes.length, 2);
        assert.equal(authorizeReply.pushes[0].method, "mining.set_difficulty");
        assert.equal(typeof authorizeReply.pushes[0].params[0], "number");
        assert.equal(authorizeReply.pushes[0].id, null);
        assert.equal(authorizeReply.pushes[1].method, "mining.notify");
        assert.equal(Array.isArray(authorizeReply.pushes[1].params), true);
        assert.equal(authorizeReply.pushes[1].id, null);
        assert.equal(miner.algos.ethash, 1);
        assert.equal("kawpow" in miner.algos, false);
    } finally {
        global.coinFuncs.portBlobType = originalPortBlobType;
        await runtime.stop();
    }
});

test("erg sends the final per-miner target and identity difficulty to BzMiner-like clients", async () => {
    const { runtime } = await startHarness({ includeErg: true });
    const socket = {};
    const networkDifficulty = 100000000000;

    try {
        runtime.getState().activeBlockTemplates.ERG.hash = "34".repeat(32);
        runtime.getState().activeBlockTemplates.ERG.difficulty = networkDifficulty;
        invokePoolMethod({
            socket,
            id: 114,
            method: "mining.subscribe",
            params: ["BzMiner/15.0"],
            portData: global.config.ports[1]
        });

        const authorizeReply = invokePoolMethod({
            socket,
            id: 115,
            method: "mining.authorize",
            params: [ETH_WALLET, "erg-style-worker~autolykos2"],
            portData: global.config.ports[1]
        });
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const ergJob = miner.validJobs.toarray().find((job) => job.coin === "ERG");
        const expectedShareTarget = global.coinFuncs.baseDiff() / BigInt(Math.floor(ergJob.difficulty));

        assert.deepEqual(authorizeReply.replies, [{ error: null, result: true }]);
        assert.equal(authorizeReply.pushes.length, 2);
        assert.deepEqual(authorizeReply.pushes[0], {
            method: "mining.set_difficulty",
            params: [1]
        });
        assert.equal(authorizeReply.pushes[1].method, "mining.notify");
        assert.deepEqual(authorizeReply.pushes[1].params, [
            authorizeReply.pushes[1].params[0],
            301,
            "34".repeat(32),
            "",
            "",
            2,
            expectedShareTarget.toString(),
            "",
            true
        ]);
        assert.equal(authorizeReply.pushes[1].params.length, 9);
        assert.equal(miner.last_diff, 1);

        const nextTemplate = createBaseTemplate({
            coin: "ERG",
            port: ERG_PORT,
            idHash: "erg-template-push-2",
            height: 302
        });
        nextTemplate.difficulty = networkDifficulty;
        runtime.setTemplate(nextTemplate);

        assert.equal(authorizeReply.pushes.length, 3);
        assert.equal(authorizeReply.pushes[2].method, "mining.notify");
        assert.equal(authorizeReply.pushes[2].params.length, 9);
        assert.equal(authorizeReply.pushes[2].params[6], expectedShareTarget.toString());

        miner.newDiffToSet = 80000000;
        miner.sendSameCoinJob();

        // Difficulty stays locked per (template, extranonce) until the next template.
        assert.equal(authorizeReply.pushes.length, 4);
        assert.equal(authorizeReply.pushes[3].method, "mining.notify");
        assert.equal(authorizeReply.pushes[3].params[6], expectedShareTarget.toString());
        assert.equal(miner.last_diff, 1);

        const thirdTemplate = createBaseTemplate({
            coin: "ERG",
            port: ERG_PORT,
            idHash: "erg-template-push-3",
            height: 303
        });
        thirdTemplate.difficulty = networkDifficulty;
        runtime.setTemplate(thirdTemplate);

        assert.equal(authorizeReply.pushes.length, 5);
        assert.equal(authorizeReply.pushes[4].method, "mining.notify");
        assert.equal(authorizeReply.pushes[4].params[6], (global.coinFuncs.baseDiff() / 80000000n).toString());
        assert.equal(miner.last_diff, 1);
    } finally {
        await runtime.stop();
    }
});

test("erg keeps identity difficulty and the final target for NBMiner", async () => {
    const { runtime } = await startHarness({ includeErg: true });
    const socket = {};
    const networkDifficulty = 100000000000;

    try {
        runtime.getState().activeBlockTemplates.ERG.hash = "34".repeat(32);
        runtime.getState().activeBlockTemplates.ERG.difficulty = networkDifficulty;
        invokePoolMethod({
            socket,
            id: 116,
            method: "mining.subscribe",
            params: ["NBMiner/42.3"],
            portData: global.config.ports[1]
        });

        const authorizeReply = invokePoolMethod({
            socket,
            id: 117,
            method: "mining.authorize",
            params: [ETH_WALLET, "nbminer-worker~autolykos2"],
            portData: global.config.ports[1]
        });
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const ergJob = miner.validJobs.toarray().find((job) => job.coin === "ERG");
        const expectedShareTarget = (global.coinFuncs.baseDiff() / BigInt(Math.floor(ergJob.difficulty))).toString();

        assert.deepEqual(authorizeReply.pushes[0], {
            method: "mining.set_difficulty",
            params: [1]
        });
        assert.equal(authorizeReply.pushes[1].params[6], expectedShareTarget);
        assert.equal(authorizeReply.pushes[1].params.length, 9);
        assert.equal(miner.last_diff, 1);
    } finally {
        await runtime.stop();
    }
});

test("erg keeps identity difficulty and the final target for NiceHash", async () => {
    const { runtime } = await startHarness({ includeErg: true });
    const socket = {};
    const networkDifficulty = 100000000000;

    try {
        runtime.getState().activeBlockTemplates.ERG.hash = "34".repeat(32);
        runtime.getState().activeBlockTemplates.ERG.difficulty = networkDifficulty;
        invokePoolMethod({
            socket,
            id: 118,
            method: "mining.subscribe",
            params: ["NiceHash/1.0.0"],
            portData: global.config.ports[1]
        });

        const authorizeReply = invokePoolMethod({
            socket,
            id: 119,
            method: "mining.authorize",
            params: [ETH_WALLET, "nicehash-worker~autolykos2"],
            portData: global.config.ports[1]
        });
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const ergJob = miner.validJobs.toarray().find((job) => job.coin === "ERG");
        const expectedShareTarget = (global.coinFuncs.baseDiff() / BigInt(Math.floor(ergJob.difficulty))).toString();

        assert.deepEqual(authorizeReply.pushes[0], {
            method: "mining.set_difficulty",
            params: [1],
            id: null
        });
        assert.equal(authorizeReply.pushes[1].method, "mining.notify");
        assert.equal(authorizeReply.pushes[1].id, null);
        assert.equal(authorizeReply.pushes[1].params[6], expectedShareTarget);
        assert.equal(authorizeReply.pushes[1].params.length, 9);
        assert.equal(miner.last_diff, 1);

        const nextTemplate = createBaseTemplate({
            coin: "ERG",
            port: ERG_PORT,
            idHash: "nicehash-erg-template-push-2",
            height: 302
        });
        nextTemplate.difficulty = networkDifficulty;
        runtime.setTemplate(nextTemplate);

        assert.equal(authorizeReply.pushes.length, 3);
        assert.equal(authorizeReply.pushes[2].method, "mining.notify");
        assert.equal(authorizeReply.pushes[2].id, null);
        assert.equal(authorizeReply.pushes[2].params.length, 9);
    } finally {
        await runtime.stop();
    }
});

test("eth and erg job pushes share and restore the client's current stratum difficulty", () => {
    const ethPool = global.coinFuncs.getPoolSettings(8545);
    const ergPool = global.coinFuncs.getPoolSettings(9053);
    const pushes = [];
    const miner = {
        last_diff: 2,
        pushMessage(message) { pushes.push(message); }
    };
    const ergJob = ergPool.buildJobPayload({
        blockTemplate: { difficulty: 400, hash: "34".repeat(32), height: 301 },
        coinDiff: 100,
        coinFuncs: global.coinFuncs,
        miner,
        newJob: { id: "erg-job" },
        toBigInt: BigInt
    });

    ergPool.pushJob({ miner, job: ergJob, params: { algo_name: "autolykos2" } });
    assert.deepEqual(pushes.map((message) => [message.method, message.params]), [
        ["mining.set_difficulty", [1]],
        ["mining.notify", ergJob]
    ]);
    assert.equal(miner.last_diff, 1);

    pushes.length = 0;
    ethPool.pushJob({
        miner,
        job: ["eth-job", "11".repeat(32), "22".repeat(32), true, 3 * 0x100000000],
        params: { algo_name: "ethash" }
    });
    assert.deepEqual(pushes.map((message) => [message.method, message.params]), [
        ["mining.set_difficulty", [3]],
        ["mining.notify", ["eth-job", "11".repeat(32), "22".repeat(32), true]]
    ]);
    assert.equal(miner.last_diff, 3);
});

test("ethereum-stratum subscribe omits nonce suffix size for nicehash-style clients", async () => {
    const { runtime } = await startHarness();
    const socket = {};

    try {
        const subscribeReply = invokePoolMethod({
            socket,
            id: 109,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0", "EthereumStratum/1.0.0"],
            portData: global.config.ports[1]
        });

        assert.equal(subscribeReply.replies[0].error, null);
        assert.equal(subscribeReply.replies[0].result.length, 2);
        assert.equal(subscribeReply.replies[0].result[0][2], "EthereumStratum/1.0.0");
        assert.equal(/^[0-9a-f]+$/.test(subscribeReply.replies[0].result[1]), true);
    } finally {
        await runtime.stop();
    }
});

test("eth-style keepalived requests stay bound to the authenticated socket", async () => {
    const { runtime } = await startHarness();
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const socket = {};

    try {
        global.coinFuncs.portBlobType = function patchedPortBlobType(port) {
            if (port === ETH_PORT) return 102;
            return originalPortBlobType.call(this, port);
        };

        invokePoolMethod({
            socket,
            id: 112,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });

        invokePoolMethod({
            socket,
            id: 113,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-style-keepalived"],
            portData: global.config.ports[1]
        });

        const keepaliveReply = invokePoolMethod({
            socket,
            id: 114,
            method: "keepalived",
            params: { id: "eth.nicehash.connection" },
            portData: global.config.ports[1]
        });

        assert.deepEqual(keepaliveReply.replies, [{ error: null, result: { status: "KEEPALIVED" } }]);
    } finally {
        global.coinFuncs.portBlobType = originalPortBlobType;
        await runtime.stop();
    }
});

test("eth-style direct miners accept submits with a full nonce that already includes the assigned extranonce", async () => {
    const { runtime, database } = await startHarness();
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const originalSlowHashBuff = global.coinFuncs.slowHashBuff;
    const socket = {};
    let observedNonce = null;

    try {
        global.coinFuncs.portBlobType = function patchedPortBlobType(port) {
            if (port === ETH_PORT) return 102;
            return originalPortBlobType.call(this, port);
        };
        global.coinFuncs.slowHashBuff = function patchedSlowHashBuff(buffer, blockTemplate, nonce, mixhash) {
            if (blockTemplate.port === ETH_PORT) {
                observedNonce = nonce;
                return [Buffer.from("ff".repeat(32), "hex"), Buffer.from("cd".repeat(32), "hex")];
            }
            return originalSlowHashBuff.call(this, buffer, blockTemplate, nonce, mixhash);
        };

        const subscribeReply = invokePoolMethod({
            socket,
            id: 114,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });
        const extraNonce = subscribeReply.replies[0].result[1];

        const authorizeReply = invokePoolMethod({
            socket,
            id: 115,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-style-full-nonce"],
            portData: global.config.ports[1]
        });
        const state = runtime.getState();
        const miner = state.activeMiners.get(socket.miner_id);
        const notifyPush = authorizeReply.pushes.find((message) => message.method === "mining.notify");
        const job = miner.validJobs.toarray().find((entry) => entry.id === notifyPush.params[0]);
        job.difficulty = 1;
        job.rewarded_difficulty = 1;
        job.rewarded_difficulty2 = 1;
        job.norm_diff = 1;
        state.activeBlockTemplates.ETH.hash = "34".repeat(32);
        state.activeBlockTemplates.ETH.difficulty = 1000;

        const submitReply = invokePoolMethod({
            socket,
            id: 116,
            method: "mining.submit",
            params: [
                ETH_WALLET,
                notifyPush.params[0],
                `0x${extraNonce}000000000001`,
                `0x${"11".repeat(32)}`,
                `0x${"22".repeat(32)}`
            ],
            portData: global.config.ports[1]
        });

        await flushShareAccumulator(() => database.shares.length === 1);
        assert.deepEqual(submitReply.replies, [{ error: null, result: true }]);
        assert.equal(observedNonce, `${extraNonce}000000000001`);
        assert.equal(database.invalidShares.length, 0);
        assert.equal(database.shares.length, 1);
        assert.equal(database.shares[0].payload.paymentAddress, ETH_WALLET);
    } finally {
        global.coinFuncs.portBlobType = originalPortBlobType;
        global.coinFuncs.slowHashBuff = originalSlowHashBuff;
        await runtime.stop();
    }
});

test("eth-style direct miners still accept submits that provide only the nonce suffix", async () => {
    const { runtime, database } = await startHarness();
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const originalSlowHashBuff = global.coinFuncs.slowHashBuff;
    const socket = {};
    let observedNonce = null;

    try {
        global.coinFuncs.portBlobType = function patchedPortBlobType(port) {
            if (port === ETH_PORT) return 102;
            return originalPortBlobType.call(this, port);
        };
        global.coinFuncs.slowHashBuff = function patchedSlowHashBuff(buffer, blockTemplate, nonce, mixhash) {
            if (blockTemplate.port === ETH_PORT) {
                observedNonce = nonce;
                return [Buffer.from("ff".repeat(32), "hex"), Buffer.from("cd".repeat(32), "hex")];
            }
            return originalSlowHashBuff.call(this, buffer, blockTemplate, nonce, mixhash);
        };

        const subscribeReply = invokePoolMethod({
            socket,
            id: 117,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });
        const extraNonce = subscribeReply.replies[0].result[1];

        const authorizeReply = invokePoolMethod({
            socket,
            id: 118,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-style-suffix-nonce"],
            portData: global.config.ports[1]
        });
        const state = runtime.getState();
        const miner = state.activeMiners.get(socket.miner_id);
        const notifyPush = authorizeReply.pushes.find((message) => message.method === "mining.notify");
        const job = miner.validJobs.toarray().find((entry) => entry.id === notifyPush.params[0]);
        job.difficulty = 1;
        job.rewarded_difficulty = 1;
        job.rewarded_difficulty2 = 1;
        job.norm_diff = 1;
        state.activeBlockTemplates.ETH.hash = "34".repeat(32);
        state.activeBlockTemplates.ETH.difficulty = 1000;

        const submitReply = invokePoolMethod({
            socket,
            id: 119,
            method: "mining.submit",
            params: [
                ETH_WALLET,
                notifyPush.params[0],
                "0x000000000001",
                `0x${"11".repeat(32)}`,
                `0x${"22".repeat(32)}`
            ],
            portData: global.config.ports[1]
        });

        await flushShareAccumulator(() => database.shares.length === 1);
        assert.deepEqual(submitReply.replies, [{ error: null, result: true }]);
        assert.equal(observedNonce, `${extraNonce}000000000001`);
        assert.equal(database.invalidShares.length, 0);
        assert.equal(database.shares.length, 1);
    } finally {
        global.coinFuncs.portBlobType = originalPortBlobType;
        global.coinFuncs.slowHashBuff = originalSlowHashBuff;
        await runtime.stop();
    }
});

test("eth-style direct miners accept a nonce suffix submitted in uppercase hex", async () => {
    const { runtime, database } = await startHarness();
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const originalSlowHashBuff = global.coinFuncs.slowHashBuff;
    const socket = {};
    let observedNonce = null;

    try {
        global.coinFuncs.portBlobType = function patchedPortBlobType(port) {
            if (port === ETH_PORT) return 102;
            return originalPortBlobType.call(this, port);
        };
        global.coinFuncs.slowHashBuff = function patchedSlowHashBuff(buffer, blockTemplate, nonce, mixhash) {
            if (blockTemplate.port === ETH_PORT) {
                observedNonce = nonce;
                return [Buffer.from("ff".repeat(32), "hex"), Buffer.from("cd".repeat(32), "hex")];
            }
            return originalSlowHashBuff.call(this, buffer, blockTemplate, nonce, mixhash);
        };

        const subscribeReply = invokePoolMethod({
            socket,
            id: 217,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });
        const extraNonce = subscribeReply.replies[0].result[1];

        const authorizeReply = invokePoolMethod({
            socket,
            id: 218,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-style-suffix-nonce-upper"],
            portData: global.config.ports[1]
        });
        const state = runtime.getState();
        const miner = state.activeMiners.get(socket.miner_id);
        const notifyPush = authorizeReply.pushes.find((message) => message.method === "mining.notify");
        const job = miner.validJobs.toarray().find((entry) => entry.id === notifyPush.params[0]);
        job.difficulty = 1;
        job.rewarded_difficulty = 1;
        job.rewarded_difficulty2 = 1;
        job.norm_diff = 1;
        state.activeBlockTemplates.ETH.hash = "34".repeat(32);
        state.activeBlockTemplates.ETH.difficulty = 1000;

        // Uppercase hex suffix must be lowercased like a full nonce, or it fails the
        // lowercase-only nonce check and the valid share is wrongly rejected.
        const submitReply = invokePoolMethod({
            socket,
            id: 219,
            method: "mining.submit",
            params: [
                ETH_WALLET,
                notifyPush.params[0],
                "0x0000000000AB",
                `0x${"11".repeat(32)}`,
                `0x${"22".repeat(32)}`
            ],
            portData: global.config.ports[1]
        });

        await flushShareAccumulator(() => database.shares.length === 1);
        assert.deepEqual(submitReply.replies, [{ error: null, result: true }]);
        assert.equal(observedNonce, `${extraNonce}0000000000ab`);
        assert.equal(database.invalidShares.length, 0);
        assert.equal(database.shares.length, 1);
    } finally {
        global.coinFuncs.portBlobType = originalPortBlobType;
        global.coinFuncs.slowHashBuff = originalSlowHashBuff;
        await runtime.stop();
    }
});

test("eth-style direct miners reject full nonces that do not start with the subscribe extranonce", async () => {
    const { runtime, database } = await startHarness({ freeEthExtranonces: [0xff7e] });
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const originalSlowHashBuff = global.coinFuncs.slowHashBuff;
    const socket = {};
    let observedNonce = null;

    try {
        global.coinFuncs.portBlobType = function patchedPortBlobType(port) {
            if (port === ETH_PORT) return 102;
            return originalPortBlobType.call(this, port);
        };
        global.coinFuncs.slowHashBuff = function patchedSlowHashBuff(buffer, blockTemplate, nonce, mixhash) {
            if (blockTemplate.port === ETH_PORT) {
                observedNonce = nonce;
                return [Buffer.from("ff".repeat(32), "hex"), Buffer.from("cd".repeat(32), "hex")];
            }
            return originalSlowHashBuff.call(this, buffer, blockTemplate, nonce, mixhash);
        };

        const subscribeReply = invokePoolMethod({
            socket,
            id: 120,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });
        const extraNonce = subscribeReply.replies[0].result[1];
        assert.equal(extraNonce, "ff7e");

        const authorizeReply = invokePoolMethod({
            socket,
            id: 121,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-style-live-full-nonce"],
            portData: global.config.ports[1]
        });
        const state = runtime.getState();
        const miner = state.activeMiners.get(socket.miner_id);
        const notifyPush = authorizeReply.pushes.find((message) => message.method === "mining.notify");
        const job = miner.validJobs.toarray().find((entry) => entry.id === notifyPush.params[0]);
        job.difficulty = 1;
        job.rewarded_difficulty = 1;
        job.rewarded_difficulty2 = 1;
        job.norm_diff = 1;
        state.activeBlockTemplates.ETH.hash = "34".repeat(32);
        state.activeBlockTemplates.ETH.difficulty = 1000;

        // Captured from SRBMiner 3.2.5 against sg.moneroocean.stream:10001.
        const liveCapturedNonce = "0f34211f05a0f09a";
        assert.equal(liveCapturedNonce.startsWith(extraNonce), false);

        const submitReply = invokePoolMethod({
            socket,
            id: 122,
            method: "mining.submit",
            params: [
                ETH_WALLET,
                notifyPush.params[0],
                `0x${liveCapturedNonce}`,
                `0x${"11".repeat(32)}`,
                `0x${"22".repeat(32)}`
            ],
            portData: global.config.ports[1]
        });

        await flushShareAccumulator(() => database.invalidShares.length === 1);
        assert.deepEqual(submitReply.replies, [{ error: "Duplicate share", result: undefined }]);
        assert.equal(database.invalidShares.length, 1);
        assert.equal(database.shares.length, 0);
        assert.equal(observedNonce, null);
    } finally {
        global.coinFuncs.portBlobType = originalPortBlobType;
        global.coinFuncs.slowHashBuff = originalSlowHashBuff;
        await runtime.stop();
    }
});

test("eth-style template refresh sends mining.notify without repeating mining.set_difficulty when diff is unchanged", async () => {
    const { runtime } = await startHarness();
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const socket = {};

    try {
        global.coinFuncs.portBlobType = function patchedPortBlobType(port) {
            if (port === ETH_PORT) return 102;
            return originalPortBlobType.call(this, port);
        };

        invokePoolMethod({
            socket,
            id: 112,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });

        const authorizeReply = invokePoolMethod({
            socket,
            id: 113,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-style-refresh"],
            portData: global.config.ports[1]
        });

        assert.equal(authorizeReply.pushes.length, 2);

        runtime.setTemplate(createBaseTemplate({
            coin: "ETH",
            port: ETH_PORT,
            idHash: "eth-template-push-2",
            height: 250
        }));

        assert.equal(authorizeReply.pushes.length, 3);
        assert.equal(authorizeReply.pushes[2].method, "mining.notify");
        assert.equal(authorizeReply.pushes[2].id, null);
    } finally {
        global.coinFuncs.portBlobType = originalPortBlobType;
        await runtime.stop();
    }
});

test("native getjob switches families with prefix metadata before the first family job", async () => {
    const { runtime } = await startHarness();
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const socket = {};

    try {
        global.coinFuncs.portBlobType = function patchedPortBlobType(port) {
            if (port === ETH_PORT) return 102;
            return originalPortBlobType.call(this, port);
        };

        const loginReply = invokePoolMethod({
            socket,
            id: 123,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-native-family-switch",
                extensions: ["mo-native"],
                algo: ["rx/0"],
                "algo-perf": { "rx/0": 1 }
            }
        });
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        assert.equal(loginReply.replies[0].error, null);
        assert.equal(loginReply.replies[0].result.algo, "rx/0");
        assert.equal(loginReply.pushes.length, 0);

        const getjobReply = invokePoolMethod({
            socket,
            id: 124,
            method: "getjob",
            params: {
                id: socket.miner_id,
                algo: ["ethash"],
                "algo-perf": { ethash: 1 },
                "algo-min-time": 0
            }
        });
        const result = getjobReply.replies[0].result;

        assert.equal(getjobReply.replies[0].error, null);
        assert.equal(result.id, miner.id);
        assert.equal(result.algo, "ethash");
        assert.equal(result.extra_nonce, miner.eth_extranonce);
        assert.equal(Object.prototype.hasOwnProperty.call(result, "job"), false);
        assert.equal(getjobReply.pushes.length, 0);
        assert.deepEqual(loginReply.pushes.map((message) => message.method), [
            "mining.set_extranonce",
            "mining.set_difficulty",
            "mining.notify"
        ]);
        assert.deepEqual(loginReply.pushes[0], {
            method: "mining.set_extranonce",
            params: [miner.eth_extranonce, 6],
            algo: "ethash"
        });
        assert.equal(loginReply.pushes[1].algo, "ethash");
        assert.equal(loginReply.pushes[2].algo, "ethash");
        assert.equal(miner.curr_coin, "ETH");
    } finally {
        global.coinFuncs.portBlobType = originalPortBlobType;
        await runtime.stop();
    }
});

test("native ETH to ERG to ETH switches resend equal-valued family controls", async () => {
    const { runtime } = await startHarness({ includeErg: true });
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const socket = {};

    try {
        global.coinFuncs.portBlobType = function patchedPortBlobType(port) {
            if (port === ETH_PORT) return 102;
            return originalPortBlobType.call(this, port);
        };

        const loginReply = invokePoolMethod({
            socket,
            id: 127,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-native-equal-controls",
                extensions: ["mo-native"],
                algo: ["ethash"],
                "algo-perf": { ethash: 1 }
            },
            portData: global.config.ports[1]
        });
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const ethDifficulty = loginReply.pushes.find((message) => message.method === "mining.set_difficulty").params[0];

        miner.last_diff = 1;
        const ergReply = invokePoolMethod({
            socket,
            id: 128,
            method: "getjob",
            params: {
                id: socket.miner_id,
                algo: ["autolykos2"],
                "algo-perf": { autolykos2: 1 },
                "algo-min-time": 0
            }
        });
        assert.equal(ergReply.replies[0].error, null);
        assert.equal(ergReply.replies[0].result.algo, "autolykos2");

        const ergControls = loginReply.pushes.slice(3);
        assert.deepEqual(ergControls.map((message) => message.method), [
            "mining.set_extranonce",
            "mining.set_difficulty",
            "mining.notify"
        ]);
        assert.equal(ergControls[1].params[0], 1);
        assert.equal(ergControls[1].algo, "autolykos2");
        assert.equal(ergControls[2].algo, "autolykos2");

        miner.last_diff = ethDifficulty;
        const ethReply = invokePoolMethod({
            socket,
            id: 129,
            method: "getjob",
            params: {
                id: socket.miner_id,
                algo: ["ethash"],
                "algo-perf": { ethash: 1 },
                "algo-min-time": 0
            }
        });
        assert.equal(ethReply.replies[0].error, null);
        assert.equal(ethReply.replies[0].result.algo, "ethash");

        const ethControls = loginReply.pushes.slice(6);
        assert.deepEqual(ethControls.map((message) => message.method), [
            "mining.set_extranonce",
            "mining.set_difficulty",
            "mining.notify"
        ]);
        assert.equal(ethControls[1].params[0], ethDifficulty);
        assert.equal(ethControls[1].algo, "ethash");
        assert.equal(ethControls[2].algo, "ethash");
    } finally {
        global.coinFuncs.portBlobType = originalPortBlobType;
        await runtime.stop();
    }
});

test("native hashless Eth submits still use the existing profile verifier", async () => {
    const { runtime, database } = await startHarness();
    const originalPortBlobType = global.coinFuncs.portBlobType;
    const originalSlowHashBuffAsync = global.coinFuncs.slowHashBuffAsync;
    const socket = {};
    let verifierCalls = 0;

    try {
        global.coinFuncs.portBlobType = function patchedPortBlobType(port) {
            if (port === ETH_PORT) return 102;
            return originalPortBlobType.call(this, port);
        };
        runtime.getState().activeBlockTemplates.ETH.hash = "34".repeat(32);
        global.coinFuncs.slowHashBuffAsync = function countedSlowHashBuffAsync(...args) {
            verifierCalls += 1;
            const callback = args[3];
            const verifierArgs = args.slice();
            verifierArgs[3] = function reportVerifierUnavailable() {
                callback(null, "test-verifier-timeout");
            };
            return originalSlowHashBuffAsync.apply(this, verifierArgs);
        };

        const loginReply = invokePoolMethod({
            socket,
            id: 125,
            method: "login",
            params: {
                login: ETH_WALLET,
                pass: "worker-native-hashless-submit",
                extensions: ["mo-native", "submit-result"],
                algo: ["ethash"],
                "algo-perf": { ethash: 1 }
            },
            portData: global.config.ports[1]
        });
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const notifyPush = loginReply.pushes.find((message) => message.method === "mining.notify");

        const submitReply = invokePoolMethod({
            socket,
            id: 126,
            method: "mining.submit",
            params: [
                ETH_WALLET,
                notifyPush.params[0],
                `0x${miner.eth_extranonce}000000000001`
            ],
            portData: global.config.ports[1]
        });

        assert.deepEqual(submitReply.replies, [{ error: "Throttled down share submission (please increase difficulty)", result: undefined }]);
        assert.equal(verifierCalls, 1);
        assert.equal(database.invalidShares.length, 0);
        assert.equal(database.shares.length, 0);
    } finally {
        global.coinFuncs.portBlobType = originalPortBlobType;
        global.coinFuncs.slowHashBuffAsync = originalSlowHashBuffAsync;
        await runtime.stop();
    }
});
});
