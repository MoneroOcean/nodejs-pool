"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");

const {
    MAIN_PORT,
    ETH_PORT,
    ERG_PORT,
    MAIN_WALLET,
    ETH_WALLET,
    VALID_RESULT,
    JsonLineClient,
    startHarness,
    flushTimers,
    invokePoolMethod,
    createBaseTemplate
} = require("../common/harness.js");

test.describe("pool protocol: eth session", { concurrency: false }, () => {
test("the same socket cannot login twice", async () => {
    const { runtime } = await startHarness();
    const socket = {};

    try {
        const first = invokePoolMethod({
            socket,
            id: 1,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-first"
            }
        });

        assert.equal(first.finals.length, 0);
        assert.equal(first.replies.length, 1);
        assert.equal(first.replies[0].error, null);
        assert.equal(first.replies[0].result.status, "OK");
        assert.ok(socket.miner_id);

        const second = invokePoolMethod({
            socket,
            id: 2,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-second"
            }
        });

        assert.equal(second.replies.length, 0);
        assert.deepEqual(second.finals, [{ error: "No double login is allowed", timeout: undefined }]);
    } finally {
        await runtime.stop();
    }
});

test("mining.authorize on a generic eth-style port falls back instead of crashing", async () => {
    const { runtime } = await startHarness();
    const socket = {};

    try {
        const authorizeReply = invokePoolMethod({
            socket,
            id: 9,
            method: "mining.authorize",
            params: [ETH_WALLET, "worker-generic-port~autolykos2"],
            portData: { port: 20001, difficulty: 1, portType: "pplns" }
        });

        assert.deepEqual(authorizeReply.replies, [{ error: null, result: true }]);
        assert.equal(authorizeReply.finals.length, 0);
    } finally {
        await runtime.stop();
    }
});

test("malformed submit nonces are rejected and recorded as invalid shares", async () => {
    const { runtime, database } = await startHarness();
    const socket = {};

    try {
        const loginReply = invokePoolMethod({
            socket,
            id: 10,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-malformed"
            }
        });
        const jobId = loginReply.replies[0].result.job.job_id;

        const submitReply = invokePoolMethod({
            socket,
            id: 11,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: jobId,
                nonce: "not-a-nonce",
                result: VALID_RESULT
            }
        });

        assert.deepEqual(submitReply.replies, [{ error: "Duplicate share", result: undefined }]);
        assert.equal(submitReply.finals.length, 0);
        assert.equal(database.invalidShares.length, 1);
    } finally {
        await runtime.stop();
    }
});

test("authenticated submit without params is rejected before share handling", async () => {
    const { runtime } = await startHarness();
    const socket = {};

    try {
        invokePoolMethod({
            socket,
            id: 12,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-submit-no-params"
            }
        });

        const submitReply = invokePoolMethod({
            socket,
            id: 13,
            method: "submit",
            params: null
        });

        assert.equal(submitReply.replies.length, 0);
        assert.deepEqual(submitReply.finals, [{ error: "No params specified", timeout: undefined }]);
    } finally {
        await runtime.stop();
    }
});

test("authenticated submit with a missing job id is rejected", async () => {
    const { runtime } = await startHarness();
    const socket = {};

    try {
        invokePoolMethod({
            socket,
            id: 14,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-submit-missing-job"
            }
        });

        const submitReply = invokePoolMethod({
            socket,
            id: 15,
            method: "submit",
            params: {
                id: socket.miner_id,
                nonce: "0000000b",
                result: VALID_RESULT
            }
        });

        assert.deepEqual(submitReply.replies, [{ error: "Invalid job id", result: undefined }]);
        assert.equal(submitReply.finals.length, 0);
    } finally {
        await runtime.stop();
    }
});

test("shares for jobs that have fallen out of the template history are rejected as expired", async () => {
    const { runtime, database } = await startHarness();
    const socket = {};

    try {
        const loginReply = invokePoolMethod({
            socket,
            id: 20,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "worker-expired"
            }
        });
        const originalJobId = loginReply.replies[0].result.job.job_id;
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const originalJob = miner.validJobs.toarray().find((job) => job.id === originalJobId);

        for (let height = 102; height <= 113; height += 1) {
            runtime.setTemplate(createBaseTemplate({
                coin: "",
                port: MAIN_PORT,
                idHash: `main-template-${height}`,
                height
            }));
        }

        miner.validJobs.enq(originalJob);

        const submitReply = invokePoolMethod({
            socket,
            id: 21,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: originalJobId,
                nonce: "00000005",
                result: VALID_RESULT
            }
        });

        assert.deepEqual(submitReply.replies, [{ error: "Block expired", result: undefined }]);
        assert.equal(database.invalidShares.length, 1);
    } finally {
        await runtime.stop();
    }
});

test("eth subscribe and authorize fail cleanly when no extranonces are available", async () => {
    const { runtime } = await startHarness({ freeEthExtranonces: [] });

    try {
        const subscribeReply = invokePoolMethod({
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });
        assert.equal(subscribeReply.replies.length, 0);
        assert.deepEqual(subscribeReply.finals, [{
            error: "Not enough extranonces. Switch to other pool node.",
            timeout: undefined
        }]);

        const authorizeReply = invokePoolMethod({
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-worker"],
            portData: global.config.ports[1]
        });
        assert.equal(authorizeReply.replies.length, 0);
        assert.deepEqual(authorizeReply.finals, [{
            error: "Not enough extranonces. Switch to other pool node.",
            timeout: undefined
        }]);
    } finally {
        await runtime.stop();
    }
});

test("extranonce exhaustion notifications are rate-limited", async () => {
    const { runtime } = await startHarness({ freeEthExtranonces: [] });
    const originalNow = Date.now;
    const originalCooldown = global.config.pool.ethExtranonceOverflowNotifyCooldown;
    let fakeNow = 1000;

    try {
        Date.now = () => fakeNow;
        global.config.pool.ethExtranonceOverflowNotifyCooldown = 60;

        const firstAuthorize = invokePoolMethod({
            socket: {},
            id: 760,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-overflow-one"],
            portData: global.config.ports[1]
        });
        assert.deepEqual(firstAuthorize.finals, [{
            error: "Not enough extranonces. Switch to other pool node.",
            timeout: undefined
        }]);
        assert.equal(global.support.emails.length, 1);

        fakeNow += 1000;
        const secondAuthorize = invokePoolMethod({
            socket: {},
            id: 761,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-overflow-two"],
            portData: global.config.ports[1]
        });
        assert.deepEqual(secondAuthorize.finals, [{
            error: "Not enough extranonces. Switch to other pool node.",
            timeout: undefined
        }]);
        assert.equal(global.support.emails.length, 1);

        fakeNow += 60000;
        const thirdAuthorize = invokePoolMethod({
            socket: {},
            id: 762,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-overflow-three"],
            portData: global.config.ports[1]
        });
        assert.deepEqual(thirdAuthorize.finals, [{
            error: "Not enough extranonces. Switch to other pool node.",
            timeout: undefined
        }]);
        assert.equal(global.support.emails.length, 2);
    } finally {
        Date.now = originalNow;
        global.config.pool.ethExtranonceOverflowNotifyCooldown = originalCooldown;
        await runtime.stop();
    }
});

test("eth submit sent before authorize is rejected as unauthenticated", async () => {
    const { runtime } = await startHarness();
    const socket = {};

    try {
        const subscribeReply = invokePoolMethod({
            socket,
            id: 52,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });
        assert.equal(subscribeReply.replies[0].error, null);
        assert.equal(subscribeReply.finals.length, 0);

        const submitReply = invokePoolMethod({
            socket,
            id: 53,
            method: "mining.submit",
            params: [
                ETH_WALLET,
                "missing-job",
                "0x0000000000000001",
                `0x${"00".repeat(32)}`,
                `0x${"ab".repeat(32)}`
            ],
            portData: global.config.ports[1]
        });

        assert.equal(submitReply.replies.length, 0);
        assert.deepEqual(submitReply.finals, [{ error: "Unauthenticated", timeout: undefined }]);
    } finally {
        await runtime.stop();
    }
});

test("eth sockets cannot authorize twice on the same connection", async () => {
    const { runtime } = await startHarness();
    const socket = {};

    try {
        const subscribeReply = invokePoolMethod({
            socket,
            id: 54,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });
        assert.equal(subscribeReply.replies[0].error, null);

        const firstAuthorize = invokePoolMethod({
            socket,
            id: 55,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-worker-one"],
            portData: global.config.ports[1]
        });
        assert.deepEqual(firstAuthorize.replies, [{ error: null, result: true }]);

        const secondAuthorize = invokePoolMethod({
            socket,
            id: 56,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-worker-two"],
            portData: global.config.ports[1]
        });

        assert.equal(secondAuthorize.replies.length, 0);
        assert.deepEqual(secondAuthorize.finals, [{ error: "No double login is allowed", timeout: undefined }]);
    } finally {
        await runtime.stop();
    }
});

test("closing an eth stratum socket releases its extranonce for reuse", async () => {
    const { runtime } = await startHarness({ freeEthExtranonces: [7] });
    const firstClient = new JsonLineClient(ETH_PORT);
    const secondClient = new JsonLineClient(ETH_PORT);

    try {
        await firstClient.connect();
        const firstSubscribe = await firstClient.request({
            id: 50,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"]
        });
        assert.equal(firstSubscribe.error, null);
        const extranonce = firstSubscribe.result[1];

        await firstClient.close();
        await flushTimers();

        await secondClient.connect();
        const secondSubscribe = await secondClient.request({
            id: 51,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"]
        });
        assert.equal(secondSubscribe.error, null);
        assert.equal(secondSubscribe.result[1], extranonce);
    } finally {
        await firstClient.close();
        await secondClient.close();
        await runtime.stop();
    }
});

test("eth subscribe reserves unique extranonces before authorize", async () => {
    const { runtime } = await startHarness({ freeEthExtranonces: [7, 8] });
    const victimSocket = {};
    const attackerSocket = {};

    try {
        const victimSubscribe = invokePoolMethod({
            socket: victimSocket,
            id: 57,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });
        const attackerSubscribe = invokePoolMethod({
            socket: attackerSocket,
            id: 58,
            method: "mining.subscribe",
            params: ["HarnessEthMiner/1.0"],
            portData: global.config.ports[1]
        });

        assert.equal(victimSubscribe.replies[0].error, null);
        assert.equal(attackerSubscribe.replies[0].error, null);
        assert.notEqual(victimSubscribe.replies[0].result[1], attackerSubscribe.replies[0].result[1]);
        assert.equal(victimSubscribe.replies[0].result[1], "0007");
        assert.equal(attackerSubscribe.replies[0].result[1], "0008");
        assert.equal(victimSocket.eth_extranonce_preview_id, 7);
        assert.equal(attackerSocket.eth_extranonce_preview_id, 8);
        assert.equal(victimSocket.eth_extranonce_id, undefined);
        assert.equal(attackerSocket.eth_extranonce_id, undefined);

        const attackerAuthorize = invokePoolMethod({
            socket: attackerSocket,
            id: 59,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-worker-attacker"],
            portData: global.config.ports[1]
        });
        const victimAuthorize = invokePoolMethod({
            socket: victimSocket,
            id: 60,
            method: "mining.authorize",
            params: [ETH_WALLET, "eth-worker-victim"],
            portData: global.config.ports[1]
        });

        assert.deepEqual(attackerAuthorize.replies, [{ error: null, result: true }]);
        assert.deepEqual(victimAuthorize.replies, [{ error: null, result: true }]);
        assert.equal(attackerSocket.eth_extranonce_preview_id, undefined);
        assert.equal(victimSocket.eth_extranonce_preview_id, undefined);
        assert.equal(attackerSocket.eth_extranonce_id, 8);
        assert.equal(victimSocket.eth_extranonce_id, 7);
        assert.equal(runtime.getState().activeMiners.get(attackerSocket.miner_id).eth_extranonce, "0008");
        assert.equal(runtime.getState().activeMiners.get(victimSocket.miner_id).eth_extranonce, "0007");
    } finally {
        await runtime.stop();
    }
});

test("non-mo-native miners starting on XMR stay on XMR and cannot bypass shared-nonce extranonce prefix checks", async () => {
    const { runtime, database } = await startHarness({
        uniqueWorkerId: 5,
        uniqueWorkerIdBits: 4,
        coinHashFactors: { ERG: 1 },
        templates: [
            createBaseTemplate({ coin: "", port: MAIN_PORT, height: 100, difficulty: 1000000 }),
            {
                coin: "ERG",
                port: ERG_PORT,
                height: 200,
                difficulty: 1000000000000,
                hash: "aa".repeat(32),
                hash2: "bb".repeat(32),
                coinHashFactor: 1,
                isHashFactorChange: false
            }
        ]
    });
    const origSlowHashBuffAsync = global.coinFuncs.slowHashBuffAsync;
    global.coinFuncs.slowHashBuffAsync = function (_blob, _bt, _wallet, cb) {
        // Difficulty ~4.29e9: above ERG share diff (~4.29e7) and below blockTemplate.difficulty (1e12).
        cb([Buffer.alloc(32, 0), Buffer.from(`00000000${"ff".repeat(28)}`, "hex")]);
    };

    try {
        // 1. Legacy non-mo-native miner logs in on rx/0 while also advertising autolykos2.
        const legacySocket = {};
        const legacyLogin = invokePoolMethod({
            socket: legacySocket,
            id: 70,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "legacy-switch",
                algo: ["rx/0", "autolykos2"],
                "algo-perf": { "rx/0": 1000, autolykos2: 1 }
            }
        });
        assert.equal(legacyLogin.replies[0].error, null);
        const legacyMiner = runtime.getState().activeMiners.get(legacySocket.miner_id);
        assert.equal(legacyMiner.curr_coin, "");
        assert.equal(legacyMiner.login_completed, true);
        assert.equal(legacyMiner.eth_extranonce, undefined);

        // Even when autolykos2 is reported as much more profitable, selectBestCoin keeps legacy miner on rx/0.
        const legacySwitchWithXmr = invokePoolMethod({
            socket: legacySocket,
            id: 71,
            method: "getjob",
            params: {
                id: legacySocket.miner_id,
                algo: ["rx/0", "autolykos2"],
                "algo-perf": { "rx/0": 1, autolykos2: 1000000 }
            }
        });
        assert.equal(legacySwitchWithXmr.replies[0].error, null);
        assert.equal(legacyMiner.curr_coin, "");
        assert.equal(legacyMiner.validJobs.toarray().some((job) => job.coin === "ERG"), false);

        // Trying to drop rx/0 and switch solely to autolykos2 yields no ERG job.
        const legacyErgOnly = invokePoolMethod({
            socket: legacySocket,
            id: 72,
            method: "getjob",
            params: {
                id: legacySocket.miner_id,
                algo: ["autolykos2"],
                "algo-perf": { autolykos2: 1000000 }
            }
        });
        assert.equal(legacyErgOnly.replies[0].result, undefined);
        assert.equal(legacyMiner.validJobs.toarray().some((job) => job.coin === "ERG"), false);

        // Layer 2: getCoinJob refuses to issue a sharedTemplateNonces job when eth_extranonce is missing or empty.
        const ergParams = {
            bt: runtime.getState().activeBlockTemplates.ERG,
            coinHashFactor: 1,
            algo_name: "autolykos2"
        };
        assert.equal(legacyMiner.getCoinJob("ERG", ergParams), null);
        legacyMiner.eth_extranonce = "";
        assert.equal(legacyMiner.getCoinJob("ERG", ergParams), null);

        // Layer 1: fail closed on submit if a sharedTemplateNonces job somehow lacks a non-empty extraNonce.
        legacyMiner.hasSubmittedValidShare = true;
        const syntheticJob = {
            id: "synthetic-erg-missing-xn",
            coin: "ERG",
            blob_type_num: global.coinFuncs.portBlobType(ERG_PORT),
            blockHash: runtime.getState().activeBlockTemplates.ERG.idHash,
            height: 200,
            difficulty: 42949672.96,
            norm_diff: 42949672.96,
            coinHashFactor: 1,
            hashesPerDifficulty: 1,
            coinDifficultyFactor: 1,
            submissions: new Map(),
            usesProxyNonce: false
        };
        legacyMiner.validJobs.enq(syntheticJob);
        const failClosedUndefined = invokePoolMethod({
            socket: legacySocket,
            id: 73,
            method: "mining.submit",
            params: [MAIN_WALLET, syntheticJob.id, "deadbeef00000001"]
        });
        assert.deepEqual(failClosedUndefined.replies, [{ error: "Duplicate share", result: undefined }]);
        syntheticJob.extraNonce = "";
        const failClosedEmpty = invokePoolMethod({
            socket: legacySocket,
            id: 74,
            method: "mining.submit",
            params: [MAIN_WALLET, syntheticJob.id, "deadbeef00000002"]
        });
        assert.deepEqual(failClosedEmpty.replies, [{ error: "Duplicate share", result: undefined }]);
        assert.equal(runtime.getState().shareStats.normalShares, 0);
        assert.ok(database.invalidShares.length >= 1);

        // 2. mo-native miner starting on XMR CAN switch to ERG, receives eth_extranonce, and enforces its prefix.
        const nativeSocket = {};
        const nativeLogin = invokePoolMethod({
            socket: nativeSocket,
            id: 80,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "native-switch",
                extensions: ["mo-native", "submit-result"],
                algo: ["rx/0", "autolykos2"],
                "algo-perf": { "rx/0": 1000, autolykos2: 1 }
            }
        });
        assert.equal(nativeLogin.replies[0].error, null);
        const nativeMiner = runtime.getState().activeMiners.get(nativeSocket.miner_id);
        assert.equal(nativeMiner.curr_coin, "");
        assert.equal(nativeMiner.eth_extranonce, undefined);

        const nativeSwitch = invokePoolMethod({
            socket: nativeSocket,
            id: 81,
            method: "getjob",
            params: {
                id: nativeSocket.miner_id,
                algo: ["autolykos2"],
                "algo-perf": { autolykos2: 1000000 }
            }
        });
        assert.equal(nativeSwitch.replies[0].error, null);
        assert.equal(nativeMiner.curr_coin, "ERG");
        assert.match(nativeMiner.eth_extranonce, /^[0-9a-f]{4}$/);
        const nativeErgJob = nativeMiner.validJobs.toarray().find((job) => job.coin === "ERG");
        assert.equal(nativeErgJob.extraNonce, nativeMiner.eth_extranonce);

        nativeMiner.hasSubmittedValidShare = true;
        const foreignPrefix = nativeMiner.eth_extranonce === "dead" ? "beef" : "dead";
        const nativeForeignSubmit = invokePoolMethod({
            socket: nativeSocket,
            id: 82,
            method: "mining.submit",
            params: [MAIN_WALLET, nativeErgJob.id, `${foreignPrefix}000000000001`]
        });
        assert.deepEqual(nativeForeignSubmit.replies, [{ error: "Duplicate share", result: undefined }]);

        const nativeValidSubmit = invokePoolMethod({
            socket: nativeSocket,
            id: 83,
            method: "mining.submit",
            params: [MAIN_WALLET, nativeErgJob.id, `${nativeMiner.eth_extranonce}000000000001`]
        });
        assert.deepEqual(nativeValidSubmit.replies, [{ error: null, result: true }]);

        // 3. Direct non-mo-native ERG login still succeeds and enforces its assigned extranonce.
        const directErgSocket = {};
        const directErgLogin = invokePoolMethod({
            socket: directErgSocket,
            id: 90,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "direct-erg-login",
                algo: ["autolykos2"],
                "algo-perf": { autolykos2: 1 }
            }
        });
        assert.equal(directErgLogin.replies[0].error, null);
        assert.match(directErgLogin.replies[0].result.extra_nonce, /^[0-9a-f]{4}$/);
        const directErgMiner = runtime.getState().activeMiners.get(directErgSocket.miner_id);
        assert.equal(directErgMiner.curr_coin, "ERG");
        assert.equal(directErgMiner.login_completed, true);
        assert.equal(directErgMiner.eth_extranonce, directErgLogin.replies[0].result.extra_nonce);
    } finally {
        global.coinFuncs.slowHashBuffAsync = origSlowHashBuffAsync;
        await runtime.stop();
    }
});

test("re-delivering an identical raw RPC template preserves templateSubmissions and blocks replay", async () => {
    const { runtime } = await startHarness({
        uniqueWorkerId: 5,
        uniqueWorkerIdBits: 4,
        coinHashFactors: { ERG: 1 },
        templates: [createBaseTemplate({ coin: "", port: MAIN_PORT, height: 100, difficulty: 1000000 })]
    });
    const origSlowHashBuffAsync = global.coinFuncs.slowHashBuffAsync;
    global.coinFuncs.slowHashBuffAsync = function (_blob, _bt, _wallet, cb) {
        cb([Buffer.alloc(32, 0), Buffer.from(`00000000${"ff".repeat(28)}`, "hex")]);
    };

    try {
        const rawErgTemplate = {
            coin: "ERG",
            port: ERG_PORT,
            height: 200,
            difficulty: 1000000000000,
            hash: "aa".repeat(32),
            hash2: "bb".repeat(32),
            coinHashFactor: 1,
            isHashFactorChange: false
        };
        runtime.setTemplate(rawErgTemplate);

        const socket = {};
        invokePoolMethod({
            socket,
            id: 100,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "replay-same-template",
                extensions: ["mo-native"],
                algo: ["autolykos2"],
                "algo-perf": { autolykos2: 1 }
            }
        });
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const firstJob = miner.validJobs.toarray().find((job) => job.coin === "ERG");
        const nonce = `${miner.eth_extranonce}000000000001`;

        const firstSubmit = invokePoolMethod({
            socket,
            id: 101,
            method: "mining.submit",
            params: [MAIN_WALLET, firstJob.id, nonce]
        });
        assert.deepEqual(firstSubmit.replies, [{ error: null, result: true }]);

        // Re-deliver the exact same raw RPC template (which has no idHash property) with a factor bump.
        const templateBefore = runtime.getState().activeBlockTemplates.ERG;
        runtime.setTemplate({ ...rawErgTemplate, coinHashFactor: 2, isHashFactorChange: true });
        const templateAfter = runtime.getState().activeBlockTemplates.ERG;
        assert.equal(templateAfter, templateBefore);
        assert.equal(templateAfter.coinHashFactor, 2);
        assert.equal(templateAfter.templateSubmissions.has(nonce), true);

        // Request a new job_id on the same template and attempt to replay the already-credited nonce.
        invokePoolMethod({ socket, id: 102, method: "getjob", params: { id: socket.miner_id } });
        const secondJob = miner.validJobs.toarray().at(-1);
        assert.notEqual(secondJob.id, firstJob.id);
        assert.equal(secondJob.blockHash, firstJob.blockHash);
        assert.equal(secondJob.coinHashFactor, 2);

        const replaySubmit = invokePoolMethod({
            socket,
            id: 103,
            method: "mining.submit",
            params: [MAIN_WALLET, secondJob.id, nonce]
        });
        assert.deepEqual(replaySubmit.replies, [{ error: "Duplicate share", result: undefined }]);
        assert.equal(runtime.getState().shareStats.normalShares, 1);
    } finally {
        global.coinFuncs.slowHashBuffAsync = origSlowHashBuffAsync;
        await runtime.stop();
    }
});

test("locks ERG difficulty per (template, extranonce) across retargets and reconnects, and allocates free extranonces FIFO", async () => {
    const { runtime } = await startHarness({
        uniqueWorkerId: 1,
        uniqueWorkerIdBits: 4,
        freeEthExtranonces: [1, 2, 3, 4],
        coinHashFactors: { ERG: 0.0001 },
        templates: [createBaseTemplate({ coin: "", port: MAIN_PORT, height: 100, difficulty: 1000000 })]
    });
    const clients = [];

    try {
        runtime.setTemplate({
            coin: "ERG",
            port: ERG_PORT,
            height: 301,
            difficulty: 1000000000000,
            hash: "aa".repeat(32),
            hash2: "bb".repeat(32),
            coinHashFactor: 0.0001,
            isHashFactorChange: false
        });

        async function connectErg(id, diff, worker) {
            const client = new JsonLineClient(MAIN_PORT);
            clients.push(client);
            await client.connect();
            const reply = await client.request({
                id,
                method: "login",
                params: { login: `${MAIN_WALLET}+${diff}`, pass: `${worker}~autolykos2`, agent: "miner/1" }
            });
            return { client, reply };
        }

        // 1. FIFO extranonce reuse: allocate 1, 2, 3 -> close 1 -> next login must receive 4 (oldest), not 1.
        const c1 = await connectErg(1, 10000, "w1");
        const c2 = await connectErg(2, 10000, "w2");
        const c3 = await connectErg(3, 10000, "w3");
        const en1 = c1.reply.result.extra_nonce;
        assert.equal(en1, "0011"); // (1 << 4) + 1
        assert.equal(c2.reply.result.extra_nonce, "0021");
        assert.equal(c3.reply.result.extra_nonce, "0031");

        await c1.client.close();
        await flushTimers();

        const c4 = await connectErg(4, 50000, "w4");
        assert.equal(c4.reply.result.extra_nonce, "0041", "FIFO allocation must pick oldest free extranonce (4) instead of just-released (1)");

        // 2. When extranonce 1 is eventually reallocated on the same template, its difficulty remains locked to its first issued diff (1e8).
        const c5 = await connectErg(5, 50000, "w5");
        assert.equal(c5.reply.result.extra_nonce, en1);
        const m5 = [...runtime.getState().activeMiners.values()].find((m) => m.eth_extranonce === en1);
        assert.ok(m5);
        const lockedJob = m5.validJobs.toarray().find((job) => job.coin === "ERG");
        assert.equal(lockedJob.difficulty, 100000000);

        // 3. Mid-block VarDiff change on the same connection also stays locked until the next template.
        m5.setNewDiff(50000);
        m5.sendSameCoinJob();
        const retargetedJob = m5.validJobs.toarray().at(-1);
        assert.equal(retargetedJob.difficulty, 100000000);

        // 4. On the next block template, the new difficulty (5e8) takes effect.
        runtime.setTemplate({
            coin: "ERG",
            port: ERG_PORT,
            height: 302,
            difficulty: 1000000000000,
            hash: "cc".repeat(32),
            hash2: "dd".repeat(32),
            coinHashFactor: 0.0001,
            isHashFactorChange: false
        });
        const nextBlockJob = m5.validJobs.toarray().at(-1);
        assert.equal(nextBlockJob.height, 302);
        assert.equal(nextBlockJob.difficulty, 500000000);
    } finally {
        for (const client of clients) await client.close();
        await runtime.stop();
    }
});
});
