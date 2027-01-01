import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { envGet } from './env';

export type HlsProxyKind = 'playlist' | 'segment' | 'subtitle';

export interface HlsProxyTarget {
  url: URL;
  headers: Record<string, string>;
}

let secret: Buffer | undefined;

/* istanbul ignore next */
const loadSecret = (): Buffer => {
  const fromEnv = envGet('HLS_PROXY_SECRET');
  if (fromEnv) {
    return Buffer.from(fromEnv);
  }

  // persisted, so proxy URLs in cached stream responses keep working after a restart
  const path = `${envGet('CACHE_DIR') ?? os.tmpdir()}/webstreamr-hls-proxy-secret`;
  try {
    return fs.readFileSync(path);
  } catch {
    const generated = crypto.randomBytes(32);
    try {
      fs.writeFileSync(path, generated, { mode: 0o600 });
    } catch {
      // read-only cache dir, URLs then only stay valid until the next restart
    }

    return generated;
  }
};

const sign = (token: string): string => {
  secret ??= loadSecret();

  return crypto.createHmac('sha256', secret).update(token).digest('base64url').substring(0, 32);
};

const HLS_PROXY_FILE_NAMES: Record<HlsProxyKind, string> = { playlist: 'playlist.m3u8', segment: 'segment.ts', subtitle: 'subtitle.vtt' };

/**
 * Builds a URL pointing to the add-on's own HLS relay. Only URLs signed by this instance are relayed,
 * so the relay cannot be abused as an open proxy.
 *
 * HLS_PROXY_URL serves the relay from a separate address, e.g. to keep video traffic away from a CDN in front of the add-on.
 */
export const createHlsProxyUrl = (hostUrl: URL, kind: HlsProxyKind, url: URL, headers: Record<string, string>): URL => {
  const token = Buffer.from(JSON.stringify({ u: url.href, h: headers })).toString('base64url');

  return new URL(`/hls/${token}/${sign(token)}/${HLS_PROXY_FILE_NAMES[kind]}`, envGet('HLS_PROXY_URL') ?? hostUrl);
};

export const parseHlsProxyToken = (token: string, signature: string): HlsProxyTarget | undefined => {
  const expected = Buffer.from(sign(token));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    return undefined;
  }

  // a valid signature means the token was created by createHlsProxyUrl, so it holds a valid payload
  const { u, h } = JSON.parse(Buffer.from(token, 'base64url').toString()) as { u: string; h: Record<string, string> };

  return { url: new URL(u), headers: h };
};

/**
 * Points every URI of a playlist to the relay. URIs of a master playlist (variants, renditions) are playlists themselves,
 * URIs of a media playlist (segments, keys, init sections) are relayed as binary data.
 */
export const rewriteHlsPlaylist = (content: string, playlistUrl: URL, hostUrl: URL, headers: Record<string, string>): string => {
  const isMaster = content.includes('#EXT-X-STREAM-INF');
  const proxy = (uri: string, kind: HlsProxyKind) => {
    const targetUrl = new URL(uri, playlistUrl);

    // Some hosters put a short-lived token on the master playlist URL and omit it
    // from variant/rendition URIs. Carry authentication query parameters across
    // that hop so the relayed media playlist does not return 401.
    playlistUrl.searchParams.forEach((value, key) => {
      if (/^(token|auth|sign|signature|expires|hash|key|t|cast_token)$/i.test(key) && !targetUrl.searchParams.has(key)) {
        targetUrl.searchParams.set(key, value);
      }
    });

    return createHlsProxyUrl(hostUrl, kind, targetUrl, headers).href;
  };

  return content
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return line;
      }

      if (trimmed.startsWith('#')) {
        const kind: HlsProxyKind = trimmed.startsWith('#EXT-X-MEDIA:') || trimmed.startsWith('#EXT-X-I-FRAME-STREAM-INF:') ? 'playlist' : 'segment';

        return line.replace(/URI="([^"]+)"/, (_match, uri: string) => `URI="${proxy(uri, kind)}"`);
      }

      return proxy(trimmed, isMaster ? 'playlist' : 'segment');
    })
    .join('\n');
};

/** Lists the segment URLs of a media playlist in playback order, empty for a master playlist. */
export const listHlsSegmentUrls = (content: string, playlistUrl: URL): URL[] => {
  if (content.includes('#EXT-X-STREAM-INF')) {
    return [];
  }

  return content
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(line => new URL(line, playlistUrl));
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const JPEG_SIGNATURE = Buffer.from([0xFF, 0xD8, 0xFF]);
const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const TS_SYNC_CHECKS = 5;

export const HLS_SEGMENT_SNIFF_LENGTH = Math.max(PNG_SIGNATURE.length, JPEG_SIGNATURE.length);

/** Whether a segment starting with these bytes is disguised and has to be unwrapped by stripHlsSegmentDisguise. */
export const isHlsSegmentDisguised = (head: Buffer): boolean =>
  head.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  || head.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE);

/**
 * Some hosters disguise MPEG-TS segments as images by prepending a PNG header. Desktop players resync and play them,
 * ExoPlayer (Android/TV) sniffs the container from the first bytes and fails. Returns the plain transport stream.
 */
export const stripHlsSegmentDisguise = (data: Buffer): Buffer => {
  const pngDisguised = data.length >= PNG_SIGNATURE.length && data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
  const jpegDisguised = data.length >= JPEG_SIGNATURE.length && data.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE);
  if (!pngDisguised && !jpegDisguised) {
    return data;
  }

  const searchLimit = Math.min(data.length, 65536);
  const signatureLength = pngDisguised ? PNG_SIGNATURE.length : JPEG_SIGNATURE.length;
  for (let offset = signatureLength; offset < searchLimit; offset++) {
    let synced = true;
    for (let packet = 0; packet < TS_SYNC_CHECKS; packet++) {
      if (data[offset + packet * TS_PACKET_SIZE] !== TS_SYNC_BYTE) {
        synced = false;
        break;
      }
    }

    if (synced) {
      // drop trailing bytes (e.g. a PNG IEND chunk) which do not form a complete packet
      const packetCount = Math.floor((data.length - offset) / TS_PACKET_SIZE);

      return data.subarray(offset, offset + packetCount * TS_PACKET_SIZE);
    }
  }

  return data;
};
