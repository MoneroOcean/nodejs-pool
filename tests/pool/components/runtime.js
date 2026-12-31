"use strict";
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");

const createPoolState = require("../../../lib/pool/state.js");
const createProtocolHandler = require("../../../lib/pool/protocol.js");
const createServerFactory = require("../../../lib/pool/servers.js");
const createShareProcessor = require("../../../lib/pool/shares.js");
const pearlProfile = require("../../../lib/coins/pearl.js");
const { pool } = require("../../../lib/coins/core/factories.js");

function clearObject(target) {
    for (const key of Object.keys(target)) delete target[key];
}

test.describe("pool components: runtime", { concurrency: false }, () => {
test("Pearl authorization negotiates v2 before a template exists without changing other login dialects", () => {
    function authorize(initialCoin, method, params) {
        const originals = { config: global.config, coinFuncs: global.coinFuncs };
        const { state, retention, touchTimedEntry } = createPoolState();
        const socket = {};
        const replies = [];
        const finals = [];
        const pushes = [];
        let selectedCoin = initialCoin;
        let miner;
        global.config = { pool: { workerMax: 20, minerFirstShareTimeout: 0 } };
        global.coinFuncs = {
            getPoolProfile(key) {
                return key === "PRL" ? pearlProfile : { pool: { sendLoginResult() {} } };
            },
            algoMainCheck() { return true; }
        };
        const handler = createProtocolHandler({
            debug() {}, state, retention, touchTimedEntry,
            utils: {
                getNewId() { return "miner-1"; },
                getNewEthExtranonceId() { return 1; },
                ethExtranonce() { return "0001"; }
            },
            createMiner(id, login, _pass, worker, _ip, _diff, pushMessage) {
                miner = {
                    id, payout: login, identifier: worker, valid_miner: true,
                    algos: { pearlhash: 1 }, connectTime: Date.now(),
                    selectBestCoin() { return selectedCoin; },
                    sendBestCoinJob() {
                        if (selectedCoin !== false) pushMessage({ method: "mining.notify", params: {
                            job_id: "pearl-job", cert_version: 3, proof_encodings: ["none", "gzip"]
                        } });
                    }
                };
                return miner;
            },
            addActiveMiner(value) { state.activeMiners.set(value.id, value); },
            addProxyMiner() { return true; },
            adjustMinerDiff() { return false; },
            shareProcessor: { processShare() { assert.fail("Unexpected share submission"); } },
            removeMiner(value) { state.activeMiners.delete(value.id); },
            processSend() { assert.fail("Unexpected ban message"); },
            getCoinJobParams() {
                assert.notEqual(selectedCoin, false, "authorization must not read job params before a template exists");
                return {};
            }
        });
        try {
            handler(socket, 2, method, params, "127.0.0.2", { port: 39001, difficulty: 1, portType: "pplns" },
                (error, result, metadata) => replies.push({ error, result, ...metadata }),
                error => finals.push(error), body => pushes.push(body));
            const jobsAtLogin = pushes.length;
            selectedCoin = "PRL";
            if (miner) miner.sendBestCoinJob();
            return {
                replies, finals, jobsAtLogin, pushes, registered: state.activeMiners.size,
                protocol: miner?.protocol, pearlProofGzip: miner?.pearlProofGzip === true
            };
        } finally {
            if (socket.authTimer) clearTimeout(socket.authTimer);
            if (socket.firstShareTimer) clearTimeout(socket.firstShareTimer);
            state.activeMiners.clear();
            for (const [key, value] of Object.entries(originals)) {
                if (value === undefined) delete global[key];
                else global[key] = value;
            }
        }
    }

    const params = { wallet: "example-wallet", worker: "example-worker", pass: "x~pearl" };
    for (const initialCoin of [false, "PRL"]) {
        const result = authorize(initialCoin, "mining.authorize", params);
        assert.deepEqual(result.replies, [{ error: null, result: true, type: "v2" }]);
        assert.deepEqual(result.finals, []);
        assert.equal(result.protocol, "default");
        assert.equal(result.pearlProofGzip, true);
        assert.equal(result.jobsAtLogin, initialCoin === false ? 0 : 1);
        assert.equal(result.pushes.at(-1).method, "mining.notify");
        assert.equal(result.registered, 1);
    }

    const invalid = authorize(false, "mining.authorize", { ...params, wallet: "" });
    assert.deepEqual(invalid.replies, []);
    assert.deepEqual(invalid.finals, ["Invalid authorize params"]);
    assert.equal(invalid.registered, 0);
    assert.equal(invalid.pearlProofGzip, false);

    for (const [initialCoin, method, loginParams, protocol] of [
        [false, "mining.authorize", ["example-wallet", "worker"], "eth"],
        ["PRL", "login", { login: "example-wallet", pass: "worker" }, "default"]
    ]) {
        const result = authorize(initialCoin, method, loginParams);
        assert.deepEqual(result.replies, [{ error: null, result: true }]);
        assert.deepEqual(result.finals, []);
        assert.equal(result.protocol, protocol);
        assert.equal(result.pearlProofGzip, false);
    }
});

test("Pearl large-frame framing admits extension fields and defers their semantics", () => {
    function request(extraRequest = {}, extraParams = {}) {
        return {
            id: 40,
            method: "mining.submit",
            ...extraRequest,
            params: {
                job_id: "pearl-job",
                plain_proof: "A".repeat(200000),
                ...extraParams
            }
        };
    }

    assert.equal(createServerFactory.isPearlSubmitRequest(request({}, {
        cert_version: 4,
        future_extension: { supported: false }
    })), true);
    assert.equal(createServerFactory.isPearlSubmitRequest(request({ future_request_field: true })), true);
    assert.equal(createServerFactory.isPearlSubmitRequest(request({ method: "login" })), false);
    assert.equal(createServerFactory.isPearlSubmitRequest(request({}, { job_id: "" })), false);
    assert.equal(createServerFactory.isPearlSubmitRequest(request({}, { plain_proof: "" })), false);
});

test("large Pearl frames keep base64 proofs and bounded unknown extensions parseable", () => {
    const request = {
        id: 41,
        method: "mining.submit",
        params: {
            job_id: "pearl-job",
            plain_proof: "A".repeat(101 * 1024),
            future_extension: {
                supported: false,
                metadata: { version: 1 }
            },
            punctuation_extension: "[{}:,.]".repeat(128)
        }
    };
    const message = `${JSON.stringify(request)}\n`;

    assert.ok(Buffer.byteLength(message, "utf8") > 100 * 1024);
    assert.equal(createServerFactory.LARGE_FRAME_MAX_STRUCTURE_TOKENS, 64);
    assert.equal(createServerFactory.hasBoundedLargeFrameStructure(message), true);
});

test("large Pearl frames reject excessive raw structure before JSON.parse", () => {
    const originalConfig = global.config;
    const originalJsonParse = JSON.parse;
    let parseCalls = 0;
    let handledMessages = 0;
    const state = {
        threadName: "(Test) ",
        activeConnectionsByIP: {},
        activeConnectionsBySubnet: {},
        activeMiners: new Map(),
        activeMinerSockets: new Map(),
        freeEthExtranonces: []
    };
    const socket = new EventEmitter();
    socket.remoteAddress = "127.0.0.2";
    socket.writable = true;
    socket.destroyed = false;
    socket.miner_id = "pearl-structure-limit";
    socket.setKeepAlive = function setKeepAlive() {};
    socket.setEncoding = function setEncoding() {};
    socket.write = function write() { return true; };
    socket.destroy = function destroy() {
        if (socket.destroyed) return;
        socket.destroyed = true;
        socket.writable = false;
        socket.emit("close");
    };
    state.activeMiners.set(socket.miner_id, {
        validJobs: { toarray() { return [{ coin: "PRL" }]; } }
    });

    const serverFactory = createServerFactory({
        debug() {},
        fs: require("node:fs"),
        net: require("node:net"),
        tls: require("node:tls"),
        state,
        handleMinerData() { handledMessages += 1; },
        removeMiner() {}
    });

    try {
        global.config = {
            pool: {
                socketAuthTimeout: 15,
                maxConnectionsPerIP: 10,
                maxConnectionsPerSubnet: 10,
                protocolErrorLimit: 10
            }
        };

        let nestedExtension = 0;
        for (let depth = 0; depth <= createServerFactory.LARGE_FRAME_MAX_STRUCTURE_TOKENS; ++depth) {
            nestedExtension = [nestedExtension];
        }
        const request = {
            id: 42,
            method: "mining.submit",
            params: {
                job_id: "pearl-job",
                plain_proof: "A".repeat(101 * 1024),
                future_extension: nestedExtension
            }
        };
        const message = `${JSON.stringify(request)}\n`;

        assert.ok(Buffer.byteLength(message, "utf8") > 100 * 1024);
        assert.equal(createServerFactory.hasBoundedLargeFrameStructure(message), false);

        JSON.parse = function parse(...args) {
            parseCalls += 1;
            return originalJsonParse(...args);
        };
        const handleSocket = serverFactory.createPoolSocketHandler({ port: 39001, portType: "pplns" });
        handleSocket(socket);
        socket.emit("data", message);

        assert.equal(parseCalls, 0);
        assert.equal(handledMessages, 0);
        assert.equal(socket.destroyed, true);
    } finally {
        JSON.parse = originalJsonParse;
        if (!socket.destroyed) socket.destroy();
        global.config = originalConfig;
    }
});

test("pool state preserves coin helper receiver when formatting a port", () => {
    const originalCoinFuncs = global.coinFuncs;
    try {
        global.coinFuncs = {
            coinName: "XMR",
            PORT2COIN_FULL(port) {
                return `${this.coinName}:${  port}`;
            }
        };
        const stateTools = createPoolState();
        assert.equal(stateTools.formatCoinPort("", 18081), "XMR:18081/18081");
    } finally {
        global.coinFuncs = originalCoinFuncs;
    }
});

test("missing rpc id warnings are summarized instead of logged on every malformed request", () => {
    const originalConfig = global.config;
    const originalWarn = console.warn;
    const originalDateNow = Date.now;
    const warnings = [];
    let timeNow = 1_000;

    try {
        global.config = { pool: {} };
        console.warn = function captureWarning(message) {
            warnings.push(message);
        };
        Date.now = function fakeNow() {
            return timeNow;
        };

        const state = {
            threadName: "(Test) ",
            activeConnectionsByIP: {},
            activeConnectionsBySubnet: {},
            activeMiners: new Map(),
            activeMinerSockets: new Map(),
            freeEthExtranonces: [],
            protocolWarningState: Object.create(null)
        };
        const serverFactory = createServerFactory({
            debug() {},
            fs: require("node:fs"),
            net: require("node:net"),
            tls: require("node:tls"),
            state,
            formatPoolEvent(label, fields) {
                const parts = [];
                Object.keys(fields || {}).forEach(function (key) {
                    if (fields[key] === undefined || fields[key] === null || fields[key] === "") return;
                    parts.push(`${key}=${fields[key]}`);
                });
                return parts.length ? `${label}: ${parts.join(" ")}` : label;
            },
            handleMinerData() {
                assert.fail("Malformed RPC requests should not reach the miner handler");
            },
            removeMiner() {}
        });
        const socket = new EventEmitter();
        socket.remoteAddress = "127.0.0.2";
        socket.writable = true;
        socket.finalizing = false;
        socket.setKeepAlive = function setKeepAlive() {};
        socket.setEncoding = function setEncoding() {};
        socket.write = function write() {};
        socket.end = function end() {
            socket.writable = false;
        };
        socket.destroy = function destroy() {
            socket.writable = false;
        };

        const handleSocket = serverFactory.createPoolSocketHandler({ port: 39001, portType: "pplns" });
        handleSocket(socket);

        socket.emit("data", `${JSON.stringify({ method: "login", params: { login: "wallet" } })}\n`);
        socket.emit("data", `${JSON.stringify({ method: "login", params: { login: "wallet" } })}\n`);
        timeNow += 5 * 60 * 1000;
        socket.emit("data", `${JSON.stringify({ method: "login", params: { login: "wallet" } })}\n`);
        socket.emit("close");

        assert.deepEqual(warnings, [
            "(Test) Miner RPC missing id: ip=127.0.0.2",
            "(Test) Miner RPC missing id: ip=127.0.0.2 (suppressed: count=1 lastIp=127.0.0.2)"
        ]);
    } finally {
        global.config = originalConfig;
        console.warn = originalWarn;
        Date.now = originalDateNow;
    }
});

test("disabled miner debug skips formatting RPC bodies", () => {
    const originalConfig = global.config;
    let formatCalls = 0;
    const debug = function captureDebug() {};
    debug.enabled = false;

    try {
        global.config = { pool: {} };
        const state = {
            threadName: "(Test) ",
            activeConnectionsByIP: {},
            activeConnectionsBySubnet: {},
            activeMiners: new Map(),
            activeMinerSockets: new Map(),
            freeEthExtranonces: []
        };
        const serverFactory = createServerFactory({
            debug,
            fs: require("node:fs"),
            net: require("node:net"),
            tls: require("node:tls"),
            state,
            formatPoolEvent(label, fields) {
                ++formatCalls;
                return `${label}: ${JSON.stringify(fields)}`;
            },
            handleMinerData(_socket, _id, _method, _params, _ip, _port, sendReply) {
                sendReply(null, { ok: true });
            },
            removeMiner() {}
        });

        const socket = new EventEmitter();
        socket.remoteAddress = "127.0.0.2";
        socket.writable = true;
        socket.destroyed = false;
        socket.finalizing = false;
        socket.setKeepAlive = function setKeepAlive() {};
        socket.setEncoding = function setEncoding() {};
        socket.write = function write() {};
        socket.end = function end() {
            socket.writable = false;
        };
        socket.destroy = function destroy() {
            socket.writable = false;
            socket.destroyed = true;
        };

        const handleSocket = serverFactory.createPoolSocketHandler({ port: 39001, portType: "pplns" });
        handleSocket(socket);
        socket.emit("data", `${JSON.stringify({ id: 1, method: "login", params: { login: "wallet" } })}\n`);
        socket.emit("close");

        assert.equal(formatCalls, 0);
    } finally {
        global.config = originalConfig;
    }
});

test("reply serialization keeps v2 metadata outside the boolean authorization result", () => {
    const originalConfig = global.config;
    const debug = function noopDebug() {};
    debug.enabled = false;
    let socket;

    try {
        global.config = { pool: {} };
        const state = {
            threadName: "(Test) ", activeConnectionsByIP: {}, activeConnectionsBySubnet: {},
            activeMiners: new Map(), activeMinerSockets: new Map(), freeEthExtranonces: []
        };
        const serverFactory = createServerFactory({
            debug, fs: require("node:fs"), net: require("node:net"), tls: require("node:tls"), state,
            handleMinerData(_socket, _id, method, _params, _ip, _port, sendReply) {
                if (method === "mining.authorize") sendReply(null, true, { type: "v2" });
                else sendReply(null, true);
            },
            removeMiner() {}
        });
        const writes = [];
        socket = new EventEmitter();
        Object.assign(socket, {
            remoteAddress: "127.0.0.2", writable: true, destroyed: false,
            setKeepAlive() {}, setEncoding() {},
            write(payload) { writes.push(JSON.parse(payload)); },
            destroy() { socket.destroyed = true; socket.writable = false; }
        });
        serverFactory.createPoolSocketHandler({ port: 39001, portType: "pplns" })(socket);
        socket.emit("data", `${JSON.stringify({ id: 2, method: "mining.authorize", params: {} })}\n`);
        socket.emit("data", `${JSON.stringify({ id: 3, method: "keepalive", params: {} })}\n`);

        assert.deepEqual(writes[0], { jsonrpc: "2.0", id: 2, error: null, result: true, type: "v2" });
        assert.deepEqual(writes[1], { jsonrpc: "2.0", id: 3, error: null, result: true });
    } finally {
        if (socket) socket.emit("close");
        global.config = originalConfig;
    }
});

test("reply serialization failures stay socket-local for asynchronous and delayed replies", async () => {
    const originalConfig = global.config;
    const circular = {};
    circular.self = circular;
    const debug = function noopDebug() {};
    debug.enabled = false;

    try {
        global.config = { pool: {} };
        const state = {
            threadName: "(Test) ",
            activeConnectionsByIP: {},
            activeConnectionsBySubnet: {},
            activeMiners: new Map(),
            activeMinerSockets: new Map(),
            freeEthExtranonces: []
        };
        const serverFactory = createServerFactory({
            debug,
            fs: require("node:fs"),
            net: require("node:net"),
            tls: require("node:tls"),
            state,
            handleMinerData(_socket, _id, method, _params, _ip, _port, sendReply, sendReplyFinal) {
                if (method === "asynchronous") setImmediate(() => sendReply(null, circular));
                else if (method === "delayed") sendReplyFinal(circular, 600);
                else sendReply(null, { ok: true });
            },
            removeMiner() {}
        });
        const handleSocket = serverFactory.createPoolSocketHandler({ port: 39001, portType: "pplns" });

        function makeSocket(remotePort) {
            const writes = [];
            const socket = new EventEmitter();
            socket.remoteAddress = "127.0.0.2";
            socket.remotePort = remotePort;
            socket.writable = true;
            socket.destroyed = false;
            socket.setKeepAlive = function setKeepAlive() {};
            socket.setEncoding = function setEncoding() {};
            socket.write = function write(payload) { writes.push(payload); };
            socket.end = function end(payload) {
                if (payload) writes.push(payload);
                socket.writable = false;
            };
            socket.destroy = function destroy() {
                socket.destroyed = true;
                socket.writable = false;
            };
            handleSocket(socket);
            return { socket, writes };
        }

        for (const method of ["asynchronous", "delayed"]) {
            const { socket, writes } = makeSocket(method === "asynchronous" ? 40001 : 40002);
            assert.doesNotThrow(() => socket.emit("data", `${JSON.stringify({ id: 1, method, params: {} })}\n`));
            if (method === "asynchronous") await new Promise((resolve) => setImmediate(resolve));
            assert.equal(socket.destroyed, true);
            assert.equal(socket.finalizing, true);
            assert.equal(socket.destroyReason, "reply-serialization");
            assert.deepEqual(writes, []);
            assert.ok(!socket.finalReplyTimer);
            socket.emit("close");
        }

        const { socket: healthySocket, writes: healthyWrites } = makeSocket(40003);
        healthySocket.emit("data", `${JSON.stringify({ id: "healthy", method: "healthy", params: {} })}\n`);
        assert.equal(healthySocket.destroyed, false);
        assert.equal(JSON.parse(healthyWrites[0]).id, "healthy");
        healthySocket.emit("close");
    } finally {
        global.config = originalConfig;
    }
});

test("reply write backpressure closes only the slow socket", () => {
    const originalConfig = global.config;
    const debug = function noopDebug() {};
    debug.enabled = false;

    try {
        global.config = { pool: {} };
        const state = {
            threadName: "(Test) ",
            activeConnectionsByIP: {},
            activeConnectionsBySubnet: {},
            activeMiners: new Map(),
            activeMinerSockets: new Map(),
            freeEthExtranonces: []
        };
        const serverFactory = createServerFactory({
            debug,
            fs: require("node:fs"),
            net: require("node:net"),
            tls: require("node:tls"),
            state,
            handleMinerData(_socket, _id, _method, _params, _ip, _port, sendReply) {
                sendReply(null, { ok: true });
            },
            removeMiner() {}
        });
        const socket = new EventEmitter();
        socket.remoteAddress = "127.0.0.2";
        socket.writable = true;
        socket.destroyed = false;
        socket.setKeepAlive = function setKeepAlive() {};
        socket.setEncoding = function setEncoding() {};
        socket.write = function write() { return false; };
        socket.destroy = function destroy() {
            socket.destroyed = true;
            socket.writable = false;
        };

        serverFactory.createPoolSocketHandler({ port: 39001, portType: "pplns" })(socket);
        socket.emit("data", `${JSON.stringify({ id: 1, method: "test", params: {} })}\n`);

        assert.equal(socket.destroyed, true);
        assert.equal(socket.finalizing, true);
        assert.equal(socket.destroyReason, "write-backpressure");
        socket.emit("close");
    } finally {
        global.config = originalConfig;
    }
});

test("eth-style nonces are deduped across miners on the same block template", () => {
    const originalConfig = global.config;
    const originalCoinFuncs = global.coinFuncs;
    const originalWarn = console.warn;
    const warnings = [];

    try {
        console.warn = function captureWarning(message) {
            warnings.push(message);
        };
        global.config = {
            pool: {
                minerThrottleShareWindow: 10,
                minerThrottleSharePerSec: 1000,
                submitRateLimitPerSecond: 1000000,
                submitRateLimitBurst: 1000000,
                trustedMiners: false,
                targetTime: 30
            }
        };
        const sharedNonceProfile = {
            pool: {
                sharedTemplateNonces: true,
                submitSuccess: "boolean",
                parseMiningSubmitParams({ params }) {
                    params.nonce = params.raw_params[2];
                    return true;
                },
                validateSubmitParams({ job, normalizeExtraNonceSubmitNonce, params, state }) {
                    params.nonce = normalizeExtraNonceSubmitNonce(params.nonce, job.extraNonce);
                    return state.nonceCheck64.test(params.nonce);
                },
                submissionKey({ params }) {
                    return params.nonce;
                }
            }
        };
        global.coinFuncs = {
            getJobProfile(job) {
                return job && job.blob_type_num === 102 ? sharedNonceProfile : { pool: {} };
            },
            nonceSize() {
                return 8;
            },
            c29ProofSize() {
                return 0;
            }
        };

        const stateTools = createPoolState();
        const { state, retention, touchTimedEntry } = stateTools;
        state.activeBlockTemplates.ETH = {
            idHash: "eth-template-1",
            timeCreated: Date.now()
        };
        state.lastCoinHashFactorMM.ETH = 1;

        let shareCalls = 0;
        let invalidShareCalls = 0;
        let shareResult = true;
        const protocolHandler = createProtocolHandler({
            debug() {},
            retention,
            state,
            touchTimedEntry,
            utils: {
                getNewId() {
                    return "unused";
                },
                getNewEthExtranonceId() {
                    return 1;
                },
                ethExtranonce() {
                    return "0001";
                }
            },
            createMiner() {
                throw new Error("createMiner should not be called during direct submit tests");
            },
            addProxyMiner() {
                return true;
            },
            adjustMinerDiff() {
                return false;
            },
            shareProcessor: {
                processShare(_miner, _job, _blockTemplate, _params, callback) {
                    shareCalls += 1;
                    callback(shareResult);
                }
            },
            removeMiner() {},
            processSend() {}
        });

        function createMiner(id, payout, extraNonce, jobId) {
            const job = {
                id: jobId,
                coin: "ETH",
                blob_type_num: 102,
                blockHash: "eth-template-1",
                extraNonce,
                difficulty: 1,
                coinHashFactor: 1
            };
            const miner = {
                id,
                payout,
                logString: `${payout}:${jobId}`,
                proxy: false,
                validJobs: {
                    toarray() {
                        return [job];
                    }
                },
                hasSubmittedValidShare: false,
                invalidJobIdCount: 0,
                touchProtocolActivity() {},
                touchValidShare() {
                    miner.hasSubmittedValidShare = true;
                },
                checkBan() {
                    return false;
                },
                storeInvalidShare() {
                    invalidShareCalls += 1;
                },
                sendSameCoinJob() {}
            };
            state.activeMiners.set(id, miner);
            return { miner, job };
        }

        const minerA = createMiner("miner-a", "wallet-a", "0008", "job-a");
        const minerB = createMiner("miner-b", "wallet-b", "0007", "job-b");

        function submitShare(minerId, jobId, nonce) {
            const replies = [];
            const finals = [];
            protocolHandler(
                { miner_id: minerId },
                `${minerId}-${jobId}`,
                "submit",
                {
                    id: minerId,
                    job_id: jobId,
                    nonce,
                    result: "f".repeat(64)
                },
                "127.0.0.2",
                { port: 39002, portType: "pplns" },
                function onReply(error, result) {
                    replies.push({ error, result });
                },
                function onFinal(error, timeout) {
                    finals.push({ error, timeout });
                },
                function onPush() {}
            );
            return { replies, finals };
        }

        const firstSubmit = submitShare(minerA.miner.id, minerA.job.id, "0x0008000000000001");
        shareResult = false;
        const failedSubmit = submitShare(minerA.miner.id, minerA.job.id, "0x0008000000000002");
        shareResult = null;
        const throttledSubmit = submitShare(minerA.miner.id, minerA.job.id, "0x0008000000000003");
        shareResult = true;
        const replaySubmit = submitShare(minerB.miner.id, minerB.job.id, "0x0008000000000001");

        assert.deepEqual(firstSubmit.finals, []);
        assert.deepEqual(firstSubmit.replies, [{ error: null, result: true }]);
        assert.deepEqual(failedSubmit.replies, [{ error: "Low difficulty share", result: undefined }]);
        assert.deepEqual(throttledSubmit.replies, [{ error: "Throttled down share submission (please increase difficulty)", result: undefined }]);
        assert.deepEqual(replaySubmit.finals, []);
        assert.deepEqual(replaySubmit.replies, [{ error: "Duplicate share", result: undefined }]);
        assert.equal(shareCalls, 3);
        assert.equal(invalidShareCalls, 1);
        assert.equal(state.activeBlockTemplates.ETH.templateSubmissions.has("0008000000000001"), true);
        assert.equal(state.activeBlockTemplates.ETH.templateSubmissions.has("0008000000000002"), false);
        assert.equal(state.activeBlockTemplates.ETH.templateSubmissions.has("0008000000000003"), false);

        const templateSubmissionLimit = 65536;
        for (let index = 4; index < templateSubmissionLimit + 3; ++index) {
            submitShare(minerA.miner.id, minerA.job.id, `0x0008${  index.toString(16).padStart(12, "0")}`);
        }
        const replayAfterChurn = submitShare(minerB.miner.id, minerB.job.id, "0x0008000000000001");
        const overCapacitySubmit = submitShare(minerA.miner.id, minerA.job.id, `0x0008${  (templateSubmissionLimit + 3).toString(16).padStart(12, "0")}`);
        const secondOverCapacitySubmit = submitShare(minerA.miner.id, minerA.job.id, `0x0008${  (templateSubmissionLimit + 4).toString(16).padStart(12, "0")}`);

        assert.deepEqual(replayAfterChurn.replies, [{ error: "Duplicate share", result: undefined }]);
        assert.deepEqual(overCapacitySubmit.replies, [{ error: "Too many share submissions for the current template. Wait for a new template.", result: undefined }]);
        assert.deepEqual(secondOverCapacitySubmit.replies, [{ error: "Too many share submissions for the current template. Wait for a new template.", result: undefined }]);
        assert.equal(shareCalls, templateSubmissionLimit + 2);
        assert.equal(state.activeBlockTemplates.ETH.templateSubmissions.size, templateSubmissionLimit);
        assert.equal(state.activeBlockTemplates.ETH.templateSubmissions.has("0008000000000001"), true);
        assert.equal(state.activeBlockTemplates.ETH.templateSubmissions.has("0008000000010002"), true);
        assert.equal(state.activeBlockTemplates.ETH.templateSubmissions.has("0008000000010003"), false);
        assert.equal(warnings.filter((warning) => warning.includes("Template share limit")).length, 1);
    } finally {
        console.warn = originalWarn;
        global.config = originalConfig;
        global.coinFuncs = originalCoinFuncs;
    }
});

test("C29 proof submit modes require fixed-size uint32 edge arrays", () => {
    const proofSize = 42;
    const validProof = Array.from({ length: proofSize }, function proofEdge(_, index) { return index; });
    validProof[proofSize - 1] = 0xffffffff;
    const submitModes = [{
        name: "generic proof",
        settings: pool.grin(),
        params: { nonce: 7 }
    }, {
        name: "XTM-C",
        settings: pool.xtmC(),
        params: { nonce: "abcd000000000001" }
    }];
    const baseContext = {
        coinFuncs: {
            c29ProofSize() {
                return proofSize;
            }
        },
        job: { blob_type_num: 107 },
        miner: { eth_extranonce: "abcd" },
        state: { nonceCheck64: /^[0-9a-f]{16}$/ }
    };

    for (const mode of submitModes) {
        assert.equal(mode.settings.validateSubmitParams({
            ...baseContext,
            params: { ...mode.params, pow: validProof }
        }), true, `${mode.name} rejected uint32 boundary values`);

        for (const invalidEdge of ["1", -1, 0x100000000, 1.5, NaN, Infinity]) {
            const invalidProof = validProof.slice();
            invalidProof[1] = invalidEdge;
            assert.equal(mode.settings.validateSubmitParams({
                ...baseContext,
                params: { ...mode.params, pow: invalidProof }
            }), false, `${mode.name} accepted invalid edge ${String(invalidEdge)}`);
        }

        assert.equal(mode.settings.validateSubmitParams({
            ...baseContext,
            params: { ...mode.params, pow: validProof.slice(1) }
        }), false, `${mode.name} accepted the wrong proof size`);
    }

    const genericProofMode = submitModes[0];
    for (const nonce of [0, 0xffffffff]) {
        assert.equal(genericProofMode.settings.validateSubmitParams({
            ...baseContext,
            params: { nonce, pow: validProof }
        }), true, `generic proof rejected uint32 nonce ${nonce}`);
    }
    for (const nonce of ["1", -1, 0x100000000, 1.5, NaN, Infinity]) {
        assert.equal(genericProofMode.settings.validateSubmitParams({
            ...baseContext,
            params: { nonce, pow: validProof }
        }), false, `generic proof accepted invalid nonce ${String(nonce)}`);
    }
});

test("XTM-C proofs are deduped across jobs on the same block template", () => {
    const originalConfig = global.config;
    const originalCoinFuncs = global.coinFuncs;

    try {
        global.config = {
            pool: {
                minerThrottleShareWindow: 10,
                minerThrottleSharePerSec: 1000,
                trustedMiners: false,
                targetTime: 30
            }
        };
        const xtmCPool = pool.xtmC();
        const xtmCProfile = { pool: xtmCPool };
        global.coinFuncs = {
            getJobProfile(job) {
                return job && job.blob_type_num === 107 ? xtmCProfile : { pool: {} };
            },
            nonceSize() {
                return 8;
            },
            c29ProofSize() {
                return 42;
            }
        };

        assert.equal(xtmCPool.sharedTemplateNonces, false);
        assert.equal(xtmCPool.sharedTemplateSubmissions, true);

        const stateTools = createPoolState();
        const { state, retention, touchTimedEntry } = stateTools;
        state.activeBlockTemplates["XTM-C"] = {
            idHash: "xtm-c-template-1",
            timeCreated: Date.now()
        };
        state.lastCoinHashFactorMM["XTM-C"] = 1;

        let shareCalls = 0;
        let invalidShareCalls = 0;
        let synchronousShareError = null;
        const protocolHandler = createProtocolHandler({
            debug() {},
            retention,
            state,
            touchTimedEntry,
            utils: {
                getNewId() {
                    return "unused";
                },
                getNewEthExtranonceId() {
                    return 1;
                },
                ethExtranonce() {
                    return "abcd";
                }
            },
            createMiner() {
                throw new Error("createMiner should not be called during direct submit tests");
            },
            addProxyMiner() {
                return true;
            },
            adjustMinerDiff() {
                return false;
            },
            shareProcessor: {
                processShare(_miner, _job, _blockTemplate, _params, callback) {
                    shareCalls += 1;
                    if (synchronousShareError) throw synchronousShareError;
                    callback(true);
                }
            },
            removeMiner() {},
            processSend() {}
        });

        const jobs = ["xtm-job-a", "xtm-job-b"].map(function createJob(id) {
            return {
                id,
                coin: "XTM-C",
                blob_type_num: 107,
                blockHash: "xtm-c-template-1",
                difficulty: 1,
                coinHashFactor: 1,
                submissions: new Map()
            };
        });
        const miner = {
            id: "xtm-miner",
            payout: "xtm-wallet",
            logString: "xtm-wallet:worker",
            eth_extranonce: "abcd",
            proxy: false,
            validJobs: {
                toarray() {
                    return jobs;
                }
            },
            hasSubmittedValidShare: false,
            invalidJobIdCount: 0,
            touchProtocolActivity() {},
            touchValidShare() {
                miner.hasSubmittedValidShare = true;
            },
            checkBan() {
                return false;
            },
            storeInvalidShare() {
                invalidShareCalls += 1;
            },
            sendSameCoinJob() {}
        };
        state.activeMiners.set(miner.id, miner);

        function submitShare(id, jobId, nonce, proof) {
            const replies = [];
            protocolHandler(
                { miner_id: miner.id },
                id,
                "submit",
                {
                    id: miner.id,
                    job_id: jobId,
                    nonce,
                    pow: proof
                },
                "127.0.0.2",
                { port: 39002, portType: "pplns" },
                function onReply(error, result) {
                    replies.push({ error, result });
                },
                function onFinal() {},
                function onPush() {}
            );
            return replies;
        }

        const firstProof = Array.from({ length: 42 }, function proofEdge(_, index) { return index + 1; });
        const secondProof = firstProof.map(function nextProofEdge(edge) { return edge + 100; });
        const retryProof = firstProof.map(function retryProofEdge(edge) { return edge + 200; });
        const malformedProof = firstProof.slice();
        malformedProof[0] = "9".repeat(4096);
        const firstSubmit = submitShare("submit-a", jobs[0].id, "abcd000000000001", firstProof);
        const replaySubmit = submitShare("submit-b", jobs[1].id, "abcd000000000001", firstProof);
        const malformedSubmit = submitShare("submit-c", jobs[1].id, "abcd000000000002", malformedProof);

        synchronousShareError = new Error("synchronous share failure");
        assert.throws(function submitThrowingShare() {
            submitShare("submit-d", jobs[1].id, "abcd000000000003", retryProof);
        }, /synchronous share failure/);
        synchronousShareError = null;

        assert.equal(jobs[1].submissions.has(retryProof.join(":")), false);
        assert.equal(state.activeBlockTemplates["XTM-C"].templateSubmissions.has(retryProof.join(":")), false);

        const retrySubmit = submitShare("submit-e", jobs[1].id, "abcd000000000003", retryProof);
        const freshSubmit = submitShare("submit-c", jobs[1].id, "abcd000000000002", secondProof);

        assert.deepEqual(firstSubmit, [{ error: null, result: true }]);
        assert.deepEqual(replaySubmit, [{ error: "Duplicate share", result: undefined }]);
        assert.deepEqual(malformedSubmit, [{ error: "Duplicate share", result: undefined }]);
        assert.deepEqual(retrySubmit, [{ error: null, result: true }]);
        assert.deepEqual(freshSubmit, [{ error: null, result: true }]);
        assert.equal(shareCalls, 4);
        assert.equal(invalidShareCalls, 2);
        assert.equal(jobs[0].submissions.has(firstProof.join(":")), true);
        assert.equal(jobs[1].submissions.has(firstProof.join(":")), false);
        assert.equal(jobs[1].submissions.has(secondProof.join(":")), true);
        assert.equal(jobs[1].submissions.has(retryProof.join(":")), true);
        assert.equal(state.activeBlockTemplates["XTM-C"].templateSubmissions.has(firstProof.join(":")), true);
        assert.equal(state.activeBlockTemplates["XTM-C"].templateSubmissions.size, 3);
    } finally {
        global.config = originalConfig;
        global.coinFuncs = originalCoinFuncs;
    }
});

test("share processor records accepted shares through the common verification path", async () => {
    const messages = [];
    const debug = function captureDebug() {};
    debug.enabled = false;
    const databaseShares = [];
    const walletTrust = { wallet: 0 };
    const walletLastSeeTime = {};
    const activeBlockTemplates = {
        "": { idHash: "active-template" }
    };
    const minerWallets = {
        wallet: {
            connectTime: Date.now(),
            count: 1,
            hashes: 0,
            last_ver_shares: 0
        }
    };
    const lastMinerLogTime = {};

    global.config = {
        pool: {
            shareAccTime: 60,
            targetTime: 30,
            trustThreshold: 1,
            trustMin: 0,
            trustedMiners: false,
            minerThrottleSharePerSec: 1000,
            minerThrottleShareWindow: 10
        },
        daemon: {
            port: 39001
        },
        pool_id: 7,
        general: {
            adminEmail: "admin@example.invalid"
        }
    };
    global.protos = {
        Share: {
            encode(payload) {
                return payload;
            }
        }
    };
    global.database = {
        storeShare(height, payload) {
            databaseShares.push({ height, payload });
        }
    };
    global.support = {
        sendEmail() {}
    };
    const defaultProfile = {
        pool: {}
    };
    global.coinFuncs = {
        constructNewBlob() {
            return Buffer.from("feedbeef", "hex");
        },
        convertBlob(buffer) {
            return Buffer.from(buffer);
        },
        slowHashBuff() {
            return Buffer.from("f".repeat(64), "hex");
        },
        slowHashAsync(_buffer, _blockTemplate, _wallet, callback) {
            callback("f".repeat(64));
        },
        constructMMChildBlockBlob() {
            throw new Error("MM path should not be used in this test");
        },
        getPoolProfile() {
            return defaultProfile;
        },
        getJobProfile() {
            return defaultProfile;
        }
    };

    const originalSetTimeout = global.setTimeout;
    global.setTimeout = function unrefTimeout(callback, delay, ...args) {
        const timer = originalSetTimeout(callback, delay, ...args);
        if (timer && typeof timer.unref === "function") timer.unref();
        return timer;
    };

    const shareProcessor = createShareProcessor({
        crypto: require("node:crypto"),
        debug,
        divideBaseDiff() {
            return 10n;
        },
        bigIntFromBuffer() {
            return 1n;
        },
        bigIntToBuffer(value, options) {
            let hex = BigInt(value).toString(16);
            if (hex.length % 2) hex = `0${hex}`;
            if (options && options.size) hex = hex.padStart(options.size * 2, "0");
            const buffer = Buffer.from(hex, "hex");
            return options && options.endian === "little" ? Buffer.from(buffer).reverse() : buffer;
        },
        toBigInt(value) {
            return BigInt(value);
        },
        baseRavenDiff: 1,
        anchorState: { current: 101 },
        activeBlockTemplates,
        proxyMiners: {},
        minerWallets,
        ipWhitelist: {},
        walletTrust,
        walletLastSeeTime,
        processSend(message) {
            messages.push(message.type);
        },
        addProxyMiner() {
            return true;
        },
        adjustMinerDiff() {
            return false;
        },
        getThreadName() {
            return "(Test) ";
        },
        formatCoinPort(coin) {
            return coin === "" ? "XMR/39001" : `${coin}/39002`;
        },
        formatPoolEvent() {
            assert.fail("disabled debug must not format share events");
        },
        getLastMinerLogTime() {
            return lastMinerLogTime;
        },
        setLastMinerLogTime(nextValue) {
            clearObject(lastMinerLogTime);
            Object.assign(lastMinerLogTime, nextValue);
        }
    });

    try {
        const accepted = await new Promise((resolve) => {
            shareProcessor.processShare({
                payout: "wallet",
                address: "wallet",
                paymentID: null,
                wallet_key: "wallet-key ",
                poolTypeEnum: 0,
                identifier: "worker-a",
                logString: "wallet:worker-a",
                proxy: false,
                hashes: 0,
                sendSameCoinJob() {
                    throw new Error("sendSameCoinJob should not be called for a valid share");
                }
            }, {
                blob_type_num: 0,
                difficulty: 10,
                rewarded_difficulty: 10,
                rewarded_difficulty2: 10,
                norm_diff: 10,
                coinHashFactor: 1,
                extraNonce: 0,
                height: 101,
                coin: ""
            }, {
                port: 39001,
                coin: "",
                idHash: "active-template",
                buffer: Buffer.alloc(32),
                reserved_offset: 0,
                height: 101,
                difficulty: 1000
            }, {
                nonce: "00000001",
                result: "f".repeat(64)
            }, resolve);
        });

        assert.equal(accepted, true);
        assert.deepEqual(messages, ["normalShare"]);
        assert.equal(databaseShares.length, 0);
    } finally {
        shareProcessor.resetShareState();
        global.setTimeout = originalSetTimeout;
    }
});

test("share accumulator advances height monotonically without extra flushes across block heights", async () => {
    const debug = function captureDebug() {};
    debug.enabled = false;
    const databaseShares = [];
    const activeBlockTemplates = {
        "": { idHash: "template-102" }
    };
    const minerWallets = {
        wallet: {
            connectTime: Date.now(),
            count: 1,
            hashes: 0,
            last_ver_shares: 0
        }
    };
    const lastMinerLogTime = {};

    global.config = {
        pool: {
            shareAccTime: 60,
            targetTime: 30,
            trustThreshold: 1,
            trustMin: 0,
            trustedMiners: false,
            minerThrottleSharePerSec: 1000,
            minerThrottleShareWindow: 10
        },
        daemon: {
            port: 39001
        },
        pool_id: 7,
        general: {
            adminEmail: "admin@example.invalid"
        }
    };
    global.protos = {
        Share: {
            encode(payload) {
                return payload;
            }
        }
    };
    global.database = {
        role: "remote",
        storeShare(height, payload) {
            databaseShares.push({ height, payload });
        }
    };
    global.support = {
        sendEmail() {}
    };
    const defaultProfile = { pool: {} };
    global.coinFuncs = {
        constructNewBlob() {
            return Buffer.from("feedbeef", "hex");
        },
        convertBlob(buffer) {
            return Buffer.from(buffer);
        },
        slowHashBuff() {
            return Buffer.from("f".repeat(64), "hex");
        },
        slowHashAsync(_buffer, _blockTemplate, _wallet, callback) {
            callback("f".repeat(64));
        },
        constructMMChildBlockBlob() {
            throw new Error("MM path should not be used in this test");
        },
        getPoolProfile() {
            return defaultProfile;
        },
        getJobProfile() {
            return defaultProfile;
        }
    };

    const originalDateNow = Date.now;
    const originalSetTimeout = global.setTimeout;
    let fakeNow = 1700000000000;
    const scheduled = [];
    Date.now = () => fakeNow;
    global.setTimeout = function captureTimeout(callback, _delay, ...args) {
        scheduled.push(() => callback(...args));
        return { unref() {} };
    };

    const shareProcessor = createShareProcessor({
        crypto: require("node:crypto"),
        debug,
        divideBaseDiff() {
            return 1000n;
        },
        bigIntFromBuffer() {
            return 1n;
        },
        bigIntToBuffer(value, options) {
            let hex = BigInt(value).toString(16);
            if (hex.length % 2) hex = `0${hex}`;
            if (options && options.size) hex = hex.padStart(options.size * 2, "0");
            const buffer = Buffer.from(hex, "hex");
            return options && options.endian === "little" ? Buffer.from(buffer).reverse() : buffer;
        },
        toBigInt(value) {
            return BigInt(value);
        },
        baseRavenDiff: 1,
        anchorState: { current: 101 },
        activeBlockTemplates,
        proxyMiners: {},
        minerWallets,
        ipWhitelist: {},
        walletTrust: { wallet: 0 },
        walletLastSeeTime: {},
        processSend() {},
        addProxyMiner() {
            return true;
        },
        adjustMinerDiff() {
            return false;
        },
        clearWalletSessionTrust() {},
        getThreadName() {
            return "(Test) ";
        },
        formatCoinPort(coin) {
            return coin === "" ? "XMR/39001" : `${coin}/39002`;
        },
        getLastMinerLogTime() {
            return lastMinerLogTime;
        },
        setLastMinerLogTime(nextValue) {
            clearObject(lastMinerLogTime);
            Object.assign(lastMinerLogTime, nextValue);
        }
    });

    const miner = {
        payout: "wallet",
        payout_div: null,
        address: "wallet",
        paymentID: null,
        wallet_key: "wallet-key ",
        poolTypeEnum: 0,
        identifier: "worker-a",
        logString: "wallet:worker-a",
        proxy: false,
        hashes: 0,
        sendSameCoinJob() {
            throw new Error("sendSameCoinJob should not be called for a valid share");
        }
    };

    const submitAtHeight = (height, blockDiff, diff, nonce) => new Promise((resolve) => {
        shareProcessor.processShare(miner, {
            blob_type_num: 0,
            difficulty: diff,
            rewarded_difficulty: diff,
            rewarded_difficulty2: diff,
            norm_diff: diff,
            coinHashFactor: 1,
            extraNonce: 0,
            height,
            coin: ""
        }, {
            port: 39001,
            coin: "",
            idHash: `template-${height}`,
            buffer: Buffer.alloc(32),
            reserved_offset: 0,
            height,
            difficulty: blockDiff
        }, {
            nonce,
            result: "f".repeat(64)
        }, resolve);
    });

    try {
        assert.equal(await submitAtHeight(101, 10000, 10, "00000001"), true);
        fakeNow += 5000;
        assert.equal(await submitAtHeight(102, 12000, 500, "00000002"), true);
        fakeNow += 1000;
        // A late H share arriving after H+1 must not pull the bucket back to H.
        assert.equal(await submitAtHeight(101, 10000, 5, "00000003"), true);
        assert.equal(databaseShares.length, 0, "height advance must not trigger extra LMDB flushes");

        fakeNow += 61000;
        assert.equal(scheduled.length, 1);
        scheduled[0]();

        assert.equal(databaseShares.length, 1);
        assert.equal(databaseShares[0].height, 102);
        assert.equal(databaseShares[0].payload.blockHeight, 102);
        assert.equal(databaseShares[0].payload.blockDiff, 12000);
        assert.equal(databaseShares[0].payload.shares2, 515);
        assert.equal(databaseShares[0].payload.share_num, 3);
    } finally {
        shareProcessor.resetShareState();
        Date.now = originalDateNow;
        global.setTimeout = originalSetTimeout;
    }
});

test("rejects method submit for named-submit Pearl jobs before running native identity work", () => {
    const previousCoinFuncs = global.coinFuncs;
    const previousConfig = global.config;
    try {
        let nativeIdentityCalls = 0;
        global.config = { pool: { targetTime: 30 } };
        global.coinFuncs = {
            getJobProfile() {
                return pearlProfile;
            },
            pearlSolutionId() {
                nativeIdentityCalls += 1;
                return { valid: false };
            }
        };

        const { state, retention, touchTimedEntry } = createPoolState();
        state.activeBlockTemplates["PRL"] = { idHash: "prl-tpl-1", timeCreated: Date.now() };
        state.lastCoinHashFactorMM["PRL"] = 1;

        let shareCalls = 0;
        let invalidShareCalls = 0;
        const protocolHandler = createProtocolHandler({
            debug() {},
            retention,
            state,
            touchTimedEntry,
            utils: {
                getNewId() { return "unused"; },
                getNewEthExtranonceId() { return 1; },
                ethExtranonce() { return "abcd"; }
            },
            createMiner() { throw new Error("unexpected createMiner"); },
            addProxyMiner() { return true; },
            adjustMinerDiff() { return false; },
            shareProcessor: {
                processShare() { shareCalls += 1; }
            },
            removeMiner() {},
            processSend() {}
        });

        const job = {
            id: "prl-job-1",
            coin: "PRL",
            blob_type_num: 109,
            blockHash: "prl-tpl-1",
            difficulty: 1000,
            coinHashFactor: 1,
            submissions: new Map()
        };
        const miner = {
            id: "prl-miner",
            payout: "prl-wallet",
            logString: "prl-wallet:worker",
            proxy: false,
            validJobs: { toarray() { return [job]; } },
            hasSubmittedValidShare: false,
            invalidJobIdCount: 0,
            touchProtocolActivity() {},
            touchValidShare() {},
            checkBan() { return false; },
            storeInvalidShare() { invalidShareCalls += 1; },
            sendSameCoinJob() {}
        };
        state.activeMiners.set(miner.id, miner);

        const replies = [];
        protocolHandler(
            { miner_id: miner.id },
            1,
            "submit",
            { id: miner.id, job_id: job.id, plain_proof: Buffer.from("proof").toString("base64") },
            "127.0.0.2",
            { port: 39002, portType: "pplns" },
            (error, result) => { replies.push({ error, result }); },
            () => {},
            () => {}
        );

        assert.equal(nativeIdentityCalls, 0);
        assert.equal(shareCalls, 0);
        assert.equal(invalidShareCalls, 1);
        assert.equal(replies.length, 1);
        assert.equal(replies[0].error, "Invalid job params");
    } finally {
        global.coinFuncs = previousCoinFuncs;
        global.config = previousConfig;
    }
});
});
