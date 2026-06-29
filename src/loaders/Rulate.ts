import dayjs from 'dayjs';
import pMap from 'p-map';

import { progress } from '../stores';
import { sanitizeFilename } from '../string-utils';
import { delay, downloadImage, getElements, ImageInfoMap, loadDom, parse, parseRuDate } from '../utils';
import { cacheGet, cacheSet } from '../cache';
import { Base, Chapter, ChapterRange, ChapterRangeSummary, LoaderOptions } from './Base';

type LinkInfo = { title: string, url: string };
type ChapterRowInfo = LinkInfo & {
    read: HTMLAnchorElement,
    titleLink: HTMLAnchorElement | null,
};

const PLACEHOLDER_IMAGE = /\/(?:img\/placeholder|i\/(?:logo|vk|telegram)|img\/(?:tools|up-icon)|i\/download)\./i;
const SOURCE_URL_RE = /^https?:\/\/tl\.rulate\.ru\/book\/\d+\/\d+\/?$/i;
const DISCLAIMER_RE = /Все события, персонажи и субстанции|Все персонажи вымышленные|Автор не пропагандирует/i;
const RENDERED_CHAPTER_TIMEOUT = 20000;
const CHAPTER_INDEX_ATTR = 'data-reb-rulate-index';

function text(e: Element | null | undefined) {
    return (e?.textContent || '').replace(/\s+/g, ' ').trim();
}

function absUrl(url: string, base = location.href) {
    try {
        return new URL(url, base).href;
    } catch {
        return url;
    }
}

function parserError(message: string) {
    return { name: 'ParseError', message };
}

function byText<T extends Element>(items: T[], re: RegExp) {
    return items.find(e => re.test(text(e)));
}

export class Rulate extends Base {

    public static readonly component = 'btn btn-info';
    public static readonly color = (a: number) => `rgba(0,85,128,${a})`;
    public static readonly supportsChapterRange = true;

    public static get injectTarget(): HTMLElement {
        return document.querySelector('#Info .btn-toolbar-custom, #Info .btn-toolbar, #Info') as HTMLElement;
    }

    public static decoratePage() {
        const bookId = location.pathname.split('/').filter(Boolean)[1];
        if (!bookId) return;

        document.querySelectorAll<HTMLElement>(`[${CHAPTER_INDEX_ATTR}]`).forEach(e => e.remove());

        const chapters = this.getDownloadableChapters(bookId);
        const width = Math.max(3, String(chapters.length).length);

        chapters.forEach((chapter, index) => {
            const marker = document.createElement('span');
            const number = index + 1;
            marker.setAttribute(CHAPTER_INDEX_ATTR, String(number));
            marker.textContent = `[${String(number).padStart(width, '0')}]`;
            marker.title = `Позиция доступной главы: ${number}`;
            marker.style.cssText = 'display:inline-block;margin-right:6px;min-width:4.5em;color:#777;font:12px/1.2 monospace;white-space:nowrap;vertical-align:baseline;';

            const target = chapter.titleLink || chapter.read;
            target.insertAdjacentElement('beforebegin', marker);
        });
    }

    public static getChapterRangeSummary(range: ChapterRange): ChapterRangeSummary | null {
        const bookId = location.pathname.split('/').filter(Boolean)[1];
        if (!bookId) return null;

        const chapters = this.getDownloadableChapters(bookId);
        const selected = this.applyRange(chapters, range);
        if (!selected.length) return null;

        const from = chapters.indexOf(selected[0]) + 1;
        const to = chapters.indexOf(selected[selected.length - 1]) + 1;
        return {
            total: chapters.length,
            from,
            to,
            count: selected.length,
            firstTitle: selected[0].title,
            lastTitle: selected[selected.length - 1].title,
        };
    }

    async parts(ctrl: AbortController, cache: ImageInfoMap, mapper: (v: Chapter) => Promise<Chapter>, options: LoaderOptions = {}) {
        const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T | null;
        const qa = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => Array.from(root.querySelectorAll(sel)) as T[];
        const meta = (name: string) => (q<HTMLMetaElement>(`meta[property="${name}"], meta[name="${name}"]`)?.content || '').trim();

        const info = q('#Info');
        if (!info) {
            throw parserError('Не удалось найти блок #Info на странице Rulate.');
        }

        const bookId = location.pathname.split('/').filter(Boolean)[1];
        if (!bookId) {
            throw parserError('Не удалось определить id книги Rulate из адреса страницы.');
        }

        this.title = this.extractBookTitle();
        this.subtitle = this.extractSubtitle(info);
        this.bookAlias = sanitizeFilename(this.title || `rulate-${bookId}`);
        this.covers = this.extractCovers(info, meta('og:image'));
        this.description = this.extractDescription(info, meta('og:description'));
        this.genres = qa<HTMLAnchorElement>('#Info a[href*="genres"]').map(a => text(a)).filter(Boolean);
        this.keywords = qa<HTMLAnchorElement>('#Info a[href*="tags"]').map(a => text(a)).filter(Boolean).join(', ');
        this.authors = this.extractAuthors(info);
        this.d = this.extractDate(info);

        const chapters = this.extractChapters(bookId, options.range);
        progress.total = chapters.length;

        return pMap(
            chapters,
            async item => {
                try {
                    const chKey = `${this.bookAlias}::${item.url}`;
                    let raw = await cacheGet<Chapter>(chKey);

                    if (!raw) {
                        await delay(500 + Math.floor(Math.random() * 200), ctrl.signal);
                        raw = await this.loadChapter(item, ctrl, cache);
                        await cacheSet(chKey, raw);
                    }

                    progress.inc();
                    return mapper ? await mapper({ ...raw }) : { ...raw };
                } catch (e) {
                    ctrl.abort();
                    throw e;
                }
            },
            { concurrency: 1 }
        );
    }

    private extractBookTitle() {
        const h1 = document.querySelector('h1');
        const raw = text(h1);
        if (raw) return raw;

        const og = document.querySelector<HTMLMetaElement>('meta[property="og:title"], meta[name="og:title"]')?.content || '';
        return og.replace(/\s*-\s*читать онлайн.*$/i, '').trim() || 'Rulate';
    }

    private extractSubtitle(info: Element) {
        const h1 = document.querySelector('h1');
        const candidates = [
            h1?.nextElementSibling,
            h1?.parentElement?.querySelector('h1 + div'),
            info.querySelector('.eng-name, .original, .subtitle')
        ];

        for (const e of candidates) {
            const v = text(e);
            if (v && v !== this.title && !/Главная\s*\/|Произведение:|Что думаете/i.test(v)) {
                return v;
            }
        }

        return '';
    }

    private extractCovers(info: Element, ogImage: string) {
        const urls = [
            ogImage,
            ...Array.from(info.querySelectorAll<HTMLImageElement>('.slick img, .images img, img[alt*="облож"], img'))
                .map(img => img.currentSrc || img.src || img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('src') || '')
        ]
            .map(url => url && absUrl(url))
            .filter(url => url && !PLACEHOLDER_IMAGE.test(url));

        const covers = Array.from(new Set(urls));
        const jpg = covers.find(s => /\.jpe?g($|\?)/i.test(s));
        return jpg ? [jpg, ...covers.filter(s => s !== jpg)] : covers;
    }

    private extractDescription(info: Element, fallback: string) {
        const toolbar = info.querySelector('.btn-toolbar-custom, .btn-toolbar');
        const candidates: Element[] = [];

        for (let e = toolbar?.nextElementSibling; e; e = e.nextElementSibling) {
            if (/^(H2|H3|FORM|TABLE)$/i.test(e.tagName)) break;
            if (e.matches('.post, .book-rows-swiper, .comments-block')) break;
            const v = text(e);
            if (v && !DISCLAIMER_RE.test(v)) {
                candidates.push(e);
            }
        }

        const description = candidates.find(e => text(e).length > 40) || candidates[0];
        if (!description) {
            return fallback || '';
        }

        const clone = description.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('script, style, button, form, iframe, .btn, .short-review').forEach(e => e.remove());
        return clone.innerHTML.trim() || fallback || '';
    }

    private extractAuthors(info: Element) {
        const links = Array.from(info.querySelectorAll<HTMLAnchorElement>('a[href*="/search?from=book"]'));
        return links.map(a => ({ name: text(a), homePage: a.href })).filter(a => a.name);
    }

    private extractDate(info: Element) {
        const labels = Array.from(info.querySelectorAll('dt'));
        const created = byText(labels, /^Создан:/i)?.nextElementSibling;
        const raw = text(created).split(', владелец')[0];
        const parsed = raw && parseRuDate(raw);
        return parsed && parsed.isValid() ? parsed : dayjs();
    }

    private extractChapters(bookId: string, range?: ChapterRange): LinkInfo[] {
        const items = Rulate.applyRange(Rulate.getDownloadableChapters(bookId), range);
        const chapters = items.map(({ title, url }) => ({ title, url }));

        if (!chapters.length) {
            throw parserError('Не удалось найти доступные главы Rulate в #Chapters.');
        }

        return chapters;
    }

    private static applyRange<T>(items: T[], range?: ChapterRange): T[] {
        if (!range) return items;

        const from = Math.max(1, range.from || 1);
        const to = Math.min(items.length, range.to || items.length);
        if (from > to) return [];

        return items.slice(from - 1, to);
    }

    private static getDownloadableChapters(bookId: string): ChapterRowInfo[] {
        const rows = Array.from(document.querySelectorAll<HTMLTableRowElement>('#Chapters tr'));
        const seen = new Set<string>();
        const chapters: ChapterRowInfo[] = [];

        for (const row of rows) {
            const read = row.querySelector<HTMLAnchorElement>(`a.btn-info[href*="/book/${bookId}/"][href*="/ready_new"]`);
            if (!read) continue;

            const titleLink = row.querySelector<HTMLAnchorElement>(`td.t a[href*="/book/${bookId}/"][href*="/ready_new"]`);
            const url = absUrl(read.href);
            if (seen.has(url)) continue;
            seen.add(url);
            chapters.push({ read, titleLink, title: text(titleLink) || text(read), url });
        }

        return chapters;
    }

    private async loadChapter(item: LinkInfo, ctrl: AbortController, cache: ImageInfoMap): Promise<Chapter> {
        let doc = await loadDom(item.url, ctrl.signal);
        if (!doc) {
            throw parserError(`Не удалось загрузить главу Rulate:\n${item.url}`);
        }

        try {
            if (!this.getChapterSource(doc)) {
                doc.open();
                doc = await this.loadRenderedChapter(item.url, ctrl.signal);
            }

            const title = text(doc.querySelector('#text-container h1')) || text(doc.querySelector('h1')) || item.title;
            const content = this.extractChapterContent(doc, item.url);

            for (const img of getElements(content, 'img')) {
                const src = this.normalizeImage(img, item.url);
                if (src) {
                    img.src = src;
                    await downloadImage(title, src, cache, ctrl);
                } else {
                    img.remove();
                }
            }

            return { title, text: content.innerHTML };
        } finally {
            doc?.open();
        }
    }

    private extractChapterContent(doc: Document, url: string) {
        const source = this.getChapterSource(doc);
        if (!source) {
            throw parserError(`Не удалось извлечь содержимое главы Rulate:\n${url}`);
        }

        const content = source.cloneNode(true) as HTMLElement;
        content.querySelectorAll('script, style, form, iframe, audio, video, .btn, .tools, .comments-block, .chapter-nav, .navbar, .reader-header, .reader-footer, h1, h2').forEach(e => e.remove());

        Array.from(content.children).forEach(e => {
            const value = text(e);
            if (
                SOURCE_URL_RE.test(value) ||
                /^(?:←|Дальше|Назад|На главную|Оглавление)(?:\s|→|$)/i.test(value) ||
                /^(?:Сказали спасибо|Обсуждение главы|Еще никто не написал|Чтобы оставлять комментарии)/i.test(value)
            ) {
                e.remove();
            }
        });

        return content;
    }

    private getChapterSource(doc: Document) {
        return doc.querySelector<HTMLElement>('.content-text')
            || doc.querySelector<HTMLElement>('#readpage .chapter')
            || doc.querySelector<HTMLElement>('[id^="scroll_chapter_"] .chapter, .scroll_chapter .chapter')
            || doc.querySelector<HTMLElement>('#text-container')
            || doc.querySelector<HTMLElement>('[id^="scroll_chapter_"], .scroll_chapter');
    }

    private async loadRenderedChapter(url: string, signal: AbortSignal) {
        if (this.sameUrl(url, location.href) && this.getChapterSource(document)) {
            return this.snapshotDocument(document);
        }

        const iframe = document.createElement('iframe');
        iframe.src = url;
        iframe.style.cssText = 'position:fixed;left:-10000px;top:-10000px;width:1px;height:1px;border:0;visibility:hidden;pointer-events:none;';
        iframe.setAttribute('aria-hidden', 'true');
        document.body.appendChild(iframe);

        return new Promise<Document>((resolve, reject) => {
            let poll = 0;
            let done = false;

            const finish = (fn: () => void) => {
                if (done) return;
                done = true;
                clearTimeout(poll);
                clearTimeout(timeout);
                signal.removeEventListener('abort', abort);
                iframe.removeEventListener('load', check);
                iframe.remove();
                fn();
            };

            const abort = () => finish(() => reject({ name: 'AbortError' }));
            const timeout = setTimeout(() => {
                finish(() => reject(parserError(`Не удалось дождаться отрисовки главы Rulate:\n${url}`)));
            }, RENDERED_CHAPTER_TIMEOUT);

            const check = () => {
                clearTimeout(poll);
                if (done) return;

                try {
                    const doc = iframe.contentDocument;
                    if (doc && doc.readyState !== 'loading' && this.getChapterSource(doc)) {
                        finish(() => resolve(this.snapshotDocument(doc)));
                        return;
                    }
                } catch {
                    // Access can briefly fail while the iframe is navigating.
                }

                poll = window.setTimeout(check, 250);
            };

            if (signal.aborted) {
                abort();
            } else {
                signal.addEventListener('abort', abort, { once: true });
                iframe.addEventListener('load', check);
                check();
            }
        });
    }

    private snapshotDocument(doc: Document) {
        return parse(`<!doctype html>${doc.documentElement.outerHTML}`);
    }

    private sameUrl(a: string, b: string) {
        try {
            const left = new URL(a, location.href);
            const right = new URL(b, location.href);
            left.hash = '';
            right.hash = '';
            return left.href === right.href;
        } catch {
            return a === b;
        }
    }

    private normalizeImage(img: HTMLImageElement, base: string) {
        const raw = img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy') || '';
        if (!raw) return '';
        const url = absUrl(raw, base);
        return PLACEHOLDER_IMAGE.test(url) ? '' : url;
    }
}
