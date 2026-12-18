import {i18n as i18next} from "i18next";
import {merge, trim} from "lodash-es";
import {Browser, LaunchOptions, Page, TimeoutError} from "puppeteer-core";
import puppeteer from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";

import {isDev} from "../common/Helpers";
import {createLogger} from "../common/Logger";
import {MultiMatchAction} from "../common/Media";
import {GetYoutubeParams, GetYoutubeResult} from "../common/Messaging";
import puppeteerOptions, {UserAgent} from "../common/PuppeteerOptions";
import {IReporter, ProgressInfo, Reporter} from "../common/Reporter";
import {YoutubeArtist} from "../common/Youtube";
import {MessageHandlerParams} from "../messaging/MessageChannel";
import {clearInput, navigateToPage, resolveValidYoutubePlaylistUrl, setCookies} from "./Helpers";
import {
    AlbumFilterSelector, AlbumLinkSelector, AlbumLinkSelectorFiltered, AlbumsDirectLinkSelector,
    AlbumsHrefSelector, getYtMusicAlbumLinkSelectorFilteredByDate,
    getYtMusicAlbumsDirectLinkSelectorFilteredByDate,
    getYtMusicSearchResultsArtistsContainsSelector, getYtMusicSearchResultsArtistsSelector,
    getYtMusicSingleLinkSelectorFilteredByDate, getYtMusicSinglesDirectLinkSelectorFilteredByDate,
    SingleFilterSelector, SingleLinkSelector, SingleLinkSelectorFiltered, SinglesDirectLinkSelector,
    SinglesHrefSelector, YtMusicArtistBestResultLinkSelector, YtMusicArtistRelativeLinkSelector,
    YtMusicArtistRelativeNameSelector, YtMusicArtistRelativeThumbnailSelector,
    YtMusicArtistsChipSelector, YtMusicSearchInputSelector, YtMusicSearchResultsArtistsLinkSelector
} from "./Selectors";

let page: Page;
let browser: Browser;
let reporter: IReporter<GetYoutubeResult>;

const logger = createLogger({
    level: isDev() ? "debug" : "warn",
    logFile: true,
    logFilePath: "browser.log",
    meta: {component: "YoutubeArtists"},
});

puppeteer.use(StealthPlugin());

export const execute = async (parameters: MessageHandlerParams) => {
    const {params, options, i18n, onUpdate, onPause, signal} = parameters;
    const abortPromise = new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
    });

    try {
        await Promise.race([
            run(params, options, i18n, onUpdate, onPause),
            abortPromise,
        ]);
    } catch (error: any) {
        const result: GetYoutubeResult = {errors: [], warnings: [], values: [], sources: params.values};
        
        if (error.message === "aborted") {
            logger.debug("Execution aborted");
            throw error;
        } else if (error instanceof TimeoutError) {
            logger.debug("Timeout error occurred: " + error.message);
            result.errors.push({title: i18n.t("exceptionTimeout"), description: i18n.t("exceptionTimeoutText")});
        } else {
            if (error.message === "Navigating frame was detached") {
                result.warnings.push({title: i18n.t("exceptionGetYoutubeUrls"), description: i18n.t("exceptionGetYoutubeUrlsText", {error: error.name})});
            } else {
                result.errors.push({title: i18n.t("exceptionGetYoutubeUrls"), description: i18n.t("exceptionGetYoutubeUrlsText", {error: error.name})});
            }
            logger.error("Error occurred during execution: " + error.stack);
        }
        
        reporter.finish("done", result);
    } finally {
        await closeResources();
    }
};

const run = async (
    params: GetYoutubeParams,
    options: LaunchOptions,
    i18n: i18next,
    onUpdate: (data: ProgressInfo<GetYoutubeResult>) => void,
    onPause?: (data: YoutubeArtist[]) => Promise<YoutubeArtist>
) => {
    const result: GetYoutubeResult = {errors: [], warnings: [], values: [], sources: params.values};
    await i18n.changeLanguage(params.lang);
    
    reporter = new Reporter(onUpdate);
    reporter.start(i18n.t("starting"));
    browser = await puppeteer.launch(merge(puppeteerOptions, options));
    page = await browser.newPage();

    await page.setUserAgent(UserAgent);
    await setCookies(page);
    logger.debug("Navigating to page: " + params.url);
    await navigateToPage(params.url, page);
    
    const process = async (artist: string) => {
        const results: string[] = [];
        const artistChannelUrl = await getArtistUrl(params, artist, onPause);

        logger.debug("Navigating to page: " + artistChannelUrl);
        await navigateToPage(artistChannelUrl, page);
        // await page.waitForNetworkIdle();
        if (params.options?.downloadAlbums) {
            const albums = await getAlbums(params);
            results.push(...albums);
        }

        if (params.options?.downloadSinglesAndEps) {
            logger.debug("Navigating to page: " + artistChannelUrl);
            await navigateToPage(artistChannelUrl, page);
            // await page.waitForNetworkIdle();
            
            const singles = await getSingles(params);
            results.push(...singles);
        }
        
        logger.debug(`Found ${results.length} albums/singles for artist ${artist}`);
        return results;
    };

    for (const a of params.values) {
        result.values.push(...await process(trim(a)));
    }
    
    reporter.finish("done", result);
};

const getArtistUrl = async (params: GetYoutubeParams, artist: string, onPause?: (data: YoutubeArtist[]) => Promise<YoutubeArtist>): Promise<string> => {
    try {
        const searchInput = await page.waitForSelector(`::-p-xpath(${YtMusicSearchInputSelector})`, {timeout: 1000});
        const channelUrlRegex = /^https?:\/\/.*channel/i;

        if (channelUrlRegex.test(artist)) {
            return artist;
        } else {
            await clearInput(searchInput, page);
            await searchInput.type(artist);

            page.keyboard.press("Enter");
            // await page.waitForNetworkIdle();
        }

        const artistsChip = await page.waitForSelector(`::-p-xpath(${YtMusicArtistsChipSelector})`, {visible: true, timeout: 1000});

        artistsChip.click();
        await page.waitForNetworkIdle();
        await page.waitForSelector(`::-p-xpath(${YtMusicSearchResultsArtistsLinkSelector})`, {timeout: 1000});
        
        const artistsElements = await page.$$(`::-p-xpath(${getYtMusicSearchResultsArtistsSelector(artist)})`);

        if (artistsElements.length === 0) {
            const foundArtists: YoutubeArtist[] = [];
            const artistsElements = await page.$$(`::-p-xpath(${getYtMusicSearchResultsArtistsContainsSelector(artist)})`);
            
            for (const artistEl of artistsElements) {
                const artistThumbnailElement = await artistEl.$$(`::-p-xpath(${YtMusicArtistRelativeThumbnailSelector})`);
                const artistNameElement = await artistEl.$$(`::-p-xpath(${YtMusicArtistRelativeNameSelector})`);
                const artistLinkElement = await artistEl.$$(`::-p-xpath(${YtMusicArtistRelativeLinkSelector})`);
                
                foundArtists.push({
                    name: await artistNameElement[0].evaluate((el) => el.textContent),
                    thumbnail: await artistThumbnailElement[0].evaluate((el) => el.getAttribute("src")),
                    url: `${params.url}/${await artistLinkElement[0].evaluate((el) => el.getAttribute("href"))}`
                });
            }
            logger.debug("No matching artist found for: " + artist);
            const selectedArtist = await onPause(foundArtists);
            
            return selectedArtist.url;
        } else if (params.options?.multiMatchAction === MultiMatchAction.UseFirst || artistsElements.length === 1) {
            const artistsLinksElements = await page.$$(`::-p-xpath(${YtMusicSearchResultsArtistsLinkSelector})`);
            const artistEl = artistsLinksElements[0];
            const artistChannelUrl = await artistEl.evaluate((el) => el.getAttribute("href"));

            logger.debug("Found single artist matching for: " + artist);
            return `${params.url}/${artistChannelUrl}`;
        } else if (artistsElements.length > 1) {
            const foundArtists: YoutubeArtist[] = [];
            const artistsElements = await page.$$(`::-p-xpath(${getYtMusicSearchResultsArtistsSelector(artist)})`);
            
            for (const artistEl of artistsElements) {
                const artistThumbnailElement = await artistEl.$$(`::-p-xpath(${YtMusicArtistRelativeThumbnailSelector})`);
                const artistNameElement = await artistEl.$$(`::-p-xpath(${YtMusicArtistRelativeNameSelector})`);
                const artistLinkElement = await artistEl.$$(`::-p-xpath(${YtMusicArtistRelativeLinkSelector})`);

                foundArtists.push({
                    name: await artistNameElement[0].evaluate((el) => el.textContent),
                    thumbnail: await artistThumbnailElement[0].evaluate((el) => el.getAttribute("src")),
                    url: `${params.url}/${await artistLinkElement[0].evaluate((el) => el.getAttribute("href"))}`
                });
            }
            logger.debug("Found multiple artists matching for: " + artist);
            const selectedArtist = await onPause(foundArtists);
            
            return selectedArtist.url;
        }
    } catch (error) {
        const artistThumbnail = await page.waitForSelector(`::-p-xpath(${YtMusicArtistBestResultLinkSelector})`, {visible: true, timeout: 1000});
        const artistChannelUrl = await artistThumbnail.evaluate((el) => el.getAttribute("href"));
        
        return `${params.url}/${artistChannelUrl}`;
    }
};

const getAlbums = async (params: GetYoutubeParams): Promise<string[]> => {
    const results: string[] = [];
    const {fromYear, untilYear} = params.options;

    try {
        const element = await page.waitForSelector(`::-p-xpath(${AlbumsHrefSelector})`, {timeout: 1000});
        const albumsUrl = await element.evaluate((el) => el.getAttribute("href"));

        if (albumsUrl) {
            logger.debug("Navigating to page: " + `${params.url}/${albumsUrl}`);
            await navigateToPage(`${params.url}/${albumsUrl}`, page);
        }

        try {
            const albumFilterButton = await page.waitForSelector(`::-p-xpath(${AlbumFilterSelector})`, {timeout: 1000});
        
            albumFilterButton.click();
            // await page.waitForNetworkIdle();
            
        } catch (e) {
            logger.debug("Albums already filtered");
        } finally {
            const selector =  (fromYear || untilYear) ? albumsUrl ? getYtMusicAlbumsDirectLinkSelectorFilteredByDate(fromYear, untilYear) : getYtMusicAlbumLinkSelectorFilteredByDate(fromYear, untilYear) : albumsUrl ? AlbumLinkSelectorFiltered : AlbumLinkSelector;
            const items = await page.$$eval(`xpath/${selector}`, (elements) => elements.map((el) => el.getAttribute("href")));

            for (const item of items) {
                results.push(await resolveValidYoutubePlaylistUrl(`${params.url}/${item}`, page, logger));
            }

            // eslint-disable-next-line no-unsafe-finally
            return results;
        }
    } catch (error) {
        const selector =  (fromYear || untilYear) ? getYtMusicAlbumsDirectLinkSelectorFilteredByDate(fromYear, untilYear) : AlbumsDirectLinkSelector;
        const albums = await page.$$eval(`xpath/${selector}`, (elements) => elements.map((el) => el.getAttribute("href")));

        for (const item of albums) {
            results.push(await resolveValidYoutubePlaylistUrl(`${params.url}/${item}`, page, logger));
        }

        return results;
    }
};

const getSingles = async (params: GetYoutubeParams): Promise<string[]> => {
    const results: string[] = [];
    const {fromYear, untilYear} = params.options;
    
    try {
        const element = await page.waitForSelector(`::-p-xpath(${SinglesHrefSelector})`, {timeout: 1000});
        const singlesUrl = await element.evaluate((el) => el.getAttribute("href"));

        if (singlesUrl) {
            logger.debug("Navigating to page: " + `${params.url}/${singlesUrl}`);
            await navigateToPage(`${params.url}/${singlesUrl}`, page);
        }

        try {
            const singleFilterButton = await page.waitForSelector(`::-p-xpath(${SingleFilterSelector})`, {timeout: 1000});
        
            singleFilterButton.click();
            // await page.waitForNetworkIdle();
            
        } catch (e) {
            logger.debug("Singles already filtered");
        } finally {
            const selector =  (fromYear || untilYear) ? singlesUrl ? getYtMusicSinglesDirectLinkSelectorFilteredByDate(fromYear, untilYear) : getYtMusicSingleLinkSelectorFilteredByDate(fromYear, untilYear) : singlesUrl ? SingleLinkSelectorFiltered : SingleLinkSelector;
            const items = await page.$$eval(`xpath/${selector}`, (elements) => elements.map((el) => el.getAttribute("href")));
            
            for (const item of items) {
                results.push(await resolveValidYoutubePlaylistUrl(`${params.url}/${item}`, page, logger));
            }

            // eslint-disable-next-line no-unsafe-finally
            return results;
        }
    } catch (error) {
        const selector =  (fromYear || untilYear) ? getYtMusicSinglesDirectLinkSelectorFilteredByDate(fromYear, untilYear) : SinglesDirectLinkSelector;
        const singles = await page.$$eval(`xpath/${selector}`, (elements) => elements.map((el) => el.getAttribute("href")));
        
        for (const item of singles) {
            results.push(await resolveValidYoutubePlaylistUrl(`${params.url}/${item}`, page, logger));
        }

        return results;
    }
};

const closeResources = async () => {
    if (page) await page.close();
    if (browser) await browser.close();
};

export default execute;
