import bytes from 'bytes';
import * as cheerio from 'cheerio';
import { NotFoundError } from '../error';
import { Context, Format, InternalUrlResult, Meta } from '../types';
import { findCountryCodes, findHeight } from '../utils';
import { Extractor } from './Extractor';

export class HubCloud extends Extractor {
  public readonly id = 'hubcloud';

  public readonly label = 'HubCloud';

  // FSL and direct download links expire after a few hours, lazy extraction re-resolves on playback.
  // "10Gbps" links are not used: they resolve to Google download URLs which ignore Range requests and do not play in Stremio.
  public override readonly ttl: number = 3600000; // 1h

  public override readonly cacheVersion = 9;

  public supports(_ctx: Context, url: URL): boolean {
    return null !== url.host.match(/hubcloud/);
  }

  protected async extractInternal(ctx: Context, url: URL, meta: Meta): Promise<InternalUrlResult[]> {
    const headers = { Referer: meta.referer ?? url.href };

    const redirectHtml = await this.fetcher.text(ctx, url, { headers });
    let linksUrl: URL | undefined;

    // Older HubCloud pages redirect through an inline script or hubcloud.php link.
    const redirectUrlMatch = redirectHtml.match(/var url ?= ?'(.*?)'/)
      ?? redirectHtml.match(/href="(https?:\/\/[^"]+\/hubcloud\.php\?[^"]+)"/);
    if (redirectUrlMatch?.[1]) {
      linksUrl = new URL(redirectUrlMatch[1], url.origin);
    }

    // New HubCloud pages require opening /box/<id>?t=<token> to generate the download page.
    if (!linksUrl) {
      const boxMatch = redirectHtml.match(/href="([^"]*\/box\/[^"?]+\?t=[^"]+)"/);
      if (boxMatch?.[1]) {
        linksUrl = new URL(boxMatch[1].replace(/&amp;/g, '&'), url.origin);
        linksUrl.searchParams.set('go', `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);
      }
    }

    if (!linksUrl) {
      throw new NotFoundError();
    }

    const linksHtml = await this.fetcher.text(ctx, linksUrl, { headers: { Referer: url.href } });
    const $ = cheerio.load(linksHtml);

    const title = $('title').text().trim();
    const countryCodes = [...new Set([...meta.countryCodes ?? [], ...findCountryCodes(title)])];
    const height = meta.height ?? findHeight(title);

    const pixelServerUrlResults = await Promise.all(
      $('a')
        .filter((_i, el) => $(el).text().includes('PixelServer'))
        .map((_i, el) => $(el).attr('href') as string)
        .toArray()
        .map(async (href): Promise<InternalUrlResult | undefined> => {
          const userUrl = new URL(href.replace('/api/file/', '/u/'));
          if (/^pixeldrain\.dev$/.test(userUrl.hostname)) {
            const pixelHosts = ['de01', 'de02', 'de03', 'ny01', 'ny02', 'pdx03', 'pdx04', 'sg01', 'sg02', 'sg03', 'sg04', 'sg05', 'sg06', 'sg07'];
            userUrl.hostname = `${pixelHosts[Math.floor(Math.random() * pixelHosts.length)]}.pixeldrain.dev`;
          }
          const url = new URL(userUrl.href.replace('/u/', '/api/file/'));

          // HubCloud keeps listing pixeldrain files after they were deleted, which then 404 on playback
          let info: { size: number; name?: string } | undefined;
          try {
            info = await this.fetcher.json(ctx, new URL(`${url.origin}${url.pathname}/info`), { headers: { Referer: userUrl.href } }) as { size: number; name?: string };
          } catch (error) {
            if (error instanceof NotFoundError) {
              return undefined;
            }

            throw error;
          }

          url.searchParams.set('download', '');

          return {
            url,
            format: Format.unknown,
            label: `${this.label} (PixelServer)`,
            meta: {
              ...meta,
              bytes: info?.size,
              extractorId: `${this.id}_pixelserver`,
              extractorPriority: 0,
              countryCodes,
              height,
              title,
            },
            requestHeaders: { Referer: userUrl.href },
          };
        }),
    );

    // "Download File" links point to Cloudflare workers serving the file from Google Drive.
    // HubCloud keeps listing them after the Drive file was deleted, they then fail on playback.
    const downloadUrlResults = await Promise.all(
      $('a')
        .filter((_i, el) => {
          const text = $(el).text();
          const href = $(el).attr('href');

          if (!href || !text.includes('Download')) {
            return false;
          }

          const host = new URL(href, url).host;
          return !/hubcloud|telegram/.test(host);
        })
        .map((_i, el) => new URL($(el).attr('href') as string, url))
        .toArray()
        .map(async (downloadUrl): Promise<InternalUrlResult | undefined> => {
          try {
            // the size limit also drops servers ignoring Range requests, Stremio cannot play from those
            await this.fetcher.fetch(ctx, downloadUrl, { headers: { Range: 'bytes=0-0' }, maxContentLength: 1024, timeout: 5000 });
          } catch {
            return undefined;
          }

          return {
            url: downloadUrl,
            format: Format.unknown,
            label: `${this.label} (Download)`,
            meta: {
              ...meta,
              bytes: bytes.parse($('#size').text()) as number,
              extractorId: `${this.id}_download`,
              extractorPriority: 0,
              countryCodes,
              height,
              title,
              unreliable: true,
            },
          };
        }),
    );

    const fslUrls = $('a')
      .filter((_i, el) => {
        const text = $(el).text();

        return text.includes('FSL') && !text.includes('FSLv2');
      })
      .map((_i, el) => new URL($(el).attr('href') as string))
      .toArray()
      .filter(url => !this.isExpiredPresignedUrl(url));

    const fslv2Urls = $('a')
      .filter((_i, el) => $(el).text().includes('FSLv2'))
      .map((_i, el) => new URL($(el).attr('href') as string))
      .toArray()
      .filter(url => !this.isExpiredPresignedUrl(url));

    // the same file sits on R2 buckets of very different speed, some are throttled to ~2 Mbps and buffer constantly
    const probeSpeed = async (url: URL): Promise<Meta> => await this.fetcher.isSlowDownload(ctx, url) ? { slow: true } : {};
    const [fslSpeedMeta, fslv2SpeedMeta] = await Promise.all([
      Promise.all(fslUrls.map(probeSpeed)),
      Promise.all(fslv2Urls.map(probeSpeed)),
    ]);

    return [
      ...fslUrls.map((url, index): InternalUrlResult => ({
        url,
        format: Format.unknown,
        label: `${this.label} (FSL)`,
        meta: {
          ...meta,
          bytes: bytes.parse($('#size').text()) as number,
          extractorId: `${this.id}_fsl`,
          countryCodes,
          height,
          title,
          // FSL buckets are often throttled to a few hundred KB/s, prefer FSLv2 of the same file
          extractorPriority: -1,
          ...fslSpeedMeta[index],
        },
      })),
      ...fslv2Urls.map((url, index): InternalUrlResult => ({
        url,
        format: Format.unknown,
        label: `${this.label} (FSLv2)`,
        meta: {
          ...meta,
          bytes: bytes.parse($('#size').text()) as number,
          extractorId: `${this.id}_fslv2`,
          extractorPriority: 0,
          countryCodes,
          height,
          title,
          ...fslv2SpeedMeta[index],
        },
      })),
      ...downloadUrlResults.filter(urlResult => urlResult !== undefined),
      ...pixelServerUrlResults.filter(urlResult => urlResult !== undefined),
    ];
  };

  /** HubCloud keeps serving presigned R2 links after they expired, those fail with 403 on playback. */
  private isExpiredPresignedUrl(url: URL): boolean {
    const date = url.searchParams.get('X-Amz-Date');
    const expires = Number(url.searchParams.get('X-Amz-Expires'));
    const match = date?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
    if (!match || !expires) {
      return false;
    }

    const [, year, month, day, hour, minute, second] = match.map(Number) as number[];
    const expiresAt = Date.UTC(year as number, (month as number) - 1, day, hour, minute, second) + expires * 1000;

    // keep a margin so links do not expire right after being handed out
    return expiresAt - 1800000 < Date.now();
  }
}
