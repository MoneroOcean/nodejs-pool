"use strict";
const { getRemoteDatabase } = require("../common/database.js");
// Miner construction stays here so protocol handling only needs to ask for a
// validated session object and can ignore the login parsing details.

/** @typedef {import("../../types/pool_profiles").PoolMiner} PoolMiner */
/** @typedef {import("../../types/pool_profiles").PoolRuntimeState} PoolState */
/** @typedef {import("../../types/pool_profiles").PoolJobParams} PoolJobParams */
/** @typedef {import("../../types/pool_profiles").PoolJobPayload} PoolJobPayload */
/** @typedef {import("../../types/pool_profiles").PoolHashRateSource} PoolHashRateSource */
/** @typedef {import("../../types/runtime").ProtoMessage} ProtoMessage */
/** @typedef {{maxKeyLength: number}} AgentRetention */
/** @typedef {{maxAgeMs: number, maxEntries: number, pruneIntervalMs: number, pruneAfterAdds: number}} TimedEntryRetention */
/** @typedef {{minerAgents: AgentRetention, walletCheck: TimedEntryRetention, minerLog: TimedEntryRetention, minerNotify: TimedEntryRetention}} MinerRetention */
/** @typedef {{algos: string[], algosPerf: Record<string, unknown>, algoMinTime: unknown}} InitialAlgoState */
/** @typedef {{
 *     getNewId: () => string,
 *     getNewEthJobId: () => string,
 *     getTargetHex: (value: number, size: number) => string,
 *     ravenTargetHex: (value: number) => string,
 *     toBigInt: (value: number|string|bigint|Buffer) => bigint,
 *     divideBaseDiff: (value: number|bigint|string) => bigint
 * }} MinerUtils */
/** @typedef {{
 *     protoVersion: number,
 *     getCoinJobParams: (coin: string) => PoolJobParams,
 *     getNewId: () => string,
 *     getNewEthJobId: () => string,
 *     getTargetHex: (value: number, size: number) => string,
 *     getRavenTargetHex: (value: number) => string,
 *     toBigInt: (value: number|string|bigint|Buffer) => bigint,
 *     divideBaseDiff: (value: number|bigint|string) => bigint
 * }} MinerJobDependencies */
/** @typedef {{
 *     debug: ((message: string) => void) & {enabled: boolean},
 *     state: PoolState,
 *     retention: MinerRetention,
 *     touchTimedEntry: (target: Record<string, number>, key: string, value: number, options: TimedEntryRetention) => void,
 *     utils: MinerUtils,
 *     attachMinerJobMethods: (miner: PoolMiner, deps: MinerJobDependencies) => import("./jobs").JobMiner,
 *     getCoinJobParams: (coin: string) => PoolJobParams,
 *     processSend: (message: ProtoMessage) => void,
 *     removeMiner: (miner: PoolMiner, options?: {destroySocket?: boolean, reason?: string}) => void,
 *     formatPoolEvent?: (label: string, fields?: Record<string, unknown>) => string
 * }} MinerDependencies */

/** @param {MinerDependencies} deps @returns {{createMiner: (...args: Parameters<typeof createMiner>) => PoolMiner}} */
module.exports = function createMinerFactory(deps) {
    const {
        debug,
        state,
        retention,
        touchTimedEntry,
        utils,
        attachMinerJobMethods,
        getCoinJobParams,
        processSend,
        removeMiner,
        formatPoolEvent = function fallbackFormatPoolEvent(label) { return label; }
    } = deps;

    const reEmail = /^\S+@\S+\.\S+$/;
    const COINS = global.coinFuncs.getCOINS();
    const COINS_WITH_MAIN = ["", ...COINS];
    const LOGIN_FORMAT_ERROR = "Please use monero_address[(%N%monero_address_95char)+][+difficulty_number] login/user format";
    const LEGACY_PAYMENT_ID_ERROR = "Legacy Wallet.PaymentID logins are no longer supported. Please use a wallet address, subaddress, or integrated address directly.";

    /** @param {string} agent @param {string[]} passAlgoSplit @param {string[]|undefined} algos @param {Record<string, unknown>|undefined} algosPerf @param {unknown} algoMinTime @returns {InitialAlgoState} */
    function buildInitialAlgoState(agent, passAlgoSplit, algos, algosPerf, algoMinTime) {
        if (passAlgoSplit.length === 2) {
            const algoName = passAlgoSplit[1] || "";
            return {
                algos: [algoName],
                algosPerf: { [algoName]: 1 },
                algoMinTime: 60
            };
        }

        if (Array.isArray(algos) && global.config.daemon.enableAlgoSwitching && algosPerf) {
            return { algos, algosPerf, algoMinTime };
        }

        const agentAlgo = global.coinFuncs.get_miner_agent_not_supported_algo(agent);
        return {
            algos: agentAlgo ? [agentAlgo] : global.coinFuncs.getDefaultAlgos(),
            algosPerf: global.coinFuncs.getDefaultAlgosPerf(),
            algoMinTime: 60
        };
    }

    /** @param {unknown} value @returns {string} */
    function normalizeInvalidLogValue(value) {
        if (typeof value !== "string") return "";
        const trimmed = value.trim();
        return trimmed ? trimmed.substring(0, retention.minerAgents.maxKeyLength) : "";
    }

    /** @param {unknown} agent @returns {string} */
    function normalizeAgent(agent) {
        return typeof agent === "string" && agent.length > retention.minerAgents.maxKeyLength
            ? agent.substring(0, retention.minerAgents.maxKeyLength)
            : typeof agent === "string" ? agent : "";
    }

    /** @param {unknown} value @returns {number|null} */
    function normalizeFiniteNumber(value) {
        if (typeof value !== "number" && typeof value !== "string") return null;
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }

    /** @param {string} pass @returns {{passAlgoSplit: string[], passSplit: string[]}} */
    function parsePassword(pass) {
        const passAlgoSplit = pass.split("~");
        const passSplit = (passAlgoSplit[0] || "").split(":");
        const firstPart = passSplit[0] || "";
        if (passSplit.length === 1 && reEmail.test(firstPart)) {
            passSplit.push(firstPart);
            passSplit[0] = "email";
        }
        return { passAlgoSplit, passSplit };
    }

    /** @param {PoolMiner} miner @param {string} error @param {string} [logKey] @param {number} [delayReply] @returns {PoolMiner} */
    function rejectMiner(miner, error, logKey, delayReply) {
        miner.error = error;
        miner.valid_miner = false;
        if (typeof logKey === "string" && logKey !== "") miner.invalidLogKey = logKey;
        if (typeof delayReply !== "undefined") miner.delay_reply = delayReply;
        return miner;
    }

    /** @param {PoolMiner} miner @param {string} address @param {boolean} requirePlainAddress @returns {PoolMiner|null} */
    function validatePayoutAddress(miner, address, requirePlainAddress) {
        const logKey = normalizeInvalidLogValue(address);
        if (Object.prototype.hasOwnProperty.call(state.bannedAddresses, address)) {
            return rejectMiner(miner, `Permanently banned payment address ${  address  } provided: ${  state.bannedAddresses[address]}`, logKey, 30);
        }
        const isValid = requirePlainAddress
            ? global.coinFuncs.validatePlainAddress(address)
            : global.coinFuncs.validateAddress(address);

        if (!isValid) {
            return rejectMiner(
                miner,
                `Invalid payment address provided: ${  address  }. Please use 95_char_long_monero_wallet_address format`,
                logKey
            );
        }
        if (address in state.bannedTmpWallets) return rejectMiner(miner, `Temporary (10 minutes max) banned payment address ${  address}`, logKey);
        if (address in state.bannedBigTmpWallets) {
            miner.workerLimitLogin = true;
            return rejectMiner(
                miner,
                "Temporary (one hour max) ban since you connected too many workers. Please use proxy (https://github.com/MoneroOcean/xmrig-proxy)",
                logKey,
                30
            );
        }
        return null;
    }

    /** @param {PoolMiner} miner @param {string[]} loginDiffSplit @param {string[]} loginDivSplit @param {string} loginBase @param {string|undefined} dottedSuffix @returns {PoolMiner|null} */
    function validateLoginAndPayout(miner, loginDiffSplit, loginDivSplit, loginBase, dottedSuffix) {
        if (Object.prototype.hasOwnProperty.call(state.bannedAddresses, miner.payout)) {
            return rejectMiner(miner, `Permanently banned payment address ${  miner.payout  } provided: ${  state.bannedAddresses[miner.payout]}`, normalizeInvalidLogValue(miner.payout), 30);
        }
        if (
            typeof dottedSuffix !== "undefined" &&
            dottedSuffix.length === 64 &&
            state.hexMatch.test(dottedSuffix) &&
            global.coinFuncs.validatePlainAddress(miner.address)
        ) {
            return rejectMiner(miner, LEGACY_PAYMENT_ID_ERROR, normalizeInvalidLogValue(loginBase));
        }
        if (typeof dottedSuffix !== "undefined" && miner.identifier === "x") miner.identifier = dottedSuffix.substring(0, 64);
        if (loginDiffSplit.length > 2) return rejectMiner(miner, LOGIN_FORMAT_ERROR);
        if (loginDivSplit.length % 2 === 0 || loginDivSplit.length > 5) return rejectMiner(miner, LOGIN_FORMAT_ERROR);
        return validatePayoutAddress(miner, miner.payout, false);
    }

    /** @param {PoolMiner} miner @param {string[]} loginDivSplit @returns {PoolMiner|null} */
    function applyPayoutDivisions(miner, loginDivSplit) {
        miner.payout_div = {};
        let payoutPercentLeft = 100;
        for (let index = 1; index < loginDivSplit.length - 1; index += 2) {
            const percent = parseFloat(loginDivSplit[index] || "");
            const address = loginDivSplit[index + 1] || "";
            if (isNaN(percent) || percent < 0.1) return rejectMiner(miner, `Your payment divide split ${  percent  } is below 0.1% and can't be processed`);
            if (percent > 99.9) return rejectMiner(miner, `Your payment divide split ${  percent  } is above 99.9% and can't be processed`);
            payoutPercentLeft -= percent;
            if (payoutPercentLeft < 0.1) return rejectMiner(miner, "Your summary payment divide split exceeds 99.9% and can't be processed");
            const invalidSplitAddress = validatePayoutAddress(miner, address, true);
            if (invalidSplitAddress) return invalidSplitAddress;
            if (address in miner.payout_div) return rejectMiner(miner, `You can't repeat payment split address ${  address}`);
            miner.payout_div[address] = percent;
        }
        if (payoutPercentLeft === 100) {
            miner.payout_div = null;
        } else {
            if (miner.payout in miner.payout_div) return rejectMiner(miner, `You can't repeat payment split address ${  miner.payout}`);
            miner.payout_div[miner.payout] = payoutPercentLeft;
        }
        return null;
    }

    /** @param {PoolMiner} miner @param {string[]} loginDiffSplit @param {number} startingDiff @returns {void} */
    function applyFixedDiff(miner, loginDiffSplit, startingDiff) {
        miner.fixed_diff = false;
        miner.difficulty = startingDiff;
        if (loginDiffSplit.length !== 2) return;
        miner.fixed_diff = true;
        if ((loginDiffSplit[1] || "").substring(0, 4) === "perf") {
            let perfDiff = 0;
            const mainCoinPerf = miner.coin_perf[""] || 0;
            if (mainCoinPerf > 2) perfDiff = Math.floor(mainCoinPerf * (global.config.pool.targetTime || 30));
            if ((loginDiffSplit[1] || "").substring(4, 8) === "auto" || perfDiff === 0) miner.fixed_diff = false;
            miner.difficulty = perfDiff || startingDiff;
        } else {
            miner.difficulty = Number(loginDiffSplit[1] || "");
        }
        if (!Number.isFinite(miner.difficulty) || miner.difficulty <= 0) {
            // A non-numeric fixed-diff suffix (e.g. "wallet+abc") yields NaN here; the clamps below
            // are no-ops on NaN, so it would reach the BigInt difficulty math and crash the worker.
            // Treat it as no fixed diff and fall back to the starting difficulty.
            miner.fixed_diff = false;
            miner.difficulty = startingDiff;
        }
        const minDifficulty = global.config.pool.minDifficulty;
        const maxDifficulty = typeof global.config.pool["maxDifficulty"] === "number" ? global.config.pool["maxDifficulty"] : Number.POSITIVE_INFINITY;
        if (miner.difficulty < minDifficulty) miner.difficulty = minDifficulty;
        if (miner.difficulty > maxDifficulty) miner.difficulty = maxDifficulty;
    }

    /** @param {PoolMiner} miner @param {string[]} passSplit @param {string[]} loginDiffSplit @param {string[]} loginDivSplit @param {string} loginBase @param {string|undefined} dottedSuffix @returns {PoolMiner|null} */
    function validateNewMiner(miner, passSplit, loginDiffSplit, loginDivSplit, loginBase, dottedSuffix) {
        if (passSplit.length > 3) return rejectMiner(miner, "Please use worker_name[:email_or_pass[:monero_address]][~algo_name] password format");
        const invalidLogin = validateLoginAndPayout(miner, loginDiffSplit, loginDivSplit, loginBase, dottedSuffix);
        if (invalidLogin) return invalidLogin;
        const invalidPayoutDivisions = applyPayoutDivisions(miner, loginDivSplit);
        if (invalidPayoutDivisions) return invalidPayoutDivisions;
        if (!("" in state.activeBlockTemplates)) return rejectMiner(miner, "No active block template");
        return null;
    }

    /** @param {PoolMiner} miner @param {string} agent @returns {void} */
    function applyNiceHashDiff(miner, agent) {
        if (!(agent && agent.includes("NiceHash"))) return;
        miner.fixed_diff = true;
        if (typeof miner.curr_coin !== "string") return;
        const minNiceHashDiff = global.coinFuncs.getNiceHashMinimumDifficulty(miner.curr_coin);
        if (miner.difficulty < minNiceHashDiff) miner.difficulty = minNiceHashDiff;
    }

    /** @param {string} id @param {string} login @param {string} pass @param {string|undefined} rigid @param {string} ipAddress @param {number} startingDiff @param {(message: Record<string, unknown>) => void} pushMessage @param {number} protoVersion @param {string|number} portType @param {number} port @param {string|undefined} agent @param {string[]|undefined} algos @param {Record<string, unknown>|undefined} algosPerf @param {unknown} algoMinTime @returns {PoolMiner} */
    function createMiner(id, login, pass, rigid, ipAddress, startingDiff, pushMessage, protoVersion, portType, port, agent, algos, algosPerf, algoMinTime) {
        /** @type {PoolMiner} */
        const miner = {};
        const normalizedAgent = normalizeAgent(agent);
        const loginDiffSplit = login.split("+");
        const loginDivSplit = (loginDiffSplit[0] || "").split("%");
        const loginBase = loginDivSplit[0] || "";
        const loginDotSplit = loginBase.split(".");
        const dottedSuffix = loginDotSplit[1];
        const { passAlgoSplit, passSplit } = parsePassword(pass);

        const loginAddress = loginDotSplit[0] || "";
        const passwordAddress = passSplit[2];
        miner.payout = miner.address = passSplit.length === 3 && passwordAddress ? passwordAddress : loginAddress;
        miner.paymentID = null;
        miner.identifier = normalizedAgent.includes("MinerGate") ? "MinerGate" : (rigid || passSplit[0] || "").substring(0, 64);

        miner.debugMiner = Object.prototype.hasOwnProperty.call(state.walletDebug, miner.payout);
        miner.whiteList = ipAddress in state.ipWhitelist;
        miner.email = passSplit.length >= 2 ? passSplit[1] || "" : "";
        miner.logString = `${miner.payout.substr(miner.payout.length - 10)  }:${  miner.identifier  } (${  ipAddress  })`;
        miner.agent = normalizedAgent;
        const normalizedPayout = normalizeInvalidLogValue(miner.payout);
        if (normalizedPayout !== "") miner.invalidLogKey = normalizedPayout;

        const invalidMiner = validateNewMiner(miner, passSplit, loginDiffSplit, loginDivSplit, loginBase, dottedSuffix);
        if (invalidMiner) return invalidMiner;

        miner.setAlgos = function setAlgos(nextAlgos, nextAlgosPerf, nextAlgoMinTime) {
            const previousAlgos = miner.algos;
            const previousCoinPerf = miner.coin_perf;
            const previousAlgoMinTime = miner.algo_min_time;
            /** @type {Record<string, number>} */
            const requestedAlgos = {};
            for (const algo of nextAlgos) requestedAlgos[algo] = 1;
            miner.algos = global.coinFuncs.normalizeMinerAlgos(requestedAlgos);
            global.coinFuncs.getUnsupportedAlgosForMiner(miner.agent).forEach(function removeUnsupportedAlgo(algo) {
                delete miner.algos[algo];
            });
            const check = global.coinFuncs.algoCheck(miner.algos);
            if (check !== true) return check;

            const resolvedAlgosPerf = (nextAlgosPerf && nextAlgosPerf instanceof Object)
                ? nextAlgosPerf
                : (global.coinFuncs.algoMainCheck(miner.algos) ? global.coinFuncs.getDefaultAlgosPerf() : global.coinFuncs.getPrevAlgosPerf());

            /** @type {Record<string, number>} */
            const normalizedPerf = {};
            for (const [algo, rawPerf] of Object.entries(resolvedAlgosPerf)) {
                const perf = normalizeFiniteNumber(rawPerf);
                if (perf === null) return "algo-perf values must be finite numbers";
                normalizedPerf[algo] = perf;
            }
            const coinPerf = global.coinFuncs.convertAlgosToCoinPerf(normalizedPerf);
            if (!(coinPerf instanceof Object)) return coinPerf;
            for (const coin in coinPerf) {
                if (!Object.prototype.hasOwnProperty.call(coinPerf, coin)) continue;
                const perf = normalizeFiniteNumber(coinPerf[coin]);
                if (perf === null) return "algo-perf values must be finite numbers";
                coinPerf[coin] = perf;
            }
            if (!("" in coinPerf && global.coinFuncs.algoMainCheck(miner.algos))) coinPerf[""] = -1;

            const normalizedAlgoMinTime = nextAlgoMinTime ? normalizeFiniteNumber(nextAlgoMinTime) : 60;
            if (normalizedAlgoMinTime === null) return "algo-min-time must be a finite number";
            miner.coin_perf = coinPerf;
            miner.algo_min_time = normalizedAlgoMinTime;

            let algoStateChanged = previousAlgoMinTime !== normalizedAlgoMinTime;
            if (!algoStateChanged && previousAlgos) {
                const previousAlgoNames = Object.keys(previousAlgos);
                const nextAlgoNames = Object.keys(miner.algos);
                algoStateChanged = previousAlgoNames.length !== nextAlgoNames.length || nextAlgoNames.some((algo) => previousAlgos[algo] !== miner.algos[algo]);
            }
            if (!algoStateChanged && previousCoinPerf) {
                const previousCoinNames = Object.keys(previousCoinPerf);
                const nextCoinNames = Object.keys(miner.coin_perf);
                algoStateChanged = previousCoinNames.length !== nextCoinNames.length || nextCoinNames.some((coin) => previousCoinPerf[coin] !== miner.coin_perf[coin]);
            }
            if (algoStateChanged && Object.prototype.hasOwnProperty.call(miner, "cachedJob")) {
                miner.cachedJob = null;
                delete miner.jobLastBlockHash;
                miner.curr_coin_time = 0;
            }
            return "";
        };

        const initialAlgoState = buildInitialAlgoState(normalizedAgent, passAlgoSplit, algos, algosPerf, algoMinTime);
        const status = miner.setAlgos(initialAlgoState.algos, initialAlgoState.algosPerf, initialAlgoState.algoMinTime);
        if (status !== "") {
            return rejectMiner(miner, status);
        }

        miner.error = "";
        miner.valid_miner = true;
        miner.login_completed = false;
        miner.removed_miner = false;
        miner.proxy = normalizedAgent.includes("xmr-node-proxy");
        miner.xmrig_proxy = normalizedAgent.includes("xmrig-proxy");
        miner.id = id;
        miner.ipAddress = ipAddress;
        miner.pushMessage = pushMessage;
        miner.connectTime = Date.now();
        miner.lastSocketActivity = miner.connectTime;
        miner.lastProtocolActivity = miner.connectTime;
        miner.lastValidShareTimeMs = 0;
        miner.hasSubmittedValidShare = false;
        miner.acceptedShareCount = 0;
        miner.invalidJobIdCount = 0;
        miner.touchSocketActivity = function touchSocketActivity(timeNow) {
            miner.lastSocketActivity = typeof timeNow === "number" ? timeNow : Date.now();
        };
        miner.touchProtocolActivity = function touchProtocolActivity(timeNow) {
            const nextTime = typeof timeNow === "number" ? timeNow : Date.now();
            miner.lastProtocolActivity = nextTime;
            miner.lastContact = nextTime;
        };
        miner.syncUserRecord = function syncUserRecord(timeNow) {
            if (email === "") return;
            const payoutAddress = miner.payout;
            const nextTime = typeof timeNow === "number" ? timeNow : Date.now();
            const lastCheckTime = state.walletLastCheckTime[payoutAddress];
            if (typeof lastCheckTime === "number" && nextTime - lastCheckTime <= 60 * 1000) return;
            touchTimedEntry(state.walletLastCheckTime, payoutAddress, nextTime, retention.walletCheck);
            global.mysql.query("SELECT id FROM users WHERE username = ? LIMIT 1", [payoutAddress]).then(function ensureUser(rows) {
                if (rows.length > 0 || global.coinFuncs.blockedAddresses.indexOf(payoutAddress) !== -1) return;
                global.mysql.query("INSERT INTO users (username, email) VALUES (?, ?)", [payoutAddress, email]).catch(function onInsertError(error) {
                    console.error(`${state.threadName  }SQL query failed: ${  error}`);
                });
                console.log(state.threadName + formatPoolEvent("User sync", {
                    action: "set-password",
                    payout: payoutAddress,
                    email
                }));
            }).catch(function onSelectError(error) {
                console.error(`${state.threadName  }SQL query failed: ${  error}`);
            });
        };
        miner.touchValidShare = function touchValidShare(timeNow) {
            const nextTime = typeof timeNow === "number" ? timeNow : Date.now();
            miner.hasSubmittedValidShare = true;
            ++miner.acceptedShareCount;
            miner.lastValidShareTimeMs = nextTime;
            miner.lastContact = nextTime;
            if (miner.acceptedShareCount === 1) miner.syncUserRecord(nextTime);
        };
        miner.heartbeat = function heartbeat() {
            miner.touchProtocolActivity();
        };
        miner.heartbeat();
        miner.port = port;
        miner.portType = portType;
        if (portType !== "pplns") console.error(state.threadName + formatPoolEvent("Port type fallback", {
            requested: portType,
            fallback: "pplns"
        }));
        miner.poolTypeEnum = global.protos.POOLTYPE.PPLNS;

        miner.wallet_key = `${miner.payout  } ${  miner.poolTypeEnum  } ${  JSON.stringify(miner.payout_div)  } `;
        miner.trust_key = miner.payout;
        if (miner.payout_div !== null) {
            /** @type {Record<string, number>} */
            const explicitPayoutDiv = {};
            // The primary percentage is the remainder of these explicit legs.
            // Omitting that derived float keeps reordered decimal splits identical
            // without changing payout storage or share-accumulator grouping.
            for (const payout of Object.keys(miner.payout_div).sort()) {
                const payoutPercent = miner.payout_div[payout];
                if (payout !== miner.payout && typeof payoutPercent === "number") explicitPayoutDiv[payout] = payoutPercent;
            }
            miner.trust_key = `split:${miner.payout  } ${  miner.poolTypeEnum  } ${  JSON.stringify(explicitPayoutDiv)}`;
        }
        miner.lastShareTime = Math.floor(Date.now() / 1000);
        miner.validShares = 0;
        miner.invalidShares = 0;
        miner.hashes = 0;

        if (global.config.pool["trustedMiners"]) {
            miner.trust = { trust: 0, check_height: 0 };
        }

        const email = miner.email.trim();

        miner.validJobs = global.support.circularBuffer(10);
        miner.cachedJob = null;
        miner.storeInvalidShare = function storeInvalidShare() {
            const timeNow = Date.now();
            miner.invalidShareCount = miner.invalidShareCount ? miner.invalidShareCount + 1 : 1;
            if (!miner.lastInvalidShareTime || timeNow - miner.lastInvalidShareTime > 10 * 60 * 1000) {
                getRemoteDatabase(global.database).storeInvalidShare(global.protos.InvalidShare.encode({
                    paymentAddress: miner.address,
                    ...(miner.paymentID !== null ? { paymentID: miner.paymentID } : {}),
                    identifier: miner.identifier,
                    count: miner.invalidShareCount
                }));
                miner.lastInvalidShareTime = timeNow;
                miner.invalidShareCount = 0;
            }
        };

        miner.setNewDiff = function setNewDiff(difficulty) {
            if (miner.fixed_diff) return false;
            miner.newDiffRecommendation = difficulty;
            const ratio = Math.abs(difficulty - miner.difficulty) / miner.difficulty;
            // varDiffVariance is the retarget deadband in percent (legacy hardcoded 20% == 0.2); fall back to 0.2 if unset.
            const variance = Number(global.config.pool["varDiffVariance"]);
            const deadband = Number.isFinite(variance) && variance > 0 ? variance / 100 : 0.2;
            if (ratio < deadband) return false;
            miner.newDiffToSet = difficulty;
            debug(state.threadName + formatPoolEvent("Diff update", {
                nextDiff: miner.newDiffToSet,
                miner: miner.logString
            }));
            if (miner.hashes > 0) {
                const seconds = Math.floor((Date.now() - miner.connectTime) / 1000);
                const hashesPerSecond = Math.floor(miner.hashes / seconds);
                debug(state.threadName + formatPoolEvent("Diff context", {
                    hashes: miner.hashes,
                    seconds,
                    hashRate: hashesPerSecond,
                    targetDiff: hashesPerSecond * global.config.pool.targetTime,
                    nextDiff: miner.newDiffToSet
                }));
            }
            return true;
        };

        miner.selectBestCoin = function selectBestCoin() {
            if (miner.debugMiner) console.log(`${state.threadName  }WALLET DEBUG: ${  formatPoolEvent("Current coin", {
                miner: miner.logString,
                coin: miner.curr_coin
            })}`);
            /** @param {number} btPort @returns {boolean} */
            function canUseCoinExtranonce(btPort) {
                if (miner.login_completed !== true || miner.mo_native === true) return true;
                if (typeof miner.eth_extranonce === "string" && miner.eth_extranonce.length > 0) return true;
                const profile = global.coinFuncs.getPoolProfile(btPort);
                const poolSettings = profile && profile.pool;
                return !(poolSettings && (
                    poolSettings.sharedTemplateNonces === true ||
                    (poolSettings.sharedTemplateSubmissions === true && poolSettings.requiresExtranonce === true)
                ));
            }
            const currentCoin = typeof miner.curr_coin === "string" ? miner.curr_coin : undefined;
            const currentTemplate = currentCoin !== undefined ? state.activeBlockTemplates[currentCoin] : undefined;
            const currentAlgo = currentTemplate ? global.coinFuncs.algoShortTypeStr(currentTemplate.port, currentTemplate.block_version) : null;
            const currentCoinHashFactor = currentCoin !== undefined ? state.lastCoinHashFactorMM[currentCoin] : undefined;
            const currentCoinSupported = Boolean(currentCoin !== undefined && currentCoin in miner.coin_perf && currentTemplate &&
                canUseCoinExtranonce(currentTemplate.port) &&
                currentCoinHashFactor && typeof currentAlgo === "string" && global.coinFuncs.isMinerSupportAlgo(currentAlgo, miner.algos));
            if (currentCoinSupported && miner.curr_coin_time &&
                Date.now() - miner.curr_coin_time < miner.algo_min_time * 1000) {
                return currentCoin ?? false;
            }

            let bestCoin = "";
            let bestCoinPerf = (miner.coin_perf[""] || 0) * 1.1;
            COINS.forEach(function considerCoin(coin) {
                if (!(coin in miner.coin_perf) || !(coin in state.activeBlockTemplates)) return;
                const coinHashFactor = state.lastCoinHashFactorMM[coin];
                if (!coinHashFactor) return;
                const bt = state.activeBlockTemplates[coin];
                if (!bt) return;
                if (!canUseCoinExtranonce(bt.port)) return;
                const hashesPerDifficulty = typeof global.coinFuncs.getPoolHashesPerDifficulty === "function"
                    ? global.coinFuncs.getPoolHashesPerDifficulty(bt.port)
                    : 1;
                const coinDifficultyFactor = coinHashFactor * hashesPerDifficulty;
                const algo = global.coinFuncs.algoShortTypeStr(bt.port, bt.block_version);
                if (miner.difficulty / coinDifficultyFactor > bt.difficulty * 3) return;
                if (!global.coinFuncs.isMinerSupportAlgo(algo, miner.algos)) return;
                let coinPerf = (miner.coin_perf[coin] || 0) * coinHashFactor;
                if (miner.curr_coin === coin) coinPerf *= 1.05;
                if (miner.debugMiner) console.log(`${state.threadName  }WALLET DEBUG: ${  formatPoolEvent("Coin perf", {
                    miner: miner.logString,
                    coin,
                    perf: coinPerf
                })}`);
                if (coinPerf > bestCoinPerf) {
                    bestCoin = coin;
                    bestCoinPerf = coinPerf;
                }
            });

            // A miner may advertise an algorithm without benchmarking it. Keep
            // measured profitability authoritative, but do not leave the miner
            // idle when every measured algorithm currently lacks a template.
            if (bestCoinPerf < 0) {
                for (const coin of COINS_WITH_MAIN) {
                    const bt = state.activeBlockTemplates[coin];
                    if (!bt) continue;
                    if (!canUseCoinExtranonce(bt.port)) continue;
                    const coinHashFactor = state.lastCoinHashFactorMM[coin];
                    if (!coinHashFactor) continue;
                    const hashesPerDifficulty = typeof global.coinFuncs.getPoolHashesPerDifficulty === "function"
                        ? global.coinFuncs.getPoolHashesPerDifficulty(bt.port)
                        : 1;
                    if (miner.difficulty / (coinHashFactor * hashesPerDifficulty) > bt.difficulty * 3) continue;
                    const algo = global.coinFuncs.algoShortTypeStr(bt.port, bt.block_version);
                    if (!global.coinFuncs.isMinerSupportAlgo(algo, miner.algos)) continue;
                    bestCoin = coin;
                    bestCoinPerf = 0;
                    break;
                }
            }

            if (bestCoinPerf < 0) return false;
            if (typeof miner.curr_coin !== "string" || miner.curr_coin !== bestCoin) {
                if (typeof miner.curr_coin === "string" && miner.curr_coin !== bestCoin) {
                    miner.cachedJob = null;
                    delete miner.jobLastBlockHash;
                }
                miner.curr_coin_min_diff = global.coinFuncs.getCoinMinDifficulty(bestCoin);
                miner.curr_coin = bestCoin;
                miner.curr_coin_time = Date.now();
                if (global.config.pool["trustedMiners"] && miner.trust) {
                    const bestTemplate = state.activeBlockTemplates[bestCoin];
                    if (bestTemplate) miner.trust.check_height = bestTemplate.height;
                }
            }
            return bestCoin;
        };

        applyFixedDiff(miner, loginDiffSplit, startingDiff);

        miner.curr_coin_min_diff = global.config.pool.minDifficulty;
        miner.curr_coin = miner.selectBestCoin();

        applyNiceHashDiff(miner, normalizedAgent);

        miner.calcNewDiff = function calcNewDiff() {
            const timeNow = Date.now();
            const proxyMinerName = miner.payout;
            /** @type {PoolHashRateSource} */
            let source = miner;
            let target = miner.proxy ? 15 : global.config.pool.targetTime;
            let minDiff = miner.proxy ? 10 * global.config.pool.minDifficulty : global.config.pool.minDifficulty;
            let historyTime = 60;
            const proxyMiner = state.proxyMiners[proxyMinerName];
            const proxyTarget = 15;
            let proxyDiff = 0;
            if (proxyMiner) {
                const proxyPeriod = (timeNow - proxyMiner.connectTime) / 1000;
                if (proxyPeriod > 0) proxyDiff = proxyMiner.hashes * proxyTarget / proxyPeriod;
            }
            if (proxyMiner && proxyDiff > miner.difficulty) {
                source = proxyMiner;
                target = proxyTarget;
                minDiff = 10 * global.config.pool.minDifficulty;
                historyTime = 5;
            } else {
                const minerWallet = state.minerWallets[miner.payout];
                if (minerWallet && minerWallet.last_ver_shares >= Number(global.config.pool["minerThrottleSharePerSec"]) * Number(global.config.pool["minerThrottleShareWindow"])) {
                    source = minerWallet;
                    target = proxyTarget;
                    minDiff = 10 * global.config.pool.minDifficulty;
                    historyTime = 5;
                }
            }
            if (!source.connectTime) {
                source = miner;
                target = miner.proxy ? proxyTarget : global.config.pool.targetTime;
                minDiff = miner.proxy ? 10 * global.config.pool.minDifficulty : global.config.pool.minDifficulty;
                historyTime = 60;
            }

            if (source.connectTimeShift) {
                const timeSinceLastShift = timeNow - source.connectTimeShift;
                const timeWindow = historyTime * 60 * 1000;
                if (timeSinceLastShift > timeWindow) {
                    if (timeSinceLastShift > 2 * timeWindow) source.hashes = 0;
                    else source.hashes -= source.hashesShift || 0;
                    source.connectTime = source.connectTimeShift;
                    source.connectTimeShift = timeNow;
                    source.hashesShift = source.hashes;
                }
            } else {
                source.connectTimeShift = timeNow;
                source.hashesShift = source.hashes;
            }

            let hashes = source.hashes;
            let period = (timeNow - source.connectTime) / 1000;
            if (hashes === 0) {
                hashes = miner.difficulty;
                target = 2 * Number(global.config.pool["retargetTime"]);
                if (period < target) period = target;
            }
            const diff = hashes * target / period;
            return diff < minDiff ? minDiff : diff;
        };

        miner.checkBan = function checkBan(validShare) {
            miner.whiteList = miner.ipAddress in state.ipWhitelist;
            if (global.config.pool["banEnabled"] !== true || miner.whiteList) return false;
            if (validShare) ++miner.validShares;
            else {
                ++miner.invalidShares;
                if (!miner.hasSubmittedValidShare) {
                    console.error(state.threadName + formatPoolEvent("Miner suspend", {
                        reason: "bad-share-zero-trust",
                        miner: miner.logString
                    }));
                    removeMiner(miner, { destroySocket: false });
                    processSend({ type: "banIP", data: miner.ipAddress, wallet: miner.payout });
                    return true;
                }
            }
            const shareCount = miner.validShares + miner.invalidShares;
            const banThreshold = Number(global.config.pool["banThreshold"]);
            const banPercent = Number(global.config.pool["banPercent"]);
            if (shareCount >= banThreshold) {
                if (100 * miner.invalidShares / shareCount >= banPercent) {
                    console.error(state.threadName + formatPoolEvent("Miner suspend", {
                        reason: "bad-share-rate",
                        miner: miner.logString,
                        invalidShares: miner.invalidShares,
                        totalShares: shareCount
                    }));
                    removeMiner(miner, { destroySocket: false });
                    processSend({ type: "banIP", data: miner.ipAddress, wallet: miner.payout });
                    return true;
                } 
                    miner.invalidShares = 0;
                    miner.validShares = 0;
                
            }
            return false;
        };

        attachMinerJobMethods(miner, {
            protoVersion,
            getCoinJobParams,
            getNewId: utils.getNewId,
            getNewEthJobId: utils.getNewEthJobId,
            getTargetHex: utils.getTargetHex,
            getRavenTargetHex: utils.ravenTargetHex,
            toBigInt: utils.toBigInt,
            divideBaseDiff: utils.divideBaseDiff
        });

        return miner;
    }

    return {
        createMiner
    };
};
