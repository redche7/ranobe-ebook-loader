import dayjs from 'dayjs';
import pMap from 'p-map';

import { progress } from '../stores';
import { sanitizeFilename } from '../string-utils';
import { delay, downloadImage, getElements, ImageInfoMap, parse } from '../utils';
import { cacheGet, cacheSet } from '../cache';
import { Base, Chapter } from './Base';

type LinkInfo = { title: string, url: string };
type ApiChapter = {
    name?: string;
    number: string | number;
    volume: string | number;
    branches?: ApiBranch[];
};
type ApiBranch = { branch_id?: string | number, moderation?: unknown };
type ApiChapterList = { baseUrl: string, chapters: ApiChapter[] };
type ApiAttachment = { filename?: string, name?: string, url?: string };
type ApiChapterData = { name?: string, content?: unknown, attachments?: ApiAttachment[] };
type ApiRelation = {
    related_type?: { label?: string };
    media?: {
        model?: string;
        slug_url?: string;
    };
};

const RENDER_TIMEOUT = 45000;
const SHOW_MORE_TEXT = 'Показать ещё...';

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

async function fetchJson<T>(url: string, signal: AbortSignal): Promise<T> {
    const resp = await fetch(url, {
        credentials: 'include',
        signal,
        headers: { 'x-requested-with': 'XMLHttpRequest' }
    });
    if (resp.status >= 400) {
        throw { name: resp.statusText || 'HttpError', message: `${resp.status}: ${url}` };
    }
    return resp.json();
}

export class Ranobelib extends Base {
    public static readonly spa = true;
    public static readonly component = 'btn is-filled variant-primary';
    public static readonly color = (a: number) => `rgba(79,135,255,${a})`;

    public static get injectTarget(): HTMLElement {
        const read = document.querySelector<HTMLAnchorElement>('a[href*="/read/"]');
        if (!read || !/^\/ru\/book\//.test(location.pathname)) return null;
        return read.parentElement || read;
    }

    async parts(ctrl: AbortController, cache: ImageInfoMap, mapper: (v: Chapter) => Promise<Chapter>) {
        this.extractBookInfo(document);

        const listKey = `${this.bookAlias}::api-list-v5`;
        let chapters = await cacheGet<LinkInfo[]>(listKey);
        if (!chapters?.length) {
            chapters = [];
            try {
                chapters = await this.loadApiChapters(ctrl.signal);
            } catch (e) {
                if (e?.name === 'AbortError') throw e;
                console.warn('Ranobelib API chapter list failed, falling back to rendered chapters page', e);
            }

            if (!chapters.length) {
                const doc = await this.loadRenderedDocument(this.chaptersUrl(), ctrl.signal, d => this.extractChapters(d).length > 0);
                chapters = this.extractChapters(doc);
                doc.open();
            }

            if (!chapters.length) {
                throw parserError('Не удалось найти доступные главы Ranobelib.');
            }

            await cacheSet(listKey, chapters);
        }

        progress.total = chapters.length;

        return pMap(
            chapters,
            async item => {
                try {
                    const chKey = `${this.bookAlias}::chapter-v2::${item.url}`;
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

    private extractBookInfo(doc: Document) {
        const title = text(doc.querySelector('h1')) || 'Ranobelib';
        const alias = this.bookSlugFromUrl(location.href) || sanitizeFilename(title);

        this.bookAlias = sanitizeFilename(alias);
        this.title = title;
        this.subtitle = text(doc.querySelector('h2'));
        this.covers = this.extractCovers(doc);
        this.description = this.extractDescription(doc);
        this.genres = Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href*="/catalog?genres"]')).map(a => text(a)).filter(Boolean);
        this.keywords = '';
        this.lang = '';
        this.authors = Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href*="/people/"]')).map(a => ({ name: text(a), homePage: a.href })).filter(a => a.name);
        this.d = dayjs();
    }

    private extractCovers(doc: Document) {
        const covers = Array.from(doc.querySelectorAll<HTMLImageElement>('img'))
            .map(img => img.currentSrc || img.src || img.getAttribute('data-src') || img.getAttribute('src') || '')
            .map(url => url && absUrl(url))
            .filter(url => /cover\.cdnlibs\.org\/uploads\/cover\//i.test(url));

        const full = covers.filter(url => !/_thumb\.|_\d+x\d+\./i.test(url));
        return Array.from(new Set(full.length ? full : covers));
    }

    private extractDescription(doc: Document) {
        const source = doc.querySelector<HTMLElement>('.media-content .node-doc.text-content, .node-doc.text-content');
        if (!source) return '';

        const clone = source.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('script, style, button, form, iframe').forEach(e => e.remove());
        return clone.innerHTML.trim();
    }

    private chaptersUrl() {
        const url = new URL(location.href);
        url.search = '?section=chapters';
        url.hash = '';
        return url.href;
    }

    private async loadApiChapters(signal: AbortSignal): Promise<LinkInfo[]> {
        const { baseUrl, chapters } = await this.fetchApiChapterList(signal);
        const branch = this.chooseBranch(chapters);

        return chapters
            .map(chapter => {
                const branchId = this.branchId(chapter, branch);
                const params = new URLSearchParams({
                    volume: String(chapter.volume),
                    number: String(chapter.number),
                    branch_id: String(branchId)
                });
                const title = textValue(chapter.name) || `Глава ${chapter.number}`;
                return {
                    title,
                    url: `${baseUrl}/chapter?${params}`
                };
            })
            .filter(Boolean) as LinkInfo[];
    }

    private async fetchApiChapterList(signal: AbortSignal): Promise<ApiChapterList> {
        let lastError: any = null;
        let reachableBaseUrl = '';
        for (const baseUrl of this.apiBaseCandidates()) {
            try {
                const data = await fetchJson<{ data?: ApiChapter[] }>(`${baseUrl}/chapters`, signal);
                const chapters = data.data || [];
                reachableBaseUrl = baseUrl;
                if (chapters.length) {
                    return { baseUrl, chapters };
                }
            } catch (e) {
                lastError = e;
            }
        }

        const related = await this.fetchRelatedChapterList(signal);
        if (related) return related;

        if (lastError && !reachableBaseUrl) throw lastError;
        return { baseUrl: reachableBaseUrl || this.apiBaseCandidates()[0], chapters: [] };
    }

    private async fetchRelatedChapterList(signal: AbortSignal): Promise<ApiChapterList | null> {
        const relations = await this.fetchRelations(signal);
        const candidates = relations
            .filter(relation => relation.media?.model === 'manga' && relation.media.slug_url && /перезапуск|reboot/i.test(textValue(relation.related_type?.label)))
            .map(relation => relation.media!.slug_url!);

        for (const slug of candidates) {
            const baseUrl = `https://api.cdnlibs.org/api/manga/${slug}`;
            try {
                const data = await fetchJson<{ data?: ApiChapter[] }>(`${baseUrl}/chapters`, signal);
                const chapters = data.data || [];
                if (chapters.length) {
                    console.warn(`Ranobelib chapters list is empty, using related title: ${slug}`);
                    return { baseUrl, chapters };
                }
            } catch (e) {
                if (e?.name === 'AbortError') throw e;
            }
        }

        return null;
    }

    private async fetchRelations(signal: AbortSignal): Promise<ApiRelation[]> {
        for (const baseUrl of this.apiBaseCandidates()) {
            try {
                const data = await fetchJson<{ data?: ApiRelation[] }>(`${baseUrl}/relations`, signal);
                return data.data || [];
            } catch (e) {
                if (e?.name === 'AbortError') throw e;
            }
        }
        return [];
    }

    private chooseBranch(chapters: ApiChapter[]) {
        const counts = new Map<string | number, number>();
        for (const chapter of chapters) {
            for (const branch of chapter.branches || []) {
                if (branch.branch_id === null || branch.branch_id === undefined) continue;
                const id = branch.branch_id;
                counts.set(id, (counts.get(id) || 0) + 1);
            }
        }

        let best: string | number = 0;
        let count = -1;
        counts.forEach((value, key) => {
            if (value > count) {
                best = key;
                count = value;
            }
        });
        return typeof best === 'number' ? best : 0;
    }

    private branchId(chapter: ApiChapter, preferred: string | number) {
        const selected = (chapter.branches || []).find(branch => branch.branch_id === preferred);
        const id = selected?.branch_id ?? preferred;
        return typeof id === 'number' ? id : 0;
    }

    private extractChapters(doc: Document): LinkInfo[] {
        const links = Array.from(doc.querySelectorAll<HTMLAnchorElement>('.media-chapters a[href*="/read/"]'));
        const seen = new Set<string>();
        const chapters: LinkInfo[] = [];

        for (const a of links) {
            const title = text(a);
            const url = absUrl(a.href);
            if (!title || !/\/read\//.test(url) || seen.has(url)) continue;
            seen.add(url);
            chapters.push({ title, url });
        }

        return chapters.reverse();
    }

    private async loadChapter(item: LinkInfo, ctrl: AbortController, cache: ImageInfoMap): Promise<Chapter> {
        if (this.isApiChapterUrl(item.url)) {
            return this.loadApiChapter(item, ctrl, cache);
        }

        const doc = await this.loadRenderedDocument(item.url, ctrl.signal, d => !!this.getChapterContent(d));
        try {
            const title = text(doc.querySelector('h1')) || item.title;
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

    private async loadApiChapter(item: LinkInfo, ctrl: AbortController, cache: ImageInfoMap): Promise<Chapter> {
        const data = await fetchJson<{ data?: ApiChapterData }>(item.url, ctrl.signal);
        const title = textValue(data.data?.name) || item.title;
        const raw = this.renderApiContent(data.data?.content) + this.renderApiAttachments(data.data?.attachments);
        const doc = parse(`<div id="ranobelib-chapter">${raw}</div>`);

        try {
            const content = doc.getElementById('ranobelib-chapter');
            if (!content || (!text(content) && !content.querySelector('img'))) {
                throw parserError(`Не удалось извлечь содержимое главы Ranobelib API:\n${item.url}`);
            }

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

    private renderApiContent(content: unknown): string {
        if (!content) return '';
        if (typeof content === 'string') return content;
        return this.renderApiNode(content);
    }

    private renderApiNode(node: any): string {
        if (!node) return '';
        if (Array.isArray(node)) return node.map(item => this.renderApiNode(item)).join('');
        if (typeof node === 'string') return escapeHtml(node);

        if (node.text) {
            return this.applyMarks(escapeHtml(String(node.text)), node.marks || []);
        }

        const children = this.renderApiNode(node.content || []);
        switch (node.type) {
            case 'doc':
                return children;
            case 'paragraph':
                return `<p>${children}</p>`;
            case 'heading': {
                const level = Math.min(Math.max(Number(node.attrs?.level) || 2, 1), 6);
                return `<h${level}>${children}</h${level}>`;
            }
            case 'hardBreak':
                return '<br/>';
            case 'blockquote':
                return `<blockquote>${children}</blockquote>`;
            case 'bulletList':
                return `<ul>${children}</ul>`;
            case 'orderedList':
                return `<ol>${children}</ol>`;
            case 'listItem':
                return `<li>${children}</li>`;
            case 'image': {
                const src = textValue(node.attrs?.src || node.attrs?.url);
                const alt = escapeAttr(textValue(node.attrs?.alt));
                const title = escapeAttr(textValue(node.attrs?.title));
                return src ? `<p><img src="${escapeAttr(this.normalizeApiImageUrl(src))}"${alt ? ` alt="${alt}"` : ''}${title ? ` title="${title}"` : ''}/></p>` : '';
            }
            default:
                return children;
        }
    }

    private renderApiAttachments(attachments: ApiAttachment[] | undefined) {
        return (attachments || [])
            .map(attachment => {
                const src = this.normalizeApiImageUrl(textValue(attachment.url));
                if (!src) return '';
                const alt = escapeAttr(textValue(attachment.name || attachment.filename));
                return `<p><img src="${escapeAttr(src)}"${alt ? ` alt="${alt}"` : ''}/></p>`;
            })
            .join('');
    }

    private applyMarks(value: string, marks: any[]) {
        return marks.reduce((html, mark) => {
            switch (mark?.type) {
                case 'bold':
                case 'strong':
                    return `<strong>${html}</strong>`;
                case 'italic':
                case 'em':
                    return `<em>${html}</em>`;
                case 'strike':
                    return `<s>${html}</s>`;
                case 'underline':
                    return `<u>${html}</u>`;
                case 'link': {
                    const href = escapeAttr(textValue(mark.attrs?.href));
                    return href ? `<a href="${href}">${html}</a>` : html;
                }
                default:
                    return html;
            }
        }, value);
    }

    private extractChapterContent(doc: Document, url: string) {
        const source = this.getChapterContent(doc);
        if (!source) {
            throw parserError(`Не удалось извлечь содержимое главы Ranobelib:\n${url}`);
        }

        const content = source.cloneNode(true) as HTMLElement;
        content.querySelectorAll('script, style, button, form, iframe, audio, video').forEach(e => e.remove());
        return content;
    }

    private getChapterContent(doc: Document) {
        return doc.querySelector<HTMLElement>('.node-doc.text-content');
    }

    private normalizeImage(img: HTMLImageElement, base: string) {
        const raw = img.currentSrc || img.src || img.getAttribute('data-src') || img.getAttribute('src') || '';
        if (!raw) return '';
        if (/^\/uploads\//i.test(raw)) return absUrl(raw, 'https://ranobelib.me/');
        return absUrl(raw, base);
    }

    private normalizeApiImageUrl(src: string) {
        if (!src) return '';
        if (/^\/uploads\//i.test(src)) return absUrl(src, 'https://ranobelib.me/');
        return absUrl(src, location.href);
    }

    private async loadRenderedDocument(url: string, signal: AbortSignal, ready: (doc: Document) => boolean) {
        if (this.sameUrl(url, location.href) && ready(document)) {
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
            let lastChapterCount = -1;
            let stableChapterTicks = 0;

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
                finish(() => reject(parserError(`Не удалось дождаться отрисовки Ranobelib:\n${url}`)));
            }, RENDER_TIMEOUT);

            const check = () => {
                clearTimeout(poll);
                if (done) return;

                try {
                    const doc = iframe.contentDocument;
                    if (doc && doc.readyState !== 'loading') {
                        const chapterCount = this.extractChapters(doc).length;
                        const hasChapterList = !!doc.querySelector('.media-chapters');

                        if (chapterCount > lastChapterCount) {
                            lastChapterCount = chapterCount;
                            stableChapterTicks = 0;
                        } else {
                            stableChapterTicks++;
                        }

                        const clickedMore = hasChapterList && stableChapterTicks < 10 && this.loadMoreChapters(doc);
                        if (clickedMore) {
                            poll = window.setTimeout(check, 900);
                            return;
                        } else if (ready(doc)) {
                            if (!hasChapterList || stableChapterTicks >= 3) {
                                finish(() => resolve(this.snapshotDocument(doc)));
                                return;
                            }
                        }
                    }
                } catch {
                    // The iframe can be briefly inaccessible while the SPA is navigating.
                }

                poll = window.setTimeout(check, 500);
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

    private loadMoreChapters(doc: Document) {
        const buttons = Array.from(doc.querySelectorAll<HTMLButtonElement>('button'));
        const more = buttons.find(b => text(b) === SHOW_MORE_TEXT && !b.disabled);
        if (!more) return false;
        more.click();
        return true;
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

    private bookSlugFromUrl(url: string) {
        try {
            const match = new URL(url).pathname.match(/\/ru\/book\/([^/]+)/);
            return match?.[1] || '';
        } catch {
            return '';
        }
    }

    private apiBaseCandidates() {
        const slug = this.bookSlugFromUrl(location.href);
        if (!slug) {
            throw parserError('Не удалось определить id книги Ranobelib из адреса страницы.');
        }
        const numeric = slug.split('--')[0];
        return Array.from(new Set([
            `https://api.cdnlibs.org/api/manga/${slug}`,
            `https://api.cdnlibs.org/api/manga/${numeric}`
        ]));
    }

    private isApiChapterUrl(url: string) {
        return /^https:\/\/api\.cdnlibs\.org\/api\/manga\/.+\/chapter\?/i.test(url);
    }
}

function textValue(value: unknown) {
    return value === null || value === undefined ? '' : String(value).trim();
}

function escapeHtml(value: string) {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function escapeAttr(value: string) {
    return escapeHtml(value).replace(/"/g, '&quot;');
}
