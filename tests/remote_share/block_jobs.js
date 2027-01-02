"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const protobuf = require("protocol-buffers");
const test = require("node:test");

const createPendingJobs = require("../../lib/remote_share/pending_jobs.js");
global.__remoteShareAutostart = false;
const createRemoteShareRuntime = require("../../lib/remote_share.js").createRemoteShareRuntime;
delete global.__remoteShareAutostart;

const PROTOS = protobuf(fs.readFileSync(path.join(__dirname, "..", "..", "lib", "common", "data.proto")));
const DAY_MS = 24 * 60 * 60 * 1000;

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function _waitForCondition(check, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (check()) return;
        await wait(10);
    }
    throw new Error(`Condition not met within ${  timeoutMs  }ms`);
}

function _listenOnPort(port) {
    return new Promise((resolve, reject) => {
        const server = http.createServer();
        server.once("error", reject);
        server.listen(port, "127.0.0.1", function onListen() {
            server.removeListener("error", reject);
            resolve(server);
        });
    });
}

function _closeServer(server) {
    return new Promise((resolve, reject) => {
        server.close(function onClose(error) {
            if (error) {
                reject(error);
                return;
            }
            resolve();
        });
    });
}

async function waitForListening(runtime) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
        const address = runtime.address();
        if (address && address.port) return address;
        await wait(10);
    }
    throw new Error("remote_share runtime did not start listening");
}

function postFrame(port, body) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: "127.0.0.1",
            port,
            path: "/leafApi",
            method: "POST",
            headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": body.length
            }
        }, (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
        });
        req.on("error", reject);
        req.end(body);
    });
}

function installRemoteShareGlobals(overrides) {
    const original = {
        config: global.config,
        database: global.database,
        protos: global.protos,
        coinFuncs: global.coinFuncs,
        support: global.support
    };

    global.config = {
        hostname: "remote-share-test",
        pool_id: 1,
        api: {
            authKey: "secret"
        },
        daemon: {
            port: 18081
        },
        general: {
            adminEmail: "admin@example.com"
        }
    };
    global.database = {
        role: "local",
        storeInvalidShare(_payload, callback) {
            callback(true);
        },
        thread_id: ""
    };
    global.protos = PROTOS;
    global.coinFuncs = {
        getPoolProfile() {
            return { pool: {} };
        },
        COIN2PORT() {
            return 18081;
        },
        PORT2COIN() {
            return "XMR";
        },
        PORT2COIN_FULL() {
            return "XMR";
        }
    };
    global.support = {
        sendEmail() {}
    };

    if (overrides) overrides();

    return function restore() {
        global.config = original.config;
        global.database = original.database;
        global.protos = original.protos;
        global.coinFuncs = original.coinFuncs;
        global.support = original.support;
    };
}

function createMapStorage() {
    const jobs = new Map();
    return {
        jobs,
        save(job) {
            jobs.set(job.key, { ...job });
        },
        remove(key) {
            jobs.delete(key);
        },
        loadDueJobs(now, limit) {
            let nextDueAt = null;
            const dueJobs = [];
            for (const job of jobs.values()) {
                if (job.nextAttemptAt <= now) {
                    dueJobs.push(job);
                } else if (typeof job.nextAttemptAt === "number" && (nextDueAt === null || job.nextAttemptAt < nextDueAt)) {
                    nextDueAt = job.nextAttemptAt;
                }
            }
            const loadedJobs = dueJobs
                .sort((left, right) => left.nextAttemptAt - right.nextAttemptAt || left.createdAt - right.createdAt)
                .slice(0, limit)
                .map((job) => ({ ...job }));
            loadedJobs.nextDueAt = nextDueAt;
            return loadedJobs;
        },
        loadAllJobs() {
            return Array.from(jobs.values()).map((job) => ({ ...job }));
        },
        close() {}
    };
}

function createPendingJobDatabase() {
    const stores = {
        blockDB: new Map(),
        altblockDB: new Map(),
        namedDbs: new Map()
    };
    const dbHandles = new Map();
    const lmdbState = {
        cursorReads: 0,
        cursorCloses: 0
    };
    const resets = [];

    function getStore(db) {
        if (db === database.blockDB) return stores.blockDB;
        if (db === database.altblockDB) return stores.altblockDB;
        throw new Error("Unknown DB handle");
    }

    function getStringStore(db) {
        if (db && stores.namedDbs.has(db.name)) return stores.namedDbs.get(db.name);
        throw new Error("Unknown string DB handle");
    }

    function sortEntries(entries) {
        return Array.from(entries).sort(function byKey(left, right) {
            return String(left[0]).localeCompare(String(right[0]));
        });
    }

    class Cursor {
        constructor(_txn, db) {
            this.entries = sortEntries(getStringStore(db).entries());
            this.index = -1;
        }

        goToFirst() {
            this.index = this.entries.length > 0 ? 0 : -1;
            return this.index === -1 ? null : this.entries[this.index][0];
        }

        goToRange(target) {
            const targetKey = String(target);
            const foundIndex = this.entries.findIndex(([key]) => String(key) >= targetKey);
            this.index = foundIndex;
            return this.index === -1 ? null : this.entries[this.index][0];
        }

        goToNext() {
            if (this.index === -1 || this.index + 1 >= this.entries.length) {
                this.index = -1;
                return null;
            }
            this.index += 1;
            return this.entries[this.index][0];
        }

        getCurrentString(callback) {
            if (this.index === -1) return null;
            const entry = this.entries[this.index];
            lmdbState.cursorReads += 1;
            callback(entry[0], entry[1]);
            return entry[1];
        }

        close() {
            lmdbState.cursorCloses += 1;
        }
    }

    const database = {
        role: "local",
        blockDB: { name: "blockDB" },
        altblockDB: { name: "altblockDB" },
        lmdb: { Cursor },
        env: {
            openDbi(options) {
                const name = options.name || "";
                if (!stores.namedDbs.has(name)) {
                    if (options.create === false) throw new Error("DB not found");
                    stores.namedDbs.set(name, new Map());
                    dbHandles.set(name, { name, close() {} });
                }
                return dbHandles.get(name);
            },
            beginTxn() {
                return {
                    getBinary(db, key) {
                        return getStore(db).has(key) ? getStore(db).get(key) : null;
                    },
                    putBinary(db, key, value) {
                        getStore(db).set(key, Buffer.from(value));
                    },
                    putString(db, key, value) {
                        getStringStore(db).set(key, value);
                    },
                    del(db, key) {
                        getStringStore(db).delete(key);
                    },
                    abort() {},
                    commit() {}
                };
            }
        },
        getCache(key) {
            if (key.indexOf("stats2") >= 0) return { roundHashes: 1234 };
            return false;
        },
        incrementCacheData(key, value) {
            resets.push({ key, value });
        }
    };

    return { database, resets, stores, lmdbState };
}

test.describe("remote share block jobs", { concurrency: false }, () => {
test("remote_share enqueues block work durably and returns success immediately", async () => {
    const restore = installRemoteShareGlobals();
    const pendingJobs = {
        blocks: [],
        enqueueBlock(blockId, payload, block) {
            this.blocks.push({ blockId, payload, block });
        },
        enqueueAltBlock() {},
        processDueJobsCalled: 0,
        processDueJobs() {
            this.processDueJobsCalled += 1;
        },
        close() {}
    };
    const runtime = createRemoteShareRuntime({
        clusterEnabled: false,
        host: "127.0.0.1",
        port: 0,
        pendingJobs,
        shareStore: {
            storeShares() {}
        }
    });

    try {
        runtime.start();
        const address = await waitForListening(runtime);
        const blockPayload = PROTOS.Block.encode({
            hash: "ab".repeat(32),
            difficulty: 100,
            shares: 0,
            timestamp: Date.now(),
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true
        });
        const frame = PROTOS.WSData.encode({
            msgType: PROTOS.MESSAGETYPE.BLOCK,
            key: "secret",
            msg: blockPayload,
            exInt: 77
        });

        assert.equal(await postFrame(address.port, frame), 200);
        assert.equal(pendingJobs.blocks.length, 1);
        assert.equal(pendingJobs.blocks[0].blockId, 77);
        assert.equal(pendingJobs.processDueJobsCalled > 0, true);
    } finally {
        await runtime.stop();
        restore();
    }
});

test("remote_share stop flushes queued shares and awaits pending job shutdown", async () => {
    const restore = installRemoteShareGlobals();
    const shareStore = {
        batches: [],
        storeShares(batch) {
            this.batches.push(batch);
        }
    };
    const pendingJobs = {
        closeFinished: false,
        enqueueBlock() {},
        enqueueAltBlock() {},
        processDueJobs() {},
        close() {
            return new Promise((resolve) => {
                setTimeout(() => {
                    this.closeFinished = true;
                    resolve();
                }, 20);
            });
        }
    };
    const runtime = createRemoteShareRuntime({
        clusterEnabled: false,
        host: "127.0.0.1",
        port: 0,
        pendingJobs,
        shareFlushIntervalMs: 1000,
        shareStore
    });

    try {
        runtime.start();
        const address = await waitForListening(runtime);
        const sharePayload = PROTOS.Share.encode({
            paymentAddress: "49abc",
            foundBlock: false,
            trustedShare: false,
            poolType: PROTOS.POOLTYPE.PPLNS,
            poolID: 1,
            blockDiff: 100,
            blockHeight: 55,
            timestamp: Date.now(),
            identifier: "rigStop",
            raw_shares: 42
        });
        const frame = PROTOS.WSData.encode({
            msgType: PROTOS.MESSAGETYPE.SHARE,
            key: "secret",
            msg: sharePayload,
            exInt: 55
        });

        assert.equal(await postFrame(address.port, frame), 200);
        await runtime.stop();

        assert.equal(shareStore.batches.length, 1);
        assert.equal(shareStore.batches[0].length, 1);
        assert.equal(shareStore.batches[0][0].identifier, "rigStop");
        assert.equal(pendingJobs.closeFinished, true);
    } finally {
        restore();
    }
});

test("pending block jobs retry until a reward is available and then store the block", () => {
    const restore = installRemoteShareGlobals();
    const { database, stores } = createPendingJobDatabase();
    const storage = createMapStorage();
    const logs = [];
    let headerCalls = 0;

    global.coinFuncs = {
        getBlockHeaderByHash(_hash, callback, suppressErrorLog) {
            headerCalls += 1;
            assert.equal(suppressErrorLog, true);
            if (headerCalls === 1) return callback({ message: "Core is busy" }, null);
            callback(null, { reward: 25 });
        },
        getPoolProfile() {
            return { pool: {} };
        },
        PORT2COIN() {
            return "XMR";
        },
        PORT2COIN_FULL() {
            return "XMR";
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log(message) { logs.push(message); } },
        retryDelayMs: 1,
        storage
    });

    try {
        const block = {
            hash: "cd".repeat(32),
            difficulty: 100,
            shares: 0,
            timestamp: Date.now(),
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true
        };
        pendingJobs.enqueueBlock(11, PROTOS.Block.encode(block), block);

        pendingJobs.processDueJobs();
        assert.equal(storage.jobs.size, 1);
        assert.equal(logs.some((line) =>
            line.includes("Pending block:") &&
            line.includes("chain=XMR/18081") &&
            line.includes('status=waiting-header-reward') &&
            line.includes('detail="Core is busy"')
        ), true);

        const retryJob = Array.from(storage.jobs.values())[0];
        retryJob.nextAttemptAt = 0;
        storage.save(retryJob);
        pendingJobs.processDueJobs();

        assert.equal(storage.jobs.size, 0);
        assert.equal(stores.blockDB.size, 1);
        const stored = PROTOS.Block.decode(Array.from(stores.blockDB.values())[0]);
        assert.equal(stored.value, 25);
        assert.equal(logs.some((line) =>
            line.includes("Pending block:") &&
            line.includes("chain=XMR/18081") &&
            line.includes("status=stored")
        ), true);
    } finally {
        pendingJobs.close();
        restore();
    }
});

test("saveResolvedBlock replaces an orphaned same-height block instead of dropping the refind", () => {
    const restore = installRemoteShareGlobals();
    const { database, stores } = createPendingJobDatabase();
    const storage = createMapStorage();
    // An orphan tombstone (valid=false, e.g. invalidated after a reorg) already occupies height 11.
    stores.blockDB.set(11, PROTOS.Block.encode({
        hash: "aa".repeat(32), difficulty: 100, shares: 0, timestamp: Date.now(),
        poolType: PROTOS.POOLTYPE.PPLNS, unlocked: true, valid: false, value: 0
    }));
    global.coinFuncs = {
        getBlockHeaderByHash(_hash, callback) { callback(null, { reward: 25 }); },
        getPoolProfile() { return { pool: {} }; },
        PORT2COIN() { return "XMR"; },
        PORT2COIN_FULL() { return "XMR"; }
    };
    const pendingJobs = createPendingJobs({ database, logger: { log() {} }, retryDelayMs: 1, storage });
    try {
        const canonical = {
            hash: "bb".repeat(32), difficulty: 100, shares: 0, timestamp: Date.now(),
            poolType: PROTOS.POOLTYPE.PPLNS, unlocked: false, valid: true
        };
        pendingJobs.enqueueBlock(11, PROTOS.Block.encode(canonical), canonical);
        pendingJobs.processDueJobs();
        assert.equal(stores.blockDB.size, 1);
        const stored = PROTOS.Block.decode(Array.from(stores.blockDB.values())[0]);
        assert.equal(stored.hash, "bb".repeat(32));
        assert.equal(stored.valid, true);
    } finally {
        pendingJobs.close();
        restore();
    }
});

test("saveResolvedBlock keeps an existing still-valid block at the same height (duplicate)", () => {
    const restore = installRemoteShareGlobals();
    const { database, stores } = createPendingJobDatabase();
    const storage = createMapStorage();
    // A still-valid block already occupies height 11; a different-hash refind must not overwrite it.
    stores.blockDB.set(11, PROTOS.Block.encode({
        hash: "aa".repeat(32), difficulty: 100, shares: 0, timestamp: Date.now(),
        poolType: PROTOS.POOLTYPE.PPLNS, unlocked: false, valid: true
    }));
    global.coinFuncs = {
        getBlockHeaderByHash(_hash, callback) { callback(null, { reward: 25 }); },
        getPoolProfile() { return { pool: {} }; },
        PORT2COIN() { return "XMR"; },
        PORT2COIN_FULL() { return "XMR"; }
    };
    const pendingJobs = createPendingJobs({ database, logger: { log() {} }, retryDelayMs: 1, storage });
    try {
        const other = {
            hash: "bb".repeat(32), difficulty: 100, shares: 0, timestamp: Date.now(),
            poolType: PROTOS.POOLTYPE.PPLNS, unlocked: false, valid: true
        };
        pendingJobs.enqueueBlock(11, PROTOS.Block.encode(other), other);
        pendingJobs.processDueJobs();
        assert.equal(stores.blockDB.size, 1);
        const stored = PROTOS.Block.decode(Array.from(stores.blockDB.values())[0]);
        assert.equal(stored.hash, "aa".repeat(32));
    } finally {
        pendingJobs.close();
        restore();
    }
});

test("pending block jobs do not orphan wallet reward lookup misses", () => {
    const restore = installRemoteShareGlobals();
    const { database, stores } = createPendingJobDatabase();
    const storage = createMapStorage();
    const logs = [];
    const originalDateNow = Date.now;
    let fakeNow = 1000;

    Date.now = () => fakeNow;
    global.coinFuncs = {
        getBlockHeaderByHash(_hash, callback, suppressErrorLog) {
            assert.equal(suppressErrorLog, true);
            callback(true, {
                error: { message: "Transaction not found." },
                errorSource: "wallet_reward_lookup"
            });
        },
        getPoolProfile() {
            return { pool: {} };
        },
        PORT2COIN() {
            return "XMR";
        },
        PORT2COIN_FULL() {
            return "XMR";
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log(message) { logs.push(message); } },
        retryDelayMs: 1,
        orphanGraceMs: 1,
        storage
    });

    try {
        const block = {
            hash: "bc".repeat(32),
            difficulty: 100,
            shares: 0,
            timestamp: fakeNow,
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true
        };
        pendingJobs.enqueueBlock(12, PROTOS.Block.encode(block), block);

        pendingJobs.processDueJobs();
        let retryJob = Array.from(storage.jobs.values())[0];
        assert.equal(retryJob.lastError, "waiting_block_header");

        fakeNow = 2000;
        pendingJobs.processDueJobs();
        retryJob = Array.from(storage.jobs.values())[0];

        assert.equal(storage.jobs.size, 1);
        assert.equal(stores.blockDB.size, 0);
        assert.equal(retryJob.lastError, "waiting_block_header");
        assert.equal(logs.some((line) =>
            line.includes("Pending block:") &&
            line.includes("status=waiting-header-reward") &&
            line.includes('detail="Transaction not found."')
        ), true);
        assert.equal(logs.some((line) =>
            line.includes("status=waiting-orphan-confirmation") ||
            line.includes("status=orphan-finalized")
        ), false);
    } finally {
        Date.now = originalDateNow;
        pendingJobs.close();
        restore();
    }
});

test("pending altblock jobs keep orphan detail in module logs and suppress raw daemon logs", () => {
    const restore = installRemoteShareGlobals();
    const { database } = createPendingJobDatabase();
    const storage = createMapStorage();
    const logs = [];

    global.coinFuncs = {
        getPortBlockHeaderByHash(_port, _hash, callback, suppressErrorLog) {
            assert.equal(suppressErrorLog, true);
            callback(true, { error: { message: "Transaction not found." } });
        },
        getPoolProfile() {
            return { rpc: { unlockConfirmationDepth: 5 } };
        },
        PORT2COIN() {
            return "WOW";
        },
        PORT2COIN_FULL() {
            return "WOW";
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log(message) { logs.push(message); } },
        retryDelayMs: 1,
        storage
    });

    try {
        const altBlock = {
            hash: "ef".repeat(32),
            difficulty: 100,
            shares: 0,
            timestamp: Date.now(),
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true,
            port: 19994,
            height: 1000,
            anchor_height: 999
        };
        pendingJobs.enqueueAltBlock(25, PROTOS.AltBlock.encode(altBlock), altBlock);
        pendingJobs.processDueJobs();

        assert.equal(storage.jobs.size, 1);
        assert.equal(logs.some((line) =>
            line.includes("Pending altblock:") &&
            line.includes("chain=WOW/19994") &&
            line.includes("height=1000") &&
            line.includes("status=waiting-orphan-confirmation") &&
            line.includes('detail="Transaction not found."')
        ), true);
    } finally {
        pendingJobs.close();
        restore();
    }
});

test("pending altblock jobs do not orphan wallet reward lookup misses", () => {
    const restore = installRemoteShareGlobals();
    const { database, stores } = createPendingJobDatabase();
    const storage = createMapStorage();
    const logs = [];
    const originalDateNow = Date.now;
    let fakeNow = 1000;

    Date.now = () => fakeNow;
    global.coinFuncs = {
        getPortBlockHeaderByHash(_port, _hash, callback, suppressErrorLog) {
            assert.equal(suppressErrorLog, true);
            callback(true, {
                error: { message: "Transaction not found." },
                errorSource: "wallet_reward_lookup"
            });
        },
        getPoolProfile() {
            return { rpc: { unlockConfirmationDepth: 5 } };
        },
        PORT2COIN() {
            return "WOW";
        },
        PORT2COIN_FULL() {
            return "WOW";
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log(message) { logs.push(message); } },
        retryDelayMs: 1,
        orphanGraceMs: 1,
        storage
    });

    try {
        const altBlock = {
            hash: "de".repeat(32),
            difficulty: 100,
            shares: 0,
            timestamp: fakeNow,
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true,
            port: 19994,
            height: 1001,
            anchor_height: 1000
        };
        pendingJobs.enqueueAltBlock(26, PROTOS.AltBlock.encode(altBlock), altBlock);

        pendingJobs.processDueJobs();
        let retryJob = Array.from(storage.jobs.values())[0];
        assert.equal(retryJob.lastError, "waiting_altblock_header");

        fakeNow = 2000;
        pendingJobs.processDueJobs();
        retryJob = Array.from(storage.jobs.values())[0];

        assert.equal(storage.jobs.size, 1);
        assert.equal(stores.altblockDB.size, 0);
        assert.equal(retryJob.lastError, "waiting_altblock_header");
        assert.equal(logs.some((line) =>
            line.includes("Pending altblock:") &&
            line.includes("status=waiting-header-reward") &&
            line.includes('detail="Transaction not found."')
        ), true);
        assert.equal(logs.some((line) =>
            line.includes("status=waiting-orphan-confirmation") ||
            line.includes("status=orphan-finalized")
        ), false);
    } finally {
        Date.now = originalDateNow;
        pendingJobs.close();
        restore();
    }
});

test("pending altblock jobs store a canonical sibling when an invalid block exists at the same height", () => {
    const restore = installRemoteShareGlobals();
    const { database, stores } = createPendingJobDatabase();
    const storage = createMapStorage();
    const canonicalHash = "ca".repeat(32);
    const orphanHash = "0f".repeat(32);
    const canonicalReward = 5729250817;

    stores.altblockDB.set(25, PROTOS.AltBlock.encode({
        hash: orphanHash,
        difficulty: 100,
        shares: 0,
        timestamp: Date.now() - 1000,
        poolType: PROTOS.POOLTYPE.PPLNS,
        unlocked: true,
        valid: false,
        port: 19081,
        height: 506483,
        anchor_height: 1000,
        value: 0,
        pay_value: 0
    }));

    global.coinFuncs = {
        getPortBlockHeaderByHash(_port, hash, callback, suppressErrorLog) {
            assert.equal(hash, canonicalHash);
            assert.equal(suppressErrorLog, true);
            callback(null, { depth: 60, reward: canonicalReward });
        },
        getPoolProfile() {
            return { rpc: { unlockConfirmationDepth: 60 } };
        },
        PORT2COIN() {
            return "SAL";
        },
        PORT2COIN_FULL() {
            return "SAL";
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log() {} },
        storage
    });

    try {
        const canonicalBlock = {
            hash: canonicalHash,
            difficulty: 6699272935,
            shares: 0,
            timestamp: Date.now(),
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true,
            port: 19081,
            height: 506483,
            anchor_height: 1001
        };
        pendingJobs.enqueueAltBlock(25, PROTOS.AltBlock.encode(canonicalBlock), canonicalBlock);
        pendingJobs.processDueJobs();

        assert.equal(storage.jobs.size, 0);
        assert.equal(stores.altblockDB.size, 2);
        const blocks = Array.from(stores.altblockDB.values()).map((encoded) => PROTOS.AltBlock.decode(encoded));
        const storedCanonical = blocks.find((block) => block.hash === canonicalHash);
        assert.equal(storedCanonical.valid, true);
        assert.equal(storedCanonical.unlocked, false);
        assert.equal(Math.round(storedCanonical.value), canonicalReward);
        assert.equal(blocks.some((block) => block.hash === orphanHash && block.valid === false), true);
    } finally {
        pendingJobs.close();
        restore();
    }
});

test("pending blocks send a daily FYI when stuck over the stale age", () => {
    const sentEmails = [];
    const restore = installRemoteShareGlobals(() => {
        global.support = {
            sendAdminFyi(key, subject, body, options) {
                sentEmails.push({ key, subject, body, options });
                return true;
            }
        };
    });
    const { database } = createPendingJobDatabase();
    const storage = createMapStorage();
    const logs = [];
    const originalDateNow = Date.now;
    let fakeNow = 1000;

    Date.now = () => fakeNow;
    global.coinFuncs = {
        getBlockHeaderByHash(_hash, callback) {
            callback(true, null);
        },
        getPortBlockHeaderByHash(_port, _hash, callback) {
            callback(true, null);
        },
        getPoolProfile() {
            return { rpc: { unlockConfirmationDepth: 5 }, pool: {} };
        },
        PORT2COIN() {
            return "XMR";
        },
        PORT2COIN_FULL(port) {
            return port === 19994 ? "WOW" : "XMR";
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log(message) { logs.push(message); } },
        retryDelayMs: 1,
        stalePendingBlockAlertCheckMs: DAY_MS,
        stalePendingBlockAgeMs: 30 * DAY_MS,
        stalePendingBlockRetryDelayMs: 6 * 60 * 60 * 1000,
        storage
    });

    try {
        const block = {
            hash: "11".repeat(32),
            difficulty: 100,
            shares: 0,
            timestamp: fakeNow,
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true
        };
        const altBlock = {
            hash: "22".repeat(32),
            difficulty: 100,
            shares: 0,
            timestamp: fakeNow,
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true,
            port: 19994,
            height: 1001,
            anchor_height: 1000
        };
        pendingJobs.enqueueBlock(31, PROTOS.Block.encode(block), block);
        pendingJobs.enqueueAltBlock(32, PROTOS.AltBlock.encode(altBlock), altBlock);

        fakeNow = 20 * DAY_MS;
        const youngBlock = Object.assign({}, block, { hash: "33".repeat(32), timestamp: fakeNow });
        pendingJobs.enqueueBlock(33, PROTOS.Block.encode(youngBlock), youngBlock);

        fakeNow = 31 * DAY_MS + 1000;
        pendingJobs.processDueJobs();

        assert.equal(sentEmails.length, 1);
        assert.equal(sentEmails[0].key, "remote_share:stale-pending-blocks");
        assert.equal(sentEmails[0].subject, "FYI: Pending blocks not verified for over a month");
        assert.equal(sentEmails[0].options.cooldownMs, DAY_MS);
        assert.match(sentEmails[0].body, /2 pending block\(s\) older than 30 days/);
        assert.match(sentEmails[0].body, /type=block chain=XMR\/18081 blockId=31/);
        assert.match(sentEmails[0].body, /type=altblock chain=WOW\/19994 height=1001/);
        assert.equal(sentEmails[0].body.includes("33".repeat(32)), false);

        fakeNow += 60 * 60 * 1000;
        pendingJobs.processDueJobs();
        assert.equal(sentEmails.length, 1);

        fakeNow += DAY_MS;
        pendingJobs.processDueJobs();
        assert.equal(sentEmails.length, 2);
    } finally {
        Date.now = originalDateNow;
        pendingJobs.close();
        restore();
    }
});

test("stale pending blocks use a small processing budget and longer retry delay", () => {
    const restore = installRemoteShareGlobals();
    const { database } = createPendingJobDatabase();
    const storage = createMapStorage();
    const logs = [];
    const originalDateNow = Date.now;
    const staleRetryDelayMs = 6 * 60 * 60 * 1000;
    let fakeNow = 1000;
    let headerCalls = 0;

    Date.now = () => fakeNow;
    global.coinFuncs = {
        getBlockHeaderByHash(_hash, callback) {
            headerCalls += 1;
            callback(true, null);
        },
        getPoolProfile() {
            return { pool: {} };
        },
        PORT2COIN() {
            return "XMR";
        },
        PORT2COIN_FULL() {
            return "XMR";
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log(message) { logs.push(message); } },
        retryDelayMs: 10,
        maxRetryDelayMs: 10,
        stalePendingBlockAgeMs: 30 * DAY_MS,
        stalePendingBlockProcessLimit: 2,
        stalePendingBlockRetryDelayMs: staleRetryDelayMs,
        storage
    });

    try {
        for (let index = 0; index < 7; index += 1) {
            const block = {
                hash: index.toString(16).padStart(64, "0"),
                difficulty: 100,
                shares: 0,
                timestamp: fakeNow,
                poolType: PROTOS.POOLTYPE.PPLNS,
                unlocked: false,
                valid: true
            };
            pendingJobs.enqueueBlock(100 + index, PROTOS.Block.encode(block), block);
        }

        fakeNow = 31 * DAY_MS;
        const freshBlock = {
            hash: "ff".repeat(32),
            difficulty: 100,
            shares: 0,
            timestamp: fakeNow,
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true
        };
        pendingJobs.enqueueBlock(200, PROTOS.Block.encode(freshBlock), freshBlock);

        pendingJobs.processDueJobs();

        assert.equal(headerCalls, 3);
        const jobs = Array.from(storage.jobs.values());
        const throttled = jobs.filter((job) => job.lastError === "stale_pending_throttled");
        const staleRetried = jobs.filter((job) => job.lastError === "waiting_block_header" && job.blockId < 200);
        const freshRetried = jobs.find((job) => job.blockId === 200);

        assert.equal(throttled.length, 5);
        assert.equal(staleRetried.length, 2);
        assert.equal(freshRetried.lastError, "waiting_block_header");
        assert.equal(freshRetried.nextAttemptAt, fakeNow + 10);
        for (const job of throttled.concat(staleRetried)) {
            assert.equal(job.nextAttemptAt, fakeNow + staleRetryDelayMs);
        }
        assert.equal(logs.some((line) =>
            line.includes("Pending job:") &&
            line.includes("status=stale-throttled")
        ), true);
    } finally {
        Date.now = originalDateNow;
        pendingJobs.close();
        restore();
    }
});

test("lmdb pending job polling stops cursor after due job limit", () => {
    const restore = installRemoteShareGlobals();
    const { database, stores, lmdbState } = createPendingJobDatabase();

    global.coinFuncs = {
        getBlockHeaderByHash(_hash, callback) {
            callback(null, { reward: 25 });
        },
        getPoolProfile() {
            return { pool: {} };
        },
        PORT2COIN() {
            return "XMR";
        },
        PORT2COIN_FULL() {
            return "XMR";
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log() {} }
    });

    try {
        for (let index = 0; index < 150; index += 1) {
            const hash = index.toString(16).padStart(64, "0");
            const block = {
                hash,
                difficulty: 100,
                shares: 0,
                timestamp: Date.now(),
                poolType: PROTOS.POOLTYPE.PPLNS,
                unlocked: false,
                valid: true
            };
            pendingJobs.enqueueBlock(1000 + index, PROTOS.Block.encode(block), block);
        }

        lmdbState.cursorReads = 0;
        pendingJobs.processDueJobs();

        assert.equal(lmdbState.cursorReads, 100);
        assert.equal(lmdbState.cursorCloses, 1);
        assert.equal(stores.namedDbs.get("pending_blocks").size, 50);
        assert.equal(stores.blockDB.size, 100);
    } finally {
        pendingJobs.close();
        restore();
    }
});

test("lmdb pending job polling removes malformed rows without invoking coin RPC", () => {
    const restore = installRemoteShareGlobals();
    const { database, stores } = createPendingJobDatabase();
    let headerLookupCalls = 0;
    global.coinFuncs = {
        getBlockHeaderByHash() {
            headerLookupCalls += 1;
        },
        PORT2COIN() {
            return "XMR";
        },
        PORT2COIN_FULL() {
            return "XMR";
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log() {} }
    });

    try {
        stores.namedDbs.get("pending_blocks").set("block:bad", JSON.stringify({
            type: "block",
            blockId: 1,
            payload: "not-base64",
            nextAttemptAt: 0
        }));

        pendingJobs.processDueJobs();

        assert.equal(headerLookupCalls, 0);
        assert.equal(stores.namedDbs.get("pending_blocks").has("block:bad"), false);
    } finally {
        pendingJobs.close();
        restore();
    }
});

test("pending block jobs back off retries and cap the delay", () => {
    const restore = installRemoteShareGlobals();
    const { database } = createPendingJobDatabase();
    const storage = createMapStorage();
    const originalDateNow = Date.now;
    let fakeNow = 1000;

    Date.now = () => fakeNow;
    global.coinFuncs = {
        getBlockHeaderByHash(_hash, callback) {
            callback(true, null);
        },
        getPoolProfile() {
            return { pool: {} };
        },
        PORT2COIN() {
            return "XMR";
        },
        PORT2COIN_FULL() {
            return "XMR";
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log() {} },
        retryDelayMs: 10,
        maxRetryDelayMs: 80,
        storage
    });

    try {
        const block = {
            hash: "ab".repeat(32),
            difficulty: 100,
            shares: 0,
            timestamp: fakeNow,
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true
        };
        pendingJobs.enqueueBlock(13, PROTOS.Block.encode(block), block);

        pendingJobs.processDueJobs();
        let retryJob = Array.from(storage.jobs.values())[0];
        assert.equal(retryJob.attempts, 1);
        assert.equal(retryJob.nextAttemptAt, 1010);

        fakeNow = 2000;
        pendingJobs.processDueJobs();
        retryJob = Array.from(storage.jobs.values())[0];
        assert.equal(retryJob.attempts, 2);
        assert.equal(retryJob.nextAttemptAt, 2020);

        fakeNow = 3000;
        pendingJobs.processDueJobs();
        retryJob = Array.from(storage.jobs.values())[0];
        assert.equal(retryJob.attempts, 3);
        assert.equal(retryJob.nextAttemptAt, 3040);

        fakeNow = 4000;
        pendingJobs.processDueJobs();
        retryJob = Array.from(storage.jobs.values())[0];
        assert.equal(retryJob.attempts, 4);
        assert.equal(retryJob.nextAttemptAt, 4080);

        fakeNow = 5000;
        pendingJobs.processDueJobs();
        retryJob = Array.from(storage.jobs.values())[0];
        assert.equal(retryJob.attempts, 5);
        assert.equal(retryJob.nextAttemptAt, 5080);
    } finally {
        Date.now = originalDateNow;
        pendingJobs.close();
        restore();
    }
});

test("BTC-style 'Block not found' altblock header errors finalize as orphan after grace period", () => {
    const restore = installRemoteShareGlobals();
    const { database, stores } = createPendingJobDatabase();
    const storage = createMapStorage();
    const originalDateNow = Date.now;
    let fakeNow = 10000;
    const logs = [];

    Date.now = () => fakeNow;
    global.coinFuncs = {
        getPortBlockHeaderByHash(_port, _hash, callback) {
            callback(true, { result: null, error: { code: -5, message: "Block not found" } });
        },
        getPoolProfile() {
            return { pool: {} };
        },
        PORT2COIN() {
            return "RTM";
        },
        PORT2COIN_FULL() {
            return "RTM";
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log(message) { logs.push(message); } },
        retryDelayMs: 100,
        orphanGraceMs: 500,
        storage
    });

    try {
        const altBlock = {
            hash: "cd".repeat(32),
            difficulty: 100,
            shares: 0,
            timestamp: fakeNow,
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true,
            port: 9998,
            height: 1506670,
            anchor_height: 3840905
        };
        pendingJobs.enqueueAltBlock(1798830000, PROTOS.AltBlock.encode(altBlock), altBlock);

        pendingJobs.processDueJobs();
        assert.equal(storage.jobs.size, 1);
        assert.equal(logs.some((line) => line.includes("status=waiting-orphan-confirmation")), true);

        fakeNow += 600;
        pendingJobs.processDueJobs();
        assert.equal(storage.jobs.size, 0);
        assert.equal(logs.some((line) => line.includes("status=orphan-finalized")), true);
        assert.equal(stores.altblockDB.size, 1);
        const stored = PROTOS.AltBlock.decode(stores.altblockDB.get(1798830000));
        assert.equal(stored.valid, false);
        assert.equal(stored.unlocked, true);
    } finally {
        Date.now = originalDateNow;
        pendingJobs.close();
        restore();
    }
});

test("lmdb pending job polling prioritizes main-chain blocks and round-robins altblocks under backlog", () => {
    const restore = installRemoteShareGlobals();
    const { database, stores } = createPendingJobDatabase();
    const originalDateNow = Date.now;
    let fakeNow = 20000;
    const processedPorts = [];

    Date.now = () => fakeNow;
    global.coinFuncs = {
        getBlockHeaderByHash(_hash, callback) {
            callback(null, { reward: 600 });
        },
        getPortBlockHeaderByHash(port, _hash, callback) {
            processedPorts.push(port);
            if (port === 9999) {
                callback(null, { reward: 42 });
                return;
            }
            callback(true, { error: { message: "temporary rpc error" } });
        },
        getPoolProfile() {
            return { pool: {} };
        },
        PORT2COIN(port) {
            return port === 18081 ? "XMR" : `P${port}`;
        },
        PORT2COIN_FULL(port) {
            return port === 18081 ? "XMR" : `P${port}`;
        }
    };

    const pendingJobs = createPendingJobs({
        database,
        logger: { log() {} },
        retryDelayMs: 1,
        maxRetryDelayMs: 1
    });

    try {
        for (let i = 0; i < 150; i += 1) {
            const altBlock = {
                hash: i.toString(16).padStart(64, "0"),
                difficulty: 100,
                shares: 0,
                timestamp: fakeNow,
                poolType: PROTOS.POOLTYPE.PPLNS,
                unlocked: false,
                valid: true,
                port: 9998,
                height: 1506670,
                anchor_height: 3840905
            };
            pendingJobs.enqueueAltBlock(1798830000 + i, PROTOS.AltBlock.encode(altBlock), altBlock);
        }
        const laterAlt = {
            hash: "ee".repeat(32),
            difficulty: 100,
            shares: 0,
            timestamp: fakeNow,
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true,
            port: 9999,
            height: 1,
            anchor_height: 3840905
        };
        pendingJobs.enqueueAltBlock(1798839999, PROTOS.AltBlock.encode(laterAlt), laterAlt);

        const mainBlock = {
            hash: "ff".repeat(32),
            difficulty: 1000,
            shares: 0,
            timestamp: fakeNow,
            poolType: PROTOS.POOLTYPE.PPLNS,
            unlocked: false,
            valid: true
        };
        pendingJobs.enqueueBlock(3840909, PROTOS.Block.encode(mainBlock), mainBlock);

        // First poll: main-chain XMR block must be stored immediately despite 150 lexicographically earlier alt:9998 rows.
        pendingJobs.processDueJobs();
        assert.equal(stores.blockDB.has(3840909), true);
        assert.equal(stores.altblockDB.has(1798839999), false);

        // Second poll: round-robin cursor must advance past the first 99 alt:9998 rows and reach alt:9999.
        fakeNow += 10;
        pendingJobs.processDueJobs();
        assert.equal(stores.altblockDB.has(1798839999), true);
        assert.equal(processedPorts.includes(9999), true);
    } finally {
        Date.now = originalDateNow;
        pendingJobs.close();
        restore();
    }
});

});
