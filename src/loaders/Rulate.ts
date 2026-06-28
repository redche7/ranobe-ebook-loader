import dayjs from 'dayjs';
import pMap from 'p-map';

import { progress } from '../stores';
import { sanitizeFilename } from '../string-utils';
import { delay, downloadImage, getElements, ImageInfoMap, loadDom, parseRuDate } from '../utils';
import { cacheGet, cacheSet } from '../cache';
import { Base, Chapter } from './Base';

type LinkInfo = { title: string, url: string };

const PLACEHOLDER_IMAGE = /\/(?:img\/placeholder|i\/(?:logo|vk|telegram)|img\/(?:tools|up-icon)|i\/download)\./i;
const SOURCE_URL_RE = /^https?:\/\/tl\.rulate\.ru\/book\/\d+\/\d+\/?$/i;
const DISCLAIMER_RE = /Все события, персонажи и субстанции|Все персонажи вымышленные|Автор не пропагандирует/i;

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

    public static get injectTarget(): HTMLElement {
        return document.querySelector('#Info .btn-toolbar-custom, #Info .btn-toolbar, #Info') as HTMLElement;
    }

    async parts(ctrl: AbortController, cache: ImageInfoMap, mapper: (v: Chapter) => Promise<Chapter>) {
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

        const chapters = this.extractChapters(bookId);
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

    private extractChapters(bookId: string): LinkInfo[] {
        const rows = Array.from(document.querySelectorAll<HTMLTableRowElement>('#Chapters tr'));
        const seen = new Set<string>();
        const chapters: LinkInfo[] = [];

        for (const row of rows) {
            const read = row.querySelector<HTMLAnchorElement>(`a.btn-info[href*="/book/${bookId}/"][href*="/ready_new"]`);
            if (!read) continue;

            const titleLink = row.querySelector<HTMLAnchorElement>(`td.t a[href*="/book/${bookId}/"][href*="/ready_new"]`);
            const url = absUrl(read.href);
            if (seen.has(url)) continue;
            seen.add(url);
            chapters.push({ title: text(titleLink) || text(read), url });
        }

        if (!chapters.length) {
            throw parserError('Не удалось найти доступные главы Rulate в #Chapters.');
        }

        return chapters;
    }

    private async loadChapter(item: LinkInfo, ctrl: AbortController, cache: ImageInfoMap): Promise<Chapter> {
        const doc = await loadDom(item.url, ctrl.signal);
        if (!doc) {
            throw parserError(`Не удалось загрузить главу Rulate:\n${item.url}`);
        }

        try {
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
            doc.open();
        }
    }

    private extractChapterContent(doc: Document, url: string) {
        const source = doc.querySelector<HTMLElement>('.content-text') || doc.querySelector<HTMLElement>('#text-container');
        if (!source) {
            throw parserError(`Не удалось извлечь текст главы Rulate (нет .content-text):\n${url}`);
        }

        const content = source.cloneNode(true) as HTMLElement;
        content.querySelectorAll('script, style, form, iframe, audio, video, .btn, .tools, .comments-block, .chapter-nav, .navbar, h1, h2').forEach(e => e.remove());

        Array.from(content.children).forEach(e => {
            if (SOURCE_URL_RE.test(text(e))) {
                e.remove();
            }
        });

        return content;
    }

    private normalizeImage(img: HTMLImageElement, base: string) {
        const raw = img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy') || '';
        if (!raw) return '';
        const url = absUrl(raw, base);
        return PLACEHOLDER_IMAGE.test(url) ? '' : url;
    }
}
