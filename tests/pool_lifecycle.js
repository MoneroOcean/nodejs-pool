"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const createLifecycle = require("../lib/pool/lifecycle.js");

test("pool startup reports a host reboot once per boot", () => {
    const emails = [];
    let bootId = "boot-one\n";
    let marker;
    const saved = {config: global.config, support: global.support, setInterval, setTimeout, log: console.log};
    try {
        global.config = {ports: [], daemon: {}, general: {adminEmail: "ops@example.invalid"}, hostname: "test"};
        global.support = {sendEmail(_recipient, subject) { emails.push(subject); }};
        global.setInterval = () => null;
        global.setTimeout = () => null;
        console.log = () => {};
        function startPool() {
            createLifecycle({
                cluster: {on() {}},
                fs: {
                    readFileSync(file) {
                        if (file === "/proc/sys/kernel/random/boot_id") return bootId;
                        assert.equal(file, ".pool-started-boot-id");
                        return marker;
                    },
                    existsSync() { return marker !== undefined; },
                    writeFileSync(_file, value) { marker = value; }
                },
                os: {cpus: () => []}, net: {createServer: () => ({listen() {}})},
                state: {threadName: "", newCoinHashFactor: {}, lastCoinHashFactor: {}, lastCoinHashFactorMM: {}},
                minerRegistry: {registerPool() {}}, templateManager: {templateUpdate() {}}
            }).startMaster();
        }
        startPool();
        startPool();
        bootId = "boot-two\n";
        startPool();
        assert.deepEqual(emails, [
            "Pool server test online after host reboot",
            "Pool server test online",
            "Pool server test online after host reboot"
        ]);
    } finally {
        global.config = saved.config;
        global.support = saved.support;
        global.setInterval = saved.setInterval;
        global.setTimeout = saved.setTimeout;
        console.log = saved.log;
    }
});

test("worker startup rejects invalid database IDs and exhausted extranonce capacity", async () => {
    const originalConfig = global.config;
    const originalMysql = global.mysql;
    const originalExit = process.exit;
    const originalError = console.error;
    try {
        for (const [id, maxId, capacity] of [[0, 1, 0], [null, 1, 0], ["bad", 1, 0], [2, 1, 0], [1, 65537, 0], [1, 1, 65537], [1, 1, 1.5]]) {
            const exits = [];
            global.config = {pool_id: 1, max_pool_worker_num: capacity};
            global.mysql = {query(sql) { return Promise.resolve(sql.includes("MAX(id)") ? [{maxId}] : [{id}]); }};
            process.exit = code => { exits.push(code); };
            console.error = () => {};
            createLifecycle({state: {threadName: ""}}).startWorker();
            await new Promise(resolve => setImmediate(resolve));
            assert.deepEqual(exits, [1], JSON.stringify({id, maxId, capacity}));
        }
    } finally {
        global.config = originalConfig;
        global.mysql = originalMysql;
        process.exit = originalExit;
        console.error = originalError;
    }
});

test("worker startup uses a fixed extranonce worker bit width when max_pool_worker_num is unset", async () => {
    const saved = {
        config: global.config, mysql: global.mysql, coinFuncs: global.coinFuncs,
        setInterval, setTimeout, exit: process.exit, log: console.log, error: console.error
    };
    const observed = [];
    try {
        for (const [id, maxId] of [[1, 4], [5, 8]]) {
            const state = {
                threadName: "", ipWhitelist: {}, walletLastCheckTime: {}, lastMinerLogTime: {},
                lastMinerNotifyTime: {}, minerAgents: {}, bannedAddresses: {}, notifyAddresses: {},
                walletTrust: {}, walletLastSeeTime: {}, walletDebug: {}, bannedTmpIPs: {},
                bannedTmpWallets: {}, bannedBigTmpWallets: {}, freeEthExtranonces: [],
                newCoinHashFactor: {}, lastCoinHashFactor: {}, lastCoinHashFactorMM: {}
            };
            global.config = {
                pool_id: 1, worker_num: 1,
                pool: {retargetTime: 30}, ports: [{}], daemon: {enableAlgoSwitching: false},
                general: {adminEmail: ""}, bind_ip: "", hostname: ""
            };
            global.mysql = {
                query(sql) {
                    return Promise.resolve(sql.includes("MAX(id)") ? [{maxId}] : sql.startsWith("SELECT id") ? [{id}] : []);
                }
            };
            global.coinFuncs = {uniqueWorkerId: 0, uniqueWorkerIdBits: 0};
            global.setInterval = () => null;
            global.setTimeout = () => null;
            process.exit = code => { throw new Error(`unexpected exit ${code}`); };
            console.log = () => {};
            console.error = () => {};

            const missingFile = Object.assign(new Error("missing"), {code: "ENOENT"});
            const fakeFs = Object.assign(Object.create(fs), {
                readFileSync() { throw missingFile; },
                readFile(_fileName, _encoding, callback) { queueMicrotask(() => callback(missingFile)); },
                access(_fileName, _mode, callback) { callback(missingFile); },
                writeFile(_fileName, _contents, callback) { callback(null); }
            });
            createLifecycle({
                cluster: {worker: {id}},
                fs: fakeFs,
                os: {cpus: () => []},
                pruneTimedEntries() {},
                retention: {walletCheck: 0, minerLog: 0, minerNotify: 0, minerAgents: 0},
                state,
                minerRegistry: {checkAliveMiners() {}, retargetMiners() {}},
                shareProcessor: {replaceExtraWalletVerify() {}, drainExtraVerifyWalletHashes() { return []; }},
                templateManager: {templateUpdate() {}, anchorBlockUpdate() {}},
                messageHandler() {},
                startPortServers() { return Promise.resolve(); }
            }).startWorker();
            await new Promise(resolve => setImmediate(resolve));
            observed.push({
                id: global.coinFuncs.uniqueWorkerId,
                bits: global.coinFuncs.uniqueWorkerIdBits,
                extranonceCount: state.freeEthExtranonces.length
            });
        }
        assert.deepEqual(observed, [
            {id: 0, bits: 8, extranonceCount: 256},
            {id: 4, bits: 8, extranonceCount: 256}
        ]);
    } finally {
        global.config = saved.config;
        global.mysql = saved.mysql;
        global.coinFuncs = saved.coinFuncs;
        global.setInterval = saved.setInterval;
        global.setTimeout = saved.setTimeout;
        process.exit = saved.exit;
        console.log = saved.log;
        console.error = saved.error;
    }
});

test("worker startup loads the IP whitelist before starting port servers", () => {
    const saved = {
        config: global.config, mysql: global.mysql, coinFuncs: global.coinFuncs,
        setInterval, setTimeout, exit: process.exit, log: console.log, error: console.error
    };
    const expectedWhitelist = {"proxy-one": 1, "proxy-two": 1};
    const syncReads = [];
    const exits = [];
    const state = {
        threadName: "", ipWhitelist: {}, walletLastCheckTime: {}, lastMinerLogTime: {},
        lastMinerNotifyTime: {}, minerAgents: {}, bannedAddresses: {}, notifyAddresses: {},
        walletTrust: {}, walletLastSeeTime: {}, walletDebug: {}, bannedTmpIPs: {},
        bannedTmpWallets: {}, bannedBigTmpWallets: {}, freeEthExtranonces: 0,
        newCoinHashFactor: {}, lastCoinHashFactor: {}, lastCoinHashFactorMM: {}
    };
    const fakeFs = Object.create(fs);
    fakeFs.readFileSync = (fileName, encoding) => {
        syncReads.push({fileName, encoding});
        return fileName === "ip_whitelist.txt" ? "proxy-one\nproxy-two\n" : "";
    };
    const missingFile = Object.assign(new Error("missing test file"), {code: "ENOENT"});
    fakeFs.readFile = (_fileName, _encoding, callback) => queueMicrotask(() => callback(missingFile));
    fakeFs.access = (_fileName, _mode, callback) => callback(missingFile);
    fakeFs.writeFile = (_fileName, _contents, callback) => callback(null);
    let portServersStarted = false;
    try {
        global.config = {
            pool_id: 1, max_pool_worker_num: 10, worker_num: 1,
            pool: {retargetTime: 30}, ports: [{}], daemon: {enableAlgoSwitching: false},
            general: {adminEmail: ""}, bind_ip: "", hostname: ""
        };
        global.mysql = {
            query(sql) {
                const rows = sql.includes("MAX(id)") ? [{maxId: 1}] : sql.startsWith("SELECT id") ? [{id: 1}] : [];
                return {
                    then(callback) {
                        callback(rows);
                        return {catch() {}};
                    }
                };
            }
        };
        global.coinFuncs = {uniqueWorkerIdBits: 0};
        global.setInterval = () => null;
        global.setTimeout = () => null;
        process.exit = code => { exits.push(code); };
        console.log = () => {};
        console.error = () => {};
        createLifecycle({
            cluster: {worker: {id: 1}},
            fs: fakeFs,
            os: {cpus: () => []},
            pruneTimedEntries() {},
            retention: {walletCheck: 0, minerLog: 0, minerNotify: 0, minerAgents: 0},
            state,
            minerRegistry: {checkAliveMiners() {}, retargetMiners() {}},
            shareProcessor: {replaceExtraWalletVerify() {}, drainExtraVerifyWalletHashes() { return []; }},
            templateManager: {templateUpdate() {}, anchorBlockUpdate() {}},
            messageHandler() {},
            startPortServers() {
                assert.deepEqual(syncReads, [{fileName: "ip_whitelist.txt", encoding: "utf8"}]);
                assert.deepEqual(state.ipWhitelist, expectedWhitelist);
                portServersStarted = true;
                return Promise.resolve();
            }
        }).startWorker();
        assert.deepEqual(exits, []);
        assert.equal(portServersStarted, true);
    } finally {
        global.config = saved.config;
        global.mysql = saved.mysql;
        global.coinFuncs = saved.coinFuncs;
        global.setInterval = saved.setInterval;
        global.setTimeout = saved.setTimeout;
        process.exit = saved.exit;
        console.log = saved.log;
        console.error = saved.error;
    }
});

test("worker startup awaits initial ban rules before listening and evicts newly banned miners on refresh", async () => {
    const saved = {
        config: global.config, mysql: global.mysql, coinFuncs: global.coinFuncs,
        setInterval, setTimeout, clearTimeout, exit: process.exit, log: console.log, error: console.error
    };
    const state = {
        threadName: "", ipWhitelist: {}, walletLastCheckTime: {}, lastMinerLogTime: {},
        lastMinerNotifyTime: {}, minerAgents: {}, bannedAddresses: {}, notifyAddresses: {},
        walletTrust: {}, walletLastSeeTime: {}, walletDebug: {}, bannedTmpIPs: {},
        bannedTmpWallets: {}, bannedBigTmpWallets: {}, freeEthExtranonces: 0,
        newCoinHashFactor: {}, lastCoinHashFactor: {}, lastCoinHashFactorMM: {}
    };
    const fakeFs = Object.create(fs);
    const missingFile = Object.assign(new Error("missing test file"), {code: "ENOENT"});
    fakeFs.readFileSync = () => { throw missingFile; };
    fakeFs.readFile = (_fileName, _encoding, callback) => queueMicrotask(() => callback(missingFile));
    fakeFs.access = (_fileName, _mode, callback) => callback(missingFile);
    fakeFs.writeFile = (_fileName, _contents, callback) => callback(null);

    let resolveInitialBans;
    let banRows = [{mining_address: "banned-initial", reason: "Reported as botnet"}];
    let banQueryCount = 0;
    let refreshBansFn = null;
    let evictCalls = 0;
    let portServersStarted = false;
    let bansSeenAtListen = null;

    try {
        global.config = {
            pool_id: 1, max_pool_worker_num: 10, worker_num: 1,
            pool: {retargetTime: 30}, ports: [{}], daemon: {enableAlgoSwitching: false},
            general: {adminEmail: ""}, bind_ip: "", hostname: ""
        };
        global.mysql = {
            query(sql) {
                if (sql.includes("MAX(id)")) return Promise.resolve([{maxId: 1}]);
                if (sql.startsWith("SELECT id")) return Promise.resolve([{id: 1}]);
                if (sql.includes("FROM bans")) {
                    banQueryCount += 1;
                    if (banQueryCount === 1) {
                        return new Promise((resolve) => { resolveInitialBans = resolve; });
                    }
                    return Promise.resolve(banRows);
                }
                return Promise.resolve([]);
            }
        };
        global.coinFuncs = {uniqueWorkerIdBits: 0};
        global.setInterval = (fn, delay) => {
            if (delay === 10 * 60 * 1000 && fn.name === "refreshBans") refreshBansFn = fn;
            return null;
        };
        global.setTimeout = () => ({unref() {}});
        global.clearTimeout = () => {};
        process.exit = () => { throw new Error("unexpected exit"); };
        console.log = () => {};
        console.error = () => {};

        createLifecycle({
            cluster: {worker: {id: 1}},
            fs: fakeFs,
            os: {cpus: () => []},
            pruneTimedEntries() {},
            retention: {walletCheck: 0, minerLog: 0, minerNotify: 0, minerAgents: 0},
            state,
            minerRegistry: {
                checkAliveMiners() {},
                retargetMiners() {},
                evictBannedMiners() { evictCalls += 1; }
            },
            shareProcessor: {replaceExtraWalletVerify() {}, drainExtraVerifyWalletHashes() { return []; }},
            templateManager: {templateUpdate() {}, anchorBlockUpdate() {}},
            messageHandler() {},
            startPortServers() {
                portServersStarted = true;
                bansSeenAtListen = {...state.bannedAddresses};
                return Promise.resolve();
            }
        }).startWorker();

        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(portServersStarted, false, "listeners must wait for the initial bans query");

        resolveInitialBans(banRows);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(portServersStarted, true);
        assert.deepEqual(bansSeenAtListen, {"banned-initial": "Reported as botnet"});
        assert.equal(evictCalls, 1);

        assert.equal(typeof refreshBansFn, "function");
        refreshBansFn();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(evictCalls, 1, "unchanged ban refresh should not trigger extra eviction");

        banRows = [
            {mining_address: "banned-initial", reason: "Reported as botnet"},
            {mining_address: "banned-later", reason: "Reported abuse"}
        ];
        refreshBansFn();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(evictCalls, 2, "newly added ban must immediately evict connected miners");
        assert.equal(state.bannedAddresses["banned-later"], "Reported abuse");
    } finally {
        global.config = saved.config;
        global.mysql = saved.mysql;
        global.coinFuncs = saved.coinFuncs;
        global.setInterval = saved.setInterval;
        global.setTimeout = saved.setTimeout;
        global.clearTimeout = saved.clearTimeout;
        process.exit = saved.exit;
        console.log = saved.log;
        console.error = saved.error;
    }
});

for (const {name, override, initialPolicy, expectedPolicy} of [
    {name: "default direct acceptance", override: undefined, initialPolicy: 2, expectedPolicy: 1},
    {name: "explicit round robin", override: "rr", initialPolicy: 2, expectedPolicy: 2},
    {name: "explicit direct acceptance", override: "none", initialPolicy: 1, expectedPolicy: 1}
]) {
test(`replacement workers retain their logical ID with ${name}`, () => {
    const saved = {config: global.config, support: global.support, setInterval, setTimeout, log: console.log, error: console.error, schedulingOverride: process.env.NODE_CLUSTER_SCHED_POLICY};
    const workers = [];
    const listeners = {};
    const forkEnvironments = [];
    const cluster = {
        SCHED_NONE: 1, schedulingPolicy: initialPolicy,
        fork(env) {
            assert.equal(this.schedulingPolicy, expectedPolicy, "the selected policy survives every fork");
            forkEnvironments.push(env);
            const worker = {id: 10 + workers.length, process: {pid: 100 + workers.length}, on() {}};
            workers.push(worker);
            return worker;
        },
        on(event, listener) { listeners[event] = listener; }
    };
    try {
        if (override === undefined) delete process.env.NODE_CLUSTER_SCHED_POLICY;
        else process.env.NODE_CLUSTER_SCHED_POLICY = override;
        global.config = {ports: [], worker_num: 1, daemon: {}, general: {adminEmail: "ops@example.com"}, bind_ip: "127.0.0.1", hostname: "test"};
        global.support = {sendEmail() {}, sendAdminFyi() {}};
        global.setInterval = () => null;
        global.setTimeout = () => null;
        console.log = () => {};
        console.error = () => {};
        const lifecycle = createLifecycle({
            cluster, os: {cpus: () => [{}]}, net: {createServer: () => ({listen() {}})},
            state: {threadName: "", minerCount: [], workerMinerCounts: {}, newCoinHashFactor: {}, lastCoinHashFactor: {}, lastCoinHashFactorMM: {}},
            minerRegistry: {registerPool() {}}, templateManager: {templateUpdate() {}}, messageHandler() {}
        });
        lifecycle.startMaster();
        listeners.exit(workers[0], 1, "");
        assert.deepEqual(forkEnvironments, [{WORKER_ID: 1}, {WORKER_ID: 1}]);
    } finally {
        global.config = saved.config;
        global.support = saved.support;
        global.setInterval = saved.setInterval;
        global.setTimeout = saved.setTimeout;
        console.log = saved.log;
        console.error = saved.error;
        if (saved.schedulingOverride === undefined) delete process.env.NODE_CLUSTER_SCHED_POLICY;
        else process.env.NODE_CLUSTER_SCHED_POLICY = saved.schedulingOverride;
    }
});
}
