"use strict";
const test = require("node:test");
const createTemplateManager = require("../../../lib/pool/templates.js");

const {
    assert,
    MAIN_PORT,
    ETH_PORT,
    MAIN_WALLET,
    ALT_WALLET,
    VALID_RESULT,
    openRawSocket,
    waitForSocketClose,
    requestRawJson,
    createFrozenTime,
    startHarness,
    invokePoolMethod,
    createBaseTemplate,
    poolModule
} = require("../common/runtime-helpers.js");

function createTemplateHarness(factors) {
    const state = {
        activeBlockTemplates: {},
        daemonFailureSince: {},
        lastBlockHash: {},
        lastBlockHeight: {},
        lastBlockHashMM: {},
        lastBlockHeightMM: {},
        lastBlockTime: {},
        lastBlockKeepTime: {},
        lastBlockReward: {},
        newCoinHashFactor: { ...factors },
        lastCoinHashFactor: { ...factors },
        lastCoinHashFactorMM: { ...factors }
    };
    const manager = createTemplateManager({
        cluster: { isMaster: false },
        debug() {},
        daemonPollMs: 500,
        activeMiners: new Map(),
        activeBlockTemplates: state.activeBlockTemplates,
        pastBlockTemplates: {},
        lastBlockHash: state.lastBlockHash,
        lastBlockHeight: state.lastBlockHeight,
        lastBlockHashMM: state.lastBlockHashMM,
        lastBlockHeightMM: state.lastBlockHeightMM,
        lastBlockTime: state.lastBlockTime,
        lastBlockKeepTime: state.lastBlockKeepTime,
        lastBlockReward: state.lastBlockReward,
        newCoinHashFactor: state.newCoinHashFactor,
        lastCoinHashFactor: state.lastCoinHashFactor,
        lastCoinHashFactorMM: state.lastCoinHashFactorMM,
        daemonFailureSince: state.daemonFailureSince,
        anchorState: {},
        sendToWorkers() {},
        getThreadName() { return ""; },
        formatCoinPort(coin, port) { return `${coin  }/${  port}`; }
    });
    return { manager, state };
}

function loginMainMiner(socket, id, pass, ip) {
    const loginReply = invokePoolMethod({
        socket,
        id,
        method: "login",
        params: {
            login: MAIN_WALLET,
            pass
        },
        ip
    });
    assert.equal(loginReply.replies[0].error, null);
    return loginReply.replies[0].result.job.job_id;
}

function submitMainShare(socket, id, jobId, nonce, ip) {
    return invokePoolMethod({
        socket,
        id,
        method: "submit",
        params: {
            id: socket.miner_id,
            job_id: jobId,
            nonce,
            result: VALID_RESULT
        },
        ip
    });
}

test.describe("pool runtime: bans and updates", { concurrency: false }, () => {
test("periodic wallet bans close an existing connection without closing another wallet on the same IP", async () => {
    const { runtime } = await startHarness();
    const bannedSocket = await openRawSocket(MAIN_PORT);
    const healthySocket = await openRawSocket(MAIN_PORT);
    const clock = createFrozenTime(Date.now());

    try {
        const bannedLogin = await requestRawJson(bannedSocket, {
            id: 1821, method: "login", params: {login: MAIN_WALLET, pass: "existing-banned-wallet"}
        });
        const healthyLogin = await requestRawJson(healthySocket, {
            id: 1822, method: "login", params: {login: ALT_WALLET, pass: "existing-healthy-wallet"}
        });
        assert.equal(bannedLogin.error, null);
        assert.equal(healthyLogin.error, null);
        const state = runtime.getState();
        const bannedId = bannedLogin.result.id;
        const healthyId = healthyLogin.result.id;
        for (const miner of state.activeMiners.values()) miner.hasSubmittedValidShare = true;

        // Establish the audit deadline before a cached ban arrives.
        poolModule.checkAliveMiners();
        await new Promise(resolve => setImmediate(resolve));
        state.bannedAddresses[MAIN_WALLET] = "manual blocklist";
        poolModule.checkAliveMiners();
        assert.equal(state.activeMiners.has(bannedId), true);

        clock.advance(6 * 60 * 60 * 1000);
        for (const miner of state.activeMiners.values()) {
            miner.lastProtocolActivity = Date.now();
            miner.lastValidShareTimeMs = Date.now();
            miner.lastContact = Date.now();
        }
        poolModule.checkAliveMiners();
        await waitForSocketClose(bannedSocket, 1000);

        assert.equal(state.activeMiners.has(bannedId), false);
        assert.equal(state.activeMiners.has(healthyId), true);
        assert.equal(healthySocket.destroyed, false);
    } finally {
        clock.restore();
        bannedSocket.destroy();
        healthySocket.destroy();
        await runtime.stop();
    }
});

test("ban threshold removes miners that cross the invalid share percentage", async () => {
    const { runtime } = await startHarness();
    const cluster = require("cluster");
    const originalIsMaster = cluster.isMaster;
    const originalBanThreshold = global.config.pool.banThreshold;
    const originalBanPercent = global.config.pool.banPercent;
    const socket = {};
    const ip = "10.0.0.88";

    try {
        cluster.isMaster = false;
        global.config.pool.banThreshold = 3;
        global.config.pool.banPercent = 50;

        const loginReply = invokePoolMethod({
            socket,
            id: 183,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "ban-threshold"
            },
            ip
        });
        const jobId = loginReply.replies[0].result.job.job_id;

        invokePoolMethod({
            socket,
            id: 184,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: jobId,
                nonce: "0000000e",
                result: VALID_RESULT
            },
            ip
        });

        invokePoolMethod({
            socket,
            id: 185,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: jobId,
                nonce: "not-a-nonce",
                result: VALID_RESULT
            },
            ip
        });

        const secondBadShare = invokePoolMethod({
            socket,
            id: 186,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: jobId,
                nonce: "still-not-a-nonce",
                result: VALID_RESULT
            },
            ip
        });

        assert.deepEqual(secondBadShare.replies, [{ error: "Duplicate share", result: undefined }]);
        assert.equal(runtime.getState().activeMiners.has(socket.miner_id), false);
        assert.equal(runtime.getState().bannedTmpIPs[ip], 1);

        const reloginReply = invokePoolMethod({
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "ban-threshold-retry"
            },
            ip
        });
        assert.deepEqual(reloginReply.finals, [{
            error: "New connections from this IP address are temporarily suspended from mining (10 minutes max)",
            timeout: undefined
        }]);
    } finally {
        cluster.isMaster = originalIsMaster;
        global.config.pool.banThreshold = originalBanThreshold;
        global.config.pool.banPercent = originalBanPercent;
        await runtime.stop();
    }
});

test("ban counters reset instead of banning when invalid share percentage stays below the threshold", async () => {
    const { runtime } = await startHarness();
    const originalBanThreshold = global.config.pool.banThreshold;
    const originalBanPercent = global.config.pool.banPercent;
    const socket = {};

    try {
        global.config.pool.banThreshold = 2;
        global.config.pool.banPercent = 60;

        const loginReply = invokePoolMethod({
            socket,
            id: 187,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "ban-reset"
            }
        });
        const miner = runtime.getState().activeMiners.get(socket.miner_id);
        const jobId = loginReply.replies[0].result.job.job_id;

        invokePoolMethod({
            socket,
            id: 188,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: jobId,
                nonce: "0000000f",
                result: VALID_RESULT
            }
        });

        invokePoolMethod({
            socket,
            id: 189,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: jobId,
                nonce: "bad-reset-nonce",
                result: VALID_RESULT
            }
        });

        assert.equal(runtime.getState().activeMiners.has(socket.miner_id), true);
        assert.equal(miner.validShares, 0);
        assert.equal(miner.invalidShares, 0);
    } finally {
        global.config.pool.banThreshold = originalBanThreshold;
        global.config.pool.banPercent = originalBanPercent;
        await runtime.stop();
    }
});

test("post-reset rejected shares stay established and later hit the percentage ban", async () => {
    const cluster = require("cluster");
    const originalIsMaster = cluster.isMaster;
    const originalBanThreshold = global.config.pool.banThreshold;
    const originalBanPercent = global.config.pool.banPercent;

    try {
        for (const [rejectionKind, ip] of [["malformed", "10.0.0.111"], ["duplicate", "10.0.0.112"]]) {
            const { runtime } = await startHarness();
            const socket = {};

            try {
                cluster.isMaster = false;
                global.config.pool.banThreshold = 30;
                global.config.pool.banPercent = 25;

                const jobId = loginMainMiner(socket, 300, `reset-${  rejectionKind}`, ip);
                const miner = runtime.getState().activeMiners.get(socket.miner_id);
                for (let index = 1; index <= 30; ++index) {
                    const accepted = submitMainShare(socket, 300 + index, jobId, index.toString(16).padStart(8, "0"), ip);
                    assert.equal(accepted.replies[0].error, null);
                }

                assert.equal(miner.hasSubmittedValidShare, true);
                assert.equal(miner.acceptedShareCount, 30);
                assert.equal(miner.validShares, 0);
                assert.equal(miner.invalidShares, 0);

                const firstRejectedNonce = rejectionKind === "duplicate" ? "00000001" : "bad-reset-nonce";
                const firstRejected = submitMainShare(socket, 331, jobId, firstRejectedNonce, ip);
                assert.equal(firstRejected.replies[0].error, "Duplicate share");
                assert.equal(runtime.getState().activeMiners.has(socket.miner_id), true);
                assert.equal(runtime.getState().bannedTmpIPs[ip], undefined);
                assert.equal(miner.validShares, 0);
                assert.equal(miner.invalidShares, 1);

                for (let index = 2; index <= 30; ++index) {
                    const rejected = submitMainShare(socket, 330 + index, jobId, `bad-reset-${  index}`, ip);
                    assert.equal(rejected.replies[0].error, "Duplicate share");
                }
                assert.equal(runtime.getState().activeMiners.has(socket.miner_id), false);
                assert.equal(runtime.getState().bannedTmpIPs[ip], 1);
                assert.equal(miner.validShares, 0);
                assert.equal(miner.invalidShares, 30);
            } finally {
                await runtime.stop();
            }
        }
    } finally {
        cluster.isMaster = originalIsMaster;
        global.config.pool.banThreshold = originalBanThreshold;
        global.config.pool.banPercent = originalBanPercent;
    }
});

test("new sessions do not inherit an established wallet's first-share status", async () => {
    const { runtime } = await startHarness();
    const cluster = require("cluster");
    const originalIsMaster = cluster.isMaster;
    const originalBanThreshold = global.config.pool.banThreshold;
    const originalBanPercent = global.config.pool.banPercent;

    try {
        cluster.isMaster = false;
        global.config.pool.banThreshold = 30;
        global.config.pool.banPercent = 25;

        const firstSocket = {};
        const firstIp = "10.0.0.113";
        const firstJobId = loginMainMiner(firstSocket, 340, "same-wallet-first-session", firstIp);
        const firstMiner = runtime.getState().activeMiners.get(firstSocket.miner_id);
        const firstAccepted = submitMainShare(firstSocket, 341, firstJobId, "00000001", firstIp);
        assert.equal(firstAccepted.replies[0].error, null);
        assert.equal(firstMiner.hasSubmittedValidShare, true);
        assert.equal(firstMiner.acceptedShareCount, 1);

        const secondSocket = {};
        const secondIp = firstIp;
        const secondJobId = loginMainMiner(secondSocket, 342, "same-wallet-reconnected", secondIp);
        const secondMiner = runtime.getState().activeMiners.get(secondSocket.miner_id);
        assert.equal(secondMiner.hasSubmittedValidShare, false);
        assert.equal(secondMiner.acceptedShareCount, 0);

        const firstRejected = submitMainShare(secondSocket, 343, secondJobId, "bad-reconnected-nonce", secondIp);
        assert.equal(firstRejected.replies[0].error, "Duplicate share");
        assert.equal(runtime.getState().activeMiners.has(secondSocket.miner_id), false);
        assert.equal(runtime.getState().bannedTmpIPs[secondIp], 1);
    } finally {
        cluster.isMaster = originalIsMaster;
        global.config.pool.banThreshold = originalBanThreshold;
        global.config.pool.banPercent = originalBanPercent;
        await runtime.stop();
    }
});

test("whitelisted miners are not banned for invalid shares", async () => {
    const { runtime } = await startHarness();
    const socket = {};
    const ip = "10.0.0.90";

    try {
        runtime.getState().ip_whitelist[ip] = 1;

        const loginReply = invokePoolMethod({
            socket,
            id: 190,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "whitelist-bypass"
            },
            ip
        });
        const jobId = loginReply.replies[0].result.job.job_id;

        const badShareReply = invokePoolMethod({
            socket,
            id: 191,
            method: "submit",
            params: {
                id: socket.miner_id,
                job_id: jobId,
                nonce: "not-whitelisted-nonce",
                result: VALID_RESULT
            },
            ip
        });

        assert.deepEqual(badShareReply.replies, [{ error: "Duplicate share", result: undefined }]);
        assert.equal(runtime.getState().activeMiners.has(socket.miner_id), true);
        assert.equal(runtime.getState().bannedTmpIPs[ip], undefined);
    } finally {
        await runtime.stop();
    }
});

test("whitelisted IPs bypass temporary protocol bans and ban-producing login errors", async () => {
    const { runtime } = await startHarness();
    const cluster = require("cluster");
    const originalIsMaster = cluster.isMaster;
    const ip = "10.0.0.91";
    const malformedIp = "10.0.0.92";
    const preBannedSocket = {};
    const doubleLoginSocket = {};

    try {
        cluster.isMaster = false;
        runtime.getState().ip_whitelist[ip] = 1;
        runtime.getState().bannedTmpIPs[ip] = 1;

        const preBannedLogin = invokePoolMethod({
            socket: preBannedSocket,
            id: 194,
            method: "login",
            params: { login: MAIN_WALLET, pass: "whitelist-prebanned" },
            ip
        });
        assert.equal(preBannedLogin.finals.length, 0);
        assert.equal(preBannedLogin.replies[0].error, null);

        runtime.getState().ip_whitelist[malformedIp] = 1;
        const noParams = invokePoolMethod({
            id: 195,
            method: "login",
            params: undefined,
            ip: malformedIp
        });
        assert.deepEqual(noParams.finals, [{ error: "No params specified", timeout: undefined }]);

        const noLogin = invokePoolMethod({
            id: 196,
            method: "login",
            params: { pass: "whitelist-no-login" },
            ip: malformedIp
        });
        assert.deepEqual(noLogin.finals, [{ error: "No login specified", timeout: undefined }]);

        const firstDoubleLogin = invokePoolMethod({
            socket: doubleLoginSocket,
            id: 197,
            method: "login",
            params: { login: MAIN_WALLET, pass: "whitelist-first-login" },
            ip: malformedIp
        });
        assert.equal(firstDoubleLogin.replies[0].error, null);

        const secondDoubleLogin = invokePoolMethod({
            socket: doubleLoginSocket,
            id: 198,
            method: "login",
            params: { login: MAIN_WALLET, pass: "whitelist-second-login" },
            ip: malformedIp
        });
        assert.deepEqual(secondDoubleLogin.finals, [{ error: "No double login is allowed", timeout: undefined }]);
        assert.equal(runtime.getState().bannedTmpIPs[malformedIp], undefined);
    } finally {
        cluster.isMaster = originalIsMaster;
        await runtime.stop();
    }
});

test("whitelisted ban messages do not enter or propagate temporary IP bans", async () => {
    const { runtime } = await startHarness();
    const cluster = require("cluster");
    const originalIsMaster = cluster.isMaster;
    const originalWorkers = cluster.workers;
    const ip = "10.0.0.93";
    const otherIp = "10.0.0.94";
    const workerMessages = [];

    try {
        runtime.getState().ip_whitelist[ip] = 1;
        cluster.isMaster = false;
        poolModule.messageHandler({ type: "banIP", data: ip });
        assert.equal(runtime.getState().bannedTmpIPs[ip], undefined);

        cluster.isMaster = true;
        cluster.workers = {
            testWorker: {
                send(message) {
                    workerMessages.push(message);
                }
            }
        };
        poolModule.messageHandler({ type: "banIP", data: ip });
        assert.deepEqual(workerMessages, []);

        poolModule.messageHandler({ type: "banIP", data: otherIp });
        assert.deepEqual(workerMessages, [{ type: "banIP", data: otherIp }]);
    } finally {
        cluster.isMaster = originalIsMaster;
        cluster.workers = originalWorkers;
        await runtime.stop();
    }
});

test("messageHandler sendRemote queues the payload in master mode", async () => {
    const { runtime, database } = await startHarness();
    const cluster = require("cluster");
    const originalIsMaster = cluster.isMaster;

    try {
        cluster.isMaster = true;
        poolModule.messageHandler({ type: "sendRemote", body: "abcd" });

        assert.equal(database.sendQueue.length(), 1);
        assert.equal(database.sentFrames[0].body.equals(Buffer.from("abcd", "hex")), true);
    } finally {
        cluster.isMaster = originalIsMaster;
        await runtime.stop();
    }
});

test("messageHandler newBlockTemplate updates the active template", async () => {
    const { runtime } = await startHarness();

    try {
        poolModule.messageHandler({
            type: "newBlockTemplate",
            data: createBaseTemplate({
                coin: "",
                port: MAIN_PORT,
                idHash: "main-template-message-handler",
                height: 333
            })
        });

        assert.equal(runtime.getState().activeBlockTemplates[""].height, 333);
    } finally {
        await runtime.stop();
    }
});

test("templateUpdate2 rejects blobless CCX templates before they reach BlockTemplate", async () => {
    const { runtime } = await startHarness();
    const originalGetPortBlockTemplate = global.coinFuncs.getPortBlockTemplate;
    const originalSetTimeout = global.setTimeout;
    const ccxPort = 16000;
    let requestCount = 0;

    try {
        poolModule.setTestCoinHashFactor("CCX", 1);

        global.coinFuncs.getPortBlockTemplate = function getPortBlockTemplate(_port, callback) {
            requestCount += 1;
            callback({
                block_header: {
                    height: 2046248,
                    major_version: 8,
                    minor_version: 0,
                    nonce: 3221306306,
                    hash: "80397cb2f994510668ae5489ab17f2e6a21c838f35eb02db40dec799b008c0ab",
                    prev_hash: "2dda11c301cf640a502e0d9722df6ee35e9b246e654d6cb32b212ef9c8b5a3d6",
                    timestamp: 1775567137,
                    difficulty: 43600000,
                    reward: 6000000
                },
                status: "OK"
            });
        };
        global.setTimeout = function immediateTimeout(fn, _delay, ...args) {
            fn(...args);
            return 0;
        };

        poolModule.templateUpdate2(
            "CCX",
            ccxPort,
            true,
            false,
            1,
            false,
            { height: 2046248, hash: "80397cb2f994510668ae5489ab17f2e6a21c838f35eb02db40dec799b008c0ab" }
        );

        assert.equal(requestCount, 3);
        assert.equal(runtime.getState().activeBlockTemplates.CCX, undefined);
    } finally {
        global.coinFuncs.getPortBlockTemplate = originalGetPortBlockTemplate;
        global.setTimeout = originalSetTimeout;
        await runtime.stop();
    }
});

test("header polling records stale health until a fresh header succeeds", async () => {
    const originalConfig = global.config;
    const originalCoinFuncs = global.coinFuncs;
    const originalNow = Date.now;
    const now = 20_000_000;
    let header = {
        height: 400,
        hash: "stale-header",
        timestamp: now / 1000 - 10801
    };
    let templateManager;

    try {
        global.config = { daemon: { port: MAIN_PORT, maxBlockAgeSeconds: 10800 } };
        Date.now = function () { return now; };
        global.coinFuncs = {
            COIN2PORT() { return MAIN_PORT; },
            getPortLastBlockHeaderMM(_port, callback) { callback(null, header); }
        };
        const harness = createTemplateHarness({ "": 1 });
        templateManager = harness.manager;
        harness.state.lastBlockHash[""] = header.hash;
        harness.state.lastBlockTime[""] = now;

        templateManager.templateUpdate("", false);
        assert.equal(harness.state.daemonFailureSince[`xmr:${  MAIN_PORT}`], now);

        header = {
            height: 400,
            hash: "fresh-header",
            timestamp: now / 1000
        };
        harness.state.lastBlockHash[""] = header.hash;
        templateManager.templateUpdate("", false);
        assert.equal(harness.state.daemonFailureSince[`xmr:${  MAIN_PORT}`], undefined);
    } finally {
        global.config = originalConfig;
        global.coinFuncs = originalCoinFuncs;
        Date.now = originalNow;
    }
});

test("main template polling recovers from stale Tari work with an unchanged header", (t) => {
    const saved = { config: global.config, coinFuncs: global.coinFuncs, support: global.support };
    const scheduled = [];
    const replies = [];
    let header = { height: 100, hash: "xmr-tip", mm: { height: 199, hash: "previous-tari-tip" } };
    let now = 1000;
    const stale = { height: 101, difficulty: 2, idHash: "stale", tari: { height: 200, difficulty: 3 } };
    const fresh = { ...stale, idHash: "fresh", tari: { ...stale.tari, height: 201 } };
    const failureKey = `xtm:${MAIN_PORT}`;

    try {
        t.mock.method(Date, "now", () => now);
        t.mock.method(global, "setTimeout", (fn, _delay, ...args) => scheduled.push(() => fn(...args)));
        t.mock.method(console, "error", () => {});
        global.config = { daemon: { port: MAIN_PORT }, pool: {} };
        global.support = { circularBuffer() { return { enq() {} }; } };
        global.coinFuncs = {
            COIN2PORT() { return MAIN_PORT; },
            getPoolProfile() { return null; },
            getPortLastBlockHeaderMM(_port, callback) { callback(null, header); },
            getPortBlockTemplate(_port, callback) { replies.push(callback); },
            hasTemplateBlob() { return true; },
            getAuxChainXTM(template) { return template.tari; },
            algoShortTypeStr() { return "rx/0"; },
            getPoolHashesPerDifficulty() { return 1; },
            getMM_PORTS() { return {}; },
            getMM_CHILD_PORTS() { return {}; },
            BlockTemplate: class BlockTemplate {
                constructor(template) { Object.assign(this, template); }
                nextBlobHex() { return ""; }
            }
        };
        const { manager, state } = createTemplateHarness({ "": 1 });
        manager.templateUpdate("", true);
        replies.shift()({ ...stale, idHash: "previous" });
        header = { ...header, mm: { height: 200, hash: "tari-tip" } };
        scheduled.shift()();
        assert.equal(scheduled.length, 0);
        for (let attempt = 1; attempt <= 3; attempt++) {
            replies.shift()(stale);
            if (attempt < 3) scheduled.shift()();
        }
        assert.equal(state.newCoinHashFactor[""], 1);
        assert.equal(state.activeBlockTemplates[""].idHash, "previous");
        assert.equal(scheduled.length, 1);
        const failedSince = state.daemonFailureSince[failureKey];
        assert.equal(failedSince, now);

        now += 60_000;
        scheduled.shift()();
        assert.equal(replies.length, 1);
        assert.equal(scheduled.length, 0);
        for (let attempt = 1; attempt <= 3; attempt++) {
            replies.shift()(stale);
            if (attempt < 3) scheduled.shift()();
        }
        assert.equal(state.daemonFailureSince[failureKey], failedSince);
        assert.equal(scheduled.length, 1);

        scheduled.shift()();
        replies.shift()(fresh);
        assert.equal(state.activeBlockTemplates[""].idHash, "fresh");
        assert.equal(state.daemonFailureSince[failureKey], undefined);
        scheduled.shift()();
        assert.equal(replies.length, 0);
    } finally {
        global.config = saved.config;
        global.coinFuncs = saved.coinFuncs;
        global.support = saved.support;
    }
});

test("header and template RPC failure grace remain independent", async () => {
    const originalConfig = global.config;
    const originalCoinFuncs = global.coinFuncs;
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const altPort = ETH_PORT;
    const altCoin = "ETH";
    const graceTimers = [];
    let headerError = null;
    let header = { height: 1, hash: "alt-header" };
    let templateResult = null;
    let templateError = new Error("coin daemon restarting");
    let templateManager;

    try {
        global.config = { daemon: { port: MAIN_PORT, pollInterval: 500 }, pool: { trustedMiners: false } };
        global.setTimeout = function captureTimeout(fn, delay, ...args) {
            if (delay === 500) {
                fn(...args);
                return { unref() {} };
            }
            const timer = { fn, delay, cleared: false, unref() {} };
            graceTimers.push(timer);
            return timer;
        };
        global.clearTimeout = function clearCapturedTimeout(timer) { timer.cleared = true; };
        global.coinFuncs = {
            COIN2PORT() { return altPort; },
            getPoolProfile() { return {}; },
            getPortLastBlockHeaderMM(_port, callback) { callback(headerError, header); },
            getPortBlockTemplate(_port, callback) { callback(templateResult, templateError); },
            getAuxChainXTM() { return null; },
            hasTemplateBlob() { return true; },
            getMM_PORTS() { return {}; }
        };
        const harness = createTemplateHarness({ ETH: 2 });
        templateManager = harness.manager;
        const state = harness.state;

        templateManager.templateUpdate(altCoin, false);
        assert.equal(state.newCoinHashFactor[altCoin], 2);
        assert.equal(state.daemonFailureSince[`factor:${  altCoin  }:${  altPort}`], undefined);
        assert.equal(graceTimers.length, 1);
        assert.equal(graceTimers[0].delay, 60 * 1000);

        templateManager.templateUpdate(altCoin, false);
        assert.equal(state.newCoinHashFactor[altCoin], 2);
        assert.equal(graceTimers.length, 1);

        graceTimers[0].fn();
        assert.equal(state.newCoinHashFactor[altCoin], 0);

        state.newCoinHashFactor[altCoin] = state.lastCoinHashFactor[altCoin] = state.lastCoinHashFactorMM[altCoin] = 2;
        headerError = new Error("header RPC unavailable");
        header = undefined;
        templateManager.templateUpdate(altCoin, false);
        assert.equal(graceTimers.length, 2);

        templateResult = { height: 2, difficulty: 100, blocktemplate_blob: "00" };
        templateError = null;
        state.lastBlockKeepTime[altCoin] = Date.now();
        templateManager.templateUpdate2(altCoin, altPort, false, false, 2, false, { height: 2, hash: "new-header" });

        assert.equal(graceTimers[1].cleared, false);
        graceTimers[1].fn();
        assert.equal(state.newCoinHashFactor[altCoin], 0);
    } finally {
        global.config = originalConfig;
        global.coinFuncs = originalCoinFuncs;
        global.setTimeout = originalSetTimeout;
        global.clearTimeout = originalClearTimeout;
    }
});

test("successful template RPC clears daemon-error factor grace", async () => {
    const { runtime } = await startHarness();
    const originalTemplateRpc = global.coinFuncs.getPortBlockTemplate;
    const originalHasTemplateBlob = global.coinFuncs.hasTemplateBlob;
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const altPort = 16000;
    const graceTimers = [];

    try {
        poolModule.setTestCoinHashFactor("CCX", 2);
        global.setTimeout = function captureTimeout(fn, delay, ...args) {
            if (delay === 500) {
                fn(...args);
                return { unref() {} };
            }
            const timer = { fn, delay, cleared: false, unref() {} };
            graceTimers.push(timer);
            return timer;
        };
        global.clearTimeout = function clearCapturedTimeout(timer) { timer.cleared = true; };
        global.coinFuncs.getPortBlockTemplate = function getTemplate(_port, callback) {
            callback(null, new Error("coin daemon restarting"));
        };
        poolModule.templateUpdate2("CCX", altPort, true, false, 2, false, { height: 2, hash: "alt-header-1" });
        assert.equal(graceTimers.length, 1);

        global.coinFuncs.getPortBlockTemplate = function getTemplate(_port, callback) {
            callback(createBaseTemplate({ coin: "CCX", port: altPort, idHash: "alt-template", height: 2 }), null);
        };
        global.coinFuncs.hasTemplateBlob = function hasTemplateBlob() { return true; };
        poolModule.templateUpdate2("CCX", altPort, true, false, 2, false, { height: 2, hash: "alt-header-2" });

        assert.equal(graceTimers[0].cleared, true);
        graceTimers[0].fn();
        assert.equal(runtime.getState().newCoinHashFactor.CCX, 2);
    } finally {
        global.coinFuncs.getPortBlockTemplate = originalTemplateRpc;
        global.coinFuncs.hasTemplateBlob = originalHasTemplateBlob;
        global.setTimeout = originalSetTimeout;
        global.clearTimeout = originalClearTimeout;
        await runtime.stop();
    }
});

test("setNewCoinHashFactor marks matching miners for extra verification on hash-factor changes", async () => {
    const { runtime } = await startHarness();
    const originalTrustedMiners = global.config.pool.trustedMiners;
    const socket = {};

    try {
        global.config.pool.trustedMiners = true;
        invokePoolMethod({
            socket,
            id: 192,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "coin-hash-factor-refresh"
            }
        });
        const miner = runtime.getState().activeMiners.get(socket.miner_id);

        poolModule.setNewCoinHashFactor(true, "", 2, 777);

        assert.equal(miner.trust.check_height, 777);
    } finally {
        global.config.pool.trustedMiners = originalTrustedMiners;
        await runtime.stop();
    }
});

test("messageHandler minerPortCount stores the reported per-port counts in master mode", async () => {
    const { runtime } = await startHarness();
    const cluster = require("cluster");
    const originalIsMaster = cluster.isMaster;

    try {
        cluster.isMaster = true;
        poolModule.messageHandler({
            type: "minerPortCount",
            data: {
                worker_id: 7,
                ports: { [MAIN_PORT]: 2, [ETH_PORT]: 1 }
            }
        });

        assert.deepEqual(runtime.getState().workerMinerCounts[7], { [MAIN_PORT]: 2, [ETH_PORT]: 1 });
    } finally {
        cluster.isMaster = originalIsMaster;
        await runtime.stop();
    }
});

test("retargetMiners reports numeric worker ids accepted by the master and skips invalid ids", async () => {
    const { runtime } = await startHarness();
    const cluster = require("cluster");
    const originalIsMaster = cluster.isMaster;
    const originalTestMode = global.__poolTestMode;
    const originalWorkerId = process.env.WORKER_ID;
    const originalProcessSend = process.send;
    const socket = {};
    const sentMessages = [];

    try {
        const loginReply = invokePoolMethod({
            socket,
            id: 193,
            method: "login",
            params: {
                login: MAIN_WALLET,
                pass: "retarget"
            }
        });
        const miner = runtime.getState().activeMiners.get(socket.miner_id);

        loginReply.pushes.length = 0;
        miner.calcNewDiff = () => miner.difficulty + 10;

        // Exercise the real worker IPC send path, then deliver that payload to
        // the real master handler. WORKER_ID values supplied by cluster.fork are
        // strings even though the master protocol requires a number.
        global.__poolTestMode = false;
        cluster.isMaster = false;
        process.send = (message) => sentMessages.push(structuredClone(message));
        process.env.WORKER_ID = "1";
        poolModule.retargetMiners();

        assert.equal(loginReply.pushes.length, 1);
        assert.equal(loginReply.pushes[0].method, "job");
        assert.equal(runtime.getState().minerCount[MAIN_PORT], 1);
        assert.equal(sentMessages.length, 1);
        assert.deepEqual(sentMessages[0], {
            type: "minerPortCount",
            data: { worker_id: 1, ports: runtime.getState().minerCount }
        });

        cluster.isMaster = true;
        poolModule.messageHandler(sentMessages[0]);
        assert.deepEqual(runtime.getState().workerMinerCounts[1], runtime.getState().minerCount);

        cluster.isMaster = false;
        for (const workerId of [undefined, "", "0", "-1", "1.5", "NaN", "9007199254740992"]) {
            if (typeof workerId === "undefined") delete process.env.WORKER_ID;
            else process.env.WORKER_ID = workerId;
            sentMessages.length = 0;

            poolModule.retargetMiners();

            assert.equal(sentMessages.length, 0, `unexpected IPC report for WORKER_ID=${String(workerId)}`);
            assert.equal(runtime.getState().minerCount[MAIN_PORT], 1, "invalid worker id must not skip retarget count updates");
        }
    } finally {
        cluster.isMaster = originalIsMaster;
        global.__poolTestMode = originalTestMode;
        if (typeof originalWorkerId === "undefined") delete process.env.WORKER_ID;
        else process.env.WORKER_ID = originalWorkerId;
        if (typeof originalProcessSend === "undefined") delete process.send;
        else process.send = originalProcessSend;
        await runtime.stop();
    }
});

test("templateUpdate2 publishes valid templates without expected_reward", async () => {
    const { runtime } = await startHarness();
    const originalTemplateRpc = global.coinFuncs.getPortBlockTemplate;
    const originalHasTemplateBlob = global.coinFuncs.hasTemplateBlob;
    const template = createBaseTemplate({ coin: "", port: MAIN_PORT, idHash: "main-no-expected-reward", height: 450 });

    try {
        global.coinFuncs.getPortBlockTemplate = function getTemplate(_port, callback) { callback(template); };
        global.coinFuncs.hasTemplateBlob = function hasTemplateBlob() { return true; };

        poolModule.templateUpdate2("", MAIN_PORT, true, false, 1, false, {
            height: 450,
            hash: "main-no-expected-reward-header"
        });

        assert.equal(runtime.getState().activeBlockTemplates[""].idHash, "main-no-expected-reward");
    } finally {
        global.coinFuncs.getPortBlockTemplate = originalTemplateRpc;
        global.coinFuncs.hasTemplateBlob = originalHasTemplateBlob;
        await runtime.stop();
    }
});
});
