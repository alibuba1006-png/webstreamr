import { NotFoundError } from '../error';
import { Context, CountryCode, Format, InternalUrlResult, Meta } from '../types';
import { CustomRequestConfig, guessHeightFromPlaylist, hasMultiEnabled, iso639FromCountryCode } from '../utils';
import { Extractor } from './Extractor';

export class VixSrc extends Extractor {
  public readonly id = 'vixsrc';

  public readonly label = 'VixSrc';

  public override readonly ttl: number = 21600000; // 6h

  public override readonly cacheVersion = 3;

  public supports(_ctx: Context, url: URL): boolean {
    return null !== url.host.match(/vixsrc/);
  }

  protected async extractInternal(ctx: Context, url: URL, meta: Meta): Promise<InternalUrlResult[]> {
    const headers = { Referer: url.href };

    // VixSrc now resolves /movie/<tmdb> and /tv/<tmdb>/<season>/<episode>
    // through /api first, then sends the browser to an embed URL.
    const apiUrl = new URL(`/api${url.pathname}`, url.origin);
    const apiResponse = await this.fetcher.json(ctx, apiUrl, { headers }) as { src?: string } | null;
    if (apiResponse?.src) {
      const embedUrl = new URL(apiResponse.src.replace(/&amp;/g, '&'), url.origin);
      const embedHtml = await this.fetcher.text(ctx, embedUrl, { headers: { Referer: url.href } });
      const parsedEmbed = this.parseEmbedHtml(embedHtml);
      if (parsedEmbed) {
        url = embedUrl;
        return await this.resolvePlaylist(ctx, parsedEmbed, url, meta);
      }
    }

    const html = await this.fetcher.text(ctx, url);

    const tokenMatch = html.match(/['"]token['"]: ?['"](.*?)['"]/);
    const expiresMatch = html.match(/['"]expires['"]: ?['"](.*?)['"]/);
    const urlMatch = html.match(/url: ?['"](.*?)['"]/);
    if (!tokenMatch || !expiresMatch || !urlMatch) {
      throw new NotFoundError();
    }

    return await this.resolvePlaylist(ctx, {
      token: tokenMatch[1] as string,
      expires: expiresMatch[1] as string,
      baseUrl: urlMatch[1] as string,
    }, url, meta);
  };

  private parseEmbedHtml(html: string): { token: string; expires: string; baseUrl: string } | undefined {
    const tokenMatch = html.match(/['"]token['"]: ?['"](.*?)['"]/);
    const expiresMatch = html.match(/['"]expires['"]: ?['"](.*?)['"]/);
    const urlMatch = html.match(/url: ?['"](.*?)['"]/);

    if (!tokenMatch || !expiresMatch || !urlMatch) {
      return undefined;
    }

    return {
      token: tokenMatch[1] as string,
      expires: expiresMatch[1] as string,
      baseUrl: urlMatch[1] as string,
    };
  }

  private async resolvePlaylist(ctx: Context, parsed: { token: string; expires: string; baseUrl: string }, url: URL, meta: Meta): Promise<InternalUrlResult[]> {
    const headers = { Referer: url.href };
    const baseUrl = new URL(parsed.baseUrl);
    const playlistUrl = new URL(`${baseUrl.origin}${baseUrl.pathname}.m3u8?${baseUrl.searchParams}`);
    playlistUrl.searchParams.append('token', parsed.token);
    playlistUrl.searchParams.append('expires', parsed.expires);
    playlistUrl.searchParams.append('h', '1');

    const countryCodes = meta.countryCodes ?? [CountryCode.multi, ...(await this.determineCountryCodesFromPlaylist(ctx, playlistUrl, { headers }))];

    if (!hasMultiEnabled(ctx.config) && !countryCodes.some(countryCode => countryCode in ctx.config)) {
      return [];
    }

    return [
      {
        url: playlistUrl,
        format: Format.hls,
        meta: {
          ...meta,
          countryCodes,
          height: meta.height ?? await guessHeightFromPlaylist(ctx, this.fetcher, playlistUrl, { headers }),
        },
      },
    ];
  };

  private async determineCountryCodesFromPlaylist(ctx: Context, playlistUrl: URL, init?: CustomRequestConfig): Promise<CountryCode[]> {
    const playlist = await this.fetcher.text(ctx, playlistUrl, init);

    const countryCodes: CountryCode[] = [];

    (Object.keys(CountryCode) as CountryCode[]).forEach((countryCode) => {
      const iso639 = iso639FromCountryCode(countryCode);

      if (!countryCodes.includes(countryCode) && (new RegExp(`#EXT-X-MEDIA:TYPE=AUDIO.*LANGUAGE="${iso639}"`)).test(playlist)) {
        countryCodes.push(countryCode);
      }
    });

    return countryCodes;
  }
}
