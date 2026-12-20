'use strict';

const { EventEmitter } = require('events');

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_AAC_ADTS = 0x0f;

const ADTS_SAMPLE_RATES = [
  96000,
  88200,
  64000,
  48000,
  44100,
  32000,
  24000,
  22050,
  16000,
  12000,
  11025,
  8000,
  7350,
];

const PTS_HIGH_MULTIPLIER = 536870912; // 2^29
const PTS_MID1_MULTIPLIER = 4194304;   // 2^22
const PTS_MID2_MULTIPLIER = 16384;     // 2^14
const PTS_LOW_MULTIPLIER = 128;        // 2^7

/**
 * Pure Node.js MPEG-TS demuxer extracting H.264 Annex-B NAL units and ADTS AAC frames.
 *
 * Dynamically discovers video and primary audio PIDs via PAT/PMT tables (with PES stream ID
 * fallback) and locks onto the first audio PID to avoid mixing duplicate Blink audio streams.
 *
 * @public
 * @extends EventEmitter
 */
class MpegTsDemuxer extends EventEmitter {
  /**
   * Initializes an empty MPEG-TS demuxer instance.
   *
   * @public
   * @example
   * const demuxer = new MpegTsDemuxer();
   * demuxer.on('videoConfig', (cfg) => console.log(cfg.profileLevelId));
   * demuxer.on('videoFrame', (frame) => console.log(frame.pts, frame.isKeyframe));
   */
  constructor() {
    super();
    this.reset();
  }

  /**
   * Resets all internal buffers, discovered PIDs, and cached codec configurations.
   *
   * @public
   * @returns {void}
   * @example
   * demuxer.reset();
   */
  reset() {
    this._buffer = Buffer.alloc(0);
    this._pmtPid = null;
    this._videoPid = null;
    this._audioPid = null;
    this._videoPesChunks = [];
    this._audioPesChunks = [];
    this._audioPesExpectedLen = 0;
    this._audioPesAccumLen = 0;
    this._sps = null;
    this._pps = null;
    this._videoConfigKey = null;
    this._audioConfigKey = null;
  }

  /**
   * Feeds a raw MPEG-TS byte chunk into the demuxer.
   *
   * @public
   * @param {Buffer} chunk - Mandatory buffer containing MPEG-TS bytes (may be partial or unaligned).
   * @returns {void}
   * @example
   * demuxer.push(tsPayloadBuffer);
   */
  push(chunk) {
    if (!chunk || chunk.length === 0) {
      return;
    }

    this._buffer = this._buffer.length === 0
      ? chunk
      : Buffer.concat([this._buffer, chunk]);

    let offset = 0;
    const total = this._buffer.length;

    while (total - offset >= TS_PACKET_SIZE) {
      if (this._buffer[offset] !== TS_SYNC_BYTE) {
        const nextSync = this._buffer.indexOf(TS_SYNC_BYTE, offset + 1);
        if (nextSync === -1) {
          this._buffer = Buffer.alloc(0);
          return;
        }
        offset = nextSync;
        continue;
      }

      const packet = this._buffer.subarray(offset, offset + TS_PACKET_SIZE);
      this._parseTsPacket(packet);
      offset += TS_PACKET_SIZE;
    }

    if (offset > 0) {
      this._buffer = offset >= total
        ? Buffer.alloc(0)
        : Buffer.from(this._buffer.subarray(offset));
    }
  }

  /**
   * Flushes any buffered video or audio PES packets remaining at end-of-stream.
   *
   * @public
   * @returns {void}
   * @example
   * demuxer.flush();
   */
  flush() {
    this._flushVideoPes();
    this._flushAudioPes();
  }

  /**
   * Parses a single 188-byte MPEG-TS transport packet.
   *
   * @private
   * @param {Buffer} pkt - Mandatory 188-byte transport stream packet starting with `0x47`.
   * @returns {void}
   * @example
   * this._parseTsPacket(packet188Bytes);
   */
  _parseTsPacket(pkt) {
    const pusi = (pkt[1] & 0x40) !== 0;
    const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];
    const afc = (pkt[3] & 0x30) >> 4;

    if ((afc & 0x01) === 0) {
      return;
    }

    let offset = 4;
    if ((afc & 0x02) !== 0) {
      const adaptationLength = pkt[4];
      offset = 5 + adaptationLength;
    }

    if (offset >= TS_PACKET_SIZE) {
      return;
    }

    const payload = pkt.subarray(offset, TS_PACKET_SIZE);

    if (pid === 0x0000) {
      this._parsePat(payload, pusi);
      return;
    }

    if (this._pmtPid !== null && pid === this._pmtPid) {
      this._parsePmt(payload, pusi);
      return;
    }

    // Fallback PID discovery in case stream starts mid-GOP without PAT/PMT.
    if (pusi && payload.length >= 4 && payload[0] === 0x00 && payload[1] === 0x00 && payload[2] === 0x01) {
      const streamId = payload[3];
      if (this._videoPid === null && (streamId & 0xf0) === 0xe0) {
        this._videoPid = pid;
      } else if (this._audioPid === null && (streamId & 0xe0) === 0xc0) {
        this._audioPid = pid;
      }
    }

    if (pid === this._videoPid) {
      this._appendVideoPes(payload, pusi);
    } else if (pid === this._audioPid) {
      this._appendAudioPes(payload, pusi);
    }
  }

  /**
   * Parses a Program Association Table (PAT) section to locate the PMT PID.
   *
   * @private
   * @param {Buffer} payload - Mandatory TS payload buffer for PID `0x0000`.
   * @param {boolean} pusi - Mandatory payload unit start indicator flag.
   * @returns {void}
   * @example
   * this._parsePat(payload, true);
   */
  _parsePat(payload, pusi) {
    let offset = 0;
    if (pusi) {
      offset = 1 + payload[0];
    }
    if (offset + 8 > payload.length) {
      return;
    }
    if (payload[offset] !== 0x00) {
      return;
    }

    const sectionLength = ((payload[offset + 1] & 0x0f) << 8) | payload[offset + 2];
    const sectionEnd = Math.min(payload.length, offset + 3 + sectionLength - 4);
    let pos = offset + 8;

    while (pos + 4 <= sectionEnd) {
      const programNum = (payload[pos] << 8) | payload[pos + 1];
      const pid = ((payload[pos + 2] & 0x1f) << 8) | payload[pos + 3];
      if (programNum !== 0) {
        this._pmtPid = pid;
        return;
      }
      pos += 4;
    }
  }

  /**
   * Parses a Program Map Table (PMT) section to discover H.264 video and primary AAC audio PIDs.
   *
   * @private
   * @param {Buffer} payload - Mandatory TS payload buffer for the PMT PID.
   * @param {boolean} pusi - Mandatory payload unit start indicator flag.
   * @returns {void}
   * @example
   * this._parsePmt(payload, true);
   */
  _parsePmt(payload, pusi) {
    let offset = 0;
    if (pusi) {
      offset = 1 + payload[0];
    }
    if (offset + 12 > payload.length) {
      return;
    }
    if (payload[offset] !== 0x02) {
      return;
    }

    const sectionLength = ((payload[offset + 1] & 0x0f) << 8) | payload[offset + 2];
    const sectionEnd = Math.min(payload.length, offset + 3 + sectionLength - 4);
    const programInfoLength = ((payload[offset + 10] & 0x0f) << 8) | payload[offset + 11];
    let pos = offset + 12 + programInfoLength;

    while (pos + 5 <= sectionEnd) {
      const streamType = payload[pos];
      const elementaryPid = ((payload[pos + 1] & 0x1f) << 8) | payload[pos + 2];
      const esInfoLength = ((payload[pos + 3] & 0x0f) << 8) | payload[pos + 4];

      if (streamType === STREAM_TYPE_H264 && this._videoPid === null) {
        this._videoPid = elementaryPid;
      } else if (streamType === STREAM_TYPE_AAC_ADTS && this._audioPid === null) {
        // Lock strictly onto the first audio PID to avoid mixing duplicate Blink audio streams.
        this._audioPid = elementaryPid;
      }

      pos += 5 + esInfoLength;
    }
  }

  /**
   * Accumulates video TS payload bytes and flushes completed PES units on each new PUSI.
   *
   * @private
   * @param {Buffer} payload - Mandatory TS payload slice for the video PID.
   * @param {boolean} pusi - Mandatory payload unit start indicator flag.
   * @returns {void}
   * @example
   * this._appendVideoPes(payload, true);
   */
  _appendVideoPes(payload, pusi) {
    if (pusi && this._videoPesChunks.length > 0) {
      this._flushVideoPes();
    }
    if (pusi || this._videoPesChunks.length > 0) {
      this._videoPesChunks.push(Buffer.from(payload));
    }
  }

  /**
   * Accumulates audio TS payload bytes, supporting both bounded and unbounded PES packets.
   *
   * @private
   * @param {Buffer} payload - Mandatory TS payload slice for the primary audio PID.
   * @param {boolean} pusi - Mandatory payload unit start indicator flag.
   * @returns {void}
   * @example
   * this._appendAudioPes(payload, true);
   */
  _appendAudioPes(payload, pusi) {
    if (pusi) {
      if (this._audioPesChunks.length > 0) {
        this._flushAudioPes();
      }
      if (payload.length >= 6 && payload[0] === 0x00 && payload[1] === 0x00 && payload[2] === 0x01) {
        const pesPacketLength = (payload[4] << 8) | payload[5];
        this._audioPesExpectedLen = pesPacketLength > 0 ? 6 + pesPacketLength : 0;
        this._audioPesAccumLen = 0;
      } else {
        this._audioPesExpectedLen = 0;
        this._audioPesAccumLen = 0;
      }
    } else if (this._audioPesChunks.length === 0) {
      return;
    }

    const copy = Buffer.from(payload);
    this._audioPesChunks.push(copy);
    this._audioPesAccumLen += copy.length;

    if (this._audioPesExpectedLen > 0 && this._audioPesAccumLen >= this._audioPesExpectedLen) {
      this._flushAudioPes();
    }
  }

  /**
   * Flushes and decodes the accumulated video PES packet.
   *
   * @private
   * @returns {void}
   * @example
   * this._flushVideoPes();
   */
  _flushVideoPes() {
    if (this._videoPesChunks.length === 0) {
      return;
    }
    const pes = Buffer.concat(this._videoPesChunks);
    this._videoPesChunks = [];
    this._processVideoPes(pes);
  }

  /**
   * Flushes and decodes the accumulated audio PES packet.
   *
   * @private
   * @returns {void}
   * @example
   * this._flushAudioPes();
   */
  _flushAudioPes() {
    if (this._audioPesChunks.length === 0) {
      return;
    }
    let pes = Buffer.concat(this._audioPesChunks);
    if (this._audioPesExpectedLen > 0 && pes.length > this._audioPesExpectedLen) {
      pes = pes.subarray(0, this._audioPesExpectedLen);
    }
    this._audioPesChunks = [];
    this._audioPesExpectedLen = 0;
    this._audioPesAccumLen = 0;
    this._processAudioPes(pes);
  }

  /**
   * Parses a PES header and returns its 33-bit 90 kHz PTS and elementary stream payload.
   *
   * Uses multiplication instead of 32-bit bitwise shifts to prevent signed overflow.
   *
   * @private
   * @param {Buffer} pes - Mandatory assembled PES packet buffer.
   * @returns {{ pts: number|null, data: Buffer }|null} Parsed header result, or null if invalid.
   * @example
   * const parsed = this._parsePesHeader(pesBuffer);
   */
  _parsePesHeader(pes) {
    if (!pes || pes.length < 9 || pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) {
      return null;
    }

    const flags2 = pes[7];
    const headerDataLen = pes[8];
    const payloadStart = 9 + headerDataLen;

    if (payloadStart > pes.length) {
      return null;
    }

    let pts = null;
    if ((flags2 & 0x80) !== 0 && pes.length >= 14) {
      pts =
        ((pes[9] & 0x0e) * PTS_HIGH_MULTIPLIER) +
        ((pes[10] & 0xff) * PTS_MID1_MULTIPLIER) +
        ((pes[11] & 0xfe) * PTS_MID2_MULTIPLIER) +
        ((pes[12] & 0xff) * PTS_LOW_MULTIPLIER) +
        ((pes[13] & 0xfe) >> 1);
    }

    return {
      pts,
      data: pes.subarray(payloadStart),
    };
  }

  /**
   * Splits an H.264 Annex-B byte stream into individual NAL units (supporting 3- and 4-byte start codes).
   *
   * @private
   * @param {Buffer} data - Mandatory Annex-B elementary stream payload.
   * @returns {Buffer[]} Array of raw NAL unit buffers without start codes.
   * @example
   * const nals = this._splitAnnexBNalUnits(pesPayload);
   */
  _splitAnnexBNalUnits(data) {
    const startCodes = [];
    const len = data.length;
    let i = 0;

    while (i + 3 <= len) {
      if (data[i] === 0x00 && data[i + 1] === 0x00) {
        if (i + 4 <= len && data[i + 2] === 0x00 && data[i + 3] === 0x01) {
          startCodes.push({ index: i, length: 4 });
          i += 4;
          continue;
        }
        if (data[i + 2] === 0x01) {
          startCodes.push({ index: i, length: 3 });
          i += 3;
          continue;
        }
      }
      i += 1;
    }

    if (startCodes.length === 0) {
      return [];
    }

    const nalUnits = [];
    for (let s = 0; s < startCodes.length; s += 1) {
      const nalStart = startCodes[s].index + startCodes[s].length;
      const nalEnd = s + 1 < startCodes.length ? startCodes[s + 1].index : len;
      if (nalEnd > nalStart) {
        nalUnits.push(Buffer.from(data.subarray(nalStart, nalEnd)));
      }
    }

    return nalUnits;
  }

  /**
   * Emits `'videoConfig'` once both SPS and PPS are available or updated.
   *
   * @private
   * @returns {void}
   * @example
   * this._maybeEmitVideoConfig();
   */
  _maybeEmitVideoConfig() {
    if (!this._sps || !this._pps || this._sps.length < 4) {
      return;
    }
    const profileLevelId = this._sps.subarray(1, 4).toString('hex').toLowerCase();
    const spropParameterSets = `${this._sps.toString('base64')},${this._pps.toString('base64')}`;
    const key = `${profileLevelId}:${spropParameterSets}`;
    if (key === this._videoConfigKey) {
      return;
    }
    this._videoConfigKey = key;
    this.emit('videoConfig', {
      sps: this._sps,
      pps: this._pps,
      profileLevelId,
      spropParameterSets,
    });
  }

  /**
   * Decodes a video PES buffer into SPS/PPS config updates and `'videoFrame'` events.
   *
   * @private
   * @param {Buffer} pes - Mandatory assembled video PES buffer.
   * @returns {void}
   * @example
   * this._processVideoPes(pesBuffer);
   */
  _processVideoPes(pes) {
    const parsed = this._parsePesHeader(pes);
    if (!parsed || parsed.data.length === 0) {
      return;
    }

    const nalUnits = this._splitAnnexBNalUnits(parsed.data);
    if (nalUnits.length === 0) {
      return;
    }

    const frameNals = [];
    let isKeyframe = false;
    let configUpdated = false;

    for (let i = 0; i < nalUnits.length; i += 1) {
      const nal = nalUnits[i];
      if (nal.length === 0) {
        continue;
      }
      const nalType = nal[0] & 0x1f;
      if (nalType === 7) {
        this._sps = nal;
        configUpdated = true;
      } else if (nalType === 8) {
        this._pps = nal;
        configUpdated = true;
      } else if (nalType === 9) {
        // Skip Access Unit Delimiter (AUD).
        continue;
      } else {
        if (nalType === 5) {
          isKeyframe = true;
        }
        frameNals.push(nal);
      }
    }

    if (configUpdated) {
      this._maybeEmitVideoConfig();
    }

    if (frameNals.length > 0) {
      this.emit('videoFrame', {
        nalUnits: frameNals,
        pts: parsed.pts,
        isKeyframe,
      });
    }
  }

  /**
   * Decodes an audio PES buffer containing one or more ADTS AAC frames.
   *
   * @private
   * @param {Buffer} pes - Mandatory assembled audio PES buffer.
   * @returns {void}
   * @example
   * this._processAudioPes(pesBuffer);
   */
  _processAudioPes(pes) {
    const parsed = this._parsePesHeader(pes);
    if (!parsed || parsed.data.length < 7) {
      return;
    }

    const data = parsed.data;
    const len = data.length;
    let pos = 0;
    let framePts = parsed.pts;

    while (pos + 7 <= len) {
      if (data[pos] !== 0xff || (data[pos + 1] & 0xf0) !== 0xf0) {
        pos += 1;
        continue;
      }

      const protectionAbsent = (data[pos + 1] & 0x01) !== 0;
      const headerLen = protectionAbsent ? 7 : 9;
      const profile = (data[pos + 2] & 0xc0) >> 6;
      const audioObjectType = profile + 1;
      const samplingFreqIndex = (data[pos + 2] & 0x3c) >> 2;
      const channelConfig = ((data[pos + 2] & 0x01) << 2) | ((data[pos + 3] & 0xc0) >> 6);
      const frameLength =
        ((data[pos + 3] & 0x03) << 11) |
        (data[pos + 4] << 3) |
        ((data[pos + 5] & 0xe0) >> 5);

      const sampleRate = ADTS_SAMPLE_RATES[samplingFreqIndex];
      if (!sampleRate || frameLength <= headerLen || pos + frameLength > len) {
        pos += 1;
        continue;
      }

      const asc = ((audioObjectType << 11) | (samplingFreqIndex << 7) | (channelConfig << 3)) & 0xffff;
      const configHex = asc.toString(16).padStart(4, '0').toUpperCase();
      const configKey = `${sampleRate}:${channelConfig}:${configHex}`;

      if (configKey !== this._audioConfigKey) {
        this._audioConfigKey = configKey;
        this.emit('audioConfig', {
          sampleRate,
          channels: channelConfig,
          configHex,
        });
      }

      const rawFrame = Buffer.from(data.subarray(pos + headerLen, pos + frameLength));
      this.emit('audioFrame', {
        data: rawFrame,
        pts: framePts,
        sampleRate,
      });

      if (framePts !== null) {
        framePts += Math.round((1024 * 90000) / sampleRate);
      }
      pos += frameLength;
    }
  }
}

module.exports = MpegTsDemuxer;
