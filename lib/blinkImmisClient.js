'use strict';

const { EventEmitter } = require('events');
const tls = require('tls');

const HANDSHAKE_MAGIC = 0x00000028;
const CLIENT_FLAG_MAJOR = 0x01;
const CLIENT_FLAG_MINOR = 0x08;
const SESSION_FLAG = 0x00000001;
const TOKEN_FIELD_LENGTH = 64;
const FRAME_HEADER_LENGTH = 9;
const MAX_PAYLOAD_LENGTH = 1024 * 1024; // 1 MB safety cap to prevent OOM on desync

const MSG_TYPE_MEDIA = 0x00;
const MSG_TYPE_READY = 0x06;
const MSG_TYPE_STOP_REQUEST = 0x07;
const MSG_TYPE_STOP_ACK = 0x08;
const MSG_TYPE_KEEPALIVE = 0x0a;
const MSG_TYPE_AUDIO_CONFIG = 0x0c;
const MSG_TYPE_STATS = 0x12;
const MSG_TYPE_STREAM_CONFIG = 0x13;
const MSG_TYPE_SESSION_STATE = 0x18;

const DEFAULT_IMMIS_PORT = 443;
const SOCKET_TIMEOUT_MS = 20000;
const KEEPALIVE_INTERVAL_MS = 10000;
const STATS_INTERVAL_MS = 1000;
const STOP_ACK_TIMEOUT_MS = 200;

/**
 * Default 24-byte latency/stats payload observed from Blink's Walnut client (msg type 0x12).
 */
const STATS_PAYLOAD_24B = Buffer.from(
  '000000200000003f000f00000000001f0000004200000000',
  'hex'
);

/**
 * Minimal no-op logger used when callers do not inject a custom logger.
 *
 * @private
 * @type {{ log: Function, error: Function }}
 */
const NOOP_LOGGER = {
  log: () => {},
  error: () => {},
};

/**
 * Pure Node.js client for Blink's proprietary IMMIS binary streaming protocol over TLS.
 *
 * Connects to an `immis://<host>:<port>/<transaction>__IMDS_<serial>?client_id=<id>` relay,
 * performs the 131-byte binary handshake, sends periodic keepalive/stats frames, and emits
 * raw MPEG-TS payload chunks carried in message type `0x00` frames.
 *
 * @public
 * @extends EventEmitter
 */
class BlinkImmisClient extends EventEmitter {
  /**
   * Parses a Blink `immis://` URI into connection and handshake fields.
   *
   * @public
   * @param {string} uri - Mandatory `immis://` stream URI returned by the Blink liveview endpoint.
   * @param {string} [fallbackSerial=''] - Optional device serial used when not embedded in the URI.
   * @param {number|string} [fallbackClientId=0] - Optional numeric client ID used when absent from query string.
   * @returns {{ host: string, port: number, transaction: string, serial: string, clientId: number }} Parsed connection parameters.
   * @throws {Error} When the URI is missing or cannot be parsed.
   * @example
   * const info = BlinkImmisClient.parseImmisUri(
   *   'immis://63.187.26.100:443/UmRWQrkCkZFyT7wh__IMDS_G8T19401334517MA?client_id=483168'
   * );
   */
  static parseImmisUri(uri, fallbackSerial = '', fallbackClientId = 0) {
    if (!uri || typeof uri !== 'string') {
      throw new Error('Invalid IMMIS URI: expected non-empty string');
    }

    const normalized = uri.replace(/^immis:\/\//i, 'https://');
    const parsed = new URL(normalized);

    const host = parsed.hostname;
    const port = parsed.port ? parseInt(parsed.port, 10) : DEFAULT_IMMIS_PORT;
    const queryClientId = parsed.searchParams.get('client_id');
    const parsedClientId = queryClientId
      ? parseInt(queryClientId, 10)
      : parseInt(fallbackClientId, 10);
    const clientId = Number.isFinite(parsedClientId) && parsedClientId > 0 ? parsedClientId : 0;

    const rawPath = parsed.pathname.replace(/^\/+/, '');
    let transaction = rawPath;
    let serial = fallbackSerial ? String(fallbackSerial) : '';

    if (rawPath.includes('__IMDS_')) {
      const parts = rawPath.split('__IMDS_');
      transaction = parts[0] || '';
      serial = parts[1] || serial;
    } else if (rawPath.includes('__')) {
      const parts = rawPath.split('__');
      transaction = parts[0] || '';
      if (!serial && parts[1]) {
        serial = parts[1];
      }
    }

    if (!host) {
      throw new Error(`Invalid IMMIS URI: missing host in "${uri}"`);
    }

    return {
      host,
      port: Number.isFinite(port) && port > 0 ? port : DEFAULT_IMMIS_PORT,
      transaction,
      serial,
      clientId,
    };
  }

  /**
   * Creates a new IMMIS protocol client instance.
   *
   * @public
   * @param {object} options - Mandatory client configuration.
   * @param {string} options.uri - Mandatory `immis://` URI from Blink liveview API.
   * @param {string} [options.liveviewToken=''] - Optional 22-character liveview authentication token.
   * @param {string} [options.serial=''] - Optional fallback device serial number.
   * @param {number|string} [options.clientId=0] - Optional fallback numeric client ID.
   * @param {{ log?: Function, error?: Function }} [options.logger] - Optional logger instance.
   * @example
   * const client = new BlinkImmisClient({
   *   uri: liveview.server,
   *   liveviewToken: liveview.liveviewToken,
   *   serial: liveview.serial,
   *   clientId: liveview.cameraId,
   * });
   */
  constructor(options) {
    super();
    const opts = options || {};
    const parsed = BlinkImmisClient.parseImmisUri(opts.uri, opts.serial, opts.clientId);

    this._host = parsed.host;
    this._port = parsed.port;
    this._transaction = parsed.transaction;
    this._serial = parsed.serial;
    this._clientId = parsed.clientId;
    this._liveviewToken = opts.liveviewToken ? String(opts.liveviewToken) : '';
    this._logger = opts.logger && typeof opts.logger.log === 'function'
      ? {
        log: opts.logger.log.bind(opts.logger),
        error: typeof opts.logger.error === 'function'
          ? opts.logger.error.bind(opts.logger)
          : opts.logger.log.bind(opts.logger),
      }
      : NOOP_LOGGER;

    this._socket = null;
    this._rxBuffer = Buffer.alloc(0);
    this._keepaliveTimer = null;
    this._statsTimer = null;
    this._stopTimer = null;
    this._keepaliveSeq = 0;
    this._lastPongAt = 0;
    this._stopped = false;
    this._closedEmitted = false;
    this._ready = false;
  }

  /**
   * Builds the initial IMMIS binary handshake packet (131 bytes for 16-byte serial & transaction).
   *
   * @private
   * @returns {Buffer} Binary handshake payload followed by the initial `0x0A` keepalive frame.
   * @example
   * const packet = this._buildHandshakePacket();
   */
  _buildHandshakePacket() {
    const serialBuf = Buffer.from(this._serial, 'ascii');
    const rawTokenBuf = Buffer.from(this._liveviewToken, 'ascii');
    const tokenBuf = rawTokenBuf.length > TOKEN_FIELD_LENGTH
      ? rawTokenBuf.subarray(0, TOKEN_FIELD_LENGTH)
      : rawTokenBuf;
    const tokenField = Buffer.alloc(TOKEN_FIELD_LENGTH);
    tokenBuf.copy(tokenField, 0);
    const txBuf = Buffer.from(this._transaction, 'ascii');

    const headerLength =
      4 + // magic
      4 + serialBuf.length +
      4 + // clientId
      2 + // client flags (0x01, 0x08)
      4 + TOKEN_FIELD_LENGTH +
      4 + txBuf.length +
      4; // session flag

    const initialKeepalive = this._buildFrame(MSG_TYPE_KEEPALIVE, 0, null);
    const packet = Buffer.alloc(headerLength + initialKeepalive.length);
    let offset = 0;

    packet.writeUInt32BE(HANDSHAKE_MAGIC, offset);
    offset += 4;

    packet.writeUInt32BE(serialBuf.length, offset);
    offset += 4;
    serialBuf.copy(packet, offset);
    offset += serialBuf.length;

    packet.writeUInt32BE(this._clientId >>> 0, offset);
    offset += 4;

    packet[offset++] = CLIENT_FLAG_MAJOR;
    packet[offset++] = CLIENT_FLAG_MINOR;

    packet.writeUInt32BE(tokenBuf.length, offset);
    offset += 4;
    tokenField.copy(packet, offset);
    offset += TOKEN_FIELD_LENGTH;

    packet.writeUInt32BE(txBuf.length, offset);
    offset += 4;
    txBuf.copy(packet, offset);
    offset += txBuf.length;

    packet.writeUInt32BE(SESSION_FLAG, offset);
    offset += 4;

    initialKeepalive.copy(packet, offset);
    return packet;
  }

  /**
   * Builds a 9-byte-header IMMIS frame with an optional binary payload.
   *
   * @private
   * @param {number} msgType - Mandatory 1-byte IMMIS message type.
   * @param {number} argOrSeq - Mandatory 32-bit unsigned argument, timestamp, or sequence number.
   * @param {Buffer|null} [payload=null] - Optional payload buffer.
   * @returns {Buffer} Encoded IMMIS frame.
   * @example
   * const keepalive = this._buildFrame(0x0a, 1, null);
   */
  _buildFrame(msgType, argOrSeq, payload = null) {
    const payloadLen = payload ? payload.length : 0;
    const frame = Buffer.alloc(FRAME_HEADER_LENGTH + payloadLen);
    frame.writeUInt8(msgType & 0xff, 0);
    frame.writeUInt32BE(argOrSeq >>> 0, 1);
    frame.writeUInt32BE(payloadLen >>> 0, 5);
    if (payloadLen > 0) {
      payload.copy(frame, FRAME_HEADER_LENGTH);
    }
    return frame;
  }

  /**
   * Opens the TLS connection to the IMMIS relay and initiates the binary handshake.
   *
   * @public
   * @returns {void}
   * @example
   * client.on('tsData', (chunk) => demuxer.push(chunk));
   * client.start();
   */
  start() {
    if (this._socket || this._stopped) {
      return;
    }

    this._logger.log(`[IMMIS] Connecting to ${this._host}:${this._port}`);
    // Blink IMMIS relays serve direct IPv4 endpoints whose certificates do not carry IP SANs.
    const socket = tls.connect({
      host: this._host,
      port: this._port,
      rejectUnauthorized: false,
    });

    this._socket = socket;
    socket.setNoDelay(true);
    socket.setTimeout(SOCKET_TIMEOUT_MS);

    socket.on('secureConnect', () => {
      if (this._stopped || !this._socket || this._socket.destroyed) {
        return;
      }
      this._logger.log('[IMMIS] TLS connected, sending handshake');
      const handshake = this._buildHandshakePacket();
      this._socket.write(handshake);
      this._startTimers();
    });

    socket.on('data', (chunk) => {
      this._onData(chunk);
    });

    socket.on('timeout', () => {
      this._logger.error('[IMMIS] Socket timeout');
      this._emitError(new Error('IMMIS socket timeout'));
      this.stop(false);
    });

    socket.on('error', (error) => {
      if (!this._stopped) {
        this._logger.error(`[IMMIS] Socket error: ${error.message}`);
        this._emitError(error);
      }
      this.stop(false);
    });

    socket.on('close', () => {
      this._clearTimers();
      this._socket = null;
      this._stopped = true;
      this._emitCloseOnce();
    });
  }

  /**
   * Processes incoming bytes from the TLS stream, handling fragmentation and coalescing.
   *
   * @private
   * @param {Buffer} chunk - Mandatory raw chunk received from the TLS socket.
   * @returns {void}
   * @example
   * this._onData(Buffer.from([0x06, 0, 0, 0, 0, 0, 0, 0, 0]));
   */
  _onData(chunk) {
    if (this._stopped || !chunk || chunk.length === 0) {
      return;
    }

    this._rxBuffer = this._rxBuffer.length === 0
      ? chunk
      : Buffer.concat([this._rxBuffer, chunk]);

    let offset = 0;
    const totalLength = this._rxBuffer.length;

    while (totalLength - offset >= FRAME_HEADER_LENGTH) {
      const msgType = this._rxBuffer[offset];
      const argOrSeq = this._rxBuffer.readUInt32BE(offset + 1);
      const payloadLen = this._rxBuffer.readUInt32BE(offset + 5);

      if (payloadLen > MAX_PAYLOAD_LENGTH) {
        const err = new Error(`IMMIS frame payload exceeds safety limit (${payloadLen} bytes)`);
        this._logger.error(`[IMMIS] ${err.message}`);
        this._emitError(err);
        this.stop(false);
        return;
      }

      const frameTotal = FRAME_HEADER_LENGTH + payloadLen;
      if (totalLength - offset < frameTotal) {
        break;
      }

      const payload = payloadLen > 0
        ? Buffer.from(this._rxBuffer.subarray(offset + FRAME_HEADER_LENGTH, offset + frameTotal))
        : Buffer.alloc(0);

      offset += frameTotal;
      this._handleFrame(msgType, argOrSeq, payload);

      if (this._stopped) {
        return;
      }
    }

    if (offset > 0) {
      this._rxBuffer = offset >= totalLength
        ? Buffer.alloc(0)
        : Buffer.from(this._rxBuffer.subarray(offset));
    }
  }

  /**
   * Dispatches a single decoded IMMIS frame to the appropriate handler or event.
   *
   * @private
   * @param {number} msgType - Mandatory 1-byte IMMIS message type.
   * @param {number} argOrSeq - Mandatory 32-bit unsigned argument or timestamp.
   * @param {Buffer} payload - Mandatory frame payload buffer (empty when length is 0).
   * @returns {void}
   * @example
   * this._handleFrame(0x06, 0, Buffer.alloc(0));
   */
  _handleFrame(msgType, argOrSeq, payload) {
    switch (msgType) {
      case MSG_TYPE_MEDIA:
        this.emit('tsData', payload, argOrSeq);
        break;
      case MSG_TYPE_READY:
        this._ready = true;
        this._logger.log('[IMMIS] Relay ready (0x06)');
        this.emit('ready');
        break;
      case MSG_TYPE_KEEPALIVE:
        this._lastPongAt = Date.now();
        break;
      case MSG_TYPE_STOP_ACK:
        this._logger.log('[IMMIS] Server stop ack received (0x08)');
        this.stop(false);
        break;
      case MSG_TYPE_AUDIO_CONFIG:
      case MSG_TYPE_STREAM_CONFIG:
      case MSG_TYPE_SESSION_STATE:
        this.emit('control', { msgType, argOrSeq, payload });
        break;
      default:
        this.emit('control', { msgType, argOrSeq, payload });
        break;
    }
  }

  /**
   * Starts periodic keepalive (`0x0A`) and player stats (`0x12`) timers.
   *
   * @private
   * @returns {void}
   * @example
   * this._startTimers();
   */
  _startTimers() {
    this._clearTimers();

    this._keepaliveTimer = setInterval(() => {
      if (this._stopped || !this._socket || !this._socket.writable) {
        return;
      }
      this._keepaliveSeq += 1;
      const frame = this._buildFrame(MSG_TYPE_KEEPALIVE, this._keepaliveSeq, null);
      this._socket.write(frame);
    }, KEEPALIVE_INTERVAL_MS);

    this._statsTimer = setInterval(() => {
      if (this._stopped || !this._ready || !this._socket || !this._socket.writable) {
        return;
      }
      const frame = this._buildFrame(MSG_TYPE_STATS, 1000, STATS_PAYLOAD_24B);
      this._socket.write(frame);
    }, STATS_INTERVAL_MS);
  }

  /**
   * Clears all active interval and timeout handles owned by this client.
   *
   * @private
   * @returns {void}
   * @example
   * this._clearTimers();
   */
  _clearTimers() {
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = null;
    }
    if (this._statsTimer) {
      clearInterval(this._statsTimer);
      this._statsTimer = null;
    }
    if (this._stopTimer) {
      clearTimeout(this._stopTimer);
      this._stopTimer = null;
    }
  }

  /**
   * Emits an `'error'` event only when at least one listener is registered.
   *
   * @private
   * @param {Error} error - Mandatory error instance to emit.
   * @returns {void}
   * @example
   * this._emitError(new Error('Connection failed'));
   */
  _emitError(error) {
    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
    }
  }

  /**
   * Emits the `'close'` event at most once per client lifetime.
   *
   * @private
   * @returns {void}
   * @example
   * this._emitCloseOnce();
   */
  _emitCloseOnce() {
    if (!this._closedEmitted) {
      this._closedEmitted = true;
      this.emit('close');
    }
  }

  /**
   * Gracefully stops the IMMIS session, clearing all timers and closing the TLS socket.
   *
   * Calling this method multiple times is safe and idempotent.
   *
   * @public
   * @param {boolean} [sendDisconnect=true] - Optional flag indicating whether to send frame `0x07` before closing.
   * @returns {void}
   * @example
   * client.stop();
   */
  stop(sendDisconnect = true) {
    if (this._stopped) {
      return;
    }
    this._stopped = true;
    this._clearTimers();

    const socket = this._socket;
    if (!socket) {
      this._emitCloseOnce();
      return;
    }

    if (sendDisconnect && !socket.destroyed && socket.writable) {
      try {
        socket.write(this._buildFrame(MSG_TYPE_STOP_REQUEST, 0, null));
      } catch (err) {
        // Ignore write errors during shutdown.
      }
      this._stopTimer = setTimeout(() => {
        this._stopTimer = null;
        if (this._socket && !this._socket.destroyed) {
          this._socket.destroy();
        }
      }, STOP_ACK_TIMEOUT_MS);
      if (typeof this._stopTimer.unref === 'function') {
        this._stopTimer.unref();
      }
    } else if (!socket.destroyed) {
      socket.destroy();
    }
  }
}

module.exports = BlinkImmisClient;
