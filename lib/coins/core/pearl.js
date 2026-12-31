"use strict";

const crypto = require("node:crypto");
const net = require("node:net");
const zlib = require("node:zlib");

const PEARL_PORT = 44109;
const PEARL_GATEWAY_PORT = 44111;
const PEARL_BLOB_TYPE = 108;
const PEARL_ALGO = "pearlhash";
const PEARL_CERT_VERSION = 3;
const PEARL_CERT_VERSION_V4 = 4;
const PEARL_HEADER_BYTES = 76;
const PEARL_FULL_HEADER_BYTES = 108;
const PEARL_STATE_WINDOW_DEPTH = 4;
const PEARL_MAX_COINBASE_BYTES = 16 * 1024;
const PEARL_MAX_MERKLE_BRANCH_BYTES = 32 * 32;
const PEARL_HASHES_PER_DIFFICULTY = 1_000_000;
const PEARL_MAX_PROOF_BYTES = 8 * 1024 * 1024;
const PEARL_MAX_PACKED_PROOF_BYTES = PEARL_MAX_PROOF_BYTES + 64 * 1024;
const PEARL_MAX_PROOF_BASE64_CHARS = Math.ceil(PEARL_MAX_PROOF_BYTES / 3) * 4;
const PEARL_MAX_SOLUTION_DATA_BYTES = 16 * 1024;
const PEARL_MAX_GATEWAY_REQUEST_BYTES = 12 * 1024 * 1024;
const PEARL_MAX_GATEWAY_RESPONSE_BYTES = 2 * 1024 * 1024;
const PEARL_GATEWAY_TIMEOUT_MS = 10 * 1000;
// Certificate generation can exceed a minute; wait for acceptance before resolving a block.
const PEARL_GATEWAY_SUBMIT_TIMEOUT_MS = 5 * 60 * 1000;
const UINT256_MAX = (1n << 256n) - 1n;
/** @type {WeakMap<Buffer, Buffer>} Validated miner gzip, retained only for remote forwarding. */
const proofGzip = new WeakMap();
const MAX_PENDING_GATEWAY_GZIP_BYTES = 64 * 1024 * 1024;
let pendingGatewayGzipBytes = 0;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }

/** @param {unknown} value @returns {value is string} */
function isCanonicalBase64(value) {
    if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0) return false;
    let padding = 0;
    if (value.endsWith("==")) padding = 2;
    else if (value.endsWith("=")) padding = 1;
    const dataLength = value.length - padding;
    for (let index = 0; index < dataLength; ++index) {
        const code = value.charCodeAt(index);
        if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
            (code >= 48 && code <= 57) || code === 43 || code === 47)) return false;
    }
    for (let index = dataLength; index < value.length; ++index) if (value.charCodeAt(index) !== 61) return false;
    if (padding === 2) return base64Value(value.charCodeAt(dataLength - 1)) % 16 === 0;
    if (padding === 1) return base64Value(value.charCodeAt(dataLength - 1)) % 4 === 0;
    return true;
}

/** @param {number} code @returns {number} */
function base64Value(code) {
    if (code >= 65 && code <= 90) return code - 65;
    if (code >= 97 && code <= 122) return code - 71;
    if (code >= 48 && code <= 57) return code + 4;
    return code === 43 ? 62 : 63;
}

/** @param {unknown} value @param {number} expectedBytes @returns {Buffer|null} */
function decodeCanonicalBase64(value, expectedBytes) {
    if (typeof value !== "string" || value.length > Math.ceil(expectedBytes / 3) * 4 || !isCanonicalBase64(value)) return null;
    const decoded = Buffer.from(value, "base64");
    return decoded.length === expectedBytes ? decoded : null;
}

/** @param {unknown} value @returns {value is 3|4} */
function isSupportedPearlCertVersion(value) {
    return value === PEARL_CERT_VERSION || value === PEARL_CERT_VERSION_V4;
}

/** @param {Buffer} data @returns {Buffer} */
function sha256d(data) {
    return crypto.createHash("sha256").update(crypto.createHash("sha256").update(data).digest()).digest();
}

/** @param {unknown} value @param {Buffer} proposedHeader @returns {{base64: string[], hex: string[]}|null} */
function decodeAncestorHeaders(value, proposedHeader) {
    if (!Buffer.isBuffer(proposedHeader) || proposedHeader.length !== PEARL_HEADER_BYTES) return null;
    if (!Array.isArray(value) || value.length === 0 || value.length > PEARL_STATE_WINDOW_DEPTH) return null;
    /** @type {string[]} */
    const base64 = [];
    /** @type {string[]} */
    const hex = [];
    let child = proposedHeader;
    for (const item of value) {
        const decoded = decodeCanonicalBase64(item, PEARL_FULL_HEADER_BYTES);
        if (!decoded) return null;
        if (!child.subarray(4, 36).equals(sha256d(decoded))) return null;
        base64.push(/** @type {string} */ (item));
        hex.push(decoded.toString("hex"));
        child = decoded;
    }
    return { base64, hex };
}

/** @param {unknown} value @returns {Buffer|null} */
function decodePearlHeader(value) { return decodeCanonicalBase64(value, PEARL_HEADER_BYTES); }

/** @param {unknown} value @param {number} maxBytes @param {boolean} [allowEmpty] @returns {Buffer|null} */
function decodeBoundedBase64(value, maxBytes, allowEmpty = false) {
    if (allowEmpty && value === "") return Buffer.alloc(0);
    if (typeof value !== "string" || value.length > Math.ceil(maxBytes / 3) * 4 || !isCanonicalBase64(value)) return null;
    const decoded = Buffer.from(value, "base64");
    return decoded.length <= maxBytes ? decoded : null;
}

/** @param {unknown} value @returns {{coinbase: Buffer, offset: number, branch: Buffer}|null} */
function decodeWorkerRecipe(value) {
    if (!isRecord(value)) return null;
    const coinbase = decodeBoundedBase64(value["worker_coinbase_bytes"], PEARL_MAX_COINBASE_BYTES);
    const branch = decodeBoundedBase64(value["worker_merkle_branch"], PEARL_MAX_MERKLE_BRANCH_BYTES, true);
    const offset = value["worker_coinbase_offset"];
    if (!coinbase || !branch || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset >= coinbase.length ||
        coinbase[offset] !== 0 || branch.length % 32 !== 0) return null;
    return { coinbase, offset, branch };
}

/** @param {unknown} value @param {unknown} [encoding] @param {boolean} [allowImplicitGzip] @param {boolean} [retainGzip] @returns {Buffer|null} */
function decodePearlProof(value, encoding, allowImplicitGzip = false, retainGzip = false) {
    if (typeof value !== "string" || value.length > PEARL_MAX_PROOF_BASE64_CHARS || !isCanonicalBase64(value)) return null;
    let encoded;
    try { encoded = Buffer.from(value, "base64"); } catch (_error) { return null; }
    if (encoded.length === 0 || encoded.length > PEARL_MAX_PROOF_BYTES) return null;
    // The v2 authorize handshake permits gzip without a per-submit encoding.
    // Explicit encodings and sessions without that handshake keep their meaning.
    const implicitGzip = encoding === undefined && allowImplicitGzip && encoded[0] === 0x1f && encoded[1] === 0x8b && encoded[2] === 8;
    if (encoding === "none" || (encoding === undefined && !implicitGzip)) return encoded;
    if (encoding !== "gzip" && !implicitGzip) return null;
    try {
        const decoded = zlib.gunzipSync(encoded, { maxOutputLength: PEARL_MAX_PROOF_BYTES });
        if (retainGzip && decoded.length > 0) proofGzip.set(decoded, encoded);
        return decoded.length > 0 ? decoded : null;
    } catch (_error) {
        return null;
    }
}

/** @param {Buffer} proof @returns {Buffer|undefined} */
function getPearlProofGzip(proof) { return proofGzip.get(proof); }

/** Cache only gzip bytes produced by the local compressor or validated miner decoder.
 * @param {Buffer} proof @param {Buffer} packed @returns {void} */
function cachePearlProofGzip(proof, packed) { proofGzip.set(proof, packed); }

/** @param {Buffer} proof @param {(error: Error|null, packed?: Buffer) => void} callback @returns {void} */
function packPearlGatewayProof(proof, callback) {
    if (!Buffer.isBuffer(proof) || proof.length === 0 || proof.length > PEARL_MAX_PROOF_BYTES) {
        callback(new Error("invalid Pearl proof size"));
        return;
    }
    const original = proofGzip.get(proof);
    if (original) return callback(null, original);
    const maxPackedBytes = proof.length + 64 * 1024;
    // Async zlib may briefly retain output chunks and their concatenation.
    const reservedBytes = proof.length + 2 * maxPackedBytes;
    if (reservedBytes > MAX_PENDING_GATEWAY_GZIP_BYTES - pendingGatewayGzipBytes) {
        callback(new Error("Pearl proof compression is busy"));
        return;
    }
    pendingGatewayGzipBytes += reservedBytes;
    let completed = false;
    /** @param {Error|null} error @param {Buffer} [packed] */
    function onPacked(error, packed) {
        if (completed) return;
        completed = true;
        pendingGatewayGzipBytes -= reservedBytes;
        if (error || !packed || packed.length > maxPackedBytes) return callback(new Error("Pearl proof compression failed"));
        proofGzip.set(proof, packed);
        callback(null, packed);
    }
    try {
        zlib.gzip(proof, { level: 1, maxOutputLength: maxPackedBytes }, onPacked);
    } catch (_error) {
        onPacked(new Error("Pearl proof compression failed"));
    }
}

/** @param {string} host @returns {boolean} */
function shouldCompressVerifierProof(host) {
    const normalized = host.toLowerCase();
    return !["localhost", "localhost.", "::1", "[::1]"].includes(normalized) &&
        !(net.isIP(normalized) === 4 && normalized.startsWith("127."));
}

/** @param {bigint} value @returns {number} */
function bitLength(value) { return value === 0n ? 0 : value.toString(2).length; }

/** @param {bigint} target @returns {number|null} */
function targetToCompact(target) {
    if (typeof target !== "bigint" || target <= 0n || target > UINT256_MAX) return null;
    let size = Math.ceil(bitLength(target) / 8);
    let compact;
    if (size <= 3) compact = Number(target << BigInt(8 * (3 - size)));
    else compact = Number(target >> BigInt(8 * (size - 3)));
    if ((compact & 0x00800000) !== 0) {
        compact >>>= 8;
        ++size;
    }
    return ((size << 24) | (compact & 0x007fffff)) >>> 0;
}

/** @param {number} compact @returns {{target: bigint, compact: number}|null} */
function compactToTarget(compact) {
    if (!Number.isInteger(compact) || compact < 0 || compact > 0xffffffff) return null;
    const exponent = compact >>> 24;
    const mantissa = compact & 0x007fffff;
    if ((compact & 0x00800000) !== 0 || mantissa === 0 || exponent === 0 || exponent > 32) return null;
    const shift = 8 * (exponent - 3);
    const target = shift >= 0 ? BigInt(mantissa) << BigInt(shift) : BigInt(mantissa) >> BigInt(-shift);
    if (target <= 0n || target > UINT256_MAX || targetToCompact(target) !== compact) return null;
    return { target, compact };
}

const MAX_COMPACT_TARGET_256 = 0x007fffffn << 232n;
const MAX_COMPACT_BITS_256 = 0x207fffff;

/** @param {bigint} target @returns {{target: bigint, compact: number}|null} */
function targetFloorToCompact(target) {
    if (typeof target !== "bigint" || target <= 0n || target > UINT256_MAX) return null;
    if (target >= MAX_COMPACT_TARGET_256) {
        return { target: MAX_COMPACT_TARGET_256, compact: MAX_COMPACT_BITS_256 };
    }
    let size = Math.ceil(bitLength(target) / 8);
    let mantissa = size <= 3
        ? Number(target << BigInt(8 * (3 - size)))
        : Number(target >> BigInt(8 * (size - 3)));
    if ((mantissa & 0x00800000) !== 0) {
        mantissa >>>= 8;
        ++size;
    }
    if (mantissa === 0 || size > 32) return null;
    const compact = ((size << 24) | (mantissa & 0x007fffff)) >>> 0;
    const floored = compactToTarget(compact);
    return floored && floored.target <= target ? floored : null;
}

/** @param {number} compact @returns {string} */
function compactToHex(compact) { return (compact >>> 0).toString(16).padStart(8, "0"); }

/** @param {Buffer} header @returns {{target: bigint, targetDecimal: string, targetHex: string, compact: number}|null} */
function targetFromPearlHeader(header) {
    if (!Buffer.isBuffer(header) || header.length !== PEARL_HEADER_BYTES) return null;
    const compact = header.readUInt32LE(72);
    const parsed = compactToTarget(compact);
    if (!parsed) return null;
    return {
        target: parsed.target,
        targetDecimal: parsed.target.toString(10),
        targetHex: toLittleEndianHex(parsed.target, 32),
        compact: parsed.compact
    };
}

/** @param {bigint} value @param {number} size @returns {string} */
function toLittleEndianHex(value, size) {
    if (typeof value !== "bigint" || value < 0n || value >= (1n << BigInt(size * 8))) throw new RangeError("value does not fit in target buffer");
    return Buffer.from(value.toString(16).padStart(size * 2, "0"), "hex").reverse().toString("hex");
}

/** @param {number} difficulty @returns {{work: bigint, target: bigint, targetDecimal: string, targetHex: string}|null} */
function targetForDifficulty(difficulty) {
    if (typeof difficulty !== "number" || !Number.isFinite(difficulty) || difficulty <= 0) return null;
    const workNumber = Math.ceil(difficulty * PEARL_HASHES_PER_DIFFICULTY);
    if (!Number.isFinite(workNumber) || !Number.isInteger(workNumber) || workNumber <= 0) return null;
    const work = BigInt(workNumber);
    const target = UINT256_MAX / work;
    if (target <= 0n) return null;
    return { work, target, targetDecimal: target.toString(10), targetHex: toLittleEndianHex(target, 32) };
}

/** @param {string} headerBase64 @returns {{header: Buffer, target: bigint, targetDecimal: string, targetHex: string, compact: number, prevHash: string, difficulty: number}|null} */
function parseMiningHeader(headerBase64) {
    const header = decodePearlHeader(headerBase64);
    if (!header) return null;
    const target = targetFromPearlHeader(header);
    if (!target) return null;
    const previousHash = Buffer.from(header.subarray(4, 36)).reverse().toString("hex");
    const difficulty = Number(UINT256_MAX / target.target) / PEARL_HASHES_PER_DIFFICULTY;
    if (!Number.isFinite(difficulty) || difficulty <= 0) return null;
    return {
        header,
        target: target.target,
        targetDecimal: target.targetDecimal,
        targetHex: target.targetHex,
        compact: target.compact,
        prevHash: previousHash,
        difficulty
    };
}

/** @param {unknown} value @returns {bigint|null} */
function parseUint256Decimal(value) {
    if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(value)) return null;
    try {
        const parsed = BigInt(value);
        return parsed > 0n && parsed <= UINT256_MAX ? parsed : null;
    } catch (_error) { return null; }
}

/** @param {unknown} value @returns {bigint|null} */
function parseAdjustmentFactor(value) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return null;
    return BigInt(value);
}

/** @param {unknown} targetDecimal @param {unknown} adjustmentFactor @returns {bigint|null} */
function adjustedNetworkTarget(targetDecimal, adjustmentFactor) {
    const target = parseUint256Decimal(targetDecimal);
    const factor = parseAdjustmentFactor(adjustmentFactor);
    if (target === null || factor === null) return null;
    const adjusted = target * factor;
    return adjusted > UINT256_MAX ? null : adjusted;
}

/** @param {unknown} jackpotLittleEndian @param {unknown} targetDecimal @param {unknown} adjustmentFactor @returns {boolean} */
function isPearlTargetCandidate(jackpotLittleEndian, targetDecimal, adjustmentFactor) {
    if (typeof jackpotLittleEndian !== "string" || !/^[0-9a-fA-F]{64}$/.test(jackpotLittleEndian)) return false;
    const adjusted = adjustedNetworkTarget(targetDecimal, adjustmentFactor);
    if (adjusted === null) return false;
    const jackpot = BigInt(`0x${Buffer.from(jackpotLittleEndian, "hex").reverse().toString("hex")}`);
    return jackpot <= adjusted;
}

const isPearlNetworkCandidate = isPearlTargetCandidate;

/** @param {unknown} value @returns {value is number} */
function isSafeNonNegativeInteger(value) { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }

/** @param {unknown} value @returns {value is Record<string, unknown> & {adjustment_factor: number}} */
function isValidVerifierConfig(value) {
    if (!isRecord(value)) return false;
    const numericFields = ["m", "n", "k", "rank", "experts", "top_k", "expert_index", "t_rows", "t_cols"];
    return numericFields.every(field => isSafeNonNegativeInteger(value[field])) &&
        isSafeNonNegativeInteger(value["adjustment_factor"]) && value["adjustment_factor"] > 0 &&
        value["adjustment_factor"] <= 0xffffffff && typeof value["moe"] === "boolean";
}

/** @param {unknown} value @returns {(Record<string, unknown> & {adjustment_factor: number})|null} */
function boundedVerifierConfig(value) {
    if (!isValidVerifierConfig(value)) return null;
    const source = /** @type {Record<string, unknown>} */ (value);
    /** @type {Record<string, unknown> & {adjustment_factor: number}} */
    const bounded = {
        m: source["m"],
        n: source["n"],
        k: source["k"],
        rank: source["rank"],
        experts: source["experts"],
        top_k: source["top_k"],
        expert_index: source["expert_index"],
        t_rows: source["t_rows"],
        t_cols: source["t_cols"],
        adjustment_factor: /** @type {number} */ (source["adjustment_factor"]),
        moe: source["moe"]
    };
    for (const optionalField of ["h", "w", "device"]) {
        if (source[optionalField] !== undefined) {
            if (!isSafeNonNegativeInteger(source[optionalField])) return null;
            bounded[optionalField] = source[optionalField];
        }
    }
    return bounded;
}

/** @param {unknown} value @returns {{valid: false}|{valid: true, solution_data: string, candidate: boolean, jackpot: string, config: Record<string, unknown> & {adjustment_factor: number}, proof_id?: string}|null} */
function parsePearlVerifierResult(value) {
    if (!isRecord(value) || typeof value["valid"] !== "boolean") return null;
    if (!value["valid"]) return { valid: false };
    const jackpot = value["jackpot"];
    const config = value["config"];
    const solutionData = value["solution_data"];
    const proofId = value["proof_id"];
    const boundedConfig = boundedVerifierConfig(config);
    if (value["full"] !== true || typeof value["candidate"] !== "boolean" || typeof jackpot !== "string" || !/^[0-9a-fA-F]{64}$/.test(jackpot) ||
        typeof solutionData !== "string" || solutionData.length < 2 || solutionData.length > PEARL_MAX_SOLUTION_DATA_BYTES * 2 ||
        solutionData.length % 2 !== 0 || !/^0[12][0-9a-fA-F]*$/.test(solutionData) ||
        (proofId !== undefined && (typeof proofId !== "string" || !/^[0-9a-fA-F]{64}$/.test(proofId))) || !boundedConfig) return null;
    return {
        valid: true,
        solution_data: solutionData.toLowerCase(),
        candidate: value["candidate"],
        jackpot: jackpot.toLowerCase(),
        config: boundedConfig,
        ...(proofId === undefined ? {} : { proof_id: proofId.toLowerCase() })
    };
}

/** @param {unknown} value @returns {{valid: false}|{valid: true, solution_id: string, config: Record<string, unknown> & {adjustment_factor: number}}|null} */
function parsePearlSolutionIdResult(value) {
    if (!isRecord(value) || typeof value["valid"] !== "boolean") return null;
    if (!value["valid"]) return { valid: false };
    const solutionId = value["solution_id"];
    const config = value["config"];
    const boundedConfig = boundedVerifierConfig(config);
    if (typeof solutionId !== "string" || !/^[0-9a-fA-F]{64}$/.test(solutionId) || !boundedConfig) return null;
    return { valid: true, solution_id: solutionId.toLowerCase(), config: boundedConfig };
}

/** @param {unknown} body @returns {unknown|null} */
function gatewayResult(body) {
    if (!isRecord(body) || (body["error"] !== undefined && body["error"] !== null) || !Object.hasOwn(body, "result")) return null;
    return body["result"];
}

/**
 * Send one newline-delimited JSON-RPC request on one TCP socket.
 * The callback receives an error and parsed reply, never the request body.
 * @param {string} method
 * @param {Record<string, unknown>} params
 * @param {(error: Error|null, reply?: unknown) => void} callback
 * @param {{host?: string, port?: number, timeoutMs?: number, maxRequestBytes?: number, maxResponseBytes?: number}} [options]
 */
function gatewayRequest(method, params, callback, options) {
    const opts = options || {};
    const host = typeof opts.host === "string" && opts.host.length ? opts.host : global.config?.daemon?.address;
    const port = Number(opts.port ?? global.config?.daemon?.["pearlGatewayPort"] ?? PEARL_GATEWAY_PORT);
    const timeoutMs = Number(opts.timeoutMs ?? PEARL_GATEWAY_TIMEOUT_MS);
    const maxRequestBytes = Number(opts.maxRequestBytes ?? PEARL_MAX_GATEWAY_REQUEST_BYTES);
    const maxResponseBytes = Number(opts.maxResponseBytes ?? PEARL_MAX_GATEWAY_RESPONSE_BYTES);
    if (typeof host !== "string" || !host || !Number.isInteger(port) || port <= 0 || port > 65535 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return callback(new Error("invalid Pearl gateway endpoint"));
    }
    let requestBody;
    try { requestBody = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`; } catch (_error) { return callback(new Error("invalid Pearl gateway request")); }
    if (Buffer.byteLength(requestBody) > maxRequestBytes) return callback(new Error("Pearl gateway request exceeds limit"));

    const socket = net.createConnection({ host, port });
    let done = false;
    let response = Buffer.alloc(0);
    /** @param {Error|null} error @param {unknown} [reply] */
    const finish = function finish(error, reply) {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        socket.destroy();
        callback(error, reply);
    };
    const timer = setTimeout(() => finish(new Error("Pearl gateway timeout")), timeoutMs);
    socket.setNoDelay(true);
    socket.on("connect", () => socket.write(requestBody));
    socket.on("data", function onData(chunk) {
        if (done) return;
        response = Buffer.concat([response, Buffer.from(chunk)]);
        if (response.length > maxResponseBytes) return finish(new Error("Pearl gateway response exceeds limit"));
        const newline = response.indexOf(0x0a);
        if (newline < 0) return;
        const firstLine = response.subarray(0, newline);
        const trailing = response.subarray(newline + 1);
        if (trailing.some(byte => byte !== 0x0d && byte !== 0x0a && byte !== 0x20 && byte !== 0x09)) return finish(new Error("Pearl gateway returned multiple replies"));
        try { return finish(null, JSON.parse(firstLine.toString("utf8"))); } catch (_error) { return finish(new Error("Pearl gateway returned malformed JSON")); }
    });
    socket.on("end", function onEnd() {
        if (!done) finish(new Error("Pearl gateway reply missing newline"));
    });
    socket.on("timeout", () => finish(new Error("Pearl gateway timeout")));
    socket.on("error", () => finish(new Error("Pearl gateway transport failure")));
    return undefined;
}

module.exports = {
    PEARL_ALGO,
    PEARL_BLOB_TYPE,
    PEARL_CERT_VERSION,
    PEARL_CERT_VERSION_V4,
    PEARL_FULL_HEADER_BYTES,
    PEARL_GATEWAY_PORT,
    PEARL_GATEWAY_SUBMIT_TIMEOUT_MS,
    PEARL_GATEWAY_TIMEOUT_MS,
    PEARL_HASHES_PER_DIFFICULTY,
    PEARL_HEADER_BYTES,
    PEARL_MAX_GATEWAY_REQUEST_BYTES,
    PEARL_MAX_GATEWAY_RESPONSE_BYTES,
    PEARL_MAX_PROOF_BASE64_CHARS,
    PEARL_MAX_PROOF_BYTES,
    PEARL_MAX_PACKED_PROOF_BYTES,
    PEARL_MAX_SOLUTION_DATA_BYTES,
    PEARL_PORT,
    PEARL_STATE_WINDOW_DEPTH,
    UINT256_MAX,
    adjustedNetworkTarget,
    compactToHex,
    compactToTarget,
    decodeAncestorHeaders,
    decodeCanonicalBase64,
    decodePearlHeader,
    decodePearlProof,
    decodeWorkerRecipe,
    gatewayRequest,
    gatewayResult,
    getPearlProofGzip,
    cachePearlProofGzip,
    packPearlGatewayProof,
    shouldCompressVerifierProof,
    isCanonicalBase64,
    isPearlNetworkCandidate,
    isPearlTargetCandidate,
    isSupportedPearlCertVersion,
    parseMiningHeader,
    parsePearlSolutionIdResult,
    parsePearlVerifierResult,
    targetFloorToCompact,
    targetForDifficulty,
    targetFromPearlHeader,
    targetToCompact,
    toLittleEndianHex
};
