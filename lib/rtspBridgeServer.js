'use strict';

const crypto = require('crypto');
const net = require('net');
const BlinkImmisClient = require('./blinkImmisClient');
const MpegTsDemuxer = require('./mpegTsDemuxer');

const MAX_RTP_PAYLOAD = 1400;
const CONNECT_TIMEOUT_MS = 15000;
const DESCRIBE_TIMEOUT_MS = 10000;
const AUDIO_GRACE_MS = 250;
const DEFAULT_DURATION_SEC = 300;
const MAX_SESSION_DURATION_SEC = 600;
const BACKPRESSURE_LIMIT_BYTES = 512 * 1024;
const VIDEO_PAYLOAD_TYPE = 96;
const AUDIO_PAYLOAD_TYPE = 97;
const VIDEO_CLOCK_RATE = 90000;
const FALLBACK_VIDEO_STEP = 6000; // ~15 fps at 90 kHz

/**
 * Lightweight local RTSP (TCP interleaved) bridge server translating Blink IMMIS streams
 * into standard H.264/AAC RTP streams consumable by Homey Pro's ManagerVideos / go2rtc proxy.
 *
 * Uses only Node.js built-in modules (`net`, `crypto`, `tls`) with zero external dependencies.
 *
 * @public
 */
class RtspBridgeServer {
  /**
   * Creates a new RTSP bridge server instance (started lazily on the first session).
   *
   * @public
   * @param {object} homey - Mandatory Homey runtime instance.
   * @param {object} [options={}] - Optional configuration overrides.
   * @param {string} [options.hostOverride] - Optional fixed host returned in RTSP URLs (useful for tests).
   * @param {{ log?: Function, error?: Function }} [options.logger] - Optional custom logger.
   * @example
   * const bridge = new RtspBridgeServer(this.homey);
   */
  constructor(homey, options = {}) {
    this._homey = homey;
    this._options = options || {};
    this._logger = this._createLogger(options.logger);
    this._server = null;
    this._port = null;
    this._startPromise = null;
    this._sessions = new Map();
    this._cameraSessions = new Map();
    this._lastStoppedAt = new Map();
  }

  /**
   * Builds a safe logger wrapper targeting the injected logger, Homey app logger, or console.
   *
   * @private
   * @param {object} [customLogger] - Optional custom logger object.
   * @returns {{ log: Function, error: Function }} Normalized logger object.
   * @example
   * const logger = this._createLogger(options.logger);
   */
  _createLogger(customLogger) {
    if (customLogger && typeof customLogger.log === 'function') {
      return {
        log: customLogger.log.bind(customLogger),
        error: typeof customLogger.error === 'function'
          ? customLogger.error.bind(customLogger)
          : customLogger.log.bind(customLogger),
      };
    }
    if (this._homey && this._homey.app && typeof this._homey.app.log === 'function') {
      return {
        log: (...args) => this._homey.app.log(...args),
        error: (...args) => this._homey.app.error(...args),
      };
    }
    return {
      log: () => {},
      error: (...args) => console.error(...args),
    };
  }

  /**
   * Ensures the underlying TCP RTSP listener is bound to an ephemeral port on `0.0.0.0`.
   *
   * @public
   * @returns {Promise<number>} Listening TCP port number.
   * @example
   * const port = await bridge.ensureStarted();
   */
  async ensureStarted() {
    if (this._server && this._port !== null) {
      return this._port;
    }
    if (this._startPromise) {
      return this._startPromise;
    }

    this._startPromise = new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        this._onClientConnection(socket);
      });

      server.once('error', (error) => {
        this._startPromise = null;
        reject(error);
      });

      server.listen(0, '0.0.0.0', () => {
        const address = server.address();
        this._server = server;
        this._port = address && typeof address === 'object' ? address.port : 0;
        this._logger.log(`[RTSP Bridge] Listening on 0.0.0.0:${this._port}`);
        resolve(this._port);
      });
    });

    return this._startPromise;
  }

  /**
   * Resolves the IP address used in local RTSP URLs returned to Homey ManagerVideos.
   *
   * @private
   * @returns {Promise<string>} IPv4 address string without port suffix.
   * @example
   * const host = await this._resolveHost();
   */
  async _resolveHost() {
    if (this._options.hostOverride) {
      return this._options.hostOverride;
    }
    try {
      if (this._homey && this._homey.cloud && typeof this._homey.cloud.getLocalAddress === 'function') {
        const localAddr = await this._homey.cloud.getLocalAddress();
        if (localAddr && typeof localAddr === 'string') {
          const hostOnly = localAddr.split(':')[0];
          if (hostOnly) {
            return hostOnly;
          }
        }
      }
    } catch (error) {
      this._logger.error(`[RTSP Bridge] Failed to resolve local address: ${error.message}`);
    }
    return '127.0.0.1';
  }

  /**
   * Creates a live streaming session for a camera, pre-warming the IMMIS TLS connection immediately.
   *
   * Any existing active session for the same camera ID is stopped first to avoid Blink HTTP 409 conflicts.
   *
   * @public
   * @param {string|number} cameraId - Mandatory Blink camera identifier.
   * @param {object} liveviewInfo - Mandatory liveview descriptor from `blinkApi.startCameraLiveView()`.
   * @param {string} liveviewInfo.server - Mandatory `immis://` server URI.
   * @param {string} [liveviewInfo.liveviewToken] - Optional liveview authentication token.
   * @param {string} [liveviewInfo.serial] - Optional fallback camera serial number.
   * @param {number} [liveviewInfo.cameraId] - Optional numeric camera ID used as client_id fallback.
   * @param {number} [liveviewInfo.duration] - Optional maximum session duration in seconds.
   * @param {Function} [onStop] - Optional best-effort cleanup callback invoked once when the session stops.
   * @returns {Promise<string>} Local RTSP URL (`rtsp://<host>:<port>/<token>`).
   * @example
   * const url = await bridge.createSession(cameraId, liveview, () => account.stopCameraLiveView(netId, cmdId));
   */
  async createSession(cameraId, liveviewInfo, onStop) {
    await this.ensureStarted();

    const camKey = String(cameraId);
    this.stopCameraSessions(camKey);

    const token = crypto.randomBytes(16).toString('hex');
    const immisClient = new BlinkImmisClient({
      uri: liveviewInfo.server,
      liveviewToken: liveviewInfo.liveviewToken,
      serial: liveviewInfo.serial,
      clientId: liveviewInfo.cameraId || cameraId,
      logger: this._logger,
    });
    const demuxer = new MpegTsDemuxer();

    const session = {
      token,
      cameraId: camKey,
      onStop: typeof onStop === 'function' ? onStop : null,
      stopped: false,
      createdAt: Date.now(),
      videoFramesSent: 0,
      audioFramesSent: 0,
      immisClient,
      demuxer,
      videoConfig: null,
      audioConfig: null,
      lastKeyframe: null,
      rtspSocket: null,
      rtspSessionId: crypto.randomBytes(8).toString('hex'),
      playing: false,
      tracks: {
        video: null,
        audio: null,
      },
      fallbackVideoTs: 0,
      fallbackAudioTs: 0,
      videoConfigWaiters: [],
      audioConfigWaiters: [],
      connectTimer: null,
      maxDurationTimer: null,
    };

    demuxer.on('videoConfig', (config) => {
      session.videoConfig = config;
      const waiters = session.videoConfigWaiters.splice(0);
      for (let i = 0; i < waiters.length; i += 1) {
        waiters[i](config);
      }
    });

    demuxer.on('audioConfig', (config) => {
      session.audioConfig = config;
      const waiters = session.audioConfigWaiters.splice(0);
      for (let i = 0; i < waiters.length; i += 1) {
        waiters[i](config);
      }
    });

    demuxer.on('videoFrame', (frame) => {
      if (frame.isKeyframe) {
        session.lastKeyframe = frame;
      }
      if (session.playing && session.tracks.video) {
        this._sendVideoFrame(session, frame);
      }
    });

    demuxer.on('audioFrame', (frame) => {
      if (session.playing && session.tracks.audio) {
        this._sendAudioFrame(session, frame);
      }
    });

    immisClient.on('tsData', (chunk) => {
      demuxer.push(chunk);
    });

    immisClient.on('error', (error) => {
      this._logger.error(`[RTSP Bridge] IMMIS session ${token} error: ${error.message}`);
      this._stopSession(token, 'immis_error');
    });

    immisClient.on('close', () => {
      this._stopSession(token, 'immis_close');
    });

    session.connectTimer = setTimeout(() => {
      this._logger.log(`[RTSP Bridge] Session ${token} timed out waiting for RTSP client`);
      this._stopSession(token, 'connect_timeout');
    }, CONNECT_TIMEOUT_MS);

    const rawDuration = Number(liveviewInfo.duration) || DEFAULT_DURATION_SEC;
    const boundedDurationSec = Math.max(10, Math.min(rawDuration, MAX_SESSION_DURATION_SEC));
    session.maxDurationTimer = setTimeout(() => {
      this._logger.log(`[RTSP Bridge] Session ${token} reached max duration (${boundedDurationSec}s)`);
      this._stopSession(token, 'max_duration');
    }, boundedDurationSec * 1000);

    this._sessions.set(token, session);
    this._cameraSessions.set(camKey, token);

    immisClient.start();

    const host = await this._resolveHost();
    const url = `rtsp://${host}:${this._port}/${token}`;
    this._logger.log(`[RTSP Bridge] Created session for camera ${camKey}: ${url}`);
    return url;
  }

  /**
   * Stops any active RTSP/IMMIS session associated with the specified camera ID.
   *
   * @public
   * @param {string|number} cameraId - Mandatory Blink camera identifier.
   * @returns {void}
   * @example
   * bridge.stopCameraSessions(483168);
   */
  stopCameraSessions(cameraId) {
    const camKey = String(cameraId);
    const token = this._cameraSessions.get(camKey);
    if (token) {
      this._stopSession(token);
    }
  }

  /**
   * Checks whether the specified camera currently has an active Live View session.
   *
   * @public
   * @param {string|number} cameraId - Mandatory Blink camera identifier.
   * @returns {boolean} True when a session is active for this camera.
   * @example
   * if (bridge.isCameraStreaming(483168)) { ... }
   */
  isCameraStreaming(cameraId) {
    return this._cameraSessions.has(String(cameraId));
  }

  /**
   * Returns milliseconds elapsed since the last Live View session stopped for the camera.
   *
   * @public
   * @param {string|number} cameraId - Mandatory Blink camera identifier.
   * @returns {number} Elapsed milliseconds, or `Infinity` if no session has ever stopped.
   * @example
   * const elapsed = bridge.getTimeSinceLastStop(483168);
   */
  getTimeSinceLastStop(cameraId) {
    const ts = this._lastStoppedAt.get(String(cameraId));
    return ts ? (Date.now() - ts) : Infinity;
  }

  /**
   * Stops all active streaming sessions and closes the local RTSP TCP server.
   *
   * @public
   * @returns {Promise<void>} Resolves when the server has been closed.
   * @example
   * await bridge.destroy();
   */
  async destroy() {
    const tokens = Array.from(this._sessions.keys());
    for (let i = 0; i < tokens.length; i += 1) {
      this._stopSession(tokens[i]);
    }

    const server = this._server;
    this._server = null;
    this._port = null;
    this._startPromise = null;

    if (!server) {
      return;
    }

    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  /**
   * Handles an incoming TCP connection from Homey's RTSP client (`go2rtc` / VLC).
   *
   * @private
   * @param {net.Socket} socket - Mandatory accepted TCP socket.
   * @returns {void}
   * @example
   * net.createServer((socket) => this._onClientConnection(socket));
   */
  _onClientConnection(socket) {
    socket.setNoDelay(true);
    const state = {
      rxBuf: Buffer.alloc(0),
      boundSessionToken: null,
      processing: false,
      queue: [],
    };

    const drainQueue = () => {
      if (state.processing || state.queue.length === 0) {
        return;
      }
      state.processing = true;
      const req = state.queue.shift();
      this._handleRtspRequest(socket, req, state)
        .catch((error) => {
          this._logger.error(`[RTSP Bridge] Request handling error: ${error.message}`);
        })
        .finally(() => {
          state.processing = false;
          drainQueue();
        });
    };

    socket.on('data', (chunk) => {
      state.rxBuf = state.rxBuf.length === 0 ? chunk : Buffer.concat([state.rxBuf, chunk]);

      while (state.rxBuf.length > 0) {
        // Ignore interleaved binary RTCP packets prefixed with '$' (0x24).
        if (state.rxBuf[0] === 0x24) {
          if (state.rxBuf.length < 4) {
            break;
          }
          const frameLen = state.rxBuf.readUInt16BE(2);
          if (state.rxBuf.length < 4 + frameLen) {
            break;
          }
          state.rxBuf = Buffer.from(state.rxBuf.subarray(4 + frameLen));
          continue;
        }

        const headerEnd = state.rxBuf.indexOf('\r\n\r\n');
        if (headerEnd === -1) {
          break;
        }

        const headerText = state.rxBuf.subarray(0, headerEnd).toString('utf8');
        const req = this._parseRtspRequest(headerText);
        const contentLength = parseInt(req.headers['content-length'] || '0', 10) || 0;
        const totalLen = headerEnd + 4 + contentLength;

        if (state.rxBuf.length < totalLen) {
          break;
        }

        state.rxBuf = Buffer.from(state.rxBuf.subarray(totalLen));
        if (req.method) {
          state.queue.push(req);
        }
      }

      drainQueue();
    });

    const onDisconnect = (reason) => {
      if (state.boundSessionToken) {
        this._stopSession(state.boundSessionToken, reason);
      }
    };

    socket.on('close', () => onDisconnect('rtsp_socket_close'));
    socket.on('error', (error) => {
      this._logger.error(`[RTSP Bridge] Client socket error: ${error.message}`);
      onDisconnect('rtsp_socket_error');
    });
  }

  /**
   * Parses raw RTSP request headers into method, URL, and lower-cased header map.
   *
   * @private
   * @param {string} headerText - Mandatory UTF-8 RTSP header block excluding terminating CRLFCRLF.
   * @returns {{ method: string, url: string, headers: Record<string, string> }} Parsed request descriptor.
   * @example
   * const req = this._parseRtspRequest('OPTIONS rtsp://127.0.0.1:8554/abc RTSP/1.0\r\nCSeq: 1');
   */
  _parseRtspRequest(headerText) {
    const lines = headerText.split('\r\n');
    const requestLine = (lines[0] || '').trim().split(/\s+/);
    const method = (requestLine[0] || '').toUpperCase();
    const url = requestLine[1] || '';
    const headers = {};

    for (let i = 1; i < lines.length; i += 1) {
      const colonIdx = lines[i].indexOf(':');
      if (colonIdx > 0) {
        const key = lines[i].slice(0, colonIdx).trim().toLowerCase();
        const value = lines[i].slice(colonIdx + 1).trim();
        headers[key] = value;
      }
    }

    return { method, url, headers };
  }

  /**
   * Extracts session token and optional track ID from an RTSP request URL.
   *
   * @private
   * @param {string} rawUrl - Mandatory RTSP request URI.
   * @returns {{ token: string|null, trackId: number|null, baseUrl: string }} Parsed path metadata.
   * @example
   * const target = this._parseRtspTarget('rtsp://127.0.0.1:5000/abcd1234/trackID=0');
   */
  _parseRtspTarget(rawUrl) {
    let pathname = rawUrl || '';
    let baseUrl = rawUrl || '';

    try {
      const parsed = new URL(rawUrl);
      pathname = parsed.pathname || '';
      baseUrl = `${parsed.protocol}//${parsed.host}${pathname}`.replace(/\/trackID=\d+\/?$/i, '').replace(/\/+$/, '');
    } catch (err) {
      baseUrl = rawUrl.replace(/\/trackID=\d+\/?$/i, '').replace(/\/+$/, '');
    }

    const match = pathname.match(/^\/([a-f0-9]+)(?:\/trackID=(\d+))?\/?$/i);
    if (!match) {
      return { token: null, trackId: null, baseUrl };
    }

    return {
      token: match[1].toLowerCase(),
      trackId: match[2] !== undefined ? parseInt(match[2], 10) : null,
      baseUrl,
    };
  }

  /**
   * Writes a formatted RTSP response message to the client socket.
   *
   * @private
   * @param {net.Socket} socket - Mandatory client TCP socket.
   * @param {number} statusCode - Mandatory HTTP/RTSP numeric status code.
   * @param {string} statusText - Mandatory status reason phrase.
   * @param {string} cseq - Mandatory `CSeq` value echoed from request.
   * @param {Record<string, string|number>} [headers={}] - Optional additional response headers.
   * @param {Buffer|null} [body=null] - Optional response body buffer (e.g. SDP).
   * @returns {void}
   * @example
   * this._sendRtspResponse(socket, 200, 'OK', '1', { Public: 'OPTIONS, DESCRIBE' });
   */
  _sendRtspResponse(socket, statusCode, statusText, cseq, headers = {}, body = null) {
    if (!socket || socket.destroyed || !socket.writable) {
      return;
    }

    const lines = [`RTSP/1.0 ${statusCode} ${statusText}`, `CSeq: ${cseq || '0'}`];
    const keys = Object.keys(headers);
    for (let i = 0; i < keys.length; i += 1) {
      lines.push(`${keys[i]}: ${headers[keys[i]]}`);
    }
    if (body) {
      lines.push(`Content-Length: ${body.length}`);
    }

    const headerBuf = Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8');
    socket.write(body ? Buffer.concat([headerBuf, body]) : headerBuf);
  }

  /**
   * Waits for H.264 SPS/PPS video configuration to arrive from the IMMIS stream.
   *
   * @private
   * @param {object} session - Mandatory active bridge session object.
   * @param {number} timeoutMs - Mandatory maximum wait duration in milliseconds.
   * @returns {Promise<object|null>} Resolved video configuration, or null on timeout/stop.
   * @example
   * const videoCfg = await this._waitForVideoConfig(session, 10000);
   */
  _waitForVideoConfig(session, timeoutMs) {
    if (session.videoConfig) {
      return Promise.resolve(session.videoConfig);
    }
    if (session.stopped) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };

      const timer = setTimeout(() => {
        const idx = session.videoConfigWaiters.indexOf(done);
        if (idx >= 0) {
          session.videoConfigWaiters.splice(idx, 1);
        }
        done(null);
      }, timeoutMs);

      session.videoConfigWaiters.push(done);
    });
  }

  /**
   * Waits briefly for ADTS AAC audio configuration after video config is already ready.
   *
   * @private
   * @param {object} session - Mandatory active bridge session object.
   * @param {number} timeoutMs - Mandatory grace period in milliseconds.
   * @returns {Promise<object|null>} Resolved audio configuration, or null if none arrived in time.
   * @example
   * const audioCfg = await this._waitForAudioConfig(session, 250);
   */
  _waitForAudioConfig(session, timeoutMs) {
    if (session.audioConfig) {
      return Promise.resolve(session.audioConfig);
    }
    if (session.stopped) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };

      const timer = setTimeout(() => {
        const idx = session.audioConfigWaiters.indexOf(done);
        if (idx >= 0) {
          session.audioConfigWaiters.splice(idx, 1);
        }
        done(null);
      }, timeoutMs);

      session.audioConfigWaiters.push(done);
    });
  }

  /**
   * Builds an RFC 4566 SDP description for the discovered H.264 video and optional AAC audio tracks.
   *
   * @private
   * @param {object} session - Mandatory active bridge session object.
   * @returns {Buffer} UTF-8 encoded SDP payload.
   * @example
   * const sdp = this._buildSdp(session);
   */
  _buildSdp(session) {
    const vCfg = session.videoConfig;
    const aCfg = session.audioConfig;

    const lines = [
      'v=0',
      'o=- 0 0 IN IP4 0.0.0.0',
      's=Blink Live View',
      'c=IN IP4 0.0.0.0',
      't=0 0',
      `m=video 0 RTP/AVP ${VIDEO_PAYLOAD_TYPE}`,
      `a=rtpmap:${VIDEO_PAYLOAD_TYPE} H264/${VIDEO_CLOCK_RATE}`,
      `a=fmtp:${VIDEO_PAYLOAD_TYPE} packetization-mode=1; profile-level-id=${vCfg.profileLevelId}; sprop-parameter-sets=${vCfg.spropParameterSets}`,
      'a=control:trackID=0',
    ];

    if (aCfg) {
      lines.push(
        `m=audio 0 RTP/AVP ${AUDIO_PAYLOAD_TYPE}`,
        `a=rtpmap:${AUDIO_PAYLOAD_TYPE} mpeg4-generic/${aCfg.sampleRate}/${aCfg.channels}`,
        `a=fmtp:${AUDIO_PAYLOAD_TYPE} streamtype=5; profile-level-id=1; mode=AAC-hbr; sizelength=13; indexlength=3; indexdeltalength=3; config=${aCfg.configHex}`,
        'a=control:trackID=1'
      );
    }

    return Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8');
  }

  /**
   * Handles a single parsed RTSP request.
   *
   * @private
   * @param {net.Socket} socket - Mandatory client TCP socket.
   * @param {{ method: string, url: string, headers: Record<string, string> }} req - Mandatory parsed RTSP request.
   * @param {{ boundSessionToken: string|null }} state - Mandatory connection state object.
   * @returns {Promise<void>}
   * @example
   * await this._handleRtspRequest(socket, req, state);
   */
  async _handleRtspRequest(socket, req, state) {
    const cseq = req.headers.cseq || '0';
    const target = this._parseRtspTarget(req.url);
    const session = target.token ? this._sessions.get(target.token) : null;

    if (!session || session.stopped) {
      this._sendRtspResponse(socket, 404, 'Not Found', cseq);
      if (!socket.destroyed) {
        socket.end();
      }
      return;
    }

    session.rtspSocket = socket;
    state.boundSessionToken = session.token;
    if (session.connectTimer) {
      clearTimeout(session.connectTimer);
      session.connectTimer = null;
    }

    switch (req.method) {
      case 'OPTIONS':
        this._sendRtspResponse(socket, 200, 'OK', cseq, {
          Public: 'OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER',
        });
        break;

      case 'DESCRIBE': {
        const videoCfg = await this._waitForVideoConfig(session, DESCRIBE_TIMEOUT_MS);
        if (!videoCfg || session.stopped) {
          if (!session.stopped) {
            this._logger.error(`[RTSP Bridge] Session ${session.token} DESCRIBE timed out waiting for video config`);
          }
          this._sendRtspResponse(socket, 503, 'Service Unavailable', cseq);
          if (!session.stopped) {
            this._stopSession(session.token, 'describe_timeout');
          }
          return;
        }
        await this._waitForAudioConfig(session, AUDIO_GRACE_MS);
        if (session.stopped) {
          return;
        }
        const sdp = this._buildSdp(session);
        this._sendRtspResponse(
          socket,
          200,
          'OK',
          cseq,
          {
            'Content-Base': `${target.baseUrl}/`,
            'Content-Type': 'application/sdp',
          },
          sdp
        );
        break;
      }

      case 'SETUP': {
        const transport = req.headers.transport || '';
        const interleavedMatch = transport.match(/interleaved=(\d+)(?:-(\d+))?/i);
        if (!/tcp/i.test(transport) || !interleavedMatch) {
          this._sendRtspResponse(socket, 461, 'Unsupported Transport', cseq);
          return;
        }

        const rtpChannel = parseInt(interleavedMatch[1], 10);
        const rtcpChannel = interleavedMatch[2] !== undefined
          ? parseInt(interleavedMatch[2], 10)
          : rtpChannel + 1;
        const trackState = {
          rtpChannel,
          rtcpChannel,
          seq: Math.floor(Math.random() * 65535),
          ssrc: crypto.randomBytes(4).readUInt32BE(0),
        };

        if (target.trackId === 1) {
          session.tracks.audio = trackState;
        } else {
          session.tracks.video = trackState;
        }

        this._sendRtspResponse(socket, 200, 'OK', cseq, {
          Transport: `RTP/AVP/TCP;unicast;interleaved=${rtpChannel}-${rtcpChannel}`,
          Session: `${session.rtspSessionId};timeout=60`,
        });
        break;
      }

      case 'PLAY':
        this._sendRtspResponse(socket, 200, 'OK', cseq, {
          Session: session.rtspSessionId,
          Range: 'npt=now-',
        });
        session.playing = true;
        if (session.tracks.video && session.videoConfig) {
          const initialNals = [session.videoConfig.sps, session.videoConfig.pps];
          const initPts = session.lastKeyframe ? session.lastKeyframe.pts : 0;
          this._sendVideoFrame(session, {
            nalUnits: initialNals,
            pts: initPts,
            isKeyframe: true,
          });
          if (session.lastKeyframe) {
            this._sendVideoFrame(session, session.lastKeyframe);
          }
        }
        break;

      case 'GET_PARAMETER':
        this._sendRtspResponse(socket, 200, 'OK', cseq, {
          Session: session.rtspSessionId,
        });
        break;

      case 'TEARDOWN':
        this._sendRtspResponse(socket, 200, 'OK', cseq, {
          Session: session.rtspSessionId,
        });
        if (!socket.destroyed) {
          socket.end();
        }
        this._stopSession(session.token, 'rtsp_teardown');
        break;

      default:
        this._sendRtspResponse(socket, 405, 'Method Not Allowed', cseq);
        break;
    }
  }

  /**
   * Wraps an RTP payload in an RFC 3550 header and 4-byte RTSP TCP interleaved framing.
   *
   * @private
   * @param {net.Socket} socket - Mandatory destination client TCP socket.
   * @param {{ rtpChannel: number, seq: number, ssrc: number }} track - Mandatory track RTP state.
   * @param {number} payloadType - Mandatory 7-bit RTP payload type.
   * @param {boolean} marker - Mandatory RTP marker bit.
   * @param {number} timestamp - Mandatory 32-bit RTP timestamp.
   * @param {Buffer} rtpPayload - Mandatory RTP payload buffer.
   * @returns {void}
   * @example
   * this._writeInterleavedRtp(socket, track, 96, true, ts, nalUnit);
   */
  _writeInterleavedRtp(socket, track, payloadType, marker, timestamp, rtpPayload) {
    const rtpLength = 12 + rtpPayload.length;
    const packet = Buffer.allocUnsafe(4 + rtpLength);

    // RTSP interleaved TCP header: '$', channel, 16-bit big-endian RTP packet length.
    packet[0] = 0x24;
    packet[1] = track.rtpChannel & 0xff;
    packet.writeUInt16BE(rtpLength, 2);

    // RTP fixed header (12 bytes).
    packet[4] = 0x80; // Version 2
    packet[5] = (marker ? 0x80 : 0x00) | (payloadType & 0x7f);
    packet.writeUInt16BE(track.seq & 0xffff, 6);
    packet.writeUInt32BE(timestamp >>> 0, 8);
    packet.writeUInt32BE(track.ssrc >>> 0, 12);

    rtpPayload.copy(packet, 16);
    track.seq = (track.seq + 1) & 0xffff;
    socket.write(packet);
  }

  /**
   * Packetizes and sends an H.264 access unit over RTP/TCP interleaved (RFC 6184 Single NAL / FU-A).
   *
   * @private
   * @param {object} session - Mandatory active bridge session object.
   * @param {{ nalUnits: Buffer[], pts: number|null, isKeyframe: boolean }} frame - Mandatory video frame descriptor.
   * @returns {void}
   * @example
   * this._sendVideoFrame(session, frame);
   */
  _sendVideoFrame(session, frame) {
    const socket = session.rtspSocket;
    const track = session.tracks.video;
    if (!socket || !track || socket.destroyed || !socket.writable) {
      return;
    }

    if (socket.writableLength > BACKPRESSURE_LIMIT_BYTES && !frame.isKeyframe) {
      return;
    }

    const rtpTs = (frame.pts !== null && frame.pts !== undefined
      ? frame.pts
      : session.fallbackVideoTs) >>> 0;
    session.fallbackVideoTs = (rtpTs + FALLBACK_VIDEO_STEP) >>> 0;

    const nalUnits = frame.nalUnits || [];
    if (nalUnits.length > 0) {
      session.videoFramesSent += 1;
    }
    for (let i = 0; i < nalUnits.length; i += 1) {
      const nal = nalUnits[i];
      if (!nal || nal.length === 0) {
        continue;
      }
      const isLastNal = i === nalUnits.length - 1;

      if (nal.length <= MAX_RTP_PAYLOAD) {
        this._writeInterleavedRtp(socket, track, VIDEO_PAYLOAD_TYPE, isLastNal, rtpTs, nal);
        continue;
      }

      // Fragment oversized NAL units using FU-A (RFC 6184 Section 5.8).
      const nalHeader = nal[0];
      const fuIndicator = (nalHeader & 0xe0) | 28;
      const nalType = nalHeader & 0x1f;
      const maxChunkSize = MAX_RTP_PAYLOAD - 2;
      let offset = 1;

      while (offset < nal.length) {
        const end = Math.min(nal.length, offset + maxChunkSize);
        const isFirst = offset === 1;
        const isLast = end >= nal.length;
        const fuHeader = (isFirst ? 0x80 : 0x00) | (isLast ? 0x40 : 0x00) | nalType;

        const payload = Buffer.allocUnsafe(2 + (end - offset));
        payload[0] = fuIndicator;
        payload[1] = fuHeader;
        nal.copy(payload, 2, offset, end);

        this._writeInterleavedRtp(
          socket,
          track,
          VIDEO_PAYLOAD_TYPE,
          isLastNal && isLast,
          rtpTs,
          payload
        );
        offset = end;
      }
    }
  }

  /**
   * Packetizes and sends a raw AAC frame over RTP/TCP interleaved (RFC 3640 `AAC-hbr`).
   *
   * @private
   * @param {object} session - Mandatory active bridge session object.
   * @param {{ data: Buffer, pts: number|null, sampleRate: number }} frame - Mandatory audio frame descriptor.
   * @returns {void}
   * @example
   * this._sendAudioFrame(session, frame);
   */
  _sendAudioFrame(session, frame) {
    const socket = session.rtspSocket;
    const track = session.tracks.audio;
    if (!socket || !track || socket.destroyed || !socket.writable) {
      return;
    }

    if (socket.writableLength > BACKPRESSURE_LIMIT_BYTES) {
      return;
    }

    const sampleRate = frame.sampleRate || 16000;
    const rtpTs = (frame.pts !== null && frame.pts !== undefined
      ? Math.floor((frame.pts * sampleRate) / VIDEO_CLOCK_RATE)
      : session.fallbackAudioTs) >>> 0;
    session.fallbackAudioTs = (rtpTs + 1024) >>> 0;

    const frameLen = frame.data.length;
    const payload = Buffer.allocUnsafe(4 + frameLen);
    // AU-headers-length = 16 bits (1 AU-header of 13-bit size + 3-bit index).
    payload[0] = 0x00;
    payload[1] = 0x10;
    payload[2] = (frameLen >> 5) & 0xff;
    payload[3] = (frameLen << 3) & 0xf8;
    frame.data.copy(payload, 4);

    this._writeInterleavedRtp(socket, track, AUDIO_PAYLOAD_TYPE, true, rtpTs, payload);
    session.audioFramesSent += 1;
  }

  /**
   * Idempotently tears down an active bridge session, closing IMMIS, RTSP socket, and timers.
   *
   * @private
   * @param {string} token - Mandatory session token identifier.
   * @param {string} [reason='manual'] - Optional stop reason logged for diagnostics.
   * @returns {void}
   * @example
   * this._stopSession(token, 'describe_timeout');
   */
  _stopSession(token, reason = 'manual') {
    const session = this._sessions.get(token);
    if (!session || session.stopped) {
      return;
    }

    session.stopped = true;
    const durationMs = Date.now() - session.createdAt;
    this._lastStoppedAt.set(session.cameraId, Date.now());
    this._sessions.delete(token);
    if (this._cameraSessions.get(session.cameraId) === token) {
      this._cameraSessions.delete(session.cameraId);
    }

    if (session.connectTimer) {
      clearTimeout(session.connectTimer);
      session.connectTimer = null;
    }
    if (session.maxDurationTimer) {
      clearTimeout(session.maxDurationTimer);
      session.maxDurationTimer = null;
    }

    const videoWaiters = session.videoConfigWaiters.splice(0);
    for (let i = 0; i < videoWaiters.length; i += 1) {
      videoWaiters[i](null);
    }
    const audioWaiters = session.audioConfigWaiters.splice(0);
    for (let i = 0; i < audioWaiters.length; i += 1) {
      audioWaiters[i](null);
    }

    session.immisClient.stop(true);
    session.demuxer.removeAllListeners();

    if (session.rtspSocket && !session.rtspSocket.destroyed) {
      session.rtspSocket.destroy();
    }
    session.rtspSocket = null;

    if (session.onStop) {
      const cb = session.onStop;
      session.onStop = null;
      Promise.resolve()
        .then(() => cb())
        .catch((error) => {
          this._logger.error(`[RTSP Bridge] onStop callback error: ${error.message}`);
        });
    }

    this._logger.log(
      `[RTSP Bridge] Stopped session ${token} for camera ${session.cameraId} `
      + `(reason=${reason}, dur=${durationMs}ms, vFrames=${session.videoFramesSent}, aFrames=${session.audioFramesSent})`
    );
  }
}

module.exports = RtspBridgeServer;
