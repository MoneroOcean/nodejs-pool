"use strict";
/** @typedef {ReturnType<typeof import("./state")>} StateTools */
/** @typedef {{lagBlocks: number, checkIntervalMs: number, graceMs: number, cooldownMs: number, unhealthyExitMs: number}} HealthConfig */
/** @typedef {{port: number, xmrHeight: number | null, xtmHeight: number | null, topXmrHeight: number | null, topXtmHeight: number | null, config: HealthConfig, now: number}} HealthObservation */
/** @param {{cluster: import("node:cluster").Cluster, fs: typeof import("node:fs"), net: typeof import("node:net"), os: typeof import("node:os"), readline: typeof import("node:readline"), pruneTimedEntries: StateTools["pruneTimedEntries"], retention: StateTools["retention"], state: StateTools["state"], minerRegistry: ReturnType<typeof import("./miner_registry")>, shareProcessor: Pick<ReturnType<typeof import("./shares")>, "replaceExtraWalletVerify" | "drainExtraVerifyWalletHashes">, templateManager: ReturnType<typeof import("./templates")>, messageHandler: (message: unknown) => void, startPortServers: (ports: import("../../types/runtime").PortConfig[]) => Promise<unknown>, formatCoinPort: StateTools["formatCoinPort"], scheduleExit?: (callback: () => void, delay: number) => NodeJS.Timeout, formatPoolEvent?: (label: string, fields?: Record<string, unknown>) => string}} deps */
module.exports = function createLifecycle(deps) {
    const {
        cluster,
        fs,
        net,
        os,
        pruneTimedEntries,
        readline,
        retention,
        state,
        minerRegistry,
        shareProcessor,
        templateManager,
        messageHandler,
        startPortServers,
        formatCoinPort,
        scheduleExit = function defaultScheduleExit(callback, delay) { return setTimeout(callback, delay); },
        formatPoolEvent = function fallbackFormatPoolEvent(label) { return label; }
    } = deps;

    const INITIAL_BANS_LOAD_TIMEOUT_MS = 10 * 1000;
    const DEFAULT_MAX_POOL_WORKER_NUM = 256;

    function getNodeIp() {
        if (global.support && typeof global.support.detectNodeIp === "function") return global.support.detectNodeIp();
        return global.config.bind_ip;
    }

    /** @param {string} key @param {number} fallback */
    function daemonNumberConfig(key, fallback) {
        const value = global.config && global.config.daemon ? Number(global.config.daemon[key]) : NaN;
        return Number.isFinite(value) && value > 0 ? value : fallback;
    }

    function stuckTemplateConfig() {
        return {
            lagBlocks: daemonNumberConfig("stuckTemplateLagBlocks", 5),
            checkIntervalMs: daemonNumberConfig("stuckTemplateCheckInterval", 60 * 1000),
            graceMs: daemonNumberConfig("stuckTemplateGraceSeconds", 300) * 1000,
            cooldownMs: daemonNumberConfig("stuckTemplateFixCooldownSeconds", 900) * 1000,
            unhealthyExitMs: daemonNumberConfig("daemonFailureShutdownSeconds", 1200) * 1000
        };
    }

    /** @param {unknown} value */
    function normalizedHeight(value) {
        if (value === null || typeof value === "undefined" || value === "") return null;
        const height = Number(value);
        return Number.isFinite(height) ? height : null;
    }

    /** @param {unknown} error */
    function missingXtmPoolColumn(error) {
        const message = error instanceof Error ? error.message : String(error);
        return (error !== null && typeof error === "object" && "code" in error && error.code === "ER_BAD_FIELD_ERROR") || /Unknown column 'xtmBlockID/.test(message);
    }

    function dumpRuntimeState() {
        const fileName = `dump${  cluster.isMaster ? "" : `_${  (process.env["WORKER_ID"] ?? "unknown")}`}`;
        fs.access(fileName, fs.constants.F_OK, function onAccess(error) {
            if (!error) return;
            console.log(state.threadName + formatPoolEvent("Runtime dump", { file: fileName }));
            const stream = fs.createWriteStream(fileName, { flags: "a" });
            stream.write("activeMiners:\n");
            for (const [minerId, miner] of state.activeMiners) stream.write(`${minerId  }: ${  JSON.stringify(miner, null, "\t")  }\n`);
            stream.write(`\n\n\npastBlockTemplates:\n${  JSON.stringify(state.pastBlockTemplates, null, "\t")  }\n`);
            stream.write(`\n\n\nlastBlockHash:\n${  JSON.stringify(state.lastBlockHash, null, "\t")  }\n`);
            stream.write(`\n\n\nlastBlockHeight:\n${  JSON.stringify(state.lastBlockHeight, null, "\t")  }\n`);
            stream.write(`\n\n\nlastBlockHashMM:\n${  JSON.stringify(state.lastBlockHashMM, null, "\t")  }\n`);
            stream.write(`\n\n\nlastBlockHeightMM:\n${  JSON.stringify(state.lastBlockHeightMM, null, "\t")  }\n`);
            stream.write(`\n\n\nlastCoinHashFactor:\n${  JSON.stringify(state.lastCoinHashFactor, null, "\t")  }\n`);
            stream.write(`\n\n\nnewCoinHashFactor:\n${  JSON.stringify(state.newCoinHashFactor, null, "\t")  }\n`);
            stream.write(`\n\n\nlastCoinHashFactorMM:\n${  JSON.stringify(state.lastCoinHashFactorMM, null, "\t")  }\n`);
            stream.write(`\n\n\nactiveBlockTemplates:\n${  JSON.stringify(state.activeBlockTemplates, null, "\t")  }\n`);
            stream.write(`\n\n\nproxyMiners:\n${  JSON.stringify(state.proxyMiners, null, "\t")  }\n`);
            stream.write(`\n\n\nanchorBlockHeight: ${  state.anchorState.current  }\n`);
            stream.write(`\n\n\nanchorBlockPrevHeight: ${  state.anchorState.previous  }\n`);
            stream.write(`\n\n\nwalletTrust:\n${  JSON.stringify(state.walletTrust, null, "\t")  }\n`);
            stream.write(`\n\n\nwalletLastSeeTime:\n${  JSON.stringify(state.walletLastSeeTime, null, "\t")  }\n`);
            stream.write(`\n\n\nbannedTmpIPs:\n${  JSON.stringify(state.bannedTmpIPs, null, "\t")  }\n`);
            stream.write(`\n\n\nbannedTmpWallets:\n${  JSON.stringify(state.bannedTmpWallets, null, "\t")  }\n`);
            stream.write(`\n\n\nbannedBigTmpWallets:\n${  JSON.stringify(state.bannedBigTmpWallets, null, "\t")  }\n`);
            stream.end();
        });
    }

    /** @param {(id: number, maxId: number) => void} callback */
    function getUniqueWorkerID(callback) {
        global.mysql.query("SELECT id FROM pool_workers WHERE pool_id = ? AND worker_id = ?", [global.config.pool_id, process.env["WORKER_ID"]]).then(function onRows(rows) {
            const row = rows[0];
            if (!row) {
                global.mysql.query("INSERT INTO pool_workers (pool_id, worker_id) VALUES (?, ?) ON DUPLICATE KEY UPDATE id=id", [global.config.pool_id, process.env["WORKER_ID"]]).then(function retry() {
                    getUniqueWorkerID(callback);
                }).catch(function onInsertError() {
                    console.error(state.threadName + formatPoolEvent("Worker register failed", {
                        poolId: global.config.pool_id,
                        workerId: process.env["WORKER_ID"]
                    }));
                    process.exit(1);
                });
                return;
            }
            if (rows.length !== 1) {
                console.error(state.threadName + formatPoolEvent("Worker lookup failed", {
                    poolId: global.config.pool_id,
                    workerId: process.env["WORKER_ID"]
                }));
                process.exit(1);
                return;
            }
            global.mysql.query("SELECT MAX(id) as maxId FROM pool_workers").then(function onMaxRows(rowsMax) {
                const maxRow = rowsMax[0];
                if (rowsMax.length !== 1 || !maxRow) {
                    console.error(state.threadName + formatPoolEvent("Worker max-id lookup failed"));
                    process.exit(1);
                    return;
                }
                const id = Number(row["id"]);
                const maxId = Number(maxRow["maxId"]);
                if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(maxId) || maxId < id) {
                    console.error(state.threadName + formatPoolEvent("Worker table invalid"));
                    process.exit(1);
                    return;
                }
                // Worker IDs share the 16-bit extranonce space with connection IDs.
                // Default to a fixed 256-worker space (matching TINYINT pool_workers.id
                // and Pearl's 1-byte workerId) so nodes booting at different times do
                // not pick conflicting bit widths and collide on extranonces.
                const workerCapacity = global.config.max_pool_worker_num || DEFAULT_MAX_POOL_WORKER_NUM;
                if (!Number.isSafeInteger(workerCapacity) || workerCapacity < maxId || workerCapacity > 65536) {
                    console.error(state.threadName + formatPoolEvent("Worker table invalid", {
                        maxId,
                        limit: global.config.max_pool_worker_num
                    }));
                    process.exit(1);
                    return;
                }
                callback(id - 1, workerCapacity - 1);
            });
        });
    }

    /** @param {() => void} [onInitialBansReady] */
    function scheduleWorkerReloads(onInitialBansReady) {
        /** @param {Record<string, number>} target @param {string} contents @returns {void} */
        function replaceList(target, contents) {
            /** @type {Record<string, number>} */
            const next = {};
            for (const rawLine of contents.split(/\r?\n/)) {
                const line = rawLine.trim();
                if (line) next[line] = 1;
            }
            for (const key of Object.keys(target)) delete target[key];
            Object.assign(target, next);
        }

        /** @param {string} fileName @param {Record<string, number>} target @returns {void} */
        function loadListFileNow(fileName, target) {
            try {
                replaceList(target, fs.readFileSync(fileName, "utf8"));
            } catch (error) {
                const missing = error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
                if (!missing) console.error(`${state.threadName  }Can't open ${  fileName  } file`);
                replaceList(target, "");
            }
        }

        // Load before listen() so reconnecting proxies cannot race the first whitelist read.
        loadListFileNow("ip_whitelist.txt", state.ipWhitelist);

        function pruneTransientState() {
            const timeNow = Date.now();
            pruneTimedEntries(state.walletLastCheckTime, timeNow, retention.walletCheck);
            pruneTimedEntries(state.lastMinerLogTime, timeNow, retention.minerLog);
            pruneTimedEntries(state.lastMinerNotifyTime, timeNow, retention.minerNotify);
            pruneTimedEntries(state.minerAgents, timeNow, retention.minerAgents);
        }

        /** @param {boolean} [isShow] @param {() => void} [onReady] */
        function addBans(isShow, onReady) {
            let settled = false;
            function finish() {
                if (settled) return;
                settled = true;
                if (typeof onReady === "function") onReady();
            }

            global.mysql.query("SELECT mining_address, reason FROM bans").then(function onBans(rows) {
                const previousBans = state.bannedAddresses && typeof state.bannedAddresses === "object" ? state.bannedAddresses : {};
                /** @type {Record<string, string>} */
                const nextBannedAddresses = {};
                let hasNewBan = false;
                rows.forEach(function onBan(row) {
                    const address = row["mining_address"];
                    if (typeof address !== "string" || typeof row["reason"] !== "string") return;
                    nextBannedAddresses[address] = row["reason"];
                    if (!Object.prototype.hasOwnProperty.call(previousBans, address)) hasNewBan = true;
                    if (isShow) console.log(state.threadName + formatPoolEvent("Ban rule", {
                        payout: address,
                        reason: row["reason"]
                    }));
                });
                state.bannedAddresses = nextBannedAddresses;
                if (hasNewBan && minerRegistry && typeof minerRegistry.evictBannedMiners === "function") {
                    minerRegistry.evictBannedMiners();
                }
                finish();
            }).catch(function onBanError(error) {
                console.error(`${state.threadName  }SQL query failed: ${  error}`);
                finish();
            });

            global.mysql.query("SELECT mining_address, message FROM notifications").then(function onNotifications(rows) {
                state.notifyAddresses = {};
                rows.forEach(function onNotification(row) {
                    const address = row["mining_address"];
                    if (typeof address !== "string" || typeof row["message"] !== "string") return;
                    state.notifyAddresses[address] = row["message"];
                    if (isShow) console.log(state.threadName + formatPoolEvent("Notify rule", {
                        payout: address,
                        message: row["message"]
                    }));
                });
            }).catch(function onNotificationError(error) {
                console.error(`${state.threadName  }SQL query failed: ${  error}`);
            });
        }

        function loadTrustFiles() {
            const numWorkers = os.cpus().length;
            for (let i = 1; i <= numWorkers; ++i) {
                const fileName = `wallet_trust_${  i.toString()}`;
                const stream = fs.createReadStream(fileName);
                stream.on("error", function onStreamError() { console.error(`${state.threadName  }Can't open ${  fileName  } file`); });
                const lineReader = readline.createInterface({ input: stream });
                lineReader.on("error", function onLineError() { console.error(`${state.threadName  }Can't read lines from ${  fileName  } file`); });
                lineReader.on("line", function onLine(line) {
                    const parts = line.split(/\t/);
                    if (parts.length !== 3) {
                        console.error(`${state.threadName  }Error line ${  line  } ignored from ${  fileName  } file`);
                        return;
                    }
                    const [wallet, rawTrust, rawTime] = parts;
                    if (!wallet || rawTrust === undefined || rawTime === undefined) return;
                    const trust = parseInt(rawTrust, 10);
                    const time = parseInt(rawTime, 10);
                    if (!Number.isFinite(trust) || trust < 0 || !Number.isFinite(time)) return;
                    if (Date.now() - time < 24 * 60 * 60 * 1000 && (trust < (state.walletTrust[wallet] ?? Infinity))) {
                        state.walletTrust[wallet] = trust;
                        state.walletLastSeeTime[wallet] = time;
                    }
                });
            }
        }

        function dumpTrustAndAgentFiles() {
            pruneTransientState();
            let trustFile = "";
            for (const wallet in state.walletTrust) {
                const time = state.walletLastSeeTime[wallet];
                const trust = state.walletTrust[wallet];
                if (time !== undefined && trust !== undefined && Date.now() - time < 24 * 60 * 60 * 1000) trustFile += `${wallet}\t${trust}\t${time}\n`;
                else {
                    delete state.walletTrust[wallet];
                    delete state.walletLastSeeTime[wallet];
                }
            }
            fs.writeFile(`wallet_trust_${  (process.env["WORKER_ID"] ?? "unknown")}`, trustFile, function onTrustWrite(error) {
                if (error) console.error(`${state.threadName  }Error saving wallet trust file`);
            });

            if (process.env["WORKER_ID"] === "1") {
                fs.writeFile("miner_agents", Object.keys(state.minerAgents).join("\n"), function onAgentsWrite(error) {
                    if (error) console.error(`${state.threadName  }Error saving miner_agents file`);
                });
            }
        }

        function reloadExtraFiles() {
            /** @param {string} fileName @param {Record<string, number>} target */
            function loadListFile(fileName, target) {
                fs.readFile(fileName, "utf8", function onRead(error, contents) {
                    if (error && error.code !== "ENOENT") console.error(`${state.threadName  }Can't open ${  fileName  } file`);
                    replaceList(target, error ? "" : contents);
                });
            }

            function loadExtraWalletVerify() {
                /** @type {string[]} */
                const entries = [];
                fs.access("extra_wallet_verify.txt", fs.constants.F_OK, function onAccess(error) {
                    if (error) {
                        shareProcessor.replaceExtraWalletVerify(entries);
                        return;
                    }
                    const stream = fs.createReadStream("extra_wallet_verify.txt");
                    stream.on("error", function onStreamError() { console.error(`${state.threadName  }Can't open extra_wallet_verify.txt file`); });
                    const lineReader = readline.createInterface({ input: stream });
                    lineReader.on("line", function onLine(line) {
                        console.log(`${state.threadName  }IMPORTANT: ${  formatPoolEvent("Verify", {
                            action: "wallet-add",
                            wallet: line
                        })}`);
                        entries.push(line);
                    });
                    lineReader.on("close", function onClose() {
                        shareProcessor.replaceExtraWalletVerify(entries);
                    });
                });

                const fileName = `extra_verify_wallet_hashes_${  (process.env["WORKER_ID"] ?? "unknown")}`;
                fs.writeFile(fileName, shareProcessor.drainExtraVerifyWalletHashes().join("\n"), function onWrite(error) {
                    if (error) console.error(`${state.threadName  }Error saving ${  fileName  } file`);
                });
            }

            loadListFile("wallet_debug.txt", state.walletDebug);
            loadListFile("ip_whitelist.txt", state.ipWhitelist);
            loadExtraWalletVerify();
        }

        pruneTransientState();
        addBans(true, onInitialBansReady);
        loadTrustFiles();
        reloadExtraFiles();
        setInterval(function refreshBans() { addBans(); }, 10 * 60 * 1000);
        setInterval(dumpTrustAndAgentFiles, 10 * 60 * 1000);
        setInterval(reloadExtraFiles, 5 * 60 * 1000);
        setInterval(function clearShortBans() {
            state.bannedTmpIPs = {};
            state.bannedTmpWallets = {};
        }, 10 * 60 * 1000);
        setInterval(function clearLongBans() {
            state.bannedBigTmpWallets = {};
        }, 60 * 60 * 1000);
    }

    /** @param {number} numWorkers */
    function scheduleMasterDbSync(numWorkers) {
        let supportsXtmPoolColumns = true;

        function updatePoolRows() {
            const template = state.activeBlockTemplates[""];
            if (template) {
                const xtmHeight = normalizedHeight(template["xtm_height"]);
                const onPoolUpdateError = /** @param {unknown} error */ function onPoolUpdateError(error) {
                    if (supportsXtmPoolColumns && missingXtmPoolColumn(error)) {
                        supportsXtmPoolColumns = false;
                        updatePoolRows();
                        return;
                    }
                    console.error(`${state.threadName  }SQL query failed: ${  error}`);
                };

                if (!supportsXtmPoolColumns) {
                    global.mysql.query(
                        "UPDATE pools SET last_checkin = ?, active = ?, blockIDTime = now(), blockID = ?, port = ? WHERE id = ?",
                        [global.support.formatDate(Date.now()), true, template.height, template.port, global.config.pool_id]
                    ).catch(onPoolUpdateError);
                    return;
                }

                global.mysql.query(
                    "UPDATE pools SET last_checkin = ?, active = ?, blockIDTime = now(), blockID = ?, xtmBlockIDTime = IF(? IS NULL, NULL, now()), xtmBlockID = ?, port = ? WHERE id = ?",
                    [global.support.formatDate(Date.now()), true, template.height, xtmHeight, xtmHeight, template.port, global.config.pool_id]
                ).catch(onPoolUpdateError);
            } else {
                global.mysql.query(
                    "UPDATE pools SET last_checkin = ?, active = ? WHERE id = ?",
                    [global.support.formatDate(Date.now()), true, global.config.pool_id]
                ).catch(function onPoolUpdateError(error) {
                    console.error(`${state.threadName  }SQL query failed: ${  error}`);
                });
            }
        }

        setInterval(updatePoolRows, stuckTemplateConfig().checkIntervalMs);
        setInterval(function updatePortRows() {
            global.config.ports.forEach(function updatePortRow(portData) {
                let minerCount = 0;
                for (let i = 1; i <= numWorkers; ++i) minerCount += state.workerMinerCounts[i]?.[portData.port] ?? 0;
                global.mysql.query(
                    "UPDATE ports SET lastSeen = now(), miners = ? WHERE pool_id = ? AND network_port = ?",
                    [minerCount, global.config.pool_id, portData.port]
                ).catch(function onPortUpdateError(error) {
                    console.error(`${state.threadName  }SQL query failed: ${  error}`);
                });
            });
        }, 30 * 1000);
    }

    /** @param {"xmr" | "xtm"} chain @param {number} port @param {number | null} height @param {number} since @param {HealthConfig} config @param {number} now */
    function maybeExitForDaemonHealth(chain, port, height, since, config, now) {
        if (height === null || !since || now - since < config.unhealthyExitMs) return false;
        global.support.sendEmail(
            global.config.general.adminEmail,
            `Pool server ${  global.config.hostname  } will be terminated`,
            `The pool server: ${  global.config.hostname  } with IP: ${  getNodeIp()  } will be terminated due to ${  chain === "xtm" ? `XTM/${  formatCoinPort("", port)}` : formatCoinPort("", port)  } daemon health failure lasting ${  Math.floor((now - since) / 60000)  } minutes`
        );
        console.error(state.threadName + formatPoolEvent("Daemon health exit", {
            chain: chain === "xtm" ? `XTM/${  formatCoinPort("", port)}` : formatCoinPort("", port),
            unhealthyMs: now - since
        }));
        // Do not leave a marker: PM2 should restart the process into a clean
        // state, allowing the normal template bootstrap to fail closed.
        const timer = scheduleExit(function exitAfterDaemonFailure() { process.exit(1); }, 30 * 1000);
        if (timer && typeof timer.unref === "function") timer.unref();
        return true;
    }

    /** @param {Omit<HealthObservation, "config"> & {chain: "both" | "xmr" | "xtm", keys: string[]}} options */
    function runDaemonFix(options) {
        const { chain, port, xmrHeight, xtmHeight, topXmrHeight, topXtmHeight, keys, now } = options;
        const reason = chain === "both" ? "template-stuck" : (chain === "xtm" ? "xtm-lag" : "xmr-lag");

        global.coinFuncs.fixDaemonIssue({
            reason,
            port,
            xmrHeight,
            expectedXmrHeight: chain === "xmr" || chain === "both" ? topXmrHeight || undefined : undefined,
            xtmHeight,
            expectedXtmHeight: chain === "xtm" || chain === "both" ? topXtmHeight || undefined : undefined
        });
        keys.forEach(function recordKey(key) { state.lastBlockFixTime[key] = now; });
        console.error(state.threadName + formatPoolEvent("Template fix", {
            chain: chain === "xtm" ? `XTM/${  formatCoinPort("", port)}` : formatCoinPort("", port),
            reason,
            xmrHeight,
            topXmrHeight,
            xtmHeight,
            topXtmHeight
        }));
        return "fix";
    }

    /** @param {{chain: "xmr" | "xtm", port: number, height: number | null, topHeight: number | null, config: HealthConfig, now: number}} options */
    function daemonStatus(options) {
        const { chain, port, height, topHeight, config, now } = options;
        const key = `${chain  }:${  port}`;
        let since = state.daemonFailureSince && Number(state.daemonFailureSince[key]);
        if (!Number.isFinite(since)) since = 0;
        if (height === null && !since) return { status: "no-height", since: 0 };
        const lag = topHeight && height !== null ? topHeight - height : 0;
        if (topHeight !== null && lag >= config.lagBlocks && !(key in state.lastBlockLagStartTime)) {
            state.lastBlockLagStartTime[key] = now;
            console.error(state.threadName + formatPoolEvent("Template lag", {
                chain: chain === "xtm" ? `XTM/${  formatCoinPort("", port)}` : formatCoinPort("", port),
                height,
                topHeight,
                lag
            }));
        } else if (topHeight !== null && lag < config.lagBlocks) delete state.lastBlockLagStartTime[key];

        const lagSince = state.lastBlockLagStartTime[key];
        if (lagSince && (!since || lagSince < since)) since = lagSince;
        if (!since) {
            delete state.lastBlockFixTime[key];
            return { status: "healthy", since: 0 };
        }
        if (now - since < config.graceMs) return { status: "grace", since };
        const lastFixAt = state.lastBlockFixTime[key];
        if (lastFixAt !== undefined && now - lastFixAt < config.cooldownMs) return { status: "cooldown", since };

        return { status: "ready", since };
    }

    /** @param {HealthObservation} options */
    function evaluateDaemonHealth(options) {
        const { port, xmrHeight, xtmHeight, topXmrHeight, topXtmHeight, config, now } = options;
        const xmrHealth = daemonStatus({ chain: "xmr", port, height: xmrHeight, topHeight: topXmrHeight, config, now });
        const xtmHealth = daemonStatus({ chain: "xtm", port, height: xtmHeight, topHeight: topXtmHeight, config, now });
        let xmr = xmrHealth.status;
        let xtm = xtmHealth.status;

        if (xmr === "ready" && xtm === "ready") {
            xmr = xtm = runDaemonFix({ chain: "both", port, xmrHeight, xtmHeight, topXmrHeight, topXtmHeight, keys: [`xmr:${  port}`, `xtm:${  port}`], now });
        } else if (xmr === "ready") {
            xmr = runDaemonFix({ chain: "xmr", port, xmrHeight, xtmHeight, topXmrHeight, topXtmHeight, keys: [`xmr:${  port}`], now });
        } else if (xtm === "ready") {
            xtm = runDaemonFix({ chain: "xtm", port, xmrHeight, xtmHeight, topXmrHeight, topXtmHeight, keys: [`xtm:${  port}`], now });
        }

        const exiting = maybeExitForDaemonHealth("xmr", port, xmrHeight, xmrHealth.since, config, now) ||
            maybeExitForDaemonHealth("xtm", port, xtmHeight, xtmHealth.since, config, now);
        return { xmr, xtm, topXmrHeight, topXtmHeight, exiting };
    }

    function checkStuckTemplateHealth() {
        const template = state.activeBlockTemplates[""];
        if (!template) {
            const port = Number(global.config.daemon.port);
            const config = stuckTemplateConfig();
            return Promise.resolve(evaluateDaemonHealth({
                port,
                xmrHeight: null,
                xtmHeight: null,
                topXmrHeight: null,
                topXtmHeight: null,
                config,
                now: Date.now()
            }));
        }
        const port = template.port ?? global.config.daemon.port;
        const xmrHeight = normalizedHeight(template.height);
        const xtmHeight = normalizedHeight(template["xtm_height"]);
        const config = stuckTemplateConfig();

        return global.mysql.query("SELECT blockID, xtmBlockID, port FROM pools WHERE last_checkin > date_sub(now(), interval 30 minute)").then(function onRows(rows) {
            let topXmrHeight = 0;
            let topXtmHeight = 0;

            rows.forEach(function onRow(row) {
                // eslint-disable-next-line eqeqeq -- intentional loose compare: DB row["port"] and template port may differ in numeric/string type
                if (row["port"] != port) return;
                const rowXmrHeight = normalizedHeight(row["blockID"]);
                const rowXtmHeight = normalizedHeight(row["xtmBlockID"]);
                if (rowXmrHeight !== null && rowXmrHeight > topXmrHeight) topXmrHeight = rowXmrHeight;
                if (rowXtmHeight !== null && rowXtmHeight > topXtmHeight) topXtmHeight = rowXtmHeight;
            });

            const now = Date.now();
            if (!topXmrHeight) {
                console.error(state.threadName + formatPoolEvent("Template monitor failed", {
                    chain: formatCoinPort("", port),
                    reason: "top-height-missing"
                }));
            }

            return evaluateDaemonHealth({ port, xmrHeight, xtmHeight, topXmrHeight, topXtmHeight, config, now });
        }).catch(function onMonitorError(error) {
            console.error(`${state.threadName  }SQL query failed: ${  error}`);
            const now = Date.now();
            return evaluateDaemonHealth({
                port,
                xmrHeight,
                xtmHeight,
                topXmrHeight: null,
                topXtmHeight: null,
                config,
                now
            });
        });
    }

    function scheduleStuckTemplateMonitor() {
        setInterval(checkStuckTemplateHealth, stuckTemplateConfig().checkIntervalMs);
    }

    function firstPoolStartThisBoot() {
        const marker = ".pool-started-boot-id";
        try {
            const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
            if (!bootId || (fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim() === bootId)) return false;
            fs.writeFileSync(marker, `${bootId}\n`, { mode: 0o600 });
            return true;
        } catch (_error) {
            return false;
        }
    }

    function startMaster() {
        // Default to direct acceptance, while honoring Node's explicit scheduling override.
        if (!process.env["NODE_CLUSTER_SCHED_POLICY"]) cluster.schedulingPolicy = cluster.SCHED_NONE;
        const numWorkers = global.config.worker_num ? global.config.worker_num : os.cpus().length;
        /** @type {Record<number, number>} */
        const workerIdMap = {};
        for (let i = 1; i <= numWorkers; ++i) {
            const counts = /** @type {Record<number, number>} */ ({});
            state.workerMinerCounts[i] = counts;
            global.config.ports.forEach(function resetWorkerPort(portData) {
                counts[portData.port] = 0;
            });
        }

        minerRegistry.registerPool();
        scheduleMasterDbSync(numWorkers);
        scheduleStuckTemplateMonitor();
        console.log(`${state.threadName  }IMPORTANT: ${  formatPoolEvent("Cluster start", { workers: numWorkers })}`);
        for (let i = 0; i < numWorkers; i++) {
            const worker = cluster.fork({ WORKER_ID: i + 1 });
            workerIdMap[worker.id] = i + 1;
            worker.on("message", messageHandler);
        }
        cluster.on("online", function onOnline(worker) {
            console.log(state.threadName + formatPoolEvent("Worker online", { pid: worker.process.pid }));
        });
        cluster.on("exit", function onExit(worker, code, signal) {
            console.error(state.threadName + formatPoolEvent("Worker exit", { pid: worker.process.pid, code, signal }));
            const previousWorkerId = workerIdMap[worker.id];
            if (previousWorkerId === undefined) return;
            delete workerIdMap[worker.id];
            const nextWorker = cluster.fork({ WORKER_ID: previousWorkerId });
            workerIdMap[nextWorker.id] = previousWorkerId;
            nextWorker.on("message", messageHandler);
            global.support.sendAdminFyi(`pool:worker-restart:${  previousWorkerId}`, `FYI: Started new worker ${  previousWorkerId}`,
                `Hello,\r\nMaster thread of ${  global.config.hostname  } starts new worker with id ${  previousWorkerId}`);
        });

        state.newCoinHashFactor[""] = state.lastCoinHashFactor[""] = state.lastCoinHashFactorMM[""] = 1;
        templateManager.templateUpdate("");
        setTimeout(templateManager.templateUpdate, state.daemonPollMs, "", true);
        if (global.config.daemon.enableAlgoSwitching) {
            global.coinFuncs.getCOINS().forEach(function scheduleCoin(coin) {
                state.newCoinHashFactor[coin] = state.lastCoinHashFactor[coin] = state.lastCoinHashFactorMM[coin] = 0;
                setInterval(templateManager.updateCoinHashFactor, 5 * 1000, coin);
                templateManager.templateUpdate(coin);
                setTimeout(templateManager.templateUpdate, state.daemonPollMs, coin, true);
            });
        }

        const startupStatus = firstPoolStartThisBoot() ? "online after host reboot" : "online";
        global.support.sendEmail(global.config.general.adminEmail, `Pool server ${global.config.hostname} ${startupStatus}`,
            `The pool server: ${global.config.hostname} with IP: ${getNodeIp()} is ${startupStatus}`);
        setInterval(dumpRuntimeState, 60 * 1000);

        const notifyServer = net.createServer(function onSocket(socket) {
            const timer = setTimeout(function onTimeout() {
                console.error(state.threadName + formatPoolEvent("Block notify timeout"));
                socket.destroy();
            }, 3 * 1000);
            let buffer = "";
            socket.on("data", function onData(chunk) { buffer += chunk; });
            socket.on("end", function onEnd() {
                clearTimeout(timer);
                const port = parseInt(buffer.toString());
                const coin = global.coinFuncs.PORT2COIN(port);
                if (typeof coin === "undefined") console.error(state.threadName + formatPoolEvent("Block notify", { chain: formatCoinPort(undefined, port), status: "unknown" }));
                else {
                    console.log(state.threadName + formatPoolEvent("Block notify", { chain: formatCoinPort(coin, port) }));
                    templateManager.templateUpdate(coin, false);
                }
            });
            socket.on("error", function onError() {
                clearTimeout(timer);
                console.error(state.threadName + formatPoolEvent("Block notify socket error"));
                socket.destroy();
            });
        });
        notifyServer.listen(state.blockNotifyPort, "127.0.0.1", function onListen() {
            console.log(state.threadName + formatPoolEvent("Listen", { service: "block-notify", port: state.blockNotifyPort }));
        });
    }

    function startWorker() {
        getUniqueWorkerID(function onWorkerId(id, maxId) {
            global.coinFuncs.uniqueWorkerId = id;
            // The 16-bit ETH extranonce is split: low uniqueWorkerIdBits hold this worker's id
            // (so workers never collide), the remaining high bits are the per-connection pool.
            let remainingId = maxId;
            while (remainingId) {
                remainingId >>= 1;
                ++global.coinFuncs.uniqueWorkerIdBits;
            }
            state.freeEthExtranonces = [...Array(1 << (16 - global.coinFuncs.uniqueWorkerIdBits)).keys()];
            console.log(`${state.threadName  }IMPORTANT: ${  formatPoolEvent("Worker start", {
                uniqueId: global.coinFuncs.uniqueWorkerId,
                reservedBits: global.coinFuncs.uniqueWorkerIdBits
            })}`);

            state.newCoinHashFactor[""] = state.lastCoinHashFactor[""] = state.lastCoinHashFactorMM[""] = 1;
            templateManager.templateUpdate("");
            if (global.config.daemon.enableAlgoSwitching) {
                global.coinFuncs.getCOINS().forEach(function onCoin(coin) {
                    state.newCoinHashFactor[coin] = state.lastCoinHashFactor[coin] = state.lastCoinHashFactorMM[coin] = 0;
                    templateManager.templateUpdate(coin);
                });
            }

            templateManager.anchorBlockUpdate();
            setInterval(templateManager.anchorBlockUpdate, 3 * 1000);
            setInterval(minerRegistry.checkAliveMiners, 60 * 1000);
            setInterval(minerRegistry.retargetMiners, global.config.pool.retargetTime * 1000);
            setInterval(dumpRuntimeState, 60 * 1000);
            let portServersStarted = false;
            /** @type {NodeJS.Timeout | null} */
            let bansReadyTimer = null;
            function beginPortServers() {
                if (portServersStarted) return;
                portServersStarted = true;
                if (bansReadyTimer !== null) {
                    clearTimeout(bansReadyTimer);
                    bansReadyTimer = null;
                }
                startPortServers(global.config.ports).catch(function onServerError(error) {
                    console.error(state.threadName + formatPoolEvent("Worker start failed", {
                        error: error instanceof Error ? error.message : String(error)
                    }));
                    process.exit(1);
                });
            }
            // Wait for the initial ban list load before binding Stratum listeners so banned
            // miners cannot slip in during startup; bound the wait so a MySQL hang cannot stall boot.
            bansReadyTimer = setTimeout(beginPortServers, INITIAL_BANS_LOAD_TIMEOUT_MS);
            if (bansReadyTimer && typeof bansReadyTimer.unref === "function") bansReadyTimer.unref();
            scheduleWorkerReloads(beginPortServers);
        });
    }

    return {
        checkStuckTemplateHealth,
        startMaster,
        startWorker
    };
};
