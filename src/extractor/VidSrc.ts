import * as cheerio from 'cheerio';
import { BlockedError, NotFoundError, TimeoutError, TooManyRequestsError } from '../error';
import { Context, Format, InternalUrlResult, Meta, NonEmptyArray } from '../types';
import { createHlsProxyUrl, Fetcher, guessHeightFromPlaylist } from '../utils';
import { Extractor } from './Extractor';

export class VidSrc extends Extractor {
  public readonly id = 'vidsrc';

  public readonly label = 'VidSrc';

  public override readonly ttl: number = 10800000; // 3h

  // VidSrc playlist tokens are bound to the server that requests and generates them.
  // Relay playback through the add-on instead of sending IP-bound upstream URLs to the player.
  public override readonly viaHlsProxy = true;

  public override readonly cacheVersion = 5;

  private readonly domains: NonEmptyArray<string>;

  public constructor(fetcher: Fetcher, domains: NonEmptyArray<string>) {
    super(fetcher);

    this.domains = domains;
  }

  public supports(_ctx: Context, url: URL): boolean {
    return null !== url.host.match(/vidsrc|vsrc|vsembed/);
  }

  protected async extractInternal(ctx: Context, url: URL, meta: Meta): Promise<InternalUrlResult[]> {
    return this.extractUsingRandomDomain(ctx, url, meta, [...this.domains]);
  };

  private async extractUsingRandomDomain(ctx: Context, url: URL, meta: Meta, domains: string[]): Promise<InternalUrlResult[]> {
    const domainIndex = Math.floor(Math.random() * domains.length);
    const [domain] = domains.splice(domainIndex, 1) as [string];

    const newUrl = new URL(url);
    newUrl.hostname = domain;

    let html: string;
    try {
      html = await this.fetcher.text(ctx, newUrl, { queueLimit: 1 });
    } catch (error) {
      /* istanbul ignore next */
      if (domains.length && (error instanceof TooManyRequestsError || error instanceof BlockedError || error instanceof TimeoutError)) {
        return this.extractUsingRandomDomain(ctx, url, meta, domains);
      }

      /* istanbul ignore next */
      throw error;
    }

    const apiMatch = html.match(/<iframe[^>]+id=["']player_iframe["'][^>]+data-api=["']([^"']+)["']/i);
    if (apiMatch) {
      try {
        return await this.extractUsingSourceApi(ctx, newUrl, apiMatch[1]?.replace(/&amp;/g, '&') as string, meta);
      } catch (error) {
        /* istanbul ignore next */
        if (domains.length) {
          return this.extractUsingRandomDomain(ctx, url, meta, domains);
        }

        /* istanbul ignore next */
        throw error;
      }
    }

    const $ = cheerio.load(html.replace(/<!--/g, '').replace(/-->/g, '')); // server HTML is commented-out

    // dead mirrors serve a parked "domain for sale" page without the player
    const iframeSrc = $('#player_iframe').attr('src');
    if (!iframeSrc) {
      if (domains.length) {
        return this.extractUsingRandomDomain(ctx, url, meta, domains);
      }

      throw new NotFoundError();
    }

    const iframeUrl = new URL(iframeSrc.replace(/^\/\//, 'https://'));
    const title = $('title').text().trim();

    return Promise.all(
      $('.server')
        .map((_i, el) => ({ serverName: $(el).text(), dataHash: $(el).data('hash') }))
        .toArray()
        .filter(({ serverName }) => serverName === 'CloudStream Pro')
        .map(async ({ serverName, dataHash }) => {
          const rcpUrl = new URL(`/rcp/${dataHash}`, iframeUrl.origin);
          const iframeHtml = await this.fetcher.text(ctx, rcpUrl, { headers: { Referer: newUrl.origin } });
          const srcMatch = iframeHtml.match(`src:\\s?'(.*)'`);
          if (!srcMatch) {
            throw new NotFoundError();
          }

          const playerHtml = await this.fetcher.text(ctx, new URL(srcMatch[1] as string, iframeUrl.origin), { headers: { Referer: rcpUrl.href } });
          const fileMatch = playerHtml.match(`(https:\\/\\/.*?{v\\d}.*?) or`);
          if (!fileMatch) {
            throw new NotFoundError();
          }
          const m3u8Url = new URL((fileMatch[1] as string).replace(/{v\d}/, iframeUrl.host));

          return {
            url: m3u8Url,
            format: Format.hls,
            label: serverName,
            meta: {
              ...meta,
              height: await guessHeightFromPlaylist(ctx, this.fetcher, m3u8Url, { headers: { Referer: iframeUrl.href } }),
              title,
            },
          };
        }),
    );
  }

  private async extractUsingSourceApi(ctx: Context, embedUrl: URL, apiPath: string, meta: Meta): Promise<InternalUrlResult[]> {
    const sourceApiUrl = new URL(apiPath, embedUrl.origin);
    const sourceApi = await this.fetcher.json(ctx, sourceApiUrl, {
      headers: { Referer: embedUrl.href },
      queueLimit: 1,
    }) as { src?: string; error?: string };

    if (!sourceApi.src) {
      throw new NotFoundError();
    }

    const landingUrl = new URL(sourceApi.src);
    const landingHtml = await this.fetcher.text(ctx, landingUrl, {
      headers: { Referer: embedUrl.href },
      queueLimit: 1,
    });

    const playerUrlMatch = landingHtml.match(/"playerUrl":"([^"]+)"/);
    if (!playerUrlMatch?.[1]) {
      throw new NotFoundError();
    }

    const playerUrl = new URL(playerUrlMatch[1].replace(/\\u0026/g, '&'), landingUrl.origin);
    const playerHtml = await this.fetcher.text(ctx, playerUrl, {
      headers: { Referer: landingUrl.href },
      queueLimit: 1,
    });

    const configMatch = playerHtml.match(/window\.CONFIG\s*=\s*(\{.*?\});<\/script>/s);
    if (!configMatch?.[1]) {
      throw new NotFoundError();
    }

    const config = JSON.parse(configMatch[1].replace(/\u00a0/g, ' ')) as {
      api?: string;
      apiToken?: string;
      streamBase?: string;
      season?: number;
      episode?: number;
    };
    if (!config.apiToken) {
      throw new NotFoundError();
    }

    let streamApiUrl: URL;
    if (config.api) {
      streamApiUrl = new URL(config.api.replace(/\\u0026/g, '&'), landingUrl.origin);
    } else if (config.streamBase && config.season !== undefined && config.episode !== undefined) {
      const tvApi = `${config.streamBase.replace(/\\u0026/g, '&')}&season=${encodeURIComponent(config.season)}&episode=${encodeURIComponent(config.episode)}&stream_urls`;
      streamApiUrl = new URL(tvApi, landingUrl.origin);
    } else {
      throw new NotFoundError();
    }
    streamApiUrl.searchParams.set('api_token', config.apiToken);

    const streamResponse = await this.fetcher.json(ctx, streamApiUrl, {
      headers: { Referer: playerUrl.href },
      queueLimit: 1,
    }) as {
      gen_token?: string;
      data?: {
        stream_urls?: string | string[];
      };
      vs?: {
        w?: number;
        wasm_url?: string;
      };
    };

    let streamUrls: string[];
    if (Array.isArray(streamResponse.data?.stream_urls)) {
      streamUrls = streamResponse.data.stream_urls;
    } else if (typeof streamResponse.data?.stream_urls === 'string' && streamResponse.vs?.wasm_url) {
      streamUrls = await this.decryptStreamUrls(ctx, streamResponse.data.stream_urls, streamResponse.vs.wasm_url);
    } else {
      throw new NotFoundError();
    }

    const titleMatch = playerHtml.match(/<title>([^<]+)<\/title>/i);

    return await Promise.all(
      streamUrls
        .filter(Boolean)
        .map(async (streamUrl) => {
          const resolved = await this.stampHostToken(ctx, new URL(streamUrl), streamResponse.gen_token, playerUrl);
          const resolvedUrl = resolved.url;
          const relayHeaders: Record<string, string> = {
            Referer: playerUrl.href,
            ...(resolved.refreshToken && { 'X-WebStreamr-Refresh-Token': resolved.refreshToken }),
          };

          return {
            url: createHlsProxyUrl(ctx.hostUrl, 'playlist', resolvedUrl, relayHeaders),
            format: Format.hls,
            label: 'VidSrc',
            meta: {
              ...meta,
              ...(titleMatch?.[1] && { title: titleMatch[1].trim() }),
              height: await guessHeightFromPlaylist(ctx, this.fetcher, resolvedUrl, { headers: { Referer: playerUrl.href } }),
            },
          };
        }),
    );
  }

  private async stampHostToken(ctx: Context, streamUrl: URL, genToken: string | undefined, refererUrl: URL): Promise<{ url: URL; refreshToken?: string }> {
    if (!genToken) {
      return { url: streamUrl };
    }

    const generateUrl = new URL('/generate.php', streamUrl.origin);
    generateUrl.searchParams.set('api_token', genToken);

    try {
      const response = await this.fetcher.text(ctx, generateUrl, {
        headers: { Referer: refererUrl.href },
        queueLimit: 1,
      });

      let token = response.trim();
      try {
        const parsed = JSON.parse(response) as { token?: string; gen_token?: string };
        token = parsed.token ?? parsed.gen_token ?? token;
      } catch {
        // Plain-text token responses are supported by the VidSrc API.
      }

      if (token) {
        streamUrl.searchParams.set('token', token);
      }
    } catch {
      // Keep the raw URL so the existing extractor error handling remains consistent.
    }

    return { url: streamUrl, refreshToken: genToken };
  }

  private async decryptStreamUrls(ctx: Context, encryptedBase64: string, wasmUrlString: string): Promise<string[]> {
    const wasmUrl = new URL(wasmUrlString);
    const response = await this.fetcher.fetch(ctx, wasmUrl, {
      responseType: 'arraybuffer',
      queueLimit: 1,
      headers: { Accept: 'application/wasm,*/*' },
    });

    const wasmBytes = response.data instanceof ArrayBuffer
      ? response.data
      : Uint8Array.from(Buffer.from(response.data)).buffer;
    const wasm = (globalThis as unknown as {
      WebAssembly: {
        instantiate: (bytes: ArrayBuffer, imports: Record<string, unknown>) => Promise<{ instance: unknown }>;
      };
    }).WebAssembly;
    const { instance } = await wasm.instantiate(wasmBytes, {});
    const exports = (instance as { exports: {
      alloc: (size: number) => number;
      decrypt: (ptr: number, size: number) => number;
      memory: { buffer: ArrayBuffer };
    }; }).exports;

    const encrypted = Buffer.from(encryptedBase64, 'base64');
    const ptr = exports.alloc(encrypted.length);
    new Uint8Array(exports.memory.buffer, ptr, encrypted.length).set(encrypted);
    const outputLength = exports.decrypt(ptr, encrypted.length);

    return new TextDecoder()
      .decode(new Uint8Array(exports.memory.buffer, ptr + 12, outputLength))
      .split('\n')
      .filter(Boolean);
  }
}
