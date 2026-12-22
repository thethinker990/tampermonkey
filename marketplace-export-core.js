/**
 * MarketplaceExportCore – gemeinsame Ablauf-Bibliothek für alle Marktplatz-PDF-Exporter.
 * Version: 4.10.1
 *
 * Verantwortung: Export-Pipeline, IndexedDB (Overrides je Konversation), Einstellungs-/Feld-Popup,
 * Toasts, HTTP/Bilder, Übersetzung (DeepL -> lokales LLM), Ollama-Client, PDF-Auslieferung.
 * Darstellung macht PdfSharedTheme (pdf-style-*.js), Seiten-Auslesen der jeweilige Adapter.
 *
 * Einbindung (Reihenfolge: pdfmake, vfs_fonts, pdf-lib, [xlsx], pdf-style-core, -article, -chat, [-invoice], Core):
 * // @require https://raw.githubusercontent.com/thethinker990/tampermonkey/main/marketplace-export-core.js?v=4.10.1
 * Benötigte Grants im Userscript: GM_xmlhttpRequest, GM_getValue, GM_setValue, GM_listValues
 */
(function (global) {
    'use strict';

    const VERSION = '4.10.1';
    const DB_NAME = 'MarketplacePdfExport';
    const DB_VERSION = 3;
    const UI_PREFIX = 'mpe';
    const Theme = global.PdfSharedTheme;
    if (!Theme || !Theme.buildExportDocument) throw new Error('pdf-style-core.js, pdf-style-article.js und pdf-style-chat.js müssen vor marketplace-export-core.js per @require geladen werden');

    function flattenValues(value, path = [], out = []) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            for (const [key, child] of Object.entries(value)) flattenValues(child, [...path, key], out);
        } else {
            out.push({ path, value });
        }
        return out;
    }

    function setPathValue(target, path, value) {
        let node = target;
        for (const key of path.slice(0, -1)) {
            if (key === '__proto__' || key === 'prototype' || key === 'constructor') throw new Error(`Unsicherer Feldpfad: ${key}`);
            if (!Object.prototype.hasOwnProperty.call(node, key) || !node[key] || typeof node[key] !== 'object' || Array.isArray(node[key])) node[key] = {};
            node = node[key];
        }
        if (path.length) {
            const key = path[path.length - 1];
            if (key === '__proto__' || key === 'prototype' || key === 'constructor') throw new Error(`Unsicherer Feldpfad: ${key}`);
            node[key] = value;
        }
    }

    function mergeArticleValues(oldData, incomingData) {
        const oldValues = flattenValues(oldData);
        const newValues = flattenValues(incomingData);
        const oldByPath = new Map(oldValues.map((x) => [JSON.stringify(x.path), x.value]));
        const conflicts = newValues.filter((x) => {
            const key = JSON.stringify(x.path);
            return oldByPath.has(key) && isKnown(oldByPath.get(key)) && isKnown(x.value) && JSON.stringify(oldByPath.get(key)) !== JSON.stringify(x.value);
        });
        const result = typeof structuredClone === 'function' ? structuredClone(incomingData) : JSON.parse(JSON.stringify(incomingData));
        const newByPath = new Map(newValues.map((x) => [JSON.stringify(x.path), x.value]));
        for (const { path, value } of oldValues) {
            if (isKnown(value) && !isKnown(newByPath.get(JSON.stringify(path)))) setPathValue(result, path, value);
        }
        return { result, conflicts, oldByPath };
    }

    function openConflictPreview(oldData, incomingData) {
        const { result, conflicts, oldByPath } = mergeArticleValues(oldData, incomingData);
        if (!conflicts.length) return Promise.resolve(result);
        return new Promise((resolve) => {
            const overlay = document.createElement('div');
            overlay.className = `${UI_PREFIX}-overlay`;
            const modal = document.createElement('div');
            modal.className = `${UI_PREFIX}-modal ${UI_PREFIX}-modal--wide`;
            const title = document.createElement('h3');
            title.textContent = 'Änderungen vergleichen';
            const hint = document.createElement('p');
            hint.className = `${UI_PREFIX}-hint`;
            hint.textContent = 'Wähle für jedes geänderte Feld den alten oder den eingehenden Wert. Erst „Speichern“ übernimmt die Auswahl.';
            const table = document.createElement('table');
            table.className = `${UI_PREFIX}-rates-table`;
            const header = document.createElement('tr');
            for (const text of ['Feld', 'Alt', 'Neu', 'Behalten']) {
                const th = document.createElement('th');
                th.textContent = text;
                header.appendChild(th);
            }
            table.appendChild(header);
            const choices = [];
            const display = (value) => typeof value === 'string' ? value : JSON.stringify(value);
            for (const item of conflicts) {
                const key = JSON.stringify(item.path);
                const row = document.createElement('tr');
                const name = document.createElement('td');
                name.textContent = item.path.join('.');
                const oldCell = document.createElement('td');
                oldCell.textContent = display(oldByPath.get(key));
                const newCell = document.createElement('td');
                newCell.textContent = display(item.value);
                const selectCell = document.createElement('td');
                const select = document.createElement('select');
                select.setAttribute('aria-label', `${item.path.join('.')} behalten`);
                for (const [value, text] of [['', 'Auswählen…'], ['old', 'Alt'], ['new', 'Neu']]) {
                    const option = document.createElement('option');
                    option.value = value;
                    option.textContent = text;
                    select.appendChild(option);
                }
                selectCell.appendChild(select);
                row.append(name, oldCell, newCell, selectCell);
                table.appendChild(row);
                choices.push({ item, select });
            }
            const buttons = document.createElement('div');
            buttons.className = `${UI_PREFIX}-buttons`;
            const save = document.createElement('button');
            save.type = 'button';
            save.className = `${UI_PREFIX}-btn`;
            save.textContent = 'Speichern';
            save.disabled = true;
            const cancel = document.createElement('button');
            cancel.type = 'button';
            cancel.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
            cancel.textContent = 'Abbrechen';
            const close = (value) => {
                overlay.remove();
                resolve(value);
            };
            const updateSaveState = () => { save.disabled = choices.some((x) => !x.select.value); };
            choices.forEach((x) => x.select.addEventListener('change', updateSaveState));
            save.addEventListener('click', () => {
                for (const { item, select } of choices) {
                    if (select.value === 'old') setPathValue(result, item.path, oldByPath.get(JSON.stringify(item.path)));
                }
                close(result);
            });
            cancel.addEventListener('click', () => close(null));
            buttons.append(cancel, save);
            modal.append(title, hint, table, buttons);
            overlay.appendChild(modal);
            overlay.addEventListener('click', (event) => { if (event.target === overlay) close(null); });
            document.body.appendChild(overlay);
        });
    }

    function openMediaConflict(oldMedia, newMedia) {
        return new Promise((resolve) => {
            const overlay = document.createElement('div');
            overlay.className = `${UI_PREFIX}-overlay`;
            const modal = document.createElement('div');
            modal.className = `${UI_PREFIX}-modal ${UI_PREFIX}-modal--wide`;
            const title = document.createElement('h3');
            title.textContent = 'Bilddatei vergleichen';
            const table = document.createElement('table');
            table.className = `${UI_PREFIX}-rates-table`;
            const row = document.createElement('tr');
            for (const text of ['Stand', 'Dateiname', 'Byte-Größe', 'SHA-256']) {
                const th = document.createElement('th');
                th.textContent = text;
                row.appendChild(th);
            }
            table.appendChild(row);
            for (const [label, media] of [['Alt', oldMedia], ['Neu', newMedia]]) {
                const tr = document.createElement('tr');
                for (const value of [label, media.filename, String(media.sizeBytes), media.sha256]) {
                    const td = document.createElement('td');
                    td.textContent = value;
                    tr.appendChild(td);
                }
                table.appendChild(tr);
            }
            const choiceLabel = document.createElement('label');
            choiceLabel.className = `${UI_PREFIX}-field`;
            choiceLabel.textContent = 'Zu behaltende Datei';
            const select = document.createElement('select');
            for (const [value, text] of [['', 'Auswählen…'], ['old', 'Alt'], ['new', 'Neu']]) {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = text;
                select.appendChild(option);
            }
            choiceLabel.appendChild(select);
            const buttons = document.createElement('div');
            buttons.className = `${UI_PREFIX}-buttons`;
            const cancel = document.createElement('button');
            cancel.type = 'button';
            cancel.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
            cancel.textContent = 'Abbrechen';
            const save = document.createElement('button');
            save.type = 'button';
            save.className = `${UI_PREFIX}-btn`;
            save.textContent = 'Speichern';
            save.disabled = true;
            select.addEventListener('change', () => { save.disabled = !select.value; });
            const close = (value) => { overlay.remove(); resolve(value); };
            cancel.addEventListener('click', () => close(null));
            save.addEventListener('click', () => close(select.value));
            buttons.append(cancel, save);
            modal.append(title, table, choiceLabel, buttons);
            overlay.appendChild(modal);
            overlay.addEventListener('click', (event) => { if (event.target === overlay) close(null); });
            document.body.appendChild(overlay);
        });
    }

    /* ==========================================================================
     * HILFSFUNKTIONEN
     * ========================================================================== */

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const { isNa } = Theme;
    const cleanText = Theme.cleanTextPreserveEmojis;

    function escapeHtml(str) {
        return String(str === null || str === undefined ? '' : str)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    const UMLAUTS = { ä: 'ae', ö: 'oe', ü: 'ue', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue', ß: 'ss' };

    function sanitizeFilename(raw, maxLen = 110) {
        return String(raw || 'Unbekannt')
            .replace(/[äöüÄÖÜß]/g, (c) => UMLAUTS[c])
            .replace(/[\u2013\u2014]/g, '-')
            .replace(/["\u201C\u201D\u201E]/g, '')
            .replace(/[<>:/\\|?*]/g, '_')
            .replace(/[^\x20-\x7E]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, maxLen)
            .trim();
    }

    function formatDateIso(date = new Date()) {
        const p = (n) => String(n).padStart(2, '0');
        return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
    }

    // Bausteine des Dateinamens, in den Einstellungen per Drag & Drop angeordnet; jeder Baustein höchstens einmal (Rückmeldung 20.12.2026)
    const FILENAME_PARTS = [['date', 'Datum'], ['platform', 'Plattform'], ['id', 'Anzeigen-ID / Bestellnummer'], ['type', 'Dokumentart (Chat, Rechnung, …)'], ['title', 'Titel'], ['status', 'Status (z. B. Verkauft)'], ['partner', 'Gesprächspartner']];
    const DEFAULT_FILENAME_PARTS = ['date', 'platform', 'id', 'type', 'title'];
    /** Dateiname aus den gewählten Bausteinen; leere bzw. „n/a“-Werte entfallen. values: {date, platform, id, type, title, status, partner, titleMax} */
    function buildFilename(parts, values) {
        const known = (p, i, a) => FILENAME_PARTS.some(([k]) => k === p) && a.indexOf(p) === i;
        const list = (Array.isArray(parts) && parts.filter(known).length ? parts : DEFAULT_FILENAME_PARTS).filter(known);
        const text = list.map((p) => {
            const raw = cleanText(String(values[p] ?? ''));
            return raw && !isNa(raw) ? sanitizeFilename(raw, p === 'title' ? values.titleMax || 90 : 40) : '';
        }).filter(Boolean).join(' ');
        return `${text || 'Export'}.pdf`;
    }

    /** "18.10.2026" / "2026-10-18" / "18. Okt 2026" -> "2026-10-18" (oder null) */
    function toIsoDate(raw) {
        if (isNa(raw)) return null;
        const parsed = Theme.parseAnyDateParts(String(raw));
        if (parsed && parsed.hasDate) return `${parsed.year}-${parsed.mm}-${parsed.dd}`;
        return null;
    }

    /** Freie Datumseingabe („1.1.26“, „2026-01-05“) -> „01.01.2026“; '' bei leer oder „unbekannt“, null bei ungültigem Kalenderdatum. */
    function normalizeDateInput(raw) {
        const s = String(raw ?? '').trim();
        if (!s || /^unbekannt$/i.test(s)) return '';
        const iso = toIsoDate(s);
        if (!iso) return null;
        const d = new Date(`${iso}T00:00:00Z`);
        if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
        return iso.split('-').reverse().join('.');
    }

    /** Liefert Text + Links eines DOM-Knotens als Runs [{text, link?}] (für klickbare Links im PDF). */
    function extractRuns(node) {
        const runs = [];
        if (!node) return runs;
        const walk = (n) => {
            if (n.nodeType === 3) {
                const t = n.textContent.replace(/\s+/g, ' ');
                if (t) runs.push({ text: t });
                return;
            }
            if (n.nodeType !== 1) return;
            const el = n;
            if (el.matches('script, style, svg, .clipped, .sr-only')) return;
            if (el.tagName === 'A') {
                const href = el.getAttribute('href') || '';
                const clone = el.cloneNode(true);
                clone.querySelectorAll('.sr-only, .clipped, svg').forEach((x) => x.remove());
                const text = clone.textContent.replace(/\s+/g, ' ').trim();
                if (text) runs.push(/^https?:/i.test(href) ? { text, link: href } : { text });
                return;
            }
            if (el.tagName === 'BR') {
                runs.push({ text: '\n' });
                return;
            }
            el.childNodes.forEach(walk);
            if (/^(P|DIV|LI)$/.test(el.tagName) && runs.length && !/\n$/.test(runs[runs.length - 1].text)) runs.push({ text: '\n' });
        };
        walk(node);
        while (runs.length && !runs[runs.length - 1].text.trim()) runs.pop();
        if (runs.length) runs[0].text = runs[0].text.replace(/^\s+/, '');
        return runs;
    }

    const looksGermanWords = /\b(und|ich|nicht|der|die|das|ist|sie|wir|hallo|danke|mit|für|auf|noch|gerne|bitte|viele|grüße|gruß|lg|vg|habe|ein|eine|kann|wäre|würde|schon|aber|auch|oder|wenn|dann|ja|nein|hi)\b/gi;
    const looksForeignWords = /\b(the|and|you|is|are|have|thanks|thank|please|would|could|can|with|for|this|that|hello|hej|igen|tack|och|jag|det|bonjour|merci|oui|grazie|ciao|hola|gracias|dziękuję|bardzo|dobrý|děkuji)\b/gi;

    /** Grobe Vorprüfung, ob ein Text deutsch ist (spart DeepL-Kontingent). */
    function looksGerman(text) {
        const s = String(text || '');
        const words = s.match(/[A-Za-zÄÖÜäöüß]{2,}/g) || [];
        if (words.length === 0) return true;
        const de = (s.match(looksGermanWords) || []).length + (/[äöüß]/i.test(s) ? 2 : 0);
        const fo = (s.match(looksForeignWords) || []).length;
        if (fo > de) return false;
        if (de === 0 && words.length >= 2) return false;
        return true;
    }

    /* ==========================================================================
     * HTTP (GM_xmlhttpRequest) & BILDER
     * ========================================================================== */

    function gmRequest({ method = 'GET', url, headers = {}, data, responseType, timeout = 30000, anonymous = false }) {
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest !== 'function') {
                reject(new Error('GM_xmlhttpRequest nicht verfügbar (@grant fehlt)'));
                return;
            }
            GM_xmlhttpRequest({
                method, url, headers, data, responseType, timeout, anonymous,
                onload: (res) => resolve({ status: res.status, text: res.responseText, response: res.response, headers: res.responseHeaders || '' }),
                onerror: () => reject(new Error(`Netzwerkfehler bei ${new URL(url).host}`)),
                ontimeout: () => reject(new Error(`Zeitüberschreitung bei ${new URL(url).host} (${Math.round(timeout / 1000)} s)`))
            });
        });
    }

    async function gmFetchText(url, options = {}) {
        const res = await gmRequest({ url, ...options });
        if (res.status >= 200 && res.status < 400) return res.text;
        throw new Error(`HTTP ${res.status} für ${url}`);
    }

    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(String(reader.result || ''));
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }

    function dataUrlToBytes(dataUrl) {
        const binary = atob(String(dataUrl).split(',')[1] || '');
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    function loadImage(src) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error('Bild nicht dekodierbar'));
            img.src = src;
        });
    }

    /**
     * Beliebiges Bild -> pdfmake/pdf-lib-sicheres JPEG oder PNG inkl. Bytes für den PDF-Anhang.
     * JPEG/PNG werden unverändert übernommen: Firefox' Fingerprinting-Schutz kann das Auslesen eines Canvas blockieren
     * (Ergebnis wäre ein schwarzes Bild, Rückmeldung 19.11.2026). Nur andere Formate (WebP, AVIF …) laufen über den Canvas.
     */
    async function toJpeg(dataUrl, quality = 0.92) {
        const img = await loadImage(dataUrl);
        const width = img.naturalWidth || img.width || 800;
        const height = img.naturalHeight || img.height || 600;
        const bytes = dataUrlToBytes(dataUrl);
        const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
        if (isJpeg || isPng) {
            const mime = isJpeg ? 'image/jpeg' : 'image/png';
            const clean = `data:${mime};base64,${String(dataUrl).split(',')[1] || ''}`;
            return { dataUrl: clean, bytes, width, height, mimeType: mime };
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        const jpeg = canvas.toDataURL('image/jpeg', quality);
        return { dataUrl: jpeg, bytes: dataUrlToBytes(jpeg), width, height, mimeType: 'image/jpeg' };
    }

    /** Lädt ein Bild (data:, same-origin oder per GM) und liefert {url, filename, dataUrl, bytes, width, height} oder null. */
    async function fetchImage(url, filename) {
        if (!url) return null;
        try {
            let dataUrl;
            if (/^data:/i.test(url)) {
                dataUrl = url;
            } else {
                // eBay-CDN liefert dieselbe Bildnummer auch als JPEG -> kein Umweg über den Canvas nötig
                const src = /ebayimg\.com/i.test(url) ? url.replace(/\.(webp|avif)(?=$|\?)/i, '.jpg') : url;
                const res = await gmRequest({ url: src, responseType: 'blob', headers: { Accept: 'image/jpeg,image/png;q=0.9,image/*;q=0.5' } });
                if (!(res.status >= 200 && res.status < 400) || !res.response) throw new Error(`HTTP ${res.status}`);
                dataUrl = await blobToDataUrl(res.response);
            }
            const jpeg = await toJpeg(dataUrl);
            const name = filename || 'bild.jpg';
            return { url, filename: jpeg.mimeType === 'image/png' ? name.replace(/\.jpe?g$/i, '.png') : name, ...jpeg };
        } catch (err) {
            console.warn('[MPE] Bild konnte nicht geladen werden:', url, err);
            return null;
        }
    }

    /** Lädt mehrere Bilder parallel; Dateiname "<prefix>NN.jpg" nach Position, fehlgeschlagene fallen weg. */
    async function fetchImages(urls, prefix) {
        const list = await Promise.all(urls.map((u, i) => fetchImage(u, `${prefix}${String(i + 1).padStart(2, '0')}.jpg`)));
        return list.filter(Boolean);
    }

    /** SVG (URL) verlustfrei als PNG rastern (Seitenverhältnis bleibt, kein Beschnitt). */
    async function rasterizeSvgUrl(url, targetWidthPx = 600) {
        try {
            const svgText = await gmFetchText(url);
            const blobUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}`;
            const img = await loadImage(blobUrl);
            const ratio = (img.naturalHeight || img.height || 1) / (img.naturalWidth || img.width || 1);
            const canvas = document.createElement('canvas');
            canvas.width = targetWidthPx;
            canvas.height = Math.max(1, Math.round(targetWidthPx * ratio));
            canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
            return { dataUrl: canvas.toDataURL('image/png'), ratio };
        } catch (err) {
            console.warn('[MPE] SVG konnte nicht gerastert werden:', url, err);
            return null;
        }
    }

    /* ==========================================================================
     * EINSTELLUNGEN (GM-Storage, je Userscript) & INDEXEDDB (je Website)
     * ========================================================================== */

    function createSettingsStore(key, defaults) {
        return {
            get() {
                let raw = null;
                try {
                    raw = typeof GM_getValue === 'function' ? GM_getValue(key, null) : localStorage.getItem(key);
                } catch { /* Storage gesperrt */ }
                if (!raw) return { ...defaults };
                try {
                    return { ...defaults, ...(typeof raw === 'string' ? JSON.parse(raw) : raw) };
                } catch {
                    return { ...defaults };
                }
            },
            set(next) {
                const json = JSON.stringify(next);
                if (typeof GM_setValue === 'function') GM_setValue(key, json);
                else localStorage.setItem(key, json);
            }
        };
    }

    // Eine Verbindung je Seite; bei Lösch-/Upgrade-Anfrage (versionchange) freigeben, beim nächsten Zugriff neu öffnen.
    // Upgrades legen nur fehlende Bereiche an – vorhandene Daten werden nie gelöscht.
    let dbPromise = null;
    function openDb() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('records')) db.createObjectStore('records', { keyPath: 'key' });
                if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache', { keyPath: 'key' });
                if (!db.objectStoreNames.contains('orders')) db.createObjectStore('orders', { keyPath: 'orderId' });
                if (!db.objectStoreNames.contains('config')) db.createObjectStore('config', { keyPath: 'key' });
                if (!db.objectStoreNames.contains('articles')) db.createObjectStore('articles', { keyPath: 'articleId' });
                if (!db.objectStoreNames.contains('media')) db.createObjectStore('media', { keyPath: 'mediaId' });
                if (!db.objectStoreNames.contains('syncOutbox')) db.createObjectStore('syncOutbox', { keyPath: 'operationId' });
                if (!db.objectStoreNames.contains('unmappedFields')) db.createObjectStore('unmappedFields', { keyPath: 'id' });
            };
            req.onsuccess = () => {
                const db = req.result;
                db.onversionchange = () => {
                    db.close();
                    dbPromise = null;
                };
                resolve(db);
            };
            req.onerror = () => {
                dbPromise = null;
                reject(req.error);
            };
        });
        return dbPromise;
    }

    /*
     * Datenhaltung: IndexedDB je Website (schnell) + Spiegel im Tampermonkey-Speicher (überlebt das Löschen der
     * Website-Daten und jeden Versionswechsel). Gelesen wird zuerst IndexedDB; fehlt dort etwas, kommt es aus dem
     * Spiegel und wird zurückgeschrieben. Daten werden nie verworfen – Schema-Änderungen nur ergänzend.
     */
    const STORE_KEYS = { records: 'key', cache: 'key', orders: 'orderId', config: 'key', articles: 'articleId', media: 'mediaId', syncOutbox: 'operationId', unmappedFields: 'id' };
    const gmKey = (store, id) => `mpe:${store}:${id}`;
    const MIRROR_EXCLUDED_STORES = new Set(['media']);
    const hasGm = () => typeof GM_getValue === 'function' && typeof GM_setValue === 'function';

    function gmMirrorPut(store, value) {
        try {
            // Große Binärdaten (z. B. gesicherte Anzeigenbilder) nicht in den Tampermonkey-Speicher spiegeln
            if (value && value.noMirror) return;
            if (!MIRROR_EXCLUDED_STORES.has(store) && hasGm() && value && value[STORE_KEYS[store]] !== undefined) GM_setValue(gmKey(store, value[STORE_KEYS[store]]), value);
        } catch (err) {
            console.warn('[MPE] Sicherung im Tampermonkey-Speicher fehlgeschlagen:', err);
        }
    }

    function gmMirrorGet(store, key) {
        try {
            return hasGm() ? GM_getValue(gmKey(store, key), null) : null;
        } catch {
            return null;
        }
    }

    async function idbRequest(store, mode, fn) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(store, mode);
            const req = fn(tx.objectStore(store));
            if (mode === 'readonly') {
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            } else {
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => reject(tx.error);
            }
        });
    }

    // Firefox: IndexedDB-/Tampermonkey-Werte gehören einem anderen Speicherbereich (XrayWrapper); eigene Objekte daraus
    // zu verändern oder Werte anzuhängen wirft „Not allowed to define cross-origin object…“. Daher immer eigene Kopie.
    const ownCopy = (store, v) => (v && typeof v === 'object' && store !== 'media' ? JSON.parse(JSON.stringify(v)) : v);

    async function dbGet(store, key) {
        let value = null;
        try {
            value = (await idbRequest(store, 'readonly', (s) => s.get(key))) || null;
        } catch (err) {
            console.warn('[MPE] DB-Lesefehler:', err);
        }
        if (value) return ownCopy(store, value);
        const backup = ownCopy(store, gmMirrorGet(store, key));
        if (backup) await idbRequest(store, 'readwrite', (s) => s.put(backup)).catch(() => {});
        return backup || null;
    }

    async function dbPut(store, value) {
        gmMirrorPut(store, value);
        try {
            return await idbRequest(store, 'readwrite', (s) => s.put(value));
        } catch (err) {
            console.warn('[MPE] DB-Schreibfehler:', err);
            return false;
        }
    }

    /** Eintrag aus IndexedDB und Tampermonkey-Spiegel entfernen (nur nach ausdrücklicher Bestätigung aufrufen). */
    async function dbDelete(store, key) {
        await idbRequest(store, 'readwrite', (s) => s.delete(key));
        try {
            if (typeof GM_deleteValue === 'function') GM_deleteValue(gmKey(store, key));
            else if (hasGm() && GM_getValue(gmKey(store, key), null) !== null) GM_setValue(gmKey(store, key), null);
        } catch (err) {
            console.warn('[MPE] Spiegel-Eintrag konnte nicht entfernt werden:', err);
        }
    }

    async function dbGetAll(store) {
        let rows = [];
        try {
            rows = Array.from((await idbRequest(store, 'readonly', (s) => s.getAll())) || [], (r) => ownCopy(store, r));
        } catch (err) {
            console.warn('[MPE] DB-Lesefehler:', err);
        }
        // Einträge, die nur noch im Spiegel stehen (z. B. Website-Daten gelöscht), ergänzen
        if (hasGm() && typeof GM_listValues === 'function') {
            const prefix = `mpe:${store}:`;
            const have = new Set(rows.map((r) => String(r[STORE_KEYS[store]])));
            for (const k of GM_listValues()) {
                if (!k.startsWith(prefix) || have.has(k.slice(prefix.length))) continue;
                const v = ownCopy(store, gmMirrorGet(store, k.slice(prefix.length)));
                if (v) rows.push(v);
            }
        }
        return rows;
    }

    async function dbGetStrict(store, key) {
        return ownCopy(store, (await idbRequest(store, 'readonly', (objectStore) => objectStore.get(key))) || null);
    }

    async function dbGetAllStrict(store) {
        return Array.from((await idbRequest(store, 'readonly', (objectStore) => objectStore.getAll())) || [], (r) => ownCopy(store, r));
    }

    async function rememberContact(platform, adId, source) {
        if (!/^\d+$/.test(adId)) throw new Error('Ungültige Anzeigen-ID');
        const key = `${platform}:contact:${adId}`;
        const existing = await dbGet('config', key);
        if (existing) return existing;
        const record = { key, platform, adId, source, contactedAt: new Date().toISOString() };
        await dbPutMany([['config', record]]);
        return record;
    }

    async function getContacts(platform) {
        const contacts = (await dbGetAll('config')).filter((row) => row.key.startsWith(`${platform}:contact:`));
        const ids = new Set(contacts.map((row) => row.adId));
        for (const record of await dbGetAll('records')) {
            const adId = String(record.extracted?.adId || '');
            if (record.platform !== platform || !/^\d+$/.test(adId) || !record.extracted?.conversationId || isNa(record.extracted.conversationId) || ids.has(adId)) continue;
            await rememberContact(platform, adId, 'saved-conversation');
            ids.add(adId);
        }
        return [...ids];
    }

    function createUuid() {
        if (global.crypto && typeof global.crypto.randomUUID === 'function') return global.crypto.randomUUID();
        if (!global.crypto || typeof global.crypto.getRandomValues !== 'function') throw new Error('Kryptografischer Zufallsgenerator nicht verfügbar');
        const bytes = new Uint8Array(16);
        global.crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }

    async function sha256Hex(data) {
        if (!global.crypto || !global.crypto.subtle) throw new Error('SHA-256 ist in diesem Browser nicht verfügbar');
        const bytes = data instanceof ArrayBuffer ? data : await data.arrayBuffer();
        const digest = await global.crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }

    async function saveArticleData({ articleId = '', ebayItemId = '', data, files = [], unmappedFields = [] }) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Artikeldaten sind ungültig');
        const id = articleId || createUuid();
        const current = await dbGetStrict('articles', id);
        const mergedData = current ? await openConflictPreview(current.data || {}, data) : data;
        if (!mergedData) return { cancelled: true };
        const now = new Date().toISOString();
        const localRevision = (current && current.localRevision || 0) + 1;
        const article = {
            ...(current || {}),
            articleId: id,
            data: mergedData,
            ebayItemId: ebayItemId || (current && current.ebayItemId) || null,
            mediaIds: [...new Set(current && current.mediaIds || [])],
            localRevision,
            remoteRevision: current && current.remoteRevision !== undefined ? current.remoteRevision : null,
            updatedAt: now,
            syncState: 'pending'
        };
        const entries = [['articles', article]];
        entries.push(['syncOutbox', {
            operationId: createUuid(),
            entityType: 'article',
            entityId: id,
            localRevision,
            baseRemoteRevision: article.remoteRevision,
            payload: { articleId: id, ebayItemId: article.ebayItemId, data: mergedData, mediaIds: article.mediaIds },
            state: 'pending',
            attempts: 0,
            createdAt: now
        }]);
        const savedMedia = await dbGetAllStrict('media');
        const knownMediaHashes = new Set(savedMedia.filter((media) => media.articleId === id).map((media) => media.sha256));
        let unsupportedMediaCount = 0;
        for (const file of files) {
            if (!file) continue;
            if (!/^image\//i.test(file.type || '')) {
                unsupportedMediaCount += 1;
                continue;
            }
            const sha256 = await sha256Hex(file);
            if (knownMediaHashes.has(sha256)) continue;
            knownMediaHashes.add(sha256);
            const mediaId = createUuid();
            const media = {
                mediaId,
                articleId: id,
                blob: file,
                filename: file.name || 'bild',
                mimeType: file.type || 'application/octet-stream',
                sizeBytes: file.size,
                sha256,
                provider: null,
                objectKey: null,
                syncState: 'pending'
            };
            article.mediaIds.push(mediaId);
            entries.push(['media', media]);
            entries.push(['syncOutbox', {
                operationId: createUuid(),
                entityType: 'media',
                entityId: mediaId,
                localRevision: 1,
                baseRemoteRevision: null,
                payload: { mediaId, articleId: id, filename: media.filename, mimeType: media.mimeType, sizeBytes: media.sizeBytes, sha256 },
                state: 'pending',
                attempts: 0,
                createdAt: now
            }]);
        }
        article.mediaIds = [...new Set(article.mediaIds)];
        entries[0][1] = article;
        const articleOperation = entries.find(([store, value]) => store === 'syncOutbox' && value.entityType === 'article');
        if (articleOperation) articleOperation[1].payload.mediaIds = article.mediaIds;
        const savedUnknown = await dbGetAllStrict('unmappedFields');
        for (const field of unmappedFields) {
            const label = String(field.label || '').trim();
            if (!label || savedUnknown.some((x) => x.articleId === id && x.label === label && JSON.stringify(x.value) === JSON.stringify(field.value) && x.status === 'open')) continue;
            const record = {
                id: createUuid(),
                articleId: id,
                label,
                value: field.value,
                source: String(field.source || ''),
                capturedAt: now,
                status: 'open'
            };
            entries.push(['unmappedFields', record]);
            entries.push(['syncOutbox', {
                operationId: createUuid(),
                entityType: 'unmappedField',
                entityId: record.id,
                localRevision: 1,
                baseRemoteRevision: null,
                payload: record,
                state: 'pending',
                attempts: 0,
                createdAt: now
            }]);
        }
        await dbPutMany(entries);
        return { article, mediaCount: entries.filter(([store]) => store === 'media').length, unmappedCount: entries.filter(([store]) => store === 'unmappedFields').length, unsupportedMediaCount };
    }

    async function dbPutMany(entries) {
        const stores = [...new Set(entries.map(([store]) => store))];
        const db = await openDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(stores, 'readwrite');
            for (const [store, value] of entries) tx.objectStore(store).put(value);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error || new Error('IndexedDB-Transaktion fehlgeschlagen'));
            tx.onabort = () => reject(tx.error || new Error('IndexedDB-Transaktion abgebrochen'));
        });
        for (const [store, value] of entries) gmMirrorPut(store, value);
        return true;
    }

    /** Ein Wert gilt als bekannt, wenn er nicht leer und nicht „n/a“ ist (Listen: nicht leer). */
    const isKnown = (v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== '' && !isNa(v));

    /** Neue Daten über alte legen – ein unbekannter neuer Wert überschreibt nie einen bekannten alten. */
    function mergeKnown(old, fresh) {
        const out = { ...(old || {}) };
        for (const [k, v] of Object.entries(fresh || {})) if (isKnown(v) || !(k in out)) out[k] = v;
        return out;
    }

    /** Schnelle Prüfsumme (FNV-1a 32 Bit + Länge) als Schlüssel für Zwischenspeicher (Texterkennung, Übersetzung). */
    function hashText(str) {
        const s = String(str || '');
        let h = 0x811c9dc5;
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 0x01000193) >>> 0;
        }
        return `${s.length.toString(36)}-${h.toString(36)}`;
    }

    /** Kennung einer Nachricht (stabil über Exporte, solange Zeitstempel und Inhalt gleich sind) – zum Ausblenden einzelner Nachrichten. */
    const messageKey = (m) => hashText([m.timestamp || m.date || '', m.kind || 'text', m.isOwn ? 1 : 0, m.text || m.title || '', (m.images || []).length].join('|'));
    /** Zeitpunkt einer Nachricht: „JJJJ-MM-TTTHH:MM“, ohne Uhrzeit „JJJJ-MM-TT“, unbekannt ''. */
    const messageMoment = (m) => {
        const hit = /(\d{1,2}\.\d{1,2}\.\d{2,4})(?:,?\s*(\d{1,2}):(\d{2}))?/.exec(`${m.timestamp || ''} ${m.date || ''}`);
        const day = hit ? toIsoDate(normalizeDateInput(hit[1]) || '') : '';
        return day && hit[2] ? `${day}T${hit[2].padStart(2, '0')}:${hit[3]}` : day || '';
    };
    /** Liegt der Zeitpunkt nach dem Stichtag? Stichtag „JJJJ-MM-TT“ = ganzer Tag, „JJJJ-MM-TTTHH:MM“ = bis einschließlich dieser Minute. */
    function afterCutoff(moment, cutoff) {
        if (!cutoff || !moment) return false;
        if (cutoff.length === 10 || moment.length === 10) return moment.slice(0, 10) > cutoff.slice(0, 10);
        return moment > cutoff;
    }
    /** Stichtag als Exportzeitpunkt („Erstellt am …“); ohne Uhrzeit 23:59 des Tages. */
    function cutoffDate(cutoff) {
        const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(String(cutoff || ''));
        return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), m[4] ? Number(m[4]) : 23, m[5] ? Number(m[5]) : 59, 0) : null;
    }
    /**
     * Exportzeitpunkt bei eingeschränkten Nachrichten (Rückmeldung 22.12.2026): Mitte zwischen der letzten exportierten (x) und der
     * folgenden weggelassenen Nachricht (y); fällt sie auf 00:00–05:59, die nähere Grenze 00:0m bzw. 06:0m (m = 1–9, fest je Nachrichtenpaar),
     * sofern sie zwischen x und y liegt. Ohne weggelassene Folgenachricht null (= jetzt).
     */
    function exportMomentFor(all, kept) {
        if (!kept || !kept.length || kept.length === (all || []).length) return null;
        const last = kept[kept.length - 1];
        const index = all.indexOf(last);
        if (index === all.length - 1) return null;
        const x = cutoffDate(messageMoment(last));
        const next = all[index + 1];
        const nextMoment = messageMoment(next);
        // ohne Uhrzeit: Tagesbeginn der Folgenachricht
        const y = nextMoment.length === 10 ? new Date(`${nextMoment}T00:00:00`) : cutoffDate(nextMoment);
        if (!x || !y || y <= x) return x;
        const mid = new Date((x.getTime() + y.getTime()) / 2);
        if (mid.getHours() >= 6) return mid;
        const minute = 1 + (parseInt(hashText(`${messageKey(last)}|${messageKey(next)}`).split('-')[1], 36) % 9);
        const at = (hour) => new Date(mid.getFullYear(), mid.getMonth(), mid.getDate(), hour, minute, 0);
        const candidates = mid.getHours() < 3 ? [at(0), at(6)] : [at(6), at(0)];
        return candidates.find((d) => d > x && d < y) || mid;
    }
    /** Uhrzeit-Eingabe „930“/„9:30“/„09.30“ -> „09:30“; '' bei leer, null bei ungültig. */
    function normalizeTimeInput(raw) {
        const s = String(raw ?? '').trim();
        if (!s) return '';
        const m = /^(\d{1,2})[:.]?(\d{2})$/.exec(s);
        if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
        return `${m[1].padStart(2, '0')}:${m[2]}`;
    }
    /** Stichtag aus den Feldern „messageCutoff“ (Datum) und „messageCutoffTime“ (Uhrzeit): „JJJJ-MM-TT[THH:MM]“, '' = keiner, null = ungültig. */
    function cutoffFrom(values) {
        const day = normalizeDateInput(values.messageCutoff);
        const time = normalizeTimeInput(values.messageCutoffTime);
        if (day === null || time === null || (time && !day)) return null;
        return day ? `${toIsoDate(day)}${time ? `T${time}` : ''}` : '';
    }
    /** Kurzliste der Nachrichten für den Prüfen-Dialog (wird mit dem Export gespeichert, damit „📝 Prüfen“ ohne neues Einlesen öffnet). */
    const messageIndexOf = (messages) => (messages || []).map((m) => ({
        key: messageKey(m),
        date: m.timestamp || m.date || '',
        at: messageMoment(m),
        own: Boolean(m.isOwn),
        text: cleanText(m.text || m.title || (m.images && m.images.length ? `[${m.images.length} Bild(er)]` : '')).slice(0, 140)
    }));

    /** Nachrichten ohne ausgeblendete und ohne die nach dem Stichtag; Chatbilder nur der verbleibenden Nachrichten. */
    function filterMessages(messages, chatImages, { hidden = [], cutoff = '' } = {}) {
        const skip = new Set(hidden);
        const kept = (messages || []).filter((m) => !skip.has(messageKey(m)) && !afterCutoff(messageMoment(m), cutoff));
        if (kept.length === (messages || []).length) return { messages: messages || [], chatImages: chatImages || [] };
        const used = new Set(kept.flatMap((m) => m.images || []));
        return { messages: kept, chatImages: (chatImages || []).filter((img) => used.has(img)) };
    }

    /* ==========================================================================
     * FELD-SCHEMA (alles Abgerufene ist im Popup editierbar)
     * ========================================================================== */

    const PAYMENT_METHODS = ['n/a', 'Direktzahlung', 'Überweisung', 'PayPal', 'PayPal Family&Friends', 'Bar bei Abholung'];
    const CARRIERS = ['', 'DHL', 'Hermes', 'DPD', 'GLS', 'UPS', 'Deutsche Post'];

    const CARRIER_TRACKING_URLS = Object.freeze({
        DHL: (id) => `https://www.dhl.de/de/privatkunden/pakete-empfangen/verfolgen.html?piececode=${encodeURIComponent(id)}`,
        Hermes: (id) => `https://www.myhermes.de/empfangen/sendungsverfolgung/sendungsinformation#${encodeURIComponent(id)}`,
        DPD: (id) => `https://tracking.dpd.de/status/de_DE/parcel/${encodeURIComponent(id)}`,
        GLS: (id) => `https://www.gls-pakete.de/reach-sendungsverfolgung?match=${encodeURIComponent(id)}`,
        UPS: (id) => `https://www.ups.com/track?loc=de_DE&tracknum=${encodeURIComponent(id)}`,
        'Deutsche Post': (id) => `https://www.deutschepost.de/de/s/sendungsverfolgung.html?piececode=${encodeURIComponent(id)}`
    });

    /**
     * Dienstleister NUR aus eindeutigen Sendungsnummer-Formaten ('' = nicht eindeutig).
     * Deutsche Post Brief (Internetmarke/Matrixcode, z. B. A001346C4C0000002CEF) und Priobrief laut
     * https://www.paketda.de/paketverfolgung.php?carrier=deutschepost (04.11.2026).
     */
    function carrierFromTrackingId(trackingId) {
        const id = String(trackingId || '').replace(/\s+/g, '');
        if (/^A0[0-9A-F]{18}$/i.test(id) || /^F[0-9A-F]{19}$/i.test(id)) return 'Deutsche Post';
        if (/^1Z[A-Z0-9]{16}$/i.test(id)) return 'UPS';
        return '';
    }

    function detectCarrier(trackingId, contextText = '') {
        const exact = carrierFromTrackingId(trackingId);
        if (exact) return exact;
        const ctx = String(contextText || '');
        if (/hermes/i.test(ctx)) return 'Hermes';
        if (/\bdhl\b/i.test(ctx)) return 'DHL';
        if (/\bdpd\b/i.test(ctx)) return 'DPD';
        if (/\bgls\b/i.test(ctx)) return 'GLS';
        if (/\bups\b/i.test(ctx)) return 'UPS';
        if (/deutsche\s*post|brief/i.test(ctx)) return 'Deutsche Post';
        const id = String(trackingId || '');
        if (/^\d{14}$/.test(id)) return 'Hermes';
        return id ? 'DHL' : '';
    }

    function normalizeCarrier(raw) {
        const s = cleanText(raw).replace(/\s*(paket|päckchen|parcel|express|warenpost)\b.*/i, '').trim();
        return CARRIERS.find((c) => c && c.toLowerCase() === s.toLowerCase()) || (s ? detectCarrier('', s) : '');
    }

    // Nummer muss mindestens eine Ziffer enthalten (sonst wurde z. B. „unmittelbar“ nach „Sendungsnummer“ erkannt)
    const TRACKING_RE = /(?:Sendungsnummer|Sendungnummer|Sendungsnr\.?|Tracking(?:-?nummer|-?id)?|Paketnummer|Sendungsverfolgung)[^A-Z0-9\n]{0,25}((?=[A-Z]*\d)[A-Z0-9]{10,22})\b/gi;
    // Sendungsnummern ohne Stichwort (z. B. aus einem Beleg-Foto): nur eindeutige Formate
    const BARE_TRACKING_RE = /\b(00\d{18}|\d{20}|\d{14}|\d{12}|A0[0-9A-F]{18}|1Z[A-Z0-9]{16}|[A-Z]{2}\d{9}DE)\b/gi;

    /** Alle Sendungsnummern in Reihenfolge (ohne Dubletten, IBANs ausgeschlossen); bare = auch ohne Stichwort. */
    function findTrackingNumbers(texts, { bare = false } = {}) {
        const out = [];
        for (const text of texts) {
            const t = String(text || '');
            const flat = bare ? t.replace(/(\d)[ \t]+(?=\d)/g, '$1') : t;
            for (const re of bare ? [TRACKING_RE, BARE_TRACKING_RE] : [TRACKING_RE]) {
                re.lastIndex = 0;
                for (const m of flat.matchAll(re)) {
                    const id = m[1].toUpperCase();
                    if (/^DE\d{18,20}$/.test(id) || out.some((o) => o.id === id)) continue;
                    out.push({ id, carrier: detectCarrier(id, t) });
                }
            }
        }
        return out;
    }

    /** Erste im Chat genannte Sendungsnummer (= Versand an den Käufer) inkl. Versanddienstleister, sonst null. */
    function findTrackingNumber(texts) {
        return findTrackingNumbers(texts)[0] || null;
    }

    const WEEKDAYS_DE = ['sonntag', 'montag', 'dienstag', 'mittwoch', 'donnerstag', 'freitag', 'samstag'];
    /** Datum einer Aussage relativ zur Nachricht: „heute“, „gestern“, „vorgestern“, „am Freitag“ (letzter Freitag bis einschließlich Nachrichtentag), „am 25.9.“. */
    function statedDate(sentence, msgIso) {
        const base = new Date(`${msgIso}T12:00:00Z`);
        const shift = (days) => new Date(base.getTime() - days * DAY_MS).toISOString().slice(0, 10);
        const s = sentence.toLowerCase();
        const explicit = /\b(\d{1,2})\.(\d{1,2})\.(\d{2,4})?(?!\d)/.exec(s);
        if (explicit) {
            const year = explicit[3] ? (explicit[3].length === 2 ? `20${explicit[3]}` : explicit[3]) : msgIso.slice(0, 4);
            const iso = `${year}-${explicit[2].padStart(2, '0')}-${explicit[1].padStart(2, '0')}`;
            const sane = !Number.isNaN(Date.parse(`${iso}T00:00:00Z`));
            if (sane) return iso > msgIso && !explicit[3] ? `${Number(year) - 1}${iso.slice(4)}` : iso;
        }
        if (/\bvorgestern\b/.test(s)) return shift(2);
        if (/\bgestern\b/.test(s)) return shift(1);
        const day = WEEKDAYS_DE.findIndex((d) => new RegExp(`\\b${d}\\b`).test(s));
        if (day >= 0) return shift((base.getUTCDay() - day + 7) % 7);
        return msgIso;
    }

    /**
     * Zahlung, Versand und Erhalt aus Chataussagen (Rückmeldung 20.12.2026): Käufer „überwiesen/bezahlt“ = Zahldatum, Verkäufer
     * „versandt/verschickt“ (auch „am Freitag“) = Versanddatum, Käufer „erhalten/angekommen“ = Zustelldatum. Fragen, Verneinungen und
     * Ankündigungen zählen nicht. Rückgabe {paidDate, shippedDate, deliveredDate} als TT.MM.JJJJ bzw. ''.
     */
    function chatDealDates(messages, role) {
        const out = { paidDate: '', shippedDate: '', deliveredDate: '' };
        // Wortgrenzen auch vor/nach Umlauten (\b kennt nur ASCII)
        const words = (alts) => new RegExp(`(?<!\\p{L})(?:${alts})(?!\\p{L})`, 'u');
        const rules = [
            ['paidDate', 'buyer', words('überwiesen|bezahlt|gezahlt|zahlung (?:ist )?(?:raus|unterwegs|erfolgt)|geld (?:ist )?(?:raus|unterwegs)')],
            ['paidDate', 'seller', words('(?:geld|zahlung|betrag|überweisung) (?:ist )?(?:angekommen|eingegangen|erhalten)|(?:zahlung|geld) erhalten')],
            ['shippedDate', 'seller', words('versendet|verschickt|versandt|abgeschickt|losgeschickt|aufgegeben|abgegeben|eingeliefert|zur post gebracht')],
            ['deliveredDate', 'buyer', words('erhalten|angekommen|eingetroffen|bekommen|ist (?:heute )?(?:da|gekommen)')]
        ];
        const skip = words('nicht|noch kein|keine?n?|nie|wann|wird|werde|würde|sobald|morgen|übermorgen');
        const offTopic = { deliveredDate: /nachricht|mail|geld|zahlung|betrag|überweisung|link|code|angebot|anfrage|rechnung|nummer/ };
        for (const m of messages || []) {
            if ((m.kind && m.kind !== 'text') || !m.text) continue;
            const iso = messageMoment(m).slice(0, 10);
            if (!iso) continue;
            const side = (m.isOwn ? role : role === 'BUYER' ? 'SELLER' : 'BUYER') === 'BUYER' ? 'buyer' : 'seller';
            // Sätze: an ! ? Zeilenumbruch und an „. “ vor Großbuchstaben (Datumsangaben wie „25.9.“ bleiben ganz)
            for (const sentence of String(m.text).split(/(?<=[!?\n])|(?<=\.)\s+(?=\p{Lu})/u)) {
                const s = sentence.toLowerCase();
                if (s.includes('?') || skip.test(s)) continue;
                for (const [key, who, re] of rules) {
                    if (out[key] || who !== side || !re.test(s) || (offTopic[key] && offTopic[key].test(s))) continue;
                    out[key] = dateDe(statedDate(s, iso));
                }
            }
        }
        return out;
    }

    // group: Abschnitt im Prüfen-Dialog (Rückmeldungen 18.12. und 20.12.2026); Gruppe und Name je Feld in den Einstellungen änderbar.
    // pickerFrom: Kalender beginnt beim Datum dieses Feldes, solange das eigene leer ist (Rückmeldung 20.12.2026)
    const LOCAL_FIELDS = [
        { key: 'role', label: 'Eigene Rolle', type: 'select', options: [['BUYER', 'Käufer'], ['SELLER', 'Verkäufer']], group: 'people' },
        { key: 'adStatus', label: 'Status-Zusatz im Titel (z. B. Verkauft, Reserviert)', group: 'article' },
        { key: 'adTitle', label: 'Anzeigentitel', group: 'article' },
        { key: 'adId', label: 'Anzeigen-ID', group: 'article' },
        { key: 'adUrl', label: 'Anzeigen-Link (automatisch aus der ID)', type: 'readonly', group: 'article' },
        { key: 'conversationId', label: 'Nachrichten-ID', group: 'chat' },
        { key: 'conversationUrl', label: 'Nachrichten-Link', group: 'chat' },
        { key: 'orderId', label: 'Bestellnummer', cap: 'orderId', group: 'chat' },
        { key: 'orderUrl', label: 'Bestellungs-Link', cap: 'orderId', group: 'chat' },
        { key: 'category', label: 'Kategorie', group: 'article' },
        { key: 'adType', label: 'Anzeigentyp', group: 'article' },
        { key: 'location', label: 'Artikelstandort', group: 'article' },
        { key: 'createdAt', label: 'Eingestellt am (TT.MM.JJJJ)', type: 'date', group: 'article' },
        { key: 'listedPrice', label: 'Preis (Anzeige)', group: 'listing' },
        { key: 'listedShipping', label: 'Versand (Anzeige)', group: 'listing' },
        { key: 'price', label: 'Preis (vereinbart)', group: 'deal' },
        { key: 'quantity', label: 'Stückzahl', cap: 'conversationInvoice', group: 'deal' },
        { key: 'shipping', label: 'Versand (vereinbart)', group: 'deal' },
        { key: 'buyerProtection', label: 'Käuferschutz', cap: 'buyerProtection', group: 'transaction' },
        { key: 'transactionFee', label: 'Transaktionsgebühren', cap: 'conversationInvoice', group: 'transaction' },
        { key: 'adFee', label: 'Anzeigengebühren', cap: 'conversationInvoice', group: 'transaction' },
        { key: 'refund', label: 'Erstattungen / Rabatt', cap: 'conversationInvoice', group: 'transaction' },
        { key: 'paymentMethod', label: 'Zahlungsart', type: 'select', options: PAYMENT_METHODS.map((p) => [p, p]), cap: 'paymentMethod', group: 'transaction' },
        // „Transaktionsdatum“ heißt seit 4.10.0 „Bezahlt am“ (Belegdatum und Dateiname); „Erworben am“ bleibt nur beim Verkauf (Haltedauer)
        { key: 'transactionDate', label: 'Bezahlt am (TT.MM.JJJJ; Belegdatum und Dateiname)', type: 'date', group: 'transaction' },
        { key: 'trackingCarrier', label: 'Versandunternehmen', type: 'select', options: CARRIERS.map((c) => [c, c || '–']), group: 'document' },
        { key: 'trackingId', label: 'Sendungsnummer', group: 'document' },
        { key: 'shippedDate', label: 'Versand am (TT.MM.JJJJ)', type: 'date', pickerFrom: 'transactionDate', cap: 'conversationInvoice', group: 'document' },
        { key: 'deliveredDate', label: 'Zugestellt am (TT.MM.JJJJ)', type: 'date', pickerFrom: 'shippedDate', cap: 'conversationInvoice', group: 'document' },
        { key: 'returnTrackingId', label: 'Rücksende-Sendungsnummer (leer = keine Rücksendung, „n/a“ = Rücksendung ohne Nummer)', group: 'other', wide: true },
        { key: 'returnShippedDate', label: 'Rücksendung versandt am (TT.MM.JJJJ)', type: 'date', pickerFrom: 'deliveredDate', group: 'other' },
        { key: 'returnDeliveredDate', label: 'Rücksendung zugestellt am (TT.MM.JJJJ)', type: 'date', pickerFrom: 'returnShippedDate', group: 'other' },
        { key: 'buyerName', label: 'Nutzername des Käufers', group: 'people', side: 'BUYER' },
        { key: 'buyerRealName', label: 'Name des Käufers', cap: 'conversationInvoice', group: 'people', side: 'BUYER' },
        { key: 'buyerUrl', label: 'Profil-Link des Käufers', group: 'people', side: 'BUYER' },
        { key: 'buyerAddress', label: 'Anschrift des Käufers (eine Zeile je Adresszeile)', type: 'textarea', rows: 3, cap: 'conversationInvoice', group: 'people', side: 'BUYER' },
        { key: 'sellerName', label: 'Nutzername des Verkäufers', group: 'people', side: 'SELLER' },
        { key: 'sellerRealName', label: 'Name des Verkäufers', cap: 'conversationInvoice', group: 'people', side: 'SELLER' },
        { key: 'sellerUrl', label: 'Profil-Link des Verkäufers', group: 'people', side: 'SELLER' },
        { key: 'sellerAddress', label: 'Anschrift des Verkäufers (eine Zeile je Adresszeile)', type: 'textarea', rows: 3, cap: 'conversationInvoice', group: 'people', side: 'SELLER' },
        { key: 'sellerType', label: 'Verkäufer-Typ', group: 'people', side: 'SELLER' },
        { key: 'sellerInvoiceNumber', label: 'Rechnungsnummer des Verkäufers', cap: 'conversationInvoice', group: 'people', side: 'SELLER' },
        { key: 'sellerActiveSince', label: 'Verkäufer aktiv seit (TT.MM.JJJJ)', type: 'date', group: 'people', side: 'SELLER' },
        { key: 'attributesText', label: 'Artikelmerkmale (eine Zeile je „Name: Wert“)', type: 'textarea', rows: 6, group: 'article' },
        { key: 'description', label: 'Beschreibung', type: 'textarea', rows: 6, group: 'article' }
    ];
    const FIELD_GROUPS = [
        ['article', '1. Artikel'],
        ['people', '2. Verkäufer / Käufer'],
        ['chat', '3. Chat'],
        ['listing', '4.1 Preis (Anzeige)'],
        ['deal', '4.2 Preis (vereinbart)'],
        ['transaction', '4.3 Transaktion'],
        ['document', '5. Dokumentation und Nachweise'],
        ['other', '6. Sonstiges']
    ];
    // Gruppen bis 4.9.1 (gespeicherte Zuordnungen in den Einstellungen bleiben gültig)
    const LEGACY_GROUPS = { money: 'deal' };
    // Feld im Prüfen-Dialog -> Beschriftung im PDF (META_LABELS), beide in den Einstellungen umbenennbar
    const PDF_LABEL_KEYS = {
        adId: 'AD_ID', conversationId: 'CONV_ID', orderId: 'ORDER_ID', category: 'CATEGORY', adType: 'AD_TYPE', location: 'LOCATION',
        createdAt: 'CREATED_DATE', listedPrice: 'LISTED_PRICE', listedShipping: 'LISTED_SHIPPING', price: 'AGREED_PRICE', shipping: 'AGREED_SHIPPING',
        buyerProtection: 'BUYER_PROTECTION', paymentMethod: 'PAYMENT_METHOD', trackingId: 'TRACKING_ID', returnTrackingId: 'RETURN_TRACKING_ID',
        returnShippedDate: 'RETURN_SHIPPED', returnDeliveredDate: 'RETURN_DELIVERED', buyerName: 'BUYER_NAME', sellerName: 'SELLER_NAME',
        sellerType: 'SELLER_TYPE', sellerActiveSince: 'SELLER_SINCE'
    };
    // PDF-Beschriftungen ohne eigenes Dialogfeld
    const PDF_ONLY_LABELS = ['SOURCE', 'LISTED_TOTAL', 'TOTAL_AMOUNT', 'SALE_ITEM_PRICE', 'SALE_SHIPPING', 'SALE_DEDUCTIONS', 'SALE_EARNINGS', 'LISTING_DURATION', 'PICKUP'];

    /** Feldname, Gruppe und Gruppenname aus den Einstellungen (fieldLabels, fieldGroups, groupTitles) auf eine Felddefinition anwenden. */
    function layoutField(f, settings = {}) {
        const label = cleanText((settings.fieldLabels || {})[f.key] || '');
        const group = (settings.fieldGroups || {})[f.key];
        return { ...f, label: label || f.label, group: FIELD_GROUPS.some(([g]) => g === group) ? group : LEGACY_GROUPS[f.group] || f.group || 'other' };
    }
    const groupTitlesOf = (settings = {}) => FIELD_GROUPS.map(([g, t]) => [g, cleanText((settings.groupTitles || {})[g] || '') || t]);

    const attributesToText = (attrs) => (Array.isArray(attrs) ? attrs.map((a) => `${a.name}: ${a.value}`).join('\n') : '');
    const moneyFieldValue = (value) => String(value ?? '').replace(/\s*(?:EUR|€)\s*/gi, ' ').trim();

    /** Kleinanzeigen „Versand (Anzeige)“: Zahl (optional „ab“) bleibt, Kostenlos bleibt, alles andere heißt „Nur Abholung“. */
    function normalizeListedShipping(raw) {
        const s = String(raw ?? '').replace(/\s*(?:EUR|€)\s*/gi, ' ').replace(/\s+/g, ' ').trim();
        if (!s || isNa(s)) return raw ?? '';
        const m = /^(ab\s*)?(\d+(?:[.,]\d{1,2})?)$/i.exec(s);
        if (m) return `${m[1] ? 'ab ' : ''}${m[2]} €`;
        if (/kostenlos|gratis/i.test(s)) return 'Kostenlos';
        return 'Nur Abholung';
    }

    const isPickup = (v) => /abhol/i.test(String(v || ''));
    const isGiveaway = (adType) => /zu verschenken/i.test(String(adType || ''));

    /**
     * Felder, die bei Verschenken bzw. Abholung nicht nötig sind (werden im Formular deaktiviert und nicht als fehlend gemeldet).
     * Rückgabe: Liste der Schlüssel; `reasons[schlüssel]` nennt den Grund (Popup/Tooltip im Formular), `hidden` = ausgeblendete Felder.
     * ctx (optional): { settings, roleAuto, locationFromOwn } aus dem Prüfen-Dialog.
     */
    function kleinanzeigenFieldRules(v, ctx = {}) {
        const off = [];
        const reasons = {};
        const hidden = [];
        const labels = {};
        const mark = (keys, reason) => keys.forEach((k) => { off.push(k); reasons[k] = reasons[k] || reason; });
        const withShipping = /mit versand/i.test(String(v.adType || ''));
        if (isGiveaway(v.adType)) {
            mark(['listedPrice', 'price', 'buyerProtection', 'paymentMethod', 'returnTrackingId'], `Anzeigentyp „${v.adType}“: kein Preis, keine Zahlung`);
            if (!withShipping) mark(['listedShipping', 'shipping', 'trackingId', 'trackingCarrier'], 'Zu verschenken ohne Versand');
        }
        if (pickupOf(v)) {
            mark(['buyerProtection', 'trackingId', 'trackingCarrier', 'returnTrackingId', 'shippingActual', 'shippingProduct'], 'Abholung bzw. „Bar bei Abholung“: kein Versand, keine Versandkosten, kein Käuferschutz');
            // Abholung: „Abgeholt am“ statt „Versand am“, „Zugestellt am“ entfällt (wie auf dem Beleg; Rückmeldung 20.12.2026)
            labels.shippedDate = 'Abgeholt am (TT.MM.JJJJ)';
            hidden.push('deliveredDate');
        }
        if (ctx.settings && v.paymentMethod && !isNa(v.paymentMethod) && !paymentFeeEnabled(ctx.settings, v.paymentMethod, v.role)) {
            mark(['buyerProtection'], `Zahlungsart „${v.paymentMethod}“: ${v.role === 'BUYER' ? 'kein Käuferschutz' : 'keine Gebühr'} (Einstellungen → Zahlungsarten); auf dem Beleg steht 0,00 EUR`);
        }
        if (ctx.roleAuto) mark(['role'], 'automatisch erkannt (wer die Konversation beginnt, ist Käufer)');
        if (ctx.locationFromOwn && v.role === 'SELLER') mark(['location'], 'eigene Anschrift aus den Einstellungen');
        if (v.role === 'BUYER') hidden.push('adFee', 'acquiredAt', 'acquiredFrom', 'acquisitionPrice', 'originalInvoiceNumber', 'saleReason', 'shippingActual', 'shippingProduct');
        else hidden.push('receiptPhoto');
        if (v.role !== 'BUYER' || !/gewerb/i.test(String(v.sellerType || ''))) hidden.push('sellerInvoiceNumber');
        const result = Array.from(new Set(off));
        result.reasons = reasons;
        result.hidden = hidden;
        result.labels = labels;
        return result;
    }

    /** Abholung (Anzeige „Nur Abholung“ ohne Versandtyp, vereinbart „Abholung“ oder „Bar bei Abholung“). */
    function pickupOf(v) {
        const withShipping = /mit versand/i.test(String(v.adType || ''));
        return (isPickup(v.listedShipping) && !isNa(v.listedShipping) && !withShipping && !/\d|^inkl/i.test(String(v.shipping || ''))) || isPickup(v.shipping) || v.paymentMethod === 'Bar bei Abholung';
    }

    /**
     * Angaben, ohne die der Kleinanzeigen-Beleg unvollständig wäre (Rahmen rot im Prüfen-Dialog; alle vorhanden = Beleg ohne Dialog).
     * values = Feldwerte wie im Prüfen-Dialog (inkl. Beleg-Angaben shippingActual/shippingProduct), ctx = { settings }.
     */
    function invoiceMissing(values, ctx = {}) {
        const v = values || {};
        const has = (k) => !isNa(v[k]) && String(v[k] ?? '').trim() !== '';
        const missing = [];
        const need = (k, ok = has(k)) => { if (!ok) missing.push(k); };
        const pickup = pickupOf(v);
        if (!isGiveaway(v.adType)) {
            need('price', toCents(v.price, true) !== null);
            need('shipping');
            need('paymentMethod', has('paymentMethod') || pickup);
        }
        need('transactionDate', Boolean(toIsoDate(normalizeDateInput(v.transactionDate) || '')));
        const date = (k) => need(k, Boolean(toIsoDate(normalizeDateInput(v[k]) || '')));
        date('shippedDate');
        if (!pickup) {
            need('trackingCarrier');
            date('deliveredDate');
            if (v.role === 'SELLER') {
                need('buyerAddress');
                need('shippingActual', has('shippingActual') || has('shippingProduct'));
            }
            if (ctx.settings && has('paymentMethod') && paymentFeeEnabled(ctx.settings, v.paymentMethod, v.role === 'BUYER' ? 'BUYER' : 'SELLER')) need('buyerProtection');
        }
        return missing;
    }

    // Zahlungsarten mit Gebühr je Rolle (Einstellungen, Rückmeldung 18.12.2026): Käuferschutz zahlt der Käufer, Gebühr trägt der Verkäufer
    const DEFAULT_KA_PAYMENT_METHODS = [
        { name: 'Direktzahlung', buyerFee: true, sellerFee: false },
        { name: 'PayPal', buyerFee: false, sellerFee: true },
        { name: 'PayPal Family&Friends', buyerFee: false, sellerFee: false },
        { name: 'Überweisung', buyerFee: false, sellerFee: false },
        { name: 'Bar bei Abholung', buyerFee: false, sellerFee: false }
    ];
    const paymentMethodList = (settings = {}) => (Array.isArray(settings.paymentMethods) && settings.paymentMethods.length ? settings.paymentMethods : DEFAULT_KA_PAYMENT_METHODS);
    /** Fällt für diese Zahlungsart in dieser Rolle eine Gebühr bzw. ein Käuferschutz an? Unbekannte Zahlungsarten: nein. */
    function paymentFeeEnabled(settings, method, role) {
        const m = paymentMethodList(settings).find((p) => p.name.toLowerCase() === String(method || '').trim().toLowerCase());
        return Boolean(m && (role === 'BUYER' ? m.buyerFee : m.sellerFee));
    }

    const DEFAULT_PAYPAL_FEE = { fixed: '0,35', percent: '2,49' };

    /** PayPal-Gebühr für den Verkäufer in Cent: fester Anteil + Prozent vom empfangenen Betrag (Artikel + Versand), Werte aus den Einstellungen. */
    function paypalFee(receivedCents, settings = {}) {
        const fixed = toCents(settings.paypalFeeFixed ?? DEFAULT_PAYPAL_FEE.fixed, true) || 0;
        const percent = Number(String(settings.paypalFeePercent ?? DEFAULT_PAYPAL_FEE.percent).replace(',', '.')) || 0;
        return Math.round(fixed + (receivedCents * percent) / 100);
    }

    /**
     * Kleinanzeigen-Formular: „Preis (vereinbart)“ ist geteilt in Artikelpreis | Gesamt (inkl. Versand); das jeweils andere Feld
     * wird berechnet. Bei PayPal (Verkäufer) wird die Gebühr vorgeschlagen, solange sie leer ist oder selbst vorgeschlagen wurde.
     * Rückgabe: zu setzende Werte; `source` = zuletzt bearbeitetes Preisfeld, isAuto(key) = Wert stammt aus einem Vorschlag.
     */
    function kleinanzeigenPriceCompute(values, source, settings = {}, isAuto = () => false) {
        const cents = (v) => toCents(v, true);
        const pickup = isPickup(values.shipping) || values.paymentMethod === 'Bar bei Abholung';
        const ship = pickup ? 0 : cents(values.shipping) || 0;
        const out = {};
        const fmt = (c) => (c === null ? '' : (c / 100).toFixed(2).replace('.', ','));
        if (source === 'priceTotal') {
            const total = cents(values.priceTotal);
            if (total !== null) out.price = fmt(Math.max(0, total - ship));
        } else {
            const price = cents(values.price);
            out.priceTotal = price === null ? '' : fmt(price + ship);
        }
        const price = out.price !== undefined ? cents(out.price) : cents(values.price);
        const feeOpen = isNa(values.buyerProtection) || !String(values.buyerProtection || '').trim() || isAuto('buyerProtection');
        if (values.role === 'SELLER' && /paypal/i.test(String(values.paymentMethod || '')) && paymentFeeEnabled(settings, values.paymentMethod, 'SELLER') && price !== null && feeOpen) {
            out.buyerProtection = fmt(paypalFee(price + ship, settings));
        }
        // Kauf: Anschrift des Verkäufers aus Name + Artikelstandort vorschlagen, solange nichts Eigenes eingetragen ist (Rückmeldung 18.12.2026)
        if (values.role === 'BUYER' && Object.prototype.hasOwnProperty.call(values, 'sellerAddress') && (!String(values.sellerAddress || '').trim() || isAuto('sellerAddress'))) {
            const name = [values.sellerRealName, String(values.sellerName || '').replace(/\s*\([^)]*\)\s*$/, '')].find((n) => n && !isNa(n)) || '';
            const lines = [name, isNa(values.location) ? '' : values.location].map((l) => cleanText(l)).filter(Boolean);
            if (lines.length > 1) out.sellerAddress = lines.join('\n');
        }
        return out;
    }

    const GERMAN_STATES = ['Baden-Württemberg', 'Bayern', 'Berlin', 'Brandenburg', 'Bremen', 'Hamburg', 'Hessen', 'Mecklenburg-Vorpommern', 'Niedersachsen', 'Nordrhein-Westfalen', 'Rheinland-Pfalz', 'Saarland', 'Sachsen', 'Sachsen-Anhalt', 'Schleswig-Holstein', 'Thüringen'];
    /** Kleinanzeigen schreibt „29339 Niedersachsen - Wathlingen“ -> „29339 Wathlingen - Niedersachsen“. */
    function normalizeGermanLocation(raw) {
        const s = cleanText(raw);
        const m = /^(\d{5})\s+(.+?)\s+-\s+(.+)$/.exec(s);
        if (m && GERMAN_STATES.includes(m[2]) && !GERMAN_STATES.includes(m[3])) return `${m[1]} ${m[3]} - ${m[2]}`;
        return s;
    }

    /**
     * Ort aus den Seitendaten: Stadt aus der Brotkrume „Kleinanzeigen <Stadt>“, Stadtteil in Klammern, Bundesland hinten.
     * „80935“ + city „Feldmoching-Hasenbergl - Feldmoching“ + region „Bayern“ + Brotkrume „München“ -> „80935 München (Feldmoching) - Bayern“.
     */
    function formatKleinanzeigenLocation({ location = '', city = '', region = '', crumbCity = '' }) {
        const plz = (/\b\d{5}\b/.exec(location) || [''])[0];
        if (!plz || !region) return normalizeGermanLocation(location);
        const parts = cleanText(city).split(/\s+-\s+/).filter((p) => p && p !== region);
        const town = cleanText(crumbCity) || parts[0] || '';
        const district = parts.length && parts[parts.length - 1] !== town ? parts[parts.length - 1] : '';
        return `${plz} ${town}${district ? ` (${district})` : ''} - ${region}`.replace(/\s+/g, ' ');
    }

    /**
     * Kleinanzeigen-Konversation (Export-Daten inkl. manueller Werte) -> Bestellung im eBay-Rechnungsmodell (Anzeigen-ID = Nummer).
     * Verkauf: Käufer + Anschrift; PayPal-Gebühr als Transaktionsgebühr. Kauf: bezahlt = Preis + Versand (+ Käuferschutz außer PayPal).
     * Abholung: kein Versand, Versand/Zustellung = Abholtag, Zahlungsart „Bar bei Abholung“, falls keine andere bekannt ist.
     */
    function kleinanzeigenOrderFromMeta(meta, { imageUrl = '', settings = {} } = {}) {
        const adId = String(meta.adId || '');
        if (!/^\d+$/.test(adId)) throw new Error('Anzeigen-ID fehlt – Beleg nicht möglich');
        const role = meta.role === 'BUYER' ? 'BUYER' : 'SELLER';
        const giveaway = isGiveaway(meta.adType);
        const price = giveaway ? 0 : toCents(meta.price, true);
        if (price === null) throw fieldError('price', 'Vereinbarter Preis unbekannt – bitte im Dialog „📝 Prüfen“ unter „4.2 Preis (vereinbart)“ eintragen');
        const pickup = isPickup(meta.shipping) || meta.paymentMethod === 'Bar bei Abholung' || (isPickup(meta.listedShipping) && !/\d/.test(String(meta.shipping || '')) && !/^inkl/i.test(String(meta.shipping || '')));
        const shipping = pickup ? 0 : toCents(meta.shipping, true) || 0;
        const paypal = /^paypal$/i.test(String(meta.paymentMethod || '').trim());
        // Käuferschutz bzw. Zahlungsgebühr nur, wenn die Zahlungsart sie in dieser Rolle vorsieht (Einstellungen), sonst 0 statt „n/a“
        const feeEnabled = paymentFeeEnabled(settings, meta.paymentMethod, role) && !pickup;
        const fee = feeEnabled ? toCents(meta.buyerProtection, true) ?? (paypal && role === 'SELLER' ? paypalFee(price + shipping, settings) : 0) : 0;
        const extraFee = toCents(meta.transactionFee, true) || 0;
        const adFee = role === 'SELLER' ? toCents(meta.adFee, true) || 0 : 0;
        const refund = toCents(meta.refund, true) || 0;
        const quantity = Math.max(1, parseInt(meta.quantity, 10) || 1);
        const date = toIsoDate(meta.transactionDate) || '';
        const nameOf = (s) => (isNa(s) ? '' : cleanText(String(s || '').replace(/\s*\([^)]*\)\s*$/, '')));
        const linesOf = (s) => (isNa(s) ? [] : String(s || '').split(/\r?\n/).map(cleanText).filter(Boolean));
        const realName = (real, user) => (!isNa(real) && cleanText(real)) || nameOf(user);
        const base = {
            orderId: adId,
            platform: 'kleinanzeigen',
            role,
            orderUrl: meta.adUrl || '',
            soldDate: date,
            paidDate: date,
            pickup,
            shippedDate: toIsoDate(meta.shippedDate) || (pickup ? date : ''),
            deliveredDate: pickup ? date : toIsoDate(meta.deliveredDate) || '',
            // Abholung: kein Versandservice (Beleg zeigt „n/a“ und „Abgeholt am“)
            shippingService: pickup || isNa(meta.trackingCarrier) ? '' : meta.trackingCarrier || '',
            shippingCarrier: pickup || isNa(meta.trackingCarrier) ? '' : meta.trackingCarrier || '',
            trackingId: isNa(meta.trackingId) ? '' : meta.trackingId || '',
            paymentMethod: pickup && (isNa(meta.paymentMethod) || !meta.paymentMethod) ? 'Bar bei Abholung' : isNa(meta.paymentMethod) ? '' : meta.paymentMethod || '',
            items: [{ itemId: adId, title: meta.adTitle || 'n/a', quantity, unitPrice: Math.round(price / quantity), total: price, imageUrl }]
        };
        if (role === 'BUYER') {
            // Verkäuferanschrift = eingetragene Anschrift (erste Zeile = Name entfällt), sonst Artikelstandort; eigene Anschrift aus den Einstellungen
            const sellerName = realName(meta.sellerRealName, meta.sellerName);
            const given = linesOf(meta.sellerAddress);
            const sellerAddress = given.length && sellerName && given[0].toLowerCase() === sellerName.toLowerCase() ? given.slice(1) : given;
            return {
                ...base,
                seller: { name: sellerName, username: '', address: sellerAddress.length ? sellerAddress : linesOf(meta.location) },
                sellerInvoiceNumber: /gewerb/i.test(String(meta.sellerType || '')) && !isNa(meta.sellerInvoiceNumber) ? cleanText(meta.sellerInvoiceNumber || '') : '',
                ownAddress: linesOf(meta.buyerAddress),
                paid: { total: price + shipping + fee + extraFee, shipping, refund }
            };
        }
        return {
            ...base,
            buyer: { name: realName(meta.buyerRealName, meta.buyerName) },
            address: linesOf(meta.buyerAddress),
            paid: { shipping, refund },
            // Käuferschutz-/Zahlungsgebühr und weitere Transaktionsgebühren erscheinen zusammen als „Transaktionsgebühren“
            fees: { transactionFee: fee + extraFee, adFee },
            shippingActual: pickup || (giveaway && !shipping) ? { cents: 0, carrier: '', product: pickup ? 'Abholung' : 'kein Versand', source: 'auto' } : null
        };
    }

    const DAY_MS = 86400000;
    const KA_WARN_DAYS = 35; // 5 Wochen ab Einstelldatum
    const KA_DELETE_DAYS = 56; // Kleinanzeigen löscht die Anzeige nach ca. 8 Wochen (Angabe des Nutzers)

    /** Alter einer Anzeige ab Einstelldatum (TT.MM.JJJJ): Tage, Warnung ab 5 Wochen, voraussichtliches Löschdatum. */
    function kleinanzeigenAdAge(createdAt, now = new Date()) {
        const iso = toIsoDate(createdAt);
        if (!iso) return null;
        const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
        const days = Math.floor((today - Date.parse(`${iso}T00:00:00Z`)) / DAY_MS);
        const deleteOn = new Date(Date.parse(`${iso}T00:00:00Z`) + KA_DELETE_DAYS * DAY_MS).toISOString().slice(0, 10);
        return { days, warn: days >= KA_WARN_DAYS, deleteOn: dateDe(deleteOn) };
    }

    const DATA_RETENTION_MS = 182 * DAY_MS; // 6 Monate

    /** Abgelaufene Gruppen: neuester Stand älter als 6 Monate und nicht bewusst verlängert. */
    function expiredDataGroups(rows, now = Date.now()) {
        const groups = new Map();
        for (const row of rows) {
            const m = /^ka:(?:ad|adimg):(\d+)$/.exec(row.key || '');
            if (!m) continue;
            const g = groups.get(m[1]) || { adId: m[1], title: '', keys: [], newest: 0, keepUntil: 0, images: 0 };
            g.keys.push(row.key);
            g.newest = Math.max(g.newest, Date.parse(row.updatedAt || row.savedAt || '') || 0);
            g.keepUntil = Math.max(g.keepUntil, Date.parse(row.keepUntil || '') || 0);
            if (row.key.startsWith('ka:ad:')) g.title = (row.data && row.data.title) || g.title;
            else g.images = ((row.data && row.data.images) || []).length;
            groups.set(m[1], g);
        }
        return [...groups.values()].filter((g) => g.newest && now - g.newest > DATA_RETENTION_MS && g.keepUntil < now);
    }

    /**
     * Gesicherte Kleinanzeigen-Daten (Anzeigentexte/-bilder) nach 6 Monaten: Bestätigungs-Popup, alle vorausgewählt,
     * „Alle an/ab“. Ausgewählte werden gelöscht, abgewählte um weitere 6 Monate behalten. Belege/Exporte bleiben immer.
     */
    async function reviewExpiredKleinanzeigenData() {
        const rows = (await dbGetAll('cache')).filter((r) => /^ka:(?:ad|adimg):\d+$/.test(r.key || ''));
        const expired = expiredDataGroups(rows);
        if (!expired.length) return { deleted: 0, kept: 0 };
        injectStyles();
        const selected = await new Promise((resolve) => {
            const overlay = document.createElement('div');
            overlay.className = `${UI_PREFIX}-overlay`;
            const modal = document.createElement('div');
            modal.className = `${UI_PREFIX}-modal`;
            modal.innerHTML = `<h3>🗑️ Gesicherte Anzeigendaten älter als 6 Monate</h3><p class="${UI_PREFIX}-hint">Ausgewählte Anzeigen (Texte und gesicherte Bilder) werden aus der lokalen Datenbank gelöscht. Abgewählte bleiben weitere 6 Monate. Exporte, Rechnungen und Belege bleiben immer erhalten.</p>`;
            const all = document.createElement('label');
            all.className = `${UI_PREFIX}-check`;
            const allBox = document.createElement('input');
            allBox.type = 'checkbox';
            allBox.checked = true;
            all.append(allBox, document.createTextNode('Alle auswählen / abwählen'));
            modal.appendChild(all);
            const boxes = expired.map((g) => {
                const lab = document.createElement('label');
                lab.className = `${UI_PREFIX}-check`;
                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = true;
                cb.dataset.adId = g.adId;
                lab.append(cb, document.createTextNode(`${g.title || 'Anzeige'} (${g.adId}) – zuletzt gesichert ${new Date(g.newest).toLocaleDateString('de-DE')}${g.images ? `, ${g.images} Bild(er)` : ''}`));
                modal.appendChild(lab);
                cb.addEventListener('change', () => { allBox.checked = boxes.every((b) => b.checked); });
                return cb;
            });
            allBox.addEventListener('change', () => boxes.forEach((b) => { b.checked = allBox.checked; }));
            const bar = document.createElement('div');
            bar.className = `${UI_PREFIX}-buttons`;
            for (const [label, primary, value] of [['Später erinnern', false, null], ['Ausgewählte löschen', true, 'delete']]) {
                const b = document.createElement('button');
                b.type = 'button';
                b.textContent = label;
                b.className = `${UI_PREFIX}-btn${primary ? '' : ` ${UI_PREFIX}-btn--ghost`}`;
                b.addEventListener('click', () => {
                    overlay.remove();
                    resolve(value ? boxes.filter((x) => x.checked).map((x) => x.dataset.adId) : null);
                });
                bar.appendChild(b);
            }
            modal.appendChild(bar);
            overlay.appendChild(modal);
            document.body.appendChild(overlay);
        });
        if (!selected) return { deleted: 0, kept: 0, postponed: true };
        const keepUntil = new Date(Date.now() + DATA_RETENTION_MS).toISOString();
        let deleted = 0;
        for (const g of expired) {
            if (selected.includes(g.adId)) {
                for (const key of g.keys) await dbDelete('cache', key);
                deleted += 1;
            } else {
                for (const key of g.keys) {
                    const row = rows.find((r) => r.key === key);
                    if (row) await dbPut('cache', { ...row, keepUntil });
                }
            }
        }
        toast(`🗑️ ${deleted} Anzeige(n) gelöscht, ${expired.length - deleted} weitere 6 Monate behalten.`, { type: 'success', timeoutMs: 6000 });
        return { deleted, kept: expired.length - deleted };
    }
    const MONEY_FIELDS = new Set(['listedPrice', 'listedShipping', 'price', 'shipping', 'buyerProtection', 'transactionFee', 'adFee', 'refund']);
    const textToAttributes = (txt) => String(txt || '').split(/\r?\n/).map((l) => {
        const i = l.indexOf(':');
        return i > 0 ? { name: l.slice(0, i).trim(), value: l.slice(i + 1).trim() } : null;
    }).filter((a) => a && a.name && a.value);

    /* ==========================================================================
     * UI: STYLES, TOASTS, FORMULAR-POPUP
     * ========================================================================== */

    function injectStyles(colors) {
        if (document.getElementById(`${UI_PREFIX}-style`)) return;
        const c = { primary: '#0064d2', primaryText: '#ffffff', ...colors };
        const css = `
            .${UI_PREFIX}-btn{display:inline-flex;align-items:center;gap:4px;border-radius:16px;padding:6px 12px;font:600 12.5px/1.2 system-ui,-apple-system,Segoe UI,sans-serif;cursor:pointer;white-space:nowrap;border:1px solid ${c.primaryBorder || c.primary};background:${c.primary};color:${c.primaryText}}
            .${UI_PREFIX}-bar .${UI_PREFIX}-btn{padding:3px 10px;font-size:12px;border-radius:14px;min-height:0;height:auto;line-height:1.2}
            .${UI_PREFIX}-bar .${UI_PREFIX}-btn--icon{width:26px;height:26px;padding:0}
            .${UI_PREFIX}-reason{position:absolute;left:0;top:100%;z-index:5;margin-top:2px;max-width:320px;background:#1e293b;color:#fff;padding:6px 22px 6px 8px;border-radius:6px;font:12px/1.35 system-ui,sans-serif;box-shadow:0 4px 12px rgba(0,0,0,.25);cursor:pointer}
            .${UI_PREFIX}-reason::after{content:'✕';position:absolute;right:6px;top:5px;font-size:11px;opacity:.7}
            .${UI_PREFIX}-sticky{position:sticky;top:-18px;z-index:6;margin:-18px -20px 8px;padding:6px 20px;background:#f3f4f6;border-bottom:1px solid #e5e7eb;font:600 12.5px/1.3 system-ui,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border-radius:10px 10px 0 0}
            .${UI_PREFIX}-version{margin-right:auto;font:11px system-ui,sans-serif;color:#6b7280}
            .${UI_PREFIX}-drop{outline:2px dashed #0ea5e9;outline-offset:2px;background:#f0f9ff}
            .${UI_PREFIX}-msglist{max-height:220px;overflow:auto;border:1px solid #d1d5db;border-radius:5px;background:#fff;padding:4px 6px}
            .${UI_PREFIX}-msglist label{display:flex;gap:6px;align-items:flex-start;font-size:11.5px;padding:2px 0;border-bottom:1px solid #f3f4f6}
            .${UI_PREFIX}-msglist label.${UI_PREFIX}-cut{opacity:.45}
            .${UI_PREFIX}-btn[disabled]{opacity:.6;cursor:progress}
            .${UI_PREFIX}-btn--ghost{background:#f3f4f6;color:#111827;border-color:#d1d5db}
            .${UI_PREFIX}-btn--icon{width:30px;height:30px;padding:0;justify-content:center;border-radius:50%}
            .${UI_PREFIX}-btn--attention{background:#f97316;border-color:#ea580c;color:#ffffff}
            .${UI_PREFIX}-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;max-width:100%;min-width:0;margin-left:auto;margin-right:8px}
            .${UI_PREFIX}-bar .${UI_PREFIX}-btn,.${UI_PREFIX}-bar .${UI_PREFIX}-badge{flex-shrink:0}
            .${UI_PREFIX}-badge{font:600 11px system-ui,sans-serif;padding:3px 8px;border-radius:10px;background:#e5e7eb;color:#374151;border:1px solid #d1d5db;white-space:nowrap}
            .${UI_PREFIX}-badge--saved{background:#dcfce7;color:#166534;border-color:#86efac}
            .${UI_PREFIX}-toasts{position:fixed;right:20px;bottom:20px;z-index:2147483645;display:flex;flex-direction:column;gap:8px;max-width:520px}
            .${UI_PREFIX}-toast{background:#1e293b;color:#fff;padding:12px 14px;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.3);font:13px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;cursor:pointer;border-left:5px solid #38bdf8}
            .${UI_PREFIX}-toast--success{border-left-color:#22c55e}.${UI_PREFIX}-toast--warn{border-left-color:#f59e0b}.${UI_PREFIX}-toast--error{border-left-color:#ef4444}
            .${UI_PREFIX}-toast ul{margin:6px 0 0 18px;padding:0}.${UI_PREFIX}-toast small{display:block;margin-top:6px;color:#94a3b8}
            .${UI_PREFIX}-toast__actions{display:flex;gap:10px;margin-top:8px;flex-wrap:wrap}
            .${UI_PREFIX}-toast__actions a,.${UI_PREFIX}-toast__actions button{color:#38bdf8;background:none;border:0;padding:0;font:600 12.5px system-ui,sans-serif;text-decoration:underline;cursor:pointer}
            .${UI_PREFIX}-overlay{position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:2147483646;display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,Segoe UI,sans-serif}
            .${UI_PREFIX}-modal{background:#fff;color:#111827;width:640px;max-width:94vw;max-height:90vh;overflow:auto;border-radius:10px;padding:18px 20px;box-shadow:0 12px 32px rgba(0,0,0,.3)}
            .${UI_PREFIX}-modal h3{margin:0 0 4px;font-size:16px}.${UI_PREFIX}-modal p.${UI_PREFIX}-hint{margin:0 0 10px;font-size:12px;color:#4b5563}
            .${UI_PREFIX}-section{border:1px solid #e5e7eb;border-radius:8px;padding:10px 12px;margin:10px 0;background:#f9fafb}
            .${UI_PREFIX}-section h4{margin:0 0 8px;font-size:13px}
            .${UI_PREFIX}-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px 12px}
            .${UI_PREFIX}-field{display:flex;flex-direction:column;gap:2px;font-size:11.5px;color:#374151}
            .${UI_PREFIX}-field--wide{grid-column:1/-1}
            .${UI_PREFIX}-field input,.${UI_PREFIX}-field select,.${UI_PREFIX}-field textarea{font:12.5px system-ui,sans-serif;padding:5px 6px;border:1px solid #d1d5db;border-radius:5px;background:#fff;color:#111827}
            .${UI_PREFIX}-field--changed input,.${UI_PREFIX}-field--changed select,.${UI_PREFIX}-field--changed textarea{border-color:#f59e0b;background:#fffbeb}
            .${UI_PREFIX}-modal select{appearance:auto!important;background-image:none!important;background-repeat:no-repeat!important;padding-right:24px}
            .${UI_PREFIX}-field--missing input,.${UI_PREFIX}-field--missing select,.${UI_PREFIX}-field--missing textarea{border-color:#ef4444;box-shadow:0 0 0 1px #ef4444}
            .${UI_PREFIX}-field--error{outline:2px solid #dc2626;outline-offset:2px;border-radius:4px}
            .${UI_PREFIX}-error{margin-top:10px;padding:8px 10px;border-radius:6px;background:#fef2f2;border:1px solid #fca5a5;color:#991b1b;font:600 12.5px/1.4 system-ui,sans-serif}
            .${UI_PREFIX}-stored{display:flex;gap:6px;align-items:flex-end;flex-wrap:wrap;margin:4px 0}
            .${UI_PREFIX}-stored figure{margin:0;text-align:center;font-size:10.5px;color:#6b7280}
            .${UI_PREFIX}-stored img{max-width:80px;max-height:64px;border:1px solid #d1d5db;border-radius:4px;display:block}
            .${UI_PREFIX}-stored figure.${UI_PREFIX}-mainimg{margin-right:18px}
            .${UI_PREFIX}-stored figure.${UI_PREFIX}-mainimg img{max-width:120px;max-height:96px;border:2px solid #16a34a}
            .${UI_PREFIX}-navbody{display:flex;gap:14px;align-items:flex-start}
            .${UI_PREFIX}-navbody>div{flex:1;min-width:0}
            .${UI_PREFIX}-nav{position:sticky;top:0;display:flex;flex-direction:column;gap:2px;min-width:170px;padding-top:10px}
            .${UI_PREFIX}-nav button{text-align:left;border:0;background:none;padding:5px 8px;border-radius:6px;font:12.5px system-ui,sans-serif;color:#111827;cursor:pointer;min-height:0}
            .${UI_PREFIX}-nav button:hover{background:#f3f4f6}
            .${UI_PREFIX}-nav button.${UI_PREFIX}-nav--active{background:#e5e7eb;font-weight:600}
            .${UI_PREFIX}-chip{display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:12px;border:1px solid #9ca3af;background:#fff;font:12px system-ui,sans-serif;cursor:grab;user-select:none}
            .${UI_PREFIX}-chip--used{background:#e0f2fe;border-color:#0284c7}
            .${UI_PREFIX}-chips{display:flex;gap:6px;flex-wrap:wrap;min-height:30px;padding:4px;border:1px dashed #d1d5db;border-radius:6px;background:#fff}
            .${UI_PREFIX}-check{display:flex;align-items:center;gap:6px;font-size:12.5px;grid-column:1/-1}
            .${UI_PREFIX}-buttons{display:flex;justify-content:flex-end;gap:8px;margin-top:12px;flex-wrap:wrap;align-items:center}
            .${UI_PREFIX}-modal--wide{width:920px}
            .${UI_PREFIX}-tabs{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0}
            .${UI_PREFIX}-rates-table{border-collapse:collapse;width:100%;font:12px system-ui,sans-serif}
            .${UI_PREFIX}-rates-table th,.${UI_PREFIX}-rates-table td{border-bottom:1px solid #e5e7eb;padding:3px 4px;text-align:left}
            .${UI_PREFIX}-rates-table input{width:100%;box-sizing:border-box;font:12px system-ui,sans-serif;padding:3px 5px;border:1px solid #d1d5db;border-radius:4px}
            .${UI_PREFIX}-rates-table input.${UI_PREFIX}-num{width:80px;text-align:right}
            .${UI_PREFIX}-modal--xwide{width:1400px}
            .${UI_PREFIX}-rates-table select{font:12px system-ui,sans-serif;padding:2px 3px;border:1px solid #d1d5db;border-radius:4px}
            .${UI_PREFIX}-rates-table .${UI_PREFIX}-changed{border-color:#f59e0b;background:#fffbeb}
            .${UI_PREFIX}-rates-table td.${UI_PREFIX}-info{font-size:11.5px;min-width:220px;max-width:320px}
        `;
        const style = document.createElement('style');
        style.id = `${UI_PREFIX}-style`;
        style.textContent = css;
        (document.head || document.documentElement).appendChild(style);
    }

    function toast(message, options = {}) {
        const type = options.type || 'info';
        let host = document.getElementById(`${UI_PREFIX}-toasts`);
        if (!host) {
            host = document.createElement('div');
            host.id = `${UI_PREFIX}-toasts`;
            host.className = `${UI_PREFIX}-toasts`;
            document.body.appendChild(host);
        }
        if (options.id) document.getElementById(options.id)?.remove();
        const el = document.createElement('div');
        if (options.id) el.id = options.id;
        el.className = `${UI_PREFIX}-toast ${UI_PREFIX}-toast--${type}`;
        el.title = 'Klicken zum Schließen';
        const body = document.createElement('div');
        body.textContent = message;
        el.appendChild(body);
        if (Array.isArray(options.list) && options.list.length) {
            const ul = document.createElement('ul');
            options.list.forEach((item) => {
                const li = document.createElement('li');
                li.textContent = item;
                ul.appendChild(li);
            });
            el.appendChild(ul);
        }
        if (Array.isArray(options.actions) && options.actions.length) {
            const bar = document.createElement('div');
            bar.className = `${UI_PREFIX}-toast__actions`;
            for (const a of options.actions) {
                const btn = document.createElement(a.href ? 'a' : 'button');
                btn.textContent = a.label;
                if (a.href) {
                    btn.href = a.href;
                    btn.target = '_blank';
                    btn.rel = 'noopener noreferrer';
                    if (a.download) btn.download = a.download;
                }
                btn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    if (a.onClick) a.onClick(ev);
                    if (a.closeOnClick !== false) el.remove();
                });
                bar.appendChild(btn);
            }
            el.appendChild(bar);
        }
        const hint = document.createElement('small');
        hint.textContent = 'Klicken zum Schließen';
        el.appendChild(hint);
        el.addEventListener('click', () => el.remove());
        host.appendChild(el);
        const timeout = options.sticky ? 0 : options.timeoutMs || (type === 'info' ? 6000 : 0);
        if (timeout) setTimeout(() => el.remove(), timeout);
        return { close: () => el.remove(), element: el };
    }

    /** Datumseingabe: nach zwei Ziffern für Tag bzw. Monat folgt automatisch der Punkt. */
    const dateAutoDot = (v) => (/^\d{2}$|^\d{1,2}\.\d{2}$/.test(String(v)) ? `${v}.` : String(v));

    /**
     * Datumsfeld: freie Eingabe (z. B. „1.1.26“ -> „01.01.2026“ beim Verlassen) plus Kalender-Knopf (native Auswahl).
     * get() liefert TT.MM.JJJJ bzw. bei ungültiger Eingabe den Rohtext (Prüfung beim Speichern).
     */
    function createDateInput(value, ariaLabel, { startFrom = null } = {}) {
        const box = document.createElement('span');
        box.className = `${UI_PREFIX}-date`;
        box.style.cssText = 'display:flex;gap:4px;align-items:center;position:relative';
        const input = document.createElement('input');
        input.type = 'text';
        input.value = value || '';
        input.placeholder = 'TT.MM.JJJJ';
        input.autocomplete = 'off';
        input.style.flex = '1';
        if (ariaLabel) input.setAttribute('aria-label', ariaLabel);
        const picker = document.createElement('input');
        picker.type = 'date';
        picker.tabIndex = -1;
        picker.setAttribute('aria-hidden', 'true');
        picker.style.cssText = 'position:absolute;right:0;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none';
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = '📅';
        button.title = 'Datum im Kalender wählen';
        button.setAttribute('aria-label', 'Datum im Kalender wählen');
        button.style.cssText = 'border:1px solid #d1d5db;background:#fff;border-radius:6px;padding:2px 6px;cursor:pointer;height:28px;min-height:0;min-width:0;line-height:1;flex:0 0 auto';
        const check = () => {
            const normalized = normalizeDateInput(input.value);
            const bad = normalized === null && !isNa(input.value);
            if (normalized) input.value = normalized;
            input.style.borderColor = bad ? '#dc2626' : '';
            input.title = bad ? 'Ungültiges Datum – bitte TT.MM.JJJJ' : '';
        };
        input.addEventListener('blur', check);
        // „01“ -> „01.“, „01.10“ -> „01.10.“ (nur beim Tippen, nicht beim Löschen; Rückmeldung 18.12.2026)
        input.addEventListener('input', (ev) => {
            if (ev.inputType && !/^insert/.test(ev.inputType)) return;
            const next = dateAutoDot(input.value);
            if (next !== input.value) input.value = next;
        });
        button.addEventListener('click', () => {
            // leeres Feld: Kalender beim Datum des Bezugsfelds (z. B. „Zugestellt am“ ab „Versand am“) öffnen
            const iso = toIsoDate(normalizeDateInput(input.value) || '') || (startFrom ? toIsoDate(normalizeDateInput(startFrom() || '') || '') : '');
            picker.value = iso || '';
            try {
                if (typeof picker.showPicker === 'function') picker.showPicker();
                else picker.click();
            } catch {
                picker.click(); // Browser ohne showPicker-Erlaubnis
            }
        });
        picker.addEventListener('change', () => {
            if (picker.value) input.value = picker.value.split('-').reverse().join('.');
            check();
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        box.append(input, button, picker);
        return { element: box, input, get: () => normalizeDateInput(input.value) || input.value.trim() };
    }

    // „(TT.MM.JJJJ)“ oder „(TT.MM.JJJJ, Zusatz)“ -> Datumsfeld mit Kalender (Kleinanzeigen „Versand am“ hatte keinen, 23.11.2026)
    const isDateField = (f) => f.type === 'date' || /\(TT\.MM\.JJJJ[,)]/.test(f.label || '');

    /**
     * Kategorie-Text der Kleinanzeigen-Liste zuordnen -> [Haupt, Unter]. Freitext aus früheren Versionen („Haus & Garten Küche“)
     * wird über den Anfang zugeordnet („Haus & Garten“ > „Küche & Esszimmer“), sonst bleibt der Text unverändert (Rückmeldung 20.12.2026).
     */
    function matchCategory(value, categories) {
        const s = cleanText(String(value || ''));
        if (!s || isNa(s)) return ['', ''];
        const [a, b = ''] = s.split(/\s*(?:>|→)\s*/);
        const list = categories || [];
        const main = list.find((c) => c.name === a) || list.filter((c) => s.toLowerCase().startsWith(c.name.toLowerCase())).sort((x, y) => y.name.length - x.name.length)[0];
        if (!main) return [a, b];
        if (main.name === a && (!b || main.subs.includes(b))) return [a, b];
        const rest = (main.name === a ? b : s.slice(main.name.length)).replace(/^[\s>→,-]+/, '').trim().toLowerCase();
        const first = (x) => x.toLowerCase().split(/[\s&,-]+/)[0];
        const sub = rest ? main.subs.find((x) => x.toLowerCase() === rest) || main.subs.find((x) => x.toLowerCase().startsWith(rest) || first(x) === rest.split(/\s+/)[0]) : '';
        return [main.name, sub || (main.name === a ? b : '')];
    }

    /**
     * Generisches Formular-Popup.
     * sections: [{ title, hint, fields: [{ key, label, type, options, value, original, wide, hint, missing }] }]
     * buttons:  [{ label, value, primary }]  -> Promise<{ button, values }> bzw. null bei Abbruch
     */
    function openForm({ title, hint, sections, buttons, validate, rules, compute, stickyTitle, footerNote, wide, nav }) {
        return new Promise((resolve) => {
            document.getElementById(`${UI_PREFIX}-modal`)?.remove();
            const overlay = document.createElement('div');
            overlay.id = `${UI_PREFIX}-modal`;
            overlay.className = `${UI_PREFIX}-overlay`;
            const modal = document.createElement('div');
            modal.className = `${UI_PREFIX}-modal${wide ? ` ${UI_PREFIX}-modal--wide` : ''}`;
            // schmale, fixierte Titelzeile: um welchen Artikel geht es (Rückmeldung 18.12.2026)
            modal.innerHTML = `${stickyTitle ? `<div class="${UI_PREFIX}-sticky" title="${escapeHtml(stickyTitle)}">${escapeHtml(stickyTitle)}</div>` : ''}<h3>${escapeHtml(title)}</h3>${hint ? `<p class="${UI_PREFIX}-hint">${escapeHtml(hint)}</p>` : ''}`;
            const inputs = new Map();
            const setters = new Map();
            const wraps = new Map();
            const pairs = [];
            const sectionBoxes = [];
            // Einstellungsseite: Seitennavigation links, Abschnitte rechts (Rückmeldung 20.12.2026)
            const body = document.createElement('div');
            if (nav) body.className = `${UI_PREFIX}-navbody`;
            const content = nav ? document.createElement('div') : modal;

            for (const sec of sections) {
                const box = document.createElement('div');
                box.className = `${UI_PREFIX}-section`;
                box.innerHTML = `<h4>${escapeHtml(sec.title)}</h4>${sec.hint ? `<p class="${UI_PREFIX}-hint">${escapeHtml(sec.hint)}</p>` : ''}`;
                const grid = document.createElement('div');
                grid.className = `${UI_PREFIX}-grid`;
                for (const f of sec.fields) {
                    const value = f.value === undefined || f.value === null ? '' : f.value;
                    if (f.type === 'custom') {
                        // eigener Baustein (z. B. Dateinamen-Baukasten, Versandkosten-Tabelle): render(box) -> { get }
                        const box = document.createElement('div');
                        box.className = `${UI_PREFIX}-field ${UI_PREFIX}-field--wide`;
                        if (f.label) box.appendChild(document.createTextNode(f.label));
                        const handle = f.render(box);
                        grid.appendChild(box);
                        inputs.set(f.key, () => handle.get());
                        wraps.set(f.key, box);
                        continue;
                    }
                    if (f.type === 'checkbox') {
                        const lab = document.createElement('label');
                        lab.className = `${UI_PREFIX}-check`;
                        const cb = document.createElement('input');
                        cb.type = 'checkbox';
                        cb.checked = Boolean(value);
                        lab.append(cb, document.createTextNode(f.label));
                        grid.appendChild(lab);
                        inputs.set(f.key, () => cb.checked);
                        wraps.set(f.key, lab);
                        continue;
                    }
                    if (f.type === 'image' || f.type === 'images') {
                        // Foto(s) (JPEG/PNG, unverändert gespeichert), auch per Drag & Drop; f.onPick(photo, {set, status}) z. B. für die Texterkennung
                        const multi = f.type === 'images';
                        const box = document.createElement('div');
                        box.className = `${UI_PREFIX}-field ${UI_PREFIX}-field--wide`;
                        box.appendChild(document.createTextNode(f.label));
                        let current = multi ? [...(Array.isArray(f.value) ? f.value : [])] : f.value || null;
                        const previews = document.createElement('div');
                        previews.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin-top:4px';
                        const status = document.createElement('span');
                        status.className = `${UI_PREFIX}-hint`;
                        const file = document.createElement('input');
                        file.type = 'file';
                        file.accept = 'image/jpeg,image/png';
                        file.multiple = multi;
                        file.setAttribute('aria-label', f.label);
                        const dropHint = document.createElement('span');
                        dropHint.className = `${UI_PREFIX}-hint`;
                        dropHint.textContent = multi ? 'oder Bilder hierher ziehen' : 'oder Foto hierher ziehen';
                        const remove = document.createElement('button');
                        remove.type = 'button';
                        remove.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
                        remove.textContent = multi ? '✕ Alle entfernen' : '✕ Foto entfernen';
                        const list = () => (multi ? current : current ? [current] : []);
                        // aktuell verwendete Bilder (z. B. gesicherte Anzeigenbilder): Hauptbild = Piktogramm auf dem Beleg, mit Abstand davor (Rückmeldung 20.12.2026)
                        const stored = document.createElement('div');
                        stored.className = `${UI_PREFIX}-stored`;
                        const showStored = () => {
                            const imgs = list().length ? [] : f.current || [];
                            stored.replaceChildren(...imgs.map((img, i) => {
                                const fig = document.createElement('figure');
                                fig.className = i === 0 ? `${UI_PREFIX}-mainimg` : '';
                                const el = document.createElement('img');
                                el.src = img.dataUrl;
                                el.title = img.filename || '';
                                const cap = document.createElement('figcaption');
                                cap.textContent = i === 0 ? 'Hauptbild (Beleg)' : `${i + 1}.`;
                                fig.append(el, cap);
                                return fig;
                            }));
                            stored.hidden = !imgs.length;
                        };
                        const show = () => {
                            previews.replaceChildren(...list().map((img) => {
                                const el = document.createElement('img');
                                el.src = img.dataUrl;
                                el.title = img.filename || '';
                                el.style.cssText = `max-width:${multi ? 90 : 160}px;max-height:${multi ? 70 : 120}px;border:1px solid #d1d5db;border-radius:4px`;
                                return el;
                            }));
                            remove.hidden = !list().length;
                            showStored();
                        };
                        const accept = async (files) => {
                            for (const picked of Array.from(files || []).slice(0, multi ? 30 : 1)) {
                                if (!/^image\/(jpeg|png)$/.test(picked.type)) { status.textContent = 'Bitte JPEG- oder PNG-Bilder wählen.'; continue; }
                                if (picked.size > 12 * 1024 * 1024) { status.textContent = 'Bild ist größer als 12 MB – bitte verkleinern.'; continue; }
                                const photo = { dataUrl: await blobToDataUrl(picked), filename: picked.name, mimeType: picked.type, addedAt: new Date().toISOString() };
                                if (multi) current.push(photo);
                                else current = photo;
                                status.textContent = '';
                                if (f.onPick) await f.onPick(photo, { set: (key, v) => setters.get(key)?.(v), status: (t) => { status.textContent = t; } });
                            }
                            show();
                        };
                        file.addEventListener('change', () => { void accept(file.files); });
                        box.addEventListener('dragover', (ev) => { ev.preventDefault(); box.classList.add(`${UI_PREFIX}-drop`); });
                        box.addEventListener('dragleave', () => box.classList.remove(`${UI_PREFIX}-drop`));
                        box.addEventListener('drop', (ev) => {
                            ev.preventDefault();
                            box.classList.remove(`${UI_PREFIX}-drop`);
                            void accept(ev.dataTransfer && ev.dataTransfer.files);
                        });
                        remove.addEventListener('click', () => { current = multi ? [] : null; file.value = ''; status.textContent = ''; show(); });
                        show();
                        if (f.hint) status.textContent = f.hint;
                        box.append(stored, file, dropHint, previews, remove, status);
                        grid.appendChild(box);
                        inputs.set(f.key, () => current);
                        wraps.set(f.key, box);
                        continue;
                    }
                    if (f.type === 'messages') {
                        // Nachrichten einzeln aus dem Export nehmen; Haken = im PDF (Rückmeldung 18.12.2026)
                        const box = document.createElement('div');
                        box.className = `${UI_PREFIX}-field ${UI_PREFIX}-field--wide`;
                        box.appendChild(document.createTextNode(f.label));
                        const listBox = document.createElement('div');
                        listBox.className = `${UI_PREFIX}-msglist`;
                        const hidden = new Set(f.value || []);
                        const boxes = (f.messages || []).map((m) => {
                            const lab = document.createElement('label');
                            const cb = document.createElement('input');
                            cb.type = 'checkbox';
                            cb.checked = !hidden.has(m.key);
                            cb.dataset.key = f.key;
                            const text = document.createElement('span');
                            text.textContent = `${m.date ? `${m.date} · ` : ''}${m.own ? 'Ich' : 'Partner'}: ${m.text}`;
                            lab.append(cb, text);
                            lab.dataset.at = m.at || '';
                            listBox.appendChild(lab);
                            return { m, cb, lab };
                        });
                        box.appendChild(listBox);
                        // „Alle aktivieren“ / „Alle abwählen“ (Rückmeldung 20.12.2026)
                        const allBar = document.createElement('div');
                        allBar.style.cssText = 'display:flex;gap:6px;margin:2px 0 4px';
                        for (const [label, on] of [['Alle aktivieren', true], ['Alle abwählen', false]]) {
                            const b = document.createElement('button');
                            b.type = 'button';
                            b.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
                            b.textContent = label;
                            b.addEventListener('click', () => {
                                boxes.forEach((x) => { x.cb.checked = on; });
                                listBox.dispatchEvent(new Event('change', { bubbles: true }));
                            });
                            allBar.appendChild(b);
                        }
                        box.insertBefore(allBar, listBox);
                        grid.appendChild(box);
                        inputs.set(f.key, () => boxes.filter((b) => !b.cb.checked).map((b) => b.m.key));
                        // Stichtag (falls vorhanden) graut spätere Nachrichten aus
                        setters.set(`${f.key}:cutoff`, (cutoff) => boxes.forEach((b) => b.lab.classList.toggle(`${UI_PREFIX}-cut`, afterCutoff(b.m.at, cutoff))));
                        wraps.set(f.key, box);
                        continue;
                    }
                    if (f.type === 'paymentTable') {
                        // Zahlungsarten mit Haken „Käuferschutz (als Käufer)“ / „Gebühr (als Verkäufer)“
                        const box = document.createElement('div');
                        box.className = `${UI_PREFIX}-field ${UI_PREFIX}-field--wide`;
                        box.appendChild(document.createTextNode(f.label));
                        const table = document.createElement('table');
                        table.className = `${UI_PREFIX}-rates-table`;
                        table.innerHTML = '<thead><tr><th>Zahlungsart</th><th>Käuferschutz (als Käufer)</th><th>Gebühr (als Verkäufer)</th><th></th></tr></thead>';
                        const body = document.createElement('tbody');
                        const rowsOf = [];
                        const addRow = (r) => {
                            const tr = document.createElement('tr');
                            const name = document.createElement('input');
                            name.defaultValue = r.name || '';
                            name.setAttribute('aria-label', 'Zahlungsart');
                            const buyer = document.createElement('input');
                            buyer.type = 'checkbox';
                            buyer.checked = Boolean(r.buyerFee);
                            buyer.setAttribute('aria-label', 'Käuferschutz als Käufer');
                            const seller = document.createElement('input');
                            seller.type = 'checkbox';
                            seller.checked = Boolean(r.sellerFee);
                            seller.setAttribute('aria-label', 'Gebühr als Verkäufer');
                            const del = document.createElement('button');
                            del.type = 'button';
                            del.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
                            del.textContent = '✕';
                            const row = { name, buyer, seller };
                            del.addEventListener('click', () => { tr.remove(); rowsOf.splice(rowsOf.indexOf(row), 1); });
                            [name, buyer, seller, del].forEach((el) => { const td = document.createElement('td'); td.appendChild(el); tr.appendChild(td); });
                            body.appendChild(tr);
                            rowsOf.push(row);
                        };
                        (f.value || []).forEach(addRow);
                        table.appendChild(body);
                        const add = document.createElement('button');
                        add.type = 'button';
                        add.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
                        add.textContent = '+ Zahlungsart';
                        add.addEventListener('click', () => addRow({ name: '' }));
                        box.append(table, add);
                        grid.appendChild(box);
                        inputs.set(f.key, () => rowsOf.map((r) => ({ name: cleanText(r.name.value), buyerFee: r.buyer.checked, sellerFee: r.seller.checked })).filter((r) => r.name));
                        wraps.set(f.key, box);
                        continue;
                    }
                    if (f.type === 'category' && Array.isArray(f.categories) && f.categories.length) {
                        // Haupt- und Unterkategorie als Auswahl; Wert „Haupt > Unter“ (Liste von kleinanzeigen.de/s-kategorien.html)
                        const wrap = document.createElement('div');
                        wrap.className = `${UI_PREFIX}-field`;
                        wrap.appendChild(document.createTextNode(f.label));
                        const row = document.createElement('div');
                        row.style.cssText = 'display:flex;gap:6px';
                        const [mainVal, subVal] = matchCategory(value, f.categories);
                        const main = document.createElement('select');
                        const sub = document.createElement('select');
                        main.dataset.key = f.key;
                        sub.dataset.key = f.key;
                        main.setAttribute('aria-label', `${f.label} (Hauptkategorie)`);
                        sub.setAttribute('aria-label', `${f.label} (Unterkategorie)`);
                        const fill = (sel, names, val) => {
                            const opts = [['', '–'], ...names.map((n) => [n, n])];
                            if (val && !names.includes(val)) opts.push([val, val]);
                            sel.replaceChildren(...opts.map(([v, l]) => { const o = document.createElement('option'); o.value = v; o.textContent = l; return o; }));
                            sel.value = val || '';
                        };
                        const subsOf = (name) => (f.categories.find((c) => c.name === name) || { subs: [] }).subs;
                        fill(main, f.categories.map((c) => c.name), isNa(mainVal) ? '' : mainVal || '');
                        fill(sub, subsOf(main.value), subVal || '');
                        main.addEventListener('change', () => fill(sub, subsOf(main.value), ''));
                        row.append(main, sub);
                        wrap.appendChild(row);
                        if (f.original !== undefined && String(f.original) !== String(value)) wrap.classList.add(`${UI_PREFIX}-field--changed`);
                        wrap.dataset.original = f.original ?? '';
                        grid.appendChild(wrap);
                        inputs.set(f.key, () => (main.value ? [main.value, sub.value].filter(Boolean).join(' > ') : String(value || '')));
                        wraps.set(f.key, wrap);
                        continue;
                    }
                    if (f.type === 'choiceAmount') {
                        // Auswahl + Betrag in einer Zeile (z. B. Versand: Abholung / inkl. / Euro); Betrag nur bei „Euro“
                        const wrap = document.createElement('div');
                        wrap.className = `${UI_PREFIX}-field`;
                        wrap.appendChild(document.createTextNode(f.label));
                        const row = document.createElement('div');
                        row.style.cssText = 'display:flex;gap:6px';
                        const sel = document.createElement('select');
                        const amount = document.createElement('input');
                        sel.dataset.key = f.key;
                        amount.dataset.key = f.key;
                        sel.setAttribute('aria-label', `${f.label} (Art)`);
                        amount.setAttribute('aria-label', `${f.label} (Betrag)`);
                        amount.autocomplete = 'off';
                        amount.placeholder = 'Betrag';
                        for (const [v, l] of f.choices) { const o = document.createElement('option'); o.value = v; o.textContent = l; sel.appendChild(o); }
                        const split = f.classify || ((raw) => {
                            const s = String(raw ?? '').trim();
                            const choice = f.choices.find(([v]) => v !== f.amountChoice && s && s.toLowerCase().startsWith(v.toLowerCase()));
                            return choice ? [choice[0], ''] : [f.amountChoice, isNa(s) ? '' : s];
                        });
                        const [c0, a0] = split(value);
                        sel.value = c0;
                        amount.value = a0;
                        const sync = () => { amount.dataset.off = sel.value !== f.amountChoice ? '1' : ''; amount.disabled = sel.value !== f.amountChoice; amount.style.background = amount.disabled ? '#e5e7eb' : ''; };
                        sel.addEventListener('change', sync);
                        sync();
                        row.append(sel, amount);
                        wrap.appendChild(row);
                        if (f.original !== undefined && String(f.original) !== String(value)) wrap.classList.add(`${UI_PREFIX}-field--changed`);
                        wrap.dataset.original = f.original ?? '';
                        grid.appendChild(wrap);
                        inputs.set(f.key, () => (sel.value === f.amountChoice ? amount.value.trim() : sel.value));
                        setters.set(f.key, (v) => { const [c, a] = split(v); sel.value = c; amount.value = a; sync(); });
                        wraps.set(f.key, wrap);
                        continue;
                    }
                    if (f.type === 'pair') {
                        // zwei Eingaben in einer Zelle (z. B. Artikelpreis | Gesamt): eine wird bearbeitet, die andere ist grau und berechnet
                        const wrap = document.createElement('div');
                        wrap.className = `${UI_PREFIX}-field`;
                        wrap.appendChild(document.createTextNode(f.label));
                        const row = document.createElement('div');
                        row.style.cssText = 'display:flex;gap:6px';
                        const mkInput = (key, label, val) => {
                            const box = document.createElement('label');
                            box.style.cssText = 'display:flex;flex-direction:column;gap:1px;flex:1;font-size:10.5px;color:#6b7280';
                            const input = document.createElement('input');
                            input.type = 'text';
                            input.autocomplete = 'off';
                            input.value = val ?? '';
                            input.dataset.key = key;
                            input.setAttribute('aria-label', label);
                            box.append(document.createTextNode(label), input);
                            row.appendChild(box);
                            inputs.set(key, () => input.value.trim());
                            setters.set(key, (v) => { input.value = v; });
                            return input;
                        };
                        const first = mkInput(f.key, f.firstLabel || 'Wert', value);
                        const second = mkInput(f.second.key, f.second.label, f.second.value);
                        pairs.push({ first, second, source: first });
                        wrap.appendChild(row);
                        if (f.original !== undefined && String(f.original) !== String(value)) wrap.classList.add(`${UI_PREFIX}-field--changed`);
                        wrap.dataset.original = f.original ?? '';
                        grid.appendChild(wrap);
                        wraps.set(f.key, wrap);
                        continue;
                    }
                    const wrap = document.createElement('label');
                    wrap.className = `${UI_PREFIX}-field${f.wide || f.type === 'textarea' ? ` ${UI_PREFIX}-field--wide` : ''}${f.missing ? ` ${UI_PREFIX}-field--missing` : ''}`;
                    if (f.missing) wrap.dataset.missing = '1';
                    wrap.appendChild(document.createTextNode(f.label));
                    wrap.dataset.label = f.label;
                    wraps.set(f.key, wrap);
                    wrap.dataset.original = f.original ?? '';
                    let input;
                    if (isDateField(f)) {
                        const date = createDateInput(value, f.label, { startFrom: f.pickerFrom ? () => (inputs.get(f.pickerFrom) ? inputs.get(f.pickerFrom)() : '') : null });
                        if (f.original !== undefined && String(f.original) !== String(value)) wrap.classList.add(`${UI_PREFIX}-field--changed`);
                        if (f.hint) date.input.title = f.hint;
                        wrap.appendChild(date.element);
                        grid.appendChild(wrap);
                        inputs.set(f.key, date.get);
                        continue;
                    }
                    if (f.type === 'select') {
                        input = document.createElement('select');
                        const opts = [...(f.options || [])];
                        if (value && !opts.some((o) => o[0] === value)) opts.unshift([value, value]);
                        for (const [v, l] of opts) {
                            const o = document.createElement('option');
                            o.value = v;
                            o.textContent = l;
                            input.appendChild(o);
                        }
                        input.value = value;
                    } else if (f.type === 'textarea') {
                        input = document.createElement('textarea');
                        input.rows = f.rows || 4;
                        input.value = value;
                    } else {
                        input = document.createElement('input');
                        input.type = f.type === 'password' ? 'password' : f.type === 'color' ? 'color' : 'text';
                        input.value = value;
                        input.autocomplete = 'off';
                        if (f.type === 'readonly') {
                            input.readOnly = true;
                            input.style.background = '#e5e7eb';
                        }
                        if (f.placeholder) input.placeholder = f.placeholder;
                        if (f.suggestions && f.suggestions.length) {
                            // frühere Einträge zum Auswählen (Klick zeigt die Liste, sofern der Browser showPicker kennt)
                            const list = document.createElement('datalist');
                            list.id = `${UI_PREFIX}-list-${f.key}`;
                            for (const s of f.suggestions) {
                                const o = document.createElement('option');
                                o.value = s;
                                list.appendChild(o);
                            }
                            input.setAttribute('list', list.id);
                            input.addEventListener('click', () => { try { input.showPicker(); } catch { /* Browser ohne showPicker für Listen */ } });
                            wrap.appendChild(list);
                        }
                    }
                    input.dataset.key = f.key;
                    if (f.original !== undefined && String(f.original) !== String(value)) wrap.classList.add(`${UI_PREFIX}-field--changed`);
                    if (f.hint) input.title = f.hint;
                    wrap.appendChild(input);
                    grid.appendChild(wrap);
                    inputs.set(f.key, () => input.value.trim());
                    setters.set(f.key, (v) => { input.value = v; wrap.classList.add(`${UI_PREFIX}-field--changed`); });
                }
                box.appendChild(grid);
                content.appendChild(box);
                sectionBoxes.push({ box, keys: sec.fields.map((f) => f.key), title: sec.title });
            }
            if (nav) {
                // Navigation: „Alle“ zeigt alles, sonst nur der gewählte Abschnitt
                const menu = document.createElement('nav');
                menu.className = `${UI_PREFIX}-nav`;
                const select = (idx) => {
                    sectionBoxes.forEach((s, i) => { s.box.hidden = idx >= 0 && i !== idx; });
                    menu.querySelectorAll('button').forEach((b, i) => b.classList.toggle(`${UI_PREFIX}-nav--active`, i === idx + 1));
                };
                ['Alle', ...sectionBoxes.map((s) => s.title)].forEach((label, i) => {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.textContent = label;
                    b.addEventListener('click', () => select(i - 1));
                    menu.appendChild(b);
                });
                body.append(menu, content);
                modal.appendChild(body);
                select(-1);
            }

            // Abhängige Felder (z. B. „Zu verschenken“ -> Preis/Versand) deaktivieren; Werte bleiben erhalten.
            // Klick auf ein graues Feld schaltet es frei (Rückmeldung 18.12.2026); manuell geänderte Felder sind von Anfang an frei.
            const reasons = new Map();
            const unlocked = new Set();
            wraps.forEach((wrap, key) => { if (wrap.classList.contains(`${UI_PREFIX}-field--changed`)) unlocked.add(key); });
            const valuesNow = () => { const values = {}; inputs.forEach((getter, key) => { values[key] = getter(); }); return values; };
            const applyRules = () => {
                reasons.clear();
                if (rules) {
                    const list = rules(valuesNow());
                    const off = new Set(list);
                    const hidden = new Set(list.hidden || []);
                    const required = new Set(list.missing || []);
                    const labels = list.labels || {};
                    wraps.forEach((wrap, key) => {
                        const disabled = off.has(key) && !unlocked.has(key);
                        wrap.querySelectorAll('input,select,textarea,button').forEach((el) => {
                            el.disabled = disabled || el.dataset.off === '1';
                            // Firefox leitet Klicks auf deaktivierte Felder nicht weiter -> Klick geht an die Zelle (Freischalten)
                            el.style.pointerEvents = disabled ? 'none' : '';
                        });
                        wrap.style.opacity = disabled ? '0.45' : '';
                        wrap.style.display = hidden.has(key) ? 'none' : '';
                        // Beschriftung je nach Lage (z. B. Abholung: „Abgeholt am“ statt „Versand am“)
                        if (wrap.dataset.label && wrap.firstChild && wrap.firstChild.nodeType === 3) {
                            const text = labels[key] || wrap.dataset.label;
                            if (wrap.firstChild.nodeValue !== text) {
                                wrap.firstChild.nodeValue = text;
                                wrap.querySelectorAll('input:not([type=date]),select,textarea').forEach((el) => el.setAttribute('aria-label', text));
                            }
                        }
                        const current = inputs.get(key) ? inputs.get(key)() : '';
                        // rot: fehlt („n/a“) bzw. für den Beleg nötig und leer (Rückmeldung 20.12.2026)
                        const empty = typeof current !== 'string' || isNa(current);
                        wrap.classList.toggle(`${UI_PREFIX}-field--missing`, !disabled && !hidden.has(key) && ((wrap.dataset.missing === '1' && empty) || required.has(key)));
                        if (disabled) reasons.set(key, `Grau: ${(list.reasons && list.reasons[key]) || 'für diese Art der Übergabe nicht nötig'} – Klick schaltet das Feld frei.`);
                    });
                    for (const s of sectionBoxes) s.box.style.display = s.keys.length && s.keys.every((k) => hidden.has(k)) ? 'none' : '';
                }
                for (const p of pairs) {
                    const derived = p.source === p.first ? p.second : p.first;
                    derived.readOnly = true;
                    derived.style.background = '#e5e7eb';
                    derived.title = 'Grau: wird aus dem anderen Feld berechnet – zum Bearbeiten anklicken';
                    p.source.readOnly = false;
                    p.source.style.background = '';
                    p.source.title = '';
                }
                wraps.forEach((wrap, key) => {
                    const current = inputs.get(key) ? inputs.get(key)() : undefined;
                    const text = reasons.get(key)
                        || (wrap.classList.contains(`${UI_PREFIX}-field--missing`) ? 'Rot umrandet: Wert fehlt („n/a“) bzw. wird für den Beleg gebraucht – bitte ergänzen.' : '')
                        || (autoValues.has(key) && autoValues.get(key) === current ? 'Automatisch berechnet (z. B. PayPal-Gebühr aus Preis + Versand und den Einstellungen) – kann überschrieben werden.' : '')
                        || (wrap.classList.contains(`${UI_PREFIX}-field--changed`) ? `Orange: manuell geändert (ausgelesen: „${wrap.dataset.original || 'leer'}“). Gilt auch für künftige Exporte; „Konversation zurücksetzen“ stellt den Wert wieder her.` : '');
                    wrap.dataset.reason = text;
                    wrap.title = text;
                });
            };
            // berechnete Felder (z. B. Gesamt aus Artikelpreis + Versand, PayPal-Gebühr): Vorschläge merken, damit sie weiter mitlaufen
            const autoValues = new Map();
            const runCompute = (source) => {
                if (!compute) return;
                const updates = compute(valuesNow(), source, (key) => autoValues.has(key) && autoValues.get(key) === (inputs.get(key) ? inputs.get(key)() : undefined)) || {};
                for (const [key, v] of Object.entries(updates)) {
                    if (key === source || !setters.has(key)) continue;
                    setters.get(key)(v);
                    autoValues.set(key, v);
                }
            };
            for (const p of pairs) {
                for (const el of [p.first, p.second]) {
                    el.addEventListener('focus', () => {
                        if (p.source === el) return;
                        p.source = el;
                        applyRules();
                    });
                }
            }
            modal.addEventListener('input', (ev) => { runCompute(ev.target.dataset && ev.target.dataset.key); applyRules(); });
            modal.addEventListener('change', (ev) => { runCompute(ev.target.dataset && ev.target.dataset.key); applyRules(); });
            runCompute(pairs[0] ? pairs[0].first.dataset.key : '');
            applyRules();
            // Klick auf graues Feld: freischalten. Klick auf markiertes Feld: kleines Popup mit dem Grund (Tooltip zusätzlich über title).
            // Das Popup schließt per Klick (ohne in das Feld darunter durchzuklicken) und bei jedem Klick auf ein anderes Feld.
            const closeBubble = () => modal.querySelector(`.${UI_PREFIX}-reason`)?.remove();
            modal.addEventListener('click', (ev) => {
                const target = ev.target instanceof Element ? ev.target : null;
                if (target && target.closest(`.${UI_PREFIX}-reason`)) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    closeBubble();
                    return;
                }
                closeBubble();
                const wrap = target ? target.closest(`.${UI_PREFIX}-field`) : null;
                if (!wrap) return;
                const key = [...wraps.entries()].find(([, w]) => w === wrap)?.[0];
                if (key && reasons.has(key)) {
                    unlocked.add(key);
                    applyRules();
                    wrap.querySelector('input:not([type=hidden]),select,textarea')?.focus();
                    return;
                }
                if (!wrap.dataset.reason) return;
                const bubble = document.createElement('div');
                bubble.className = `${UI_PREFIX}-reason`;
                bubble.setAttribute('role', 'status');
                bubble.title = 'Klicken zum Schließen';
                bubble.textContent = wrap.dataset.reason;
                // Klick auf das Popup schließt es; der Fokus bleibt im Feld (kein „Durchklicken“)
                bubble.addEventListener('mousedown', (e) => e.preventDefault());
                wrap.style.position = 'relative';
                wrap.appendChild(bubble);
            });
            modal.addEventListener('focusin', (ev) => { if (!(ev.target instanceof Element && ev.target.closest(`.${UI_PREFIX}-reason`))) closeBubble(); });

            const bar = document.createElement('div');
            bar.className = `${UI_PREFIX}-buttons`;
            // Fehlermeldung im Dialog statt Meldung hinter dem Dialog; betroffenes Feld wird hervorgehoben (Rückmeldung 20.12.2026)
            const errorBox = document.createElement('div');
            errorBox.className = `${UI_PREFIX}-error`;
            errorBox.setAttribute('role', 'alert');
            errorBox.hidden = true;
            const showError = (err) => {
                modal.querySelectorAll(`.${UI_PREFIX}-field--error`).forEach((w) => w.classList.remove(`${UI_PREFIX}-field--error`));
                errorBox.textContent = `⚠️ Ungültige Eingabe: ${err.message || err}`;
                errorBox.hidden = false;
                const wrap = err.field && wraps.get(err.field);
                if (wrap) {
                    wrap.classList.add(`${UI_PREFIX}-field--error`);
                    const sec = sectionBoxes.find((s) => s.box.contains(wrap));
                    if (sec) sec.box.hidden = false;
                    wrap.scrollIntoView({ block: 'center' });
                    wrap.querySelector('input:not([type=hidden]):not([type=date]),select,textarea')?.focus();
                }
            };
            if (footerNote) {
                const note = document.createElement('span');
                note.className = `${UI_PREFIX}-version`;
                note.textContent = footerNote;
                bar.appendChild(note);
            }
            const close = (result) => {
                overlay.remove();
                resolve(result);
            };
            for (const b of buttons) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `${UI_PREFIX}-btn${b.primary ? '' : ` ${UI_PREFIX}-btn--ghost`}`;
                btn.textContent = b.label;
                btn.addEventListener('click', () => {
                    if (b.value === null) {
                        close(null);
                        return;
                    }
                    const values = {};
                    inputs.forEach((getter, key) => { values[key] = getter(); });
                    if (validate) {
                        try {
                            validate(b.value, values);
                        } catch (err) {
                            console.error('[MPE] Formularprüfung fehlgeschlagen:', err);
                            showError(err);
                            return;
                        }
                    }
                    close({ button: b.value, values });
                });
                bar.appendChild(btn);
            }
            modal.append(errorBox, bar);
            overlay.appendChild(modal);
            overlay.addEventListener('click', (ev) => { if (ev.target === overlay) close(null); });
            document.body.appendChild(overlay);
        });
    }

    /* ==========================================================================
     * LOKALES LLM (OLLAMA)
     * ========================================================================== */

    async function ollamaGenerate(settings, prompt, { json = false, timeoutMs = 45000, images = null, model = '' } = {}) {
        try {
            const res = await gmRequest({
                method: 'POST',
                url: settings.ollamaUrl,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({ model: model || settings.ollamaModel, prompt, stream: false, ...(images ? { images } : {}), ...(json ? { format: 'json' } : {}), options: { temperature: 0 } }),
                timeout: timeoutMs
            });
            if (res.status !== 200) return { ok: false, error: `Ollama HTTP ${res.status}${model ? ` (Modell ${model} installiert?)` : ''}` };
            const outer = JSON.parse(res.text);
            const text = String(outer.response || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
            if (!json) return { ok: true, text };
            return { ok: true, data: JSON.parse(text || '{}') };
        } catch (err) {
            return { ok: false, error: `Ollama nicht erreichbar (${settings.ollamaUrl}): ${err.message || err}` };
        }
    }

    /** Absender aus der KI-Antwort; die eigene Anschrift (Empfänger auf dem Etikett) wird verworfen. */
    function senderFromLlm(data, ownName = '') {
        const name = cleanText(data && data.name);
        const address = (Array.isArray(data && data.address) ? data.address : String((data && data.address) || '').split(/\r?\n|,\s*(?=\d{4,5}\s)/)).map(cleanText).filter(Boolean);
        const own = cleanText(ownName).toLowerCase();
        if (!name && !address.length) return null;
        if (own && name.toLowerCase() === own) return null;
        return { name, address };
    }

    /** Ollama-Basisadresse aus der Generate-URL (…/api/generate → …). */
    const ollamaBase = (settings) => String(settings.ollamaUrl || '').replace(/\/api\/.*$/, '').replace(/\/+$/, '');
    const modelChecks = new Map();

    /**
     * Ist das Ollama-Modell installiert? GET /api/tags; Erfolg wird je Seite gemerkt, Fehler nicht (nach „ollama pull“ greift der nächste Versuch).
     * Rückgabe { ok } | { ok:false, error } mit konkretem Hinweis (Befehl zum Installieren).
     */
    async function ollamaModelStatus(settings, model) {
        const base = ollamaBase(settings);
        const key = `${base}|${model}`;
        if (modelChecks.has(key)) return modelChecks.get(key);
        let status;
        try {
            const res = await gmRequest({ method: 'GET', url: `${base}/api/tags`, timeout: 5000 });
            if (res.status !== 200) {
                status = { ok: false, error: `Ollama antwortet nicht (HTTP ${res.status}, ${base}) – läuft Ollama?` };
            } else {
                const names = (JSON.parse(res.text).models || []).map((m) => String(m.name || m.model || ''));
                const want = model.includes(':') ? model : `${model}:latest`;
                status = names.includes(want) ? { ok: true } : { ok: false, error: `Ollama-Modell „${model}“ ist nicht installiert – im Terminal ausführen: ollama pull ${model}` };
            }
        } catch (err) {
            status = { ok: false, error: `Ollama nicht erreichbar (${base}): ${err.message || err} – läuft Ollama?` };
        }
        if (status.ok) modelChecks.set(key, status);
        return status;
    }

    /** Alle eingestellten Ollama-Modelle prüfen (nach dem Speichern der Einstellungen). Rückgabe: Fehlertexte. */
    async function checkOllamaModels(settings) {
        if (!settings.useLlm) return [];
        const models = [...new Set([settings.ollamaModel, settings.ollamaVisionModel].map((m) => String(m || '').trim()).filter(Boolean))];
        const errors = [];
        for (const m of models) {
            const s = await ollamaModelStatus(settings, m);
            if (!s.ok && !errors.includes(s.error)) errors.push(s.error);
        }
        return errors;
    }

    /** Bildmodell nutzbar? { ok } | { ok:false, error } – ohne eingestelltes Modell bzw. ohne KI kein Fehlertext. */
    async function visionModelStatus(settings) {
        if (!settings.useLlm || !settings.ollamaVisionModel) return { ok: false, error: '' };
        return ollamaModelStatus(settings, settings.ollamaVisionModel);
    }

    /*
     * Texterkennung (Tesseract.js, per @require in beiden Userscripts): EIN Worker je Seite für alle Aufrufer
     * (Sendungsnummern in Chatbildern, Absender auf Paketfotos); nach 60 s ohne Nutzung wieder beendet.
     */
    let ocrWorker = null;
    let ocrIdleTimer = null;
    async function recognizeText(dataUrl) {
        if (!global.Tesseract) throw new Error('Tesseract.js nicht geladen (@require im Userscript fehlt)');
        clearTimeout(ocrIdleTimer);
        if (!ocrWorker) ocrWorker = global.Tesseract.createWorker('deu+eng');
        let worker;
        try {
            worker = await ocrWorker;
        } catch (err) {
            ocrWorker = null;
            throw err;
        }
        try {
            const { data } = await worker.recognize(dataUrl);
            return String(data.text || '');
        } finally {
            ocrIdleTimer = setTimeout(() => {
                const w = ocrWorker;
                ocrWorker = null;
                if (w) w.then((x) => x.terminate()).catch(() => {});
            }, 60000);
        }
    }

    /**
     * Foto von Paket/Brief: Absender auslesen. Ollama-Bildmodell, sonst Texterkennung + Text-KI.
     * Rückgabe { name, address[], engine, warning? } | { text, engine, warning? } (nur erkannter Text) | { error }.
     */
    async function readSenderFromPhoto(settings, dataUrl) {
        const prompt = 'Das Foto zeigt ein Paket- oder Briefetikett. Lies den ABSENDER (Verkäufer) ab, NICHT den Empfänger' +
            (settings.ownFullName ? ` („${settings.ownFullName}“)` : '') +
            '. Antworte NUR als JSON {"name":"Vorname Nachname oder Firma","address":["Straße Hausnummer","PLZ Ort","Land (nur wenn angegeben)"]}. Kein Absender lesbar: {"name":"","address":[]}. Nichts erfinden.';
        const vision = await visionModelStatus(settings);
        let warning = vision.error || '';
        if (vision.ok) {
            const r = await ollamaGenerate(settings, prompt, { json: true, timeoutMs: 120000, images: [dataUrl.replace(/^data:[^,]+,/, '')], model: settings.ollamaVisionModel });
            if (r.ok) return { ...(senderFromLlm(r.data, settings.ownFullName) || { name: '', address: [] }), engine: `Ollama ${settings.ollamaVisionModel}` };
            warning = r.error;
        }
        let text;
        try {
            text = (await recognizeText(dataUrl)).trim();
        } catch (err) {
            return { error: [warning, `Texterkennung nicht möglich: ${err.message || err}`, 'Bitte Absender abtippen; das Foto bleibt als Empfangsnachweis gespeichert.'].filter(Boolean).join(' · ') };
        }
        if (settings.useLlm && text) {
            const r = await ollamaGenerate(settings, `${prompt}\n\nErkannter Text des Etiketts:\n${text}`, { json: true, timeoutMs: 60000 });
            if (r.ok) return { ...(senderFromLlm(r.data, settings.ownFullName) || { name: '', address: [] }), engine: 'Tesseract.js + Ollama', warning };
            warning = [warning, r.error].filter(Boolean).join(' · ');
        }
        return { text, engine: 'Tesseract.js', warning };
    }

    const TRACKING_HINT_RE = /Sendungsn|Sendungsverfolgung|Tracking|Paketnummer|Einlieferung|Beleg|Quittung|Paketschein|Etikett|Label|verschickt|abgegeben|zur Post/i;

    /**
     * Sendungsnummern aus Chat-Bildern: nur Bilder in Nachrichten, die selbst oder deren direkte Nachbarn auf einen
     * Versand hinweisen (spart Zeit). Reihenfolge = Chatreihenfolge. Ollama-Vision, Fallback Tesseract.js (falls geladen).
     * Rückgabe { found: [{id, carrier, source}], warnings: [] }.
     */
    async function findTrackingInImages(messages, settings) {
        const warnings = [];
        const found = [];
        const msgs = messages.filter((m) => m.kind === 'text');
        const targets = [];
        msgs.forEach((m, i) => {
            if (!m.images || !m.images.length) return;
            const near = [msgs[i - 1], m, msgs[i + 1]].some((x) => x && TRACKING_HINT_RE.test(x.text || ''));
            if (near) targets.push(...m.images.filter((img) => img.dataUrl).map((img) => ({ img, msg: m })));
        });
        if (!targets.length) return { found, warnings };
        let visionOk = null; // erst prüfen, wenn ein Bild wirklich erkannt werden muss
        let ocrOk = Boolean(global.Tesseract);
        const prompt = 'Lies alle Sendungsnummern/Tracking-Nummern (Paketnummern von DHL, Deutsche Post, Hermes, DPD, GLS, UPS) auf diesem Bild ab. ' +
            'Antworte NUR als JSON {"trackingIds": ["..."], "carrier": "DHL|Deutsche Post|Hermes|DPD|GLS|UPS|"}. Keine Nummer erkennbar: {"trackingIds": []}. Nichts erfinden.';
        let cachedAll = true;
        for (const { img, msg } of targets.slice(0, 12)) {
            // Erkannte Nummern je Bild bleiben gespeichert (Bild ändert sich nie) – keine erneute Erkennung
            const cacheKey = `ocr:${hashText(img.dataUrl)}`;
            const cached = await dbGet('cache', cacheKey);
            let ids = cached && cached.data ? cached.data.ids : null;
            if (!ids) {
                cachedAll = false;
                let engine = '';
                if (visionOk === null) {
                    const v = await visionModelStatus(settings);
                    visionOk = v.ok;
                    if (v.error) warnings.push(`Bildmodell nicht nutzbar: ${v.error} – Sendungsnummern werden per Texterkennung gesucht`);
                }
                if (visionOk) {
                    const r = await ollamaGenerate(settings, prompt, { json: true, timeoutMs: 120000, images: [img.dataUrl.replace(/^data:[^,]+,/, '')], model: settings.ollamaVisionModel });
                    if (r.ok) {
                        ids = (r.data.trackingIds || []).map((s) => String(s).replace(/\s+/g, '').toUpperCase()).filter((s) => /\d/.test(s) && s.length >= 10 && s.length <= 22);
                        engine = `Ollama ${settings.ollamaVisionModel}`;
                    } else {
                        visionOk = false;
                        warnings.push(`Bild-Erkennung per Ollama-Vision nicht möglich (${r.error}) – Fallback Texterkennung`);
                    }
                }
                if (!visionOk && ocrOk) {
                    try {
                        ids = findTrackingNumbers([await recognizeText(img.dataUrl)], { bare: true }).map((t) => t.id);
                        engine = 'Tesseract.js';
                    } catch (err) {
                        ocrOk = false;
                        warnings.push(`Texterkennung (Tesseract.js) fehlgeschlagen: ${err.message || err}`);
                        break;
                    }
                }
                if (engine) await dbPut('cache', { key: cacheKey, data: { ids, engine }, updatedAt: new Date().toISOString() });
            }
            for (const id of ids || []) if (!found.some((f) => f.id === id)) found.push({ id, carrier: detectCarrier(id), source: img.filename, message: msg });
        }
        if (!cachedAll && !visionOk && !global.Tesseract) warnings.push('Sendungsnummern in Bildern nicht geprüft (weder Ollama-Bildmodell noch Tesseract.js verfügbar)');
        return { found, warnings };
    }

    /**
     * Alle Sendungsnummern in Chatreihenfolge: Systemnachricht (z. B. Versandetikett der Plattform), Text, Bild.
     * Die erste ist der Versand an den Käufer; spätere sind Kandidaten für eine Rücksendung.
     */
    function orderTrackingCandidates(messages, imageHits = []) {
        const out = [];
        const add = (id, carrier, source) => {
            if (id && !isNa(id) && !out.some((o) => o.id === id)) out.push({ id, carrier: carrier || detectCarrier(id), source });
        };
        for (const m of messages) {
            if (m.trackingId) add(m.trackingId, m.trackingCarrier, 'Systemnachricht');
            if (m.kind === 'text') for (const t of findTrackingNumbers([m.text])) add(t.id, t.carrier, 'Chat');
            for (const h of imageHits.filter((x) => x.message === m)) add(h.id, h.carrier, `Bild ${h.source}`);
        }
        return out;
    }

    /**
     * Rücksendung erkennen (lokales LLM). candidates = Sendungsnummern in Chatreihenfolge (erste = Versand an den Käufer).
     * Rückgabe '' (keine Rücksendung), Sendungsnummer oder 'n/a' (Rücksendung ohne Nummer); null = nicht prüfbar.
     */
    async function detectReturn(settings, messages, candidates) {
        if (!settings.useLlm) return { value: null };
        const lines = messages.filter((m) => m.text).map((m) => `[${m.timestamp || m.date || ''}] ${m.isOwn ? 'Ich' : 'Partner'}: ${m.text}`);
        // Ohne jedes Rücksende-Stichwort kein LLM-Aufruf (spart Zeit bei normalen Chats)
        if (!lines.length || !/zurück(?:send|schick|geschick|gesandt|gesendet)|rücksend|retoure|rückgabe|return/i.test(lines.join('\n'))) return { value: '' };
        const prompt = [
            'Wurde in diesem Marktplatz-Chat der gekaufte Artikel (oder ein Teil davon) an den Verkäufer ZURÜCKGESCHICKT bzw. eine Rücksendung tatsächlich durchgeführt?',
            'Nur Ankündigungen/Angebote ohne Durchführung zählen nicht. Erfinde nichts.',
            `Bekannte Sendungsnummern in Chatreihenfolge: ${candidates.length ? candidates.join(', ') : 'keine'}. Die erste ist normalerweise der Versand an den Käufer.`,
            'Antworte NUR als JSON {"returned": true|false, "returnTrackingId": "<Nummer aus der Liste oder aus dem Chat>" | "n/a"}.',
            '',
            ...lines
        ].join('\n');
        // je Chatinhalt nur einmal fragen (kein erneutes Scannen ohne neue Nachrichten)
        const cacheKey = `llm:return:${hashText(prompt)}`;
        const cached = await dbGet('cache', cacheKey);
        const r = cached && cached.data ? { ok: true, data: cached.data } : await ollamaGenerate(settings, prompt, { json: true, timeoutMs: 90000 });
        if (!r.ok) return { value: null, error: r.error };
        if (!cached) await dbPut('cache', { key: cacheKey, data: r.data, updatedAt: new Date().toISOString() });
        if (!r.data.returned) return { value: '' };
        const id = String(r.data.returnTrackingId || '').replace(/\s+/g, '').toUpperCase();
        const known = candidates.includes(id) || lines.some((l) => l.replace(/\s+/g, '').toUpperCase().includes(id));
        if (id && /\d/.test(id) && known && id !== candidates[0]) return { value: id };
        return { value: candidates[1] || 'n/a' };
    }

    /* ==========================================================================
     * ÜBERSETZUNG: DeepL Free -> lokales LLM
     * ========================================================================== */

    async function deeplTranslate(key, texts, targetLang) {
        const host = /:fx$/.test(key) ? 'api-free.deepl.com' : 'api.deepl.com';
        const res = await gmRequest({
            method: 'POST',
            url: `https://${host}/v2/translate`,
            headers: { Authorization: `DeepL-Auth-Key ${key}`, 'Content-Type': 'application/json' },
            data: JSON.stringify({ text: texts, target_lang: targetLang }),
            timeout: 30000
        });
        if (res.status === 403) throw new Error('DeepL: API-Key ungültig (HTTP 403)');
        if (res.status === 456) throw new Error('DeepL: Monatskontingent aufgebraucht (HTTP 456)');
        if (res.status !== 200) throw new Error(`DeepL: HTTP ${res.status}`);
        const data = JSON.parse(res.text);
        return data.translations.map((t) => ({ text: t.text, detected: String(t.detected_source_language || '').toUpperCase(), provider: 'DeepL' }));
    }

    async function llmTranslate(settings, texts) {
        const out = [];
        for (const t of texts) {
            const r = await ollamaGenerate(settings, `Übersetze den folgenden Chat-Text ins Deutsche. Gib NUR die Übersetzung aus, ohne Erklärung. Ist der Text bereits deutsch, gib ihn unverändert aus.\n\nText:\n${t}`, { timeoutMs: 60000 });
            if (!r.ok) throw new Error(r.error);
            out.push({ text: r.text, detected: '', provider: 'lokales LLM' });
        }
        return out;
    }

    /**
     * Übersetzt Texte ins Deutsche. Reihenfolge: DeepL (Key fehlt -> Popup) -> lokales LLM.
     * Rückgabe: Array gleicher Länge ({text, detected, provider} oder null) + warnings.
     */
    /** Übersetzung mit Zwischenspeicher je Text (spart DeepL-Kontingent; gleiche Nachricht = gleiche Übersetzung). */
    async function translateTexts(texts, opts) {
        const target = opts.targetLang || 'DE';
        const keys = texts.map((t) => `tr:${target}:${hashText(t)}`);
        const results = await Promise.all(keys.map(async (k) => ((await dbGet('cache', k)) || {}).data || null));
        const missing = texts.map((t, i) => (results[i] ? null : i)).filter((i) => i !== null);
        if (!missing.length) return { results, warnings: [] };
        const fresh = await translateUncached(missing.map((i) => texts[i]), opts);
        for (const [n, i] of missing.entries()) {
            results[i] = fresh.results[n];
            if (results[i] && results[i].text) await dbPut('cache', { key: keys[i], data: results[i], updatedAt: new Date().toISOString() });
        }
        return { results, warnings: fresh.warnings };
    }

    async function translateUncached(texts, { settings, saveSettings, targetLang = 'DE' }) {
        const warnings = [];
        if (!texts.length) return { results: [], warnings };
        let key = settings.deeplKey;
        if (!key) {
            const answer = await openForm({
                title: 'DeepL-API-Key fehlt',
                hint: `${texts.length} Nachricht(en) sind nicht deutsch. Für die Übersetzung wird dein DeepL-Free-Key benötigt (wird nur lokal in Tampermonkey gespeichert).`,
                sections: [{ title: 'DeepL', fields: [{ key: 'deeplKey', label: 'DeepL-API-Key (endet bei Free auf „:fx“)', type: 'password', wide: true }] }],
                buttons: [
                    { label: 'Nicht übersetzen', value: 'none' },
                    { label: 'Ohne DeepL (lokales LLM)', value: 'llm' },
                    { label: 'Speichern & übersetzen', value: 'save', primary: true }
                ]
            });
            if (!answer || answer.button === 'none') return { results: texts.map(() => null), warnings: ['Übersetzung übersprungen'] };
            if (answer.button === 'save' && answer.values.deeplKey) {
                key = answer.values.deeplKey;
                saveSettings({ ...settings, deeplKey: key });
            }
        }
        if (key) {
            try {
                return { results: await deeplTranslate(key, texts, targetLang), warnings };
            } catch (err) {
                warnings.push(`${err.message} – Fallback auf lokales LLM`);
            }
        }
        if (settings.useLlm !== false) {
            try {
                return { results: await llmTranslate(settings, texts), warnings };
            } catch (err) {
                warnings.push(`Übersetzung fehlgeschlagen: ${err.message}`);
            }
        }
        return { results: texts.map(() => null), warnings };
    }

    /* ==========================================================================
     * PDF ERZEUGEN & AUSLIEFERN
     * ========================================================================== */

    function renderPdfBytes(docDefinition) {
        return new Promise((resolve, reject) => {
            try {
                global.pdfMake.createPdf(docDefinition).getBuffer((buffer) => resolve(buffer));
            } catch (err) {
                reject(err);
            }
        });
    }

    /**
     * Dateinamen der PDF-Anhänge: „<PDF-Name>-<Kurzname>“ (z. B. „… 3537144831-Chat-1.jpg“), damit Anhänge verschiedener PDFs
     * im selben Ordner nichts überschreiben; doppelte Namen innerhalb eines PDFs bekommen „-2“, „-3“ … (Rückmeldung 19.12.2026).
     */
    function attachmentNames(names, base = '') {
        const seen = new Map();
        return names.map((raw) => {
            const name = base ? `${base}-${raw || 'Bild.jpg'}` : raw || 'Bild.jpg';
            const n = (seen.get(name.toLowerCase()) || 0) + 1;
            seen.set(name.toLowerCase(), n);
            return n === 1 ? name : name.replace(/(\.[^.]+)?$/, (ext) => `-${n}${ext}`);
        });
    }

    async function attachFiles(pdfBytes, attachments, base = '') {
        if (!global.PDFLib || !attachments.length) return pdfBytes;
        const doc = await global.PDFLib.PDFDocument.load(pdfBytes);
        const names = attachmentNames(attachments.map((a) => a.filename), base);
        for (const [i, a] of attachments.entries()) {
            await doc.attach(a.bytes, names[i], { mimeType: a.mimeType || 'image/jpeg', description: a.description || 'Originalbild' });
        }
        return doc.save();
    }

    /** Genau EINE Auslieferung: Download (Standard), Tab oder beides. */
    function deliverPdf(bytes, filename, mode = 'download', { saveAs = false, onFallback = null } = {}) {
        const file = new File([bytes], filename, { type: 'application/pdf' });
        const url = URL.createObjectURL(file);
        const anchorDownload = () => {
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
        };
        if (mode === 'download' || mode === 'both') {
            // Nur Belege fragen nach dem Ort (Tampermonkey-Download); alle anderen Firefox-Downloads bleiben unverändert.
            if (saveAs && typeof GM_download === 'function') {
                GM_download({
                    url, name: filename, saveAs: true,
                    onerror: (err) => {
                        anchorDownload();
                        if (onFallback) onFallback(err && (err.error || err.details) ? `${err.error || ''} ${err.details || ''}`.trim() : 'unbekannter Fehler');
                    }
                });
            } else {
                anchorDownload();
                if (saveAs && onFallback) onFallback('GM_download ist nicht freigegeben');
            }
        }
        if (mode === 'open' || mode === 'both') window.open(url, '_blank');
        // shortcut: Blob-URL lebt 10 min (Links im Toast danach tot), bei Bedarf Bytes im Toast halten
        setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
        return url;
    }

    /** Ordnervorschlag für Belege: Verkäufe nach Jahr/Plattform, Käufe nach Jahr. */
    function invoiceFolderHint(order, brand) {
        const year = String(order.paidDate || order.soldDate || '').slice(0, 4) || '<Jahr unbekannt>';
        const platform = { ebay: 'Ebay', kleinanzeigen: 'Kleinanzeigen', vinted: 'Vinted', nebenan: 'nebenan.de' }[String(order.platform || brand || '').toLowerCase()] || brand;
        return order.role === 'BUYER'
            ? `%OneDrive%\\Dokumente\\Rechnungen\\${year}`
            : `%OneDrive%\\Dokumente\\Rechnungen\\${year} Verkäufe und Einnahmen\\${platform}`;
    }

    /* ==========================================================================
     * BESTELLUNGEN, VERSANDKOSTEN, RECHNUNG, BERICHT (Beträge intern in Cent)
     * ========================================================================== */

    /** "6,39 €" / "-0,54 €" / 639 -> Cent (Betrag ohne Vorzeichen bei abs=true), sonst null */
    function toCents(v, abs = false) {
        if (v === null || v === undefined || v === '') return null;
        const c = typeof v === 'number' ? Math.round(v) : Theme.parseMoney(v).cents;
        return c === null ? null : abs ? Math.abs(c) : c;
    }

    const eur = (c) => Theme.formatMoneyText(c === null || c === undefined ? 'n/a' : c, true);
    const eurInput = (c) => (c === null || c === undefined ? '' : (c / 100).toFixed(2).replace('.', ','));

    /** Einzige Stelle, an der Bestellbeträge berechnet werden (Rechnung, Bericht, Excel, Chat-Export). */
    function computeOrderAmounts(order) {
        const ov = order.overrides || {};
        const pick = (k, base) => (ov[k] !== undefined && ov[k] !== null ? ov[k] : base);
        // Unbezahlt abgebrochen: Artikelpreis und Versanderlös bleiben sichtbar, die Erstattung gleicht beides aus,
        // Versandkosten 0 -> Gesamt 0 EUR (vollständig wie eBays Meldung ans Finanzamt; Rückmeldung 23.11.2026)
        const voided = order.cancelled && !order.paidDate;
        const paid = order.paid || {};
        const fees = voided ? {} : order.fees || {};
        const itemsTotal = pick('itemsTotal', (order.items || []).reduce((s, i) => s + (i.total || 0), 0) || paid.subtotal || 0);
        const shippingCharged = pick('shippingCharged', paid.shipping || 0);
        const refund = pick('refund', voided ? itemsTotal + shippingCharged : paid.refund || 0);
        const shippingActual = pick('shippingActual', voided ? 0 : order.shippingActual ? order.shippingActual.cents : null);
        const transactionFee = pick('transactionFee', fees.transactionFee || 0);
        const adFee = pick('adFee', (fees.adFee || 0) + (fees.other || []).reduce((s, f) => s + f.cents, 0));
        const subtotal = itemsTotal + shippingCharged;
        return { itemsTotal, shippingCharged, subtotal, refund, shippingActual, transactionFee, adFee, total: subtotal - refund - (shippingActual || 0) - transactionFee - adFee };
    }

    /**
     * Käufe: Artikelpreis + Versandkosten + Gebühren − Erstattung = Gesamtbetrag (immer berechnet).
     * Ohne bekannte Versandkosten gilt die Differenz zum bezahlten Betrag als Versand (negativ = Rabatt unter Gebühren).
     */
    function computePurchaseAmounts(order) {
        const ov = order.overrides || {};
        const paid = order.paid || {};
        const itemsTotal = ov.itemsTotal ?? ((order.items || []).reduce((s, i) => s + (i.total || 0), 0) || paid.subtotal || 0);
        const knownGross = ov.total ?? paid.total;
        let shipping = ov.shipping ?? paid.shipping;
        let fees = ov.fees ?? paid.fees;
        if (shipping === undefined || shipping === null) {
            const diff = knownGross === undefined || knownGross === null ? 0 : knownGross - itemsTotal - (fees || 0);
            shipping = diff > 0 ? diff : 0;
            if (diff < 0 && (fees === undefined || fees === null)) fees = diff;
        }
        if (fees === undefined || fees === null) fees = knownGross === undefined || knownGross === null ? 0 : knownGross - itemsTotal - shipping;
        const grossTotal = itemsTotal + shipping + fees;
        const refund = order.purchaseEdits?.fullRefund ? grossTotal : (ov.refund ?? paid.refund ?? 0);
        return { itemsTotal, shipping, fees, grossTotal, refund, total: grossTotal - refund };
    }

    const dateDe = (iso) => (iso ? iso.split('-').reverse().join('.') : '');

    /** Haltedauer Erwerb -> Verkauf: „>1 Jahr“ (steuerlich relevant) oder „N Tage“; leer, wenn ein Datum fehlt. */
    function holdingPeriod(acquiredIso, soldIso) {
        if (!acquiredIso || !soldIso) return '';
        const oneYearLater = `${Number(acquiredIso.slice(0, 4)) + 1}${acquiredIso.slice(4)}`;
        if (soldIso > oneYearLater) return '>1 Jahr';
        return `${Math.round((Date.parse(soldIso) - Date.parse(acquiredIso)) / 86400000)} Tage`;
    }

    const AMOUNT_FIELDS = [
        ['itemsTotal', 'Artikelpreis gesamt'],
        ['shippingCharged', 'Versanderlös'],
        ['refund', 'Erstattungen / Rabatt'],
        ['shippingActual', 'Versandkosten'],
        ['transactionFee', 'Transaktionsgebühren'],
        ['adFee', 'Anzeigengebühren']
    ];
    const PURCHASE_FIELDS = [['itemsTotal', 'Artikelpreis'], ['shipping', 'Versandkosten'], ['fees', 'Gebühren (z. B. Käuferschutz; Rabatt negativ)'], ['refund', 'Erstattung']];
    // Kleinanzeigen: diese Beträge stehen seit 4.9.0 in den Konversationsfeldern (Prüfen-Dialog), nicht mehr als Bestell-Überschreibung
    const LEGACY_AMOUNT_KEYS = ['itemsTotal', 'shippingCharged', 'refund', 'transactionFee', 'adFee', 'shipping', 'fees', 'total'];
    // leer bzw. „unbekannt“ = unbekannt (Rückmeldung 29.11.2026); Bericht und Excel zeigen dann „unbekannt“
    const ACQUISITION_FIELDS = [
        { key: 'acquiredAt', label: 'Erworben am (TT.MM.JJJJ)', type: 'date', hint: 'leer oder „unbekannt“ = unbekannt' },
        { key: 'acquiredFrom', label: 'Erworben von', type: 'select', options: [['', '–'], ['unbekannt', 'unbekannt'], ['Privatkauf', 'Privatkauf'], ['Gewerblicher Kauf', 'Gewerblicher Kauf']] },
        { key: 'acquisitionPrice', label: 'Anschaffungspreis (EUR)', placeholder: 'unbekannt' },
        { key: 'originalInvoiceNumber', label: 'Originale Rechnungsnummer (Erwerb)', placeholder: 'unbekannt' },
        { key: 'saleReason', label: 'Verkaufsgrund', wide: true }
    ];

    /** Aktuelle Werte einer Bestellung als Formularwerte (EUR-Text, TT.MM.JJJJ); Käufe: Artikelpreis, Versand, Gebühren, Erstattung. */
    function orderEditValues(order) {
        if (order.role === 'BUYER') {
            const p = computePurchaseAmounts({ ...order, purchaseEdits: { ...(order.purchaseEdits || {}), fullRefund: false } });
            return Object.fromEntries(PURCHASE_FIELDS.map(([k]) => [k, eurInput(p[k])]));
        }
        const cur = computeOrderAmounts(order);
        const acq = order.acquisition || {};
        return {
            ...Object.fromEntries(AMOUNT_FIELDS.map(([k]) => [k, eurInput(cur[k])])),
            acquiredAt: dateDe(acq.date),
            acquiredFrom: acq.from || '',
            acquisitionPrice: eurInput(acq.priceCents),
            originalInvoiceNumber: acq.originalInvoiceNumber || '',
            saleReason: acq.reason || ''
        };
    }

    /** Fehler mit Feldbezug: der Dialog hebt das Feld hervor und zeigt die Meldung im Dialog. */
    function fieldError(field, message) {
        const err = new Error(message);
        err.field = field;
        return err;
    }

    /** Formularwerte zurückschreiben: abweichende Beträge als manuelle Werte (Versandkosten als manueller Tarif), Erwerbsangaben. */
    function applyOrderEdits(order, values) {
        const buyer = order.role === 'BUYER';
        const auto = buyer
            ? computePurchaseAmounts({ ...order, overrides: {}, purchaseEdits: { ...(order.purchaseEdits || {}), fullRefund: false } })
            : computeOrderAmounts({ ...order, overrides: {} });
        const next = { ...order, overrides: {} };
        if (buyer) {
            // Alle vier Beträge gemeinsam festhalten, sobald einer abweicht – sonst würde die Differenz still in „Gebühren“ landen
            const entered = {};
            for (const [k, label] of PURCHASE_FIELDS) {
                const raw = values[k];
                const v = toCents(raw, k !== 'fees');
                if (raw !== undefined && String(raw).trim() !== '' && v === null) throw fieldError(k, `${label.replace(/ \(.*$/, '')} ist ungültig.`);
                entered[k] = v === null ? auto[k] : v;
            }
            if (PURCHASE_FIELDS.some(([k]) => entered[k] !== auto[k])) Object.assign(next.overrides, entered);
        }
        for (const [k] of buyer ? [] : AMOUNT_FIELDS) {
            const v = toCents(values[k], true);
            const original = auto[k];
            if (v !== null && v !== original) next.overrides[k] = v;
        }
        if (next.overrides.shippingActual !== undefined) {
            next.shippingActual = { cents: next.overrides.shippingActual, carrier: '', product: 'manuell', source: 'manual' };
            delete next.overrides.shippingActual;
        }
        const dateIso = (key, label) => {
            if (!Object.prototype.hasOwnProperty.call(values, key)) return undefined;
            const normalized = normalizeDateInput(values[key]);
            if (normalized === null) throw fieldError(key, `${label} ist ungültig. Bitte TT.MM.JJJJ verwenden.`);
            return normalized ? toIsoDate(normalized) : '';
        };
        if (buyer && Object.prototype.hasOwnProperty.call(values, 'sellerName')) {
            const paidDate = dateIso('paidDate', 'Das Bezahldatum');
            const itemTitles = {};
            (order.items || []).forEach((item, index) => {
                const title = values[`itemTitle${index}`];
                if (title && title !== item.title) itemTitles[item.itemId || String(index)] = title;
            });
            next.purchaseEdits = {
                sellerName: values.sellerName !== (order.seller?.name || '') ? values.sellerName : '',
                sellerAddress: values.sellerAddress !== (order.seller?.address || []).join('\n') ? values.sellerAddress : '',
                paidDate: paidDate !== (order.paidDate || '') ? paidDate : '',
                shippingService: values.shippingService !== (order.shippingService || '') ? values.shippingService : '',
                shippingCarrier: values.shippingCarrier !== undefined && values.shippingCarrier !== (order.shippingCarrier || '') ? values.shippingCarrier : '',
                trackingId: values.trackingId !== undefined && values.trackingId !== (order.trackingId || '') ? values.trackingId : '',
                itemTitles,
                fullRefund: Boolean(values.fullRefund)
            };
        }
        if (buyer && Object.prototype.hasOwnProperty.call(values, 'receiptPhoto')) next.receiptPhoto = values.receiptPhoto || null;
        if (buyer) {
            const amounts = computePurchaseAmounts({ ...next, purchaseEdits: { ...next.purchaseEdits, fullRefund: false } });
            if (amounts.refund > amounts.grossTotal) throw fieldError('refund', 'Der Erstattungsbetrag darf den ursprünglichen Gesamtbetrag nicht übersteigen.');
        } else {
            const acquiredAt = dateIso('acquiredAt', 'Das Erwerbsdatum');
            next.acquisition = {
                date: acquiredAt ?? order.acquisition?.date ?? '',
                from: values.acquiredFrom || '',
                priceCents: toCents(values.acquisitionPrice, true),
                originalInvoiceNumber: values.originalInvoiceNumber ?? order.acquisition?.originalInvoiceNumber ?? '',
                reason: values.saleReason || ''
            };
        }
        const shipped = dateIso('shippedDate', 'Das Versanddatum');
        const delivered = dateIso('deliveredDate', 'Das Zustelldatum');
        if (shipped !== undefined || delivered !== undefined) {
            const manualDates = { ...(order.manualDates || {}) };
            if (shipped !== undefined) manualDates.shippedDate = shipped && shipped !== order.shippedDate ? shipped : '';
            if (delivered !== undefined) manualDates.deliveredDate = delivered && delivered !== order.deliveredDate ? delivered : '';
            next.manualDates = manualDates;
        }
        if (Object.prototype.hasOwnProperty.call(values, 'itemImage')) next.itemImage = values.itemImage || null;
        const manual = (o) => JSON.stringify([o.overrides || {}, o.purchaseEdits || null, o.acquisition || null, o.manualDates || null, o.shippingActual?.source === 'manual' ? o.shippingActual : null, o.receiptPhoto?.addedAt || null, o.itemImage?.addedAt || null]);
        if (manual(next) !== manual(order)) next.editedAt = new Date().toISOString();
        return next;
    }

    /** Versand-/Zustelldatum: Seitenwert hat Vorrang, sonst manuell eingetragenes Datum (gekennzeichnet). */
    function effectiveDates(order) {
        const m = order.manualDates || {};
        return {
            shippedDate: order.shippedDate || m.shippedDate || '',
            deliveredDate: order.deliveredDate || m.deliveredDate || '',
            shippedManual: !order.shippedDate && Boolean(m.shippedDate),
            deliveredManual: !order.deliveredDate && Boolean(m.deliveredDate)
        };
    }

    function effectivePurchaseOrder(order) {
        if (order.role !== 'BUYER') return order;
        const edits = order.purchaseEdits || {};
        return {
            ...order,
            seller: {
                ...order.seller,
                name: edits.sellerName || order.seller?.name,
                address: edits.sellerAddress ? edits.sellerAddress.split(/\r?\n/).filter(Boolean) : order.seller?.address
            },
            paidDate: edits.paidDate || order.paidDate,
            shippingService: edits.shippingService || order.shippingService,
            shippingCarrier: edits.shippingCarrier || order.shippingCarrier,
            trackingId: edits.trackingId || order.trackingId,
            items: (order.items || []).map((item, index) => ({
                ...item,
                title: edits.itemTitles?.[item.itemId || String(index)] || item.title
            }))
        };
    }

    /** Neue Seitendaten speichern; bekannte Werte, manuelle Werte (overrides, manuell gewählte Versandkosten) und Erwerbsangaben bleiben erhalten. */
    async function saveOrder(fresh) {
        const old = await dbGet('orders', fresh.orderId);
        const keepManualShipping = old && old.shippingActual && old.shippingActual.source === 'manual';
        const order = {
            ...mergeKnown(old, fresh),
            overrides: (old && old.overrides) || {},
            shippingActual: keepManualShipping ? old.shippingActual : fresh.shippingActual || (old && old.shippingActual) || null,
            updatedAt: new Date().toISOString()
        };
        if (order.role === 'BUYER' && old) {
            order.seller = mergeKnown(old.seller, fresh.seller);
            order.paid = mergeKnown(old.paid, fresh.paid);
            if (fresh.items?.length && old.items?.length) {
                order.items = fresh.items.map((item) => mergeKnown(old.items.find((previous) => previous.itemId && previous.itemId === item.itemId), item));
                order.items.push(...old.items.filter((item) => !item.itemId || !fresh.items.some((current) => current.itemId === item.itemId)));
            }
        }
        await dbPut('orders', order);
        const changed = Boolean(old && JSON.stringify(computeOrderAmounts(old)) !== JSON.stringify(computeOrderAmounts(order)));
        return { order, changed, isNew: !old };
    }

    const RATE_CARRIERS = ['Deutsche Post', 'DHL', 'Hermes', 'DPD', 'GLS', 'UPS'];

    // Startwerte der Versandkosten-Tabelle (Privatkunden, Online-Frankierung); Quellen siehe plan.md "Versandkosten".
    // Kompakt: [Tarif, [gültig ab, Cent], …] – nur echte Preisänderungen. 2027: Genehmigung der Bundesnetzagentur stand am 19.11.2026 noch aus.
    const RATE_SEED = {
        'Deutsche Post': [
            // Standardbrief: Bundesnetzagentur PM 11.12.2024 (0,85 -> 0,95) und 18.12.2026 (1,15 ab 01.01.2027, vorläufig genehmigt)
            ['Standardbrief (20 g)', ['2024-01-01', 85], ['2025-01-01', 95], ['2027-01-01', 115]],
            ['Kompaktbrief (50 g)', ['2024-01-01', 100], ['2025-01-01', 110], ['2027-01-01', 125]],
            ['Großbrief (500 g)', ['2024-01-01', 160], ['2025-01-01', 180], ['2027-01-01', 235]],
            ['Maxibrief (1 kg)', ['2024-01-01', 275], ['2025-01-01', 290], ['2027-01-01', 500]],
            ['Maxibrief bis 2 kg', ['2024-01-01', 495], ['2025-01-01', 510], ['2027-01-01', 500]],
            ['Warensendung (1 kg)', ['2024-01-01', 255], ['2025-07-01', 270]],
            ['Warensendung bis 2 kg', ['2024-07-01', 340], ['2025-07-01', 355]]
        ],
        DHL: [
            ['Päckchen S (2 kg)', ['2024-01-01', 399], ['2025-01-01', 419], ['2027-01-01', 449]],
            ['Päckchen M (2 kg)', ['2024-01-01', 479], ['2025-01-01', 519]],
            ['Paket 2 kg (online)', ['2024-01-01', 549], ['2025-01-01', 619]],
            ['Paket 5 kg', ['2024-01-01', 699], ['2025-01-01', 769]],
            ['Paket 10 kg', ['2024-01-01', 1049], ['2027-01-01', 1149]],
            ['Paket 20 kg', ['2024-07-12', 1899], ['2027-01-01', 1999]],
            ['Paket 31,5 kg', ['2024-01-01', 1999], ['2024-07-12', 2399], ['2027-01-01', 2499]]
        ],
        Hermes: [
            ['Päckchen (Shop→Shop)', ['2024-01-01', 370]],
            ['S-Paket (Shop→Shop)', ['2024-01-01', 440], ['2025-04-01', 450]],
            ['M-Paket (Shop→Shop)', ['2024-01-01', 540], ['2025-04-01', 590]],
            ['L-Paket (Shop→Shop)', ['2024-01-01', 1040], ['2025-04-01', 990]],
            ['XL-Paket (Abholung)', ['2024-01-01', 2895], ['2026-01-01', 2899]]
        ],
        DPD: [
            ['Paket XS (Shop)', ['2024-01-01', 439], ['2025-05-01', 459]],
            ['Paket S (Shop)', ['2024-01-01', 499], ['2025-05-01', 519]],
            ['Paket M (Shop)', ['2024-01-01', 640], ['2025-05-01', 690]],
            ['Paket L (Shop)', ['2024-01-01', 990], ['2025-05-01', 1090]],
            ['Paket XL (Shop)', ['2024-01-01', 1690], ['2025-05-01', 1840]]
        ],
        GLS: [
            ['Paket XS (ParcelShop)', ['2024-01-01', 329]],
            ['Paket S (ParcelShop)', ['2024-01-01', 379], ['2025-09-01', 389]],
            ['Paket M (ParcelShop)', ['2024-01-01', 519], ['2025-09-01', 559]],
            ['Paket L (ParcelShop)', ['2024-01-01', 1000]],
            ['Paket XL (ParcelShop)', ['2024-01-01', 2000], ['2025-09-01', 2200]]
        ],
        UPS: [
            ['Standard 2 kg', ['2024-01-01', 540], ['2025-01-01', 599], ['2026-01-01', 674]],
            ['Standard 5 kg', ['2024-01-01', 690], ['2025-01-01', 749], ['2026-01-01', 828]],
            ['Standard 10 kg', ['2024-01-01', 1040], ['2025-01-01', 1100], ['2026-01-01', 1187]],
            ['Standard 15 kg', ['2024-01-01', 1690], ['2025-01-01', 1899], ['2026-01-01', 2007]],
            ['Standard 25 kg', ['2024-01-01', 1960], ['2026-01-01', 2109]],
            ['Standard 32 kg', ['2024-01-01', 5108]]
        ]
    };
    const DEFAULT_SHIPPING_RATES = Object.fromEntries(Object.entries(RATE_SEED).map(([carrier, rows]) =>
        [carrier, rows.map(([product, ...prices]) => ({ product, prices: prices.map(([validFrom, cents]) => ({ validFrom, cents })) }))]));

    // später ergänzte Starttarife: kommen einmal in gespeicherte Tabellen; danach gelöscht bleibt gelöscht (Liste addedSeeds)
    const LATER_SEEDS = { 'Deutsche Post': ['Standardbrief (20 g)'] };

    async function getShippingRates() {
        const rec = await dbGet('config', 'shippingRates');
        const carriers = rec ? rec.carriers : JSON.parse(JSON.stringify(DEFAULT_SHIPPING_RATES));
        for (const c of RATE_CARRIERS) if (!carriers[c]) carriers[c] = [];
        if (rec) mergeSeedRates(carriers, rec.addedSeeds || []);
        return carriers;
    }

    /**
     * Neue Startpreise (z. B. 2027) in eine gespeicherte Tabelle übernehmen; vorhandene Einträge und eigene Tarife bleiben unverändert.
     * Später ergänzte Starttarife (LATER_SEEDS) kommen hinzu, solange sie nicht schon einmal übernommen wurden (seen).
     */
    function mergeSeedRates(carriers, seen = []) {
        for (const [carrier, names] of Object.entries(LATER_SEEDS)) {
            for (const name of names) {
                if (seen.includes(name) || (carriers[carrier] || []).some((p) => p.product === name)) continue;
                const seed = DEFAULT_SHIPPING_RATES[carrier].find((p) => p.product === name);
                carriers[carrier] = [JSON.parse(JSON.stringify(seed)), ...(carriers[carrier] || [])];
            }
        }
        for (const [carrier, products] of Object.entries(DEFAULT_SHIPPING_RATES)) {
            for (const seed of products) {
                const own = (carriers[carrier] || []).find((p) => p.product === seed.product);
                if (!own) continue;
                own.prices = own.prices || [];
                for (const price of seed.prices) {
                    if (!own.prices.some((p) => p.validFrom === price.validFrom)) own.prices.push({ ...price });
                }
            }
        }
        return carriers;
    }

    const saveShippingRates = (carriers) => dbPut('config', { key: 'shippingRates', carriers, addedSeeds: Object.values(LATER_SEEDS).flat(), updatedAt: new Date().toISOString() });

    /** Preis eines Tarifs, der am Datum gilt (letzte Preisänderung <= Datum). */
    function priceAt(product, dateIso) {
        const valid = (product.prices || []).filter((p) => p.validFrom <= dateIso && p.cents !== null && p.cents !== undefined);
        valid.sort((a, b) => (a.validFrom < b.validFrom ? 1 : -1));
        return valid.length ? { cents: valid[0].cents, validFrom: valid[0].validFrom } : null;
    }

    function carrierFromService(service) {
        const s = String(service || '').toLowerCase();
        if (/hermes/.test(s)) return 'Hermes';
        if (/\bdpd\b/.test(s)) return 'DPD';
        if (/\bgls\b/.test(s)) return 'GLS';
        if (/\bups\b/.test(s)) return 'UPS';
        if (/deutsche post|warensendung|b(ü|ue)chersendung|brief/.test(s)) return 'Deutsche Post';
        if (/dhl|p(ä|ae)ckchen|paket/.test(s)) return 'DHL';
        return '';
    }

    /**
     * Tatsächliche Versandkosten vorschlagen: Tarif des Dienstleisters zum Verkaufsdatum, der nicht teurer als der
     * berechnete Versand ist und am dichtesten darunter liegt. Zweifel (kein Tarif, Abstand > 1 EUR) -> {ok:false}.
     */
    function suggestShippingActual(order, carriers) {
        const charged = computeOrderAmounts({ ...order, overrides: {} }).shippingCharged;
        const carrier = carrierFromService(order.shippingService);
        const date = order.soldDate || formatDateIso();
        if (!carrier) return { ok: false, reason: `Versanddienst „${order.shippingService || 'unbekannt'}“ keinem Dienstleister zuordenbar` };
        if (!charged) return { ok: false, reason: 'Kein Versanderlös – tatsächliche Versandkosten bitte selbst eintragen' };
        // Der vom Käufer gewählte Versandservice ist nicht zwingend die tatsächliche Versandart -> nie still raten
        const tracked = carrierFromTrackingId(order.trackingId);
        if (tracked && tracked !== carrier) return { ok: false, reason: `Sendungsnummer ${order.trackingId} gehört zu ${tracked}, gewählt war „${order.shippingService}“ – bitte tatsächlichen Tarif wählen` };
        const refund = computeOrderAmounts({ ...order, overrides: {} }).refund;
        if (refund) return { ok: false, reason: `Erstattung von ${eur(refund)} – evtl. Versand günstiger als berechnet, bitte tatsächlichen Tarif wählen` };
        const cands = (carriers[carrier] || [])
            .map((p) => ({ carrier, product: p.product, ...(priceAt(p, date) || {}) }))
            .filter((c) => c.cents !== undefined && c.cents <= charged)
            .sort((a, b) => b.cents - a.cents);
        if (!cands.length) return { ok: false, reason: `Kein ${carrier}-Tarif ≤ ${eur(charged)} zum ${date} in der Versandkosten-Tabelle` };
        if (charged - cands[0].cents > 100) return { ok: false, reason: `Nächster ${carrier}-Tarif (${cands[0].product}, ${eur(cands[0].cents)}) liegt über 1 EUR unter dem Versanderlös`, candidate: cands[0] };
        return { ok: true, value: { ...cands[0], source: 'auto' } };
    }

    /** Popup: Versandkosten-Tabelle, ein Reiter je Dienstleister, Zeilen = Tarife, Spalten = "gültig ab". */
    async function openShippingRatesEditor() {
        injectStyles();
        const carriers = await getShippingRates();
        return new Promise((resolve) => {
            document.getElementById(`${UI_PREFIX}-rates`)?.remove();
            const overlay = document.createElement('div');
            overlay.id = `${UI_PREFIX}-rates`;
            overlay.className = `${UI_PREFIX}-overlay`;
            const modal = document.createElement('div');
            modal.className = `${UI_PREFIX}-modal ${UI_PREFIX}-modal--wide`;
            overlay.appendChild(modal);
            const close = (saved) => {
                overlay.remove();
                resolve(saved);
            };
            const editor = renderRatesEditor(modal, carriers, {
                onCancel: () => close(false),
                onSave: async () => {
                    await saveShippingRates(editor.get());
                    toast('🚚 Versandkosten gespeichert.', { type: 'success', timeoutMs: 3000 });
                    close(true);
                }
            });
            document.body.appendChild(overlay);
        });
    }

    /** Versandkosten-Tabelle in host zeichnen (Popup oder Einstellungsseite); onSave/onCancel nur im Popup. Liefert { get } mit der bereinigten Tabelle. */
    function renderRatesEditor(host, carriers, { onSave = null, onCancel = null } = {}) {
        let active = RATE_CARRIERS[0];
        const modal = host;
        {
            const dates = () => Array.from(new Set(carriers[active].flatMap((p) => p.prices.map((x) => x.validFrom)))).sort();
            const render = () => {
                const ds = dates();
                modal.innerHTML = `${onSave ? '<h3>🚚 Versandkosten (tatsächlich bezahlt)</h3>' : ''}<p class="${UI_PREFIX}-hint">Preis gilt ab dem Spaltendatum bis zur nächsten Preisänderung. Leeres Feld = unverändert gegenüber der vorherigen Spalte. Beträge in EUR (z. B. 6,19).</p>`;
                const tabs = document.createElement('div');
                tabs.className = `${UI_PREFIX}-tabs`;
                for (const c of RATE_CARRIERS) {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.textContent = `${c} (${carriers[c].length})`;
                    b.className = `${UI_PREFIX}-btn ${c === active ? '' : `${UI_PREFIX}-btn--ghost`}`;
                    b.onclick = () => { active = c; render(); };
                    tabs.appendChild(b);
                }
                modal.appendChild(tabs);
                const table = document.createElement('table');
                table.className = `${UI_PREFIX}-rates-table`;
                table.innerHTML = `<thead><tr><th>Tarif / Paketgröße</th>${ds.map((d) => `<th>ab ${escapeHtml(d.split('-').reverse().join('.'))}</th>`).join('')}<th></th></tr></thead>`;
                const tbody = document.createElement('tbody');
                carriers[active].forEach((p, row) => {
                    const tr = document.createElement('tr');
                    const name = document.createElement('input');
                    name.value = p.product;
                    name.oninput = () => { p.product = name.value; };
                    const tdName = document.createElement('td');
                    tdName.appendChild(name);
                    tr.appendChild(tdName);
                    for (const d of ds) {
                        const td = document.createElement('td');
                        const inp = document.createElement('input');
                        const own = p.prices.find((x) => x.validFrom === d);
                        const inherited = priceAt(p, d);
                        inp.value = own ? eurInput(own.cents) : '';
                        inp.placeholder = inherited ? eurInput(inherited.cents) : '–';
                        inp.className = `${UI_PREFIX}-num`;
                        inp.oninput = () => {
                            p.prices = p.prices.filter((x) => x.validFrom !== d);
                            const c = toCents(inp.value);
                            if (c !== null) p.prices.push({ validFrom: d, cents: c });
                        };
                        td.appendChild(inp);
                        tr.appendChild(td);
                    }
                    const del = document.createElement('button');
                    del.type = 'button';
                    del.textContent = '✕';
                    del.title = 'Tarif löschen';
                    del.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost ${UI_PREFIX}-btn--icon`;
                    del.onclick = () => { carriers[active].splice(row, 1); render(); };
                    const tdDel = document.createElement('td');
                    tdDel.appendChild(del);
                    tr.appendChild(tdDel);
                    tbody.appendChild(tr);
                });
                table.appendChild(tbody);
                modal.appendChild(table);

                const bar = document.createElement('div');
                bar.className = `${UI_PREFIX}-buttons`;
                const dateInput = document.createElement('input');
                dateInput.type = 'date';
                dateInput.title = 'Datum der Preisänderung';
                const mk = (label, primary, fn) => {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.textContent = label;
                    b.className = `${UI_PREFIX}-btn${primary ? '' : ` ${UI_PREFIX}-btn--ghost`}`;
                    b.onclick = fn;
                    return b;
                };
                bar.append(
                    mk('+ Tarif', false, () => { carriers[active].push({ product: 'Neuer Tarif', prices: [{ validFrom: ds[ds.length - 1] || formatDateIso(), cents: null }] }); render(); }),
                    dateInput,
                    mk('+ Preisänderung gültig ab', false, () => {
                        if (!dateInput.value) { dateInput.focus(); return; }
                        for (const p of carriers[active]) {
                            const cur = priceAt(p, dateInput.value);
                            if (!p.prices.some((x) => x.validFrom === dateInput.value)) p.prices.push({ validFrom: dateInput.value, cents: cur ? cur.cents : null });
                        }
                        render();
                    })
                );
                if (onCancel) bar.append(mk('Abbrechen', false, onCancel));
                if (onSave) bar.append(mk('Speichern', true, onSave));
                modal.appendChild(bar);
            };
            render();
        }
        return {
            get: () => {
                for (const c of RATE_CARRIERS) carriers[c] = carriers[c].filter((p) => p.product.trim()).map((p) => ({ ...p, prices: p.prices.filter((x) => x.cents !== null) }));
                return carriers;
            }
        };
    }

    /**
     * Tabellen-Popup für viele Datensätze (z. B. Bericht vor dem Erstellen).
     * columns: [{key, label, type?:'select', options?, num?}], rows: [{id, info:[Zeilen], values, originals?}]
     * -> Promise<Map(id -> values)> bzw. null bei Abbruch. Orange = weicht vom Seitenwert (originals) ab.
     */
    function openTableEditor({ title, hint, columns, rows, confirmLabel }) {
        injectStyles();
        return new Promise((resolve) => {
            document.getElementById(`${UI_PREFIX}-table`)?.remove();
            const overlay = document.createElement('div');
            overlay.id = `${UI_PREFIX}-table`;
            overlay.className = `${UI_PREFIX}-overlay`;
            const modal = document.createElement('div');
            modal.className = `${UI_PREFIX}-modal ${UI_PREFIX}-modal--wide ${UI_PREFIX}-modal--xwide`;
            modal.innerHTML = `<h3>${escapeHtml(title)}</h3><p class="${UI_PREFIX}-hint">${escapeHtml(hint)}</p>`;
            const table = document.createElement('table');
            table.className = `${UI_PREFIX}-rates-table`;
            table.innerHTML = `<thead><tr><th>Bestellung</th>${columns.map((c) => `<th>${escapeHtml(c.label)}</th>`).join('')}</tr></thead>`;
            const tbody = document.createElement('tbody');
            const getters = new Map();
            for (const r of rows) {
                const tr = document.createElement('tr');
                const info = document.createElement('td');
                info.className = `${UI_PREFIX}-info`;
                info.innerHTML = r.info.map((l, i) => (i === 0 ? `<b>${escapeHtml(l)}</b>` : escapeHtml(l))).join('<br>');
                tr.appendChild(info);
                const vals = {};
                for (const c of columns) {
                    const td = document.createElement('td');
                    if (isDateField(c)) {
                        const date = createDateInput(r.values[c.key] ?? '', `${c.label} ${r.id}`);
                        const markDate = () => date.input.classList.toggle(`${UI_PREFIX}-changed`, Boolean(r.originals) && c.key in r.originals && String(r.originals[c.key]) !== date.get());
                        date.input.addEventListener('input', markDate);
                        date.input.addEventListener('blur', markDate);
                        markDate();
                        vals[c.key] = date.get;
                        td.appendChild(date.element);
                        tr.appendChild(td);
                        continue;
                    }
                    const input = document.createElement(c.type === 'select' ? 'select' : 'input');
                    for (const [v, l] of c.options || []) input.add(new Option(l, v));
                    input.value = r.values[c.key] ?? '';
                    if (c.num) input.className = `${UI_PREFIX}-num`;
                    const mark = () => input.classList.toggle(`${UI_PREFIX}-changed`, Boolean(r.originals) && c.key in r.originals && String(r.originals[c.key]) !== input.value.trim());
                    input.addEventListener('input', mark);
                    input.addEventListener('change', mark);
                    mark();
                    vals[c.key] = () => input.value.trim();
                    td.appendChild(input);
                    tr.appendChild(td);
                }
                getters.set(r.id, vals);
                tbody.appendChild(tr);
            }
            table.appendChild(tbody);
            modal.appendChild(table);
            const close = (result) => {
                overlay.remove();
                resolve(result);
            };
            const bar = document.createElement('div');
            bar.className = `${UI_PREFIX}-buttons`;
            for (const [label, primary, fn] of [
                ['Abbrechen', false, () => close(null)],
                [confirmLabel, true, () => close(new Map(Array.from(getters, ([id, g]) => [id, Object.fromEntries(Object.entries(g).map(([k, get]) => [k, get()]))])))]
            ]) {
                const b = document.createElement('button');
                b.type = 'button';
                b.textContent = label;
                b.className = `${UI_PREFIX}-btn${primary ? '' : ` ${UI_PREFIX}-btn--ghost`}`;
                b.onclick = fn;
                bar.appendChild(b);
            }
            modal.appendChild(bar);
            overlay.appendChild(modal);
            document.body.appendChild(overlay);
        });
    }

    /** Popup: Beträge und Erwerbsangaben einer Bestellung korrigieren (Overrides) inkl. Auswahl des Versandtarifs. */
    async function openOrderEditor(order, reason = '', { settings = null } = {}) {
        const purchase = order.role === 'BUYER';
        const effective = effectivePurchaseOrder(order);
        const carriers = await getShippingRates();
        const auto = orderEditValues({ ...order, overrides: {} });
        const cur = orderEditValues(order);
        const date = order.soldDate || formatDateIso();
        const options = [['', '– Tarif wählen –']];
        for (const c of RATE_CARRIERS) {
            for (const p of carriers[c]) {
                const pa = priceAt(p, date);
                if (pa) options.push([JSON.stringify({ carrier: c, product: p.product, cents: pa.cents, validFrom: pa.validFrom }), `${c} – ${p.product} – ${eur(pa.cents)}`]);
            }
        }
        const fields = (purchase ? PURCHASE_FIELDS : AMOUNT_FIELDS).map(([key, label]) => ({ key, label, value: cur[key], original: auto[key] }));
        if (!purchase) fields.push({ key: 'shippingProduct', label: `Versandtarif zum ${dateDe(date)} (setzt „Versandkosten“)`, type: 'select', options, value: '', wide: true });
        // bisherige Verkaufsgründe als Vorschläge (Rückmeldung 29.11.2026)
        const reasons = purchase ? [] : [...new Set((await dbGetAll('orders')).map((o) => cleanText(o.acquisition && o.acquisition.reason)).filter(Boolean))].sort((x, y) => x.localeCompare(y, 'de'));
        const answer = await openForm({
            title: `✏️ Bestellung ${order.orderId} – Beträge & Erwerb`,
            hint: [reason, `Versandservice laut Bestellung: ${order.shippingService || 'n/a'}. Beträge in EUR, orange = manuell geändert.`, purchase ? 'Erstattungen laut eBay-Käuferseite werden automatisch übernommen; hier nur Abweichungen eintragen.' : '', order.editedAt ? `Zuletzt manuell angepasst am ${new Date(order.editedAt).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' })}.` : 'Noch nicht manuell angepasst.'].filter(Boolean).join(' · '),
            sections: [
                { title: 'Beträge (werden in der Datenbank gespeichert)', fields },
                ...(purchase ? [{
                    title: 'Kaufbeleg und Rückgabe',
                    fields: [
                        { key: 'sellerName', label: 'Verkäufername (Klarname)', value: effective.seller?.name || '' },
                        { key: 'sellerAddress', label: 'Anschrift des Verkäufers', type: 'textarea', value: (effective.seller?.address || []).join('\n') },
                        {
                            key: 'receiptPhoto',
                            label: '📷 Versandnachweis: Foto von Paket/Brief (Absender wird ausgelesen)',
                            type: 'image',
                            value: order.receiptPhoto || null,
                            onPick: async (photo, ui) => {
                                if (!settings) return;
                                ui.status('🔎 Absender wird ausgelesen …');
                                const r = await readSenderFromPhoto(settings, photo.dataUrl);
                                const note = r.warning ? ` ⚠️ ${r.warning}` : '';
                                if (r.name || (r.address && r.address.length)) {
                                    if (r.name) ui.set('sellerName', r.name);
                                    if (r.address && r.address.length) ui.set('sellerAddress', r.address.join('\n'));
                                    ui.status(`✅ Absender übernommen (${r.engine}) – bitte prüfen.${note}`);
                                } else if (r.text) {
                                    ui.status(`Kein Absender sicher erkannt (${r.engine}). Erkannter Text: ${r.text.replace(/\s+/g, ' ').slice(0, 300)}${note}`);
                                } else {
                                    ui.status(r.error || `Kein Absender erkannt (${r.engine}) – bitte abtippen.${note}`);
                                }
                            }
                        },
                        { key: 'paidDate', label: 'Bezahlt am (TT.MM.JJJJ)', value: dateDe(effective.paidDate) },
                        // eine Angabe genügt (Rückmeldung 23.11.2026); Dienstleister für Links wird daraus erkannt
                        { key: 'shippingService', label: 'Versandservice / Versanddienstleister', value: effective.shippingService || effective.shippingCarrier || '' },
                        { key: 'trackingId', label: 'Sendungsnummer', value: effective.trackingId || '' },
                        ...(effective.items || []).map((item, index) => ({ key: `itemTitle${index}`, label: `Artikelname ${index + 1}`, value: item.title || '', wide: true })),
                        { key: 'fullRefund', label: 'Vollständig erstattet / Rückgabe (Gesamtbetrag 0 EUR)', type: 'checkbox', value: order.purchaseEdits?.fullRefund }
                    ]
                }] : []),
                ...(!purchase ? [{
                    title: 'Versand & Zustellung (leer = Wert der eBay-Seite)',
                    hint: 'Fehlt die Zustellung (z. B. Sendungsverfolgung der Post defekt), hier ein Datum eintragen.',
                    fields: [
                        { key: 'shippedDate', label: 'Versand am (TT.MM.JJJJ)', type: 'date', value: dateDe(effectiveDates(order).shippedDate), original: dateDe(order.shippedDate) },
                        { key: 'deliveredDate', label: 'Zugestellt am (TT.MM.JJJJ)', type: 'date', value: dateDe(effectiveDates(order).deliveredDate), original: dateDe(order.deliveredDate) }
                    ]
                }, { title: 'Erwerb (Verkaufsbericht: Haltedauer, Anschaffungspreis, Ertrag; leer = unbekannt)', fields: ACQUISITION_FIELDS.map((f) => ({ ...f, value: cur[f.key], ...(f.key === 'saleReason' ? { suggestions: reasons } : {}) })) }] : []),
                {
                    title: 'Artikelbild (nur nötig, wenn kein Anzeigenbild abrufbar ist; sonst Platzhalter im Beleg)',
                    fields: [{ key: 'itemImage', label: '🖼️ Eigenes Artikelbild (JPEG/PNG)', type: 'image', value: order.itemImage || null }]
                }
            ],
            buttons: [{ label: 'Abbrechen', value: null }, { label: 'Manuelle Beträge löschen', value: 'reset' }, { label: 'Speichern', value: 'save', primary: true }],
            validate: (button, values) => { if (button === 'save') applyOrderEdits(order, values); }
        });
        if (!answer) return null;
        let next;
        if (answer.button === 'save') {
            next = applyOrderEdits(order, answer.values);
            if (answer.values.shippingProduct) next.shippingActual = { ...JSON.parse(answer.values.shippingProduct), source: 'manual' };
        } else {
            next = { ...order, overrides: {} };
            if (order.shippingActual && order.shippingActual.source === 'manual') next.shippingActual = null;
        }
        await dbPut('orders', next);
        return next;
    }

    const POST_INQUIRY_URL = 'https://www.deutschepost.de/de/hilfe-kundenservice/formulare/zustellung.html';
    const isPostShipment = (order) => detectCarrier(order.trackingId, order.shippingService) === 'Deutsche Post' || carrierFromService(order.shippingService) === 'Deutsche Post';

    /** Verkauf ohne bestätigte Zustellung: Zustelldatum eintragen oder bewusst ohne erstellen. null = Abbruch. */
    async function confirmDelivery(order) {
        if (effectiveDates(order).deliveredDate) return order;
        const answer = await openForm({
            title: `📦 Bestellung ${order.orderId} ist nicht als zugestellt bestätigt`,
            hint: `Zustelldatum eintragen oder die Rechnung trotzdem ohne Zustelldatum erstellen.${isPostShipment(order) ? ` Deutsche-Post-Nachforschung: ${POST_INQUIRY_URL}` : ''}`,
            sections: [{ title: 'Zustellung', fields: [{ key: 'deliveredDate', label: 'Zugestellt am (TT.MM.JJJJ)', type: 'date', value: '' }] }],
            buttons: [{ label: 'Abbrechen', value: null }, { label: 'Ja, ohne Zustelldatum erstellen', value: 'force' }, { label: 'Datum speichern und erstellen', value: 'save', primary: true }],
            validate: (button, values) => {
                if (button !== 'save') return;
                if (!normalizeDateInput(values.deliveredDate)) throw fieldError('deliveredDate', 'Bitte ein gültiges Zustelldatum (TT.MM.JJJJ) eintragen.');
            }
        });
        if (!answer) return null;
        if (answer.button !== 'save') return order;
        const next = {
            ...order,
            manualDates: { ...(order.manualDates || {}), deliveredDate: toIsoDate(normalizeDateInput(answer.values.deliveredDate)) },
            editedAt: new Date().toISOString()
        };
        await dbPut('orders', next);
        return next;
    }

    /**
     * Fehlende tatsächliche Versandkosten automatisch ermitteln, im Zweifel Popup (eBay) bzw. Hinweis (Kleinanzeigen: Tarif steht im Prüfen-Dialog).
     * Liefert die (ggf. aktualisierte) Bestellung oder null bei Abbruch.
     */
    async function ensureShippingActual(order, { interactive = true } = {}) {
        if (order.shippingActual || (order.overrides && order.overrides.shippingActual !== undefined)) return order;
        const s = suggestShippingActual(order, await getShippingRates());
        if (s.ok) {
            const next = { ...order, shippingActual: s.value };
            await dbPut('orders', next);
            return next;
        }
        if (!interactive) {
            toast(`⚠️ Versandkosten unbekannt (${s.reason}) – im Dialog „📝 Prüfen“ unter „4.2 Preis (vereinbart)“ den Versandtarif wählen.`, { type: 'warn', sticky: true });
            return order;
        }
        return openOrderEditor(order, `⚠️ ${s.reason}.`);
    }

    function buildOrderDocumentModel(order, ctx) {
        order = effectivePurchaseOrder(order);
        const purchase = order.role === 'BUYER';
        const a = purchase ? computePurchaseAmounts(order) : computeOrderAmounts(order);
        const sa = order.shippingActual;
        const s = ctx.settings;
        const carrier = detectCarrier(order.trackingId, order.shippingService);
        const dates = effectiveDates(order);
        const ka = order.platform === 'kleinanzeigen';
        const ownLines = String(s.ownAddress || '').split(/\r?\n/).filter(Boolean);
        // Kauf: eigene Anschrift aus „Anschrift des Käufers“ der Konversation, sonst aus den Einstellungen
        const myAddress = order.ownAddress && order.ownAddress.length
            ? (s.ownFullName && !order.ownAddress[0].includes(s.ownFullName) ? [s.ownFullName, ...order.ownAddress] : order.ownAddress)
            : [s.ownFullName || 'n/a', ...ownLines];
        return {
            platform: ctx.platform,
            brand: ctx.brand,
            scriptLabel: ctx.scriptLabel,
            exportedAt: Theme.formatExportTimestamp(new Date()),
            purchase,
            // Kleinanzeigen: Bezeichnung frei wählbar (Rechnung, Privatrechnung, Eigenrechnung, Quittung, Privatquittung), Präfix „Kleinanzeigen-“ abschaltbar
            documentLabel: purchase ? 'Kaufbeleg' : ka ? s.receiptLabel || 'Rechnung' : 'Rechnung',
            brandPrefix: !ka || s.receiptBrandPrefix !== false,
            pickup: Boolean(order.pickup),
            note: purchase ? 'Selbst erstellter Kaufbeleg für die eigenen Unterlagen. Ersetzt keine Originalrechnung des Verkäufers.' : s.privateSaleNote || '',
            seller: purchase
                ? { name: order.seller?.name || 'n/a', lines: order.seller?.address || [], username: order.seller?.username || '' }
                : { name: s.ownFullName, lines: ownLines, username: s.ownUsername || '' },
            buyer: purchase
                ? { lines: myAddress }
                : { lines: order.address && order.address.length ? order.address : [order.buyer && order.buyer.name, order.buyer && order.buyer.username ? `(${order.buyer.username})` : ''] },
            order: {
                orderId: order.orderId,
                orderUrl: order.orderUrl,
                recordNumber: order.recordNumber,
                soldDate: dateDe(order.soldDate) || 'n/a',
                paidDate: dateDe(order.paidDate) || 'n/a',
                invoiceDate: dateDe(order.paidDate || order.soldDate),
                paymentMethod: order.paymentMethod ? { label: order.paymentMethod } : ctx.paymentMethod,
                idLabel: ctx.idLabel || '',
                shippingService: order.shippingService,
                shippingCarrier: order.shippingCarrier,
                trackingId: order.trackingId,
                trackingUrl: order.trackingId && CARRIER_TRACKING_URLS[carrier] ? CARRIER_TRACKING_URLS[carrier](order.trackingId) : '',
                // „(manuell eingetragen)“ entfällt auf dem Beleg (Rückmeldung 18.12.2026)
                shippedDate: dateDe(dates.shippedDate),
                deliveredDate: dates.deliveredDate ? dateDe(dates.deliveredDate) : (purchase ? '' : 'nicht bestätigt'),
                sellerInvoiceNumber: order.sellerInvoiceNumber || ''
            },
            items: (order.items || []).map((i) => ({ ...i, itemUrl: ctx.itemUrl ? ctx.itemUrl(i.itemId) : '' })),
            amounts: a,
            receiptPhoto: purchase && order.receiptPhoto && order.receiptPhoto.dataUrl ? { dataUrl: order.receiptPhoto.dataUrl } : null,
            // Tarif ohne Detailklammer: „Hermes M-Paket“ statt „Hermes M-Paket (Shop→Shop)“ (Pfeil fehlt in der PDF-Schrift; Rückmeldung 20.12.2026)
            shippingActualLabel: sa && sa.product ? [sa.carrier, String(sa.product).replace(/\s*\([^()]*\)\s*$/, '')].filter(Boolean).join(' ') : ''
        };
    }

    /** Excel-Datei (SheetJS) aus Zeilen; Summenzeile per Formel. */
    function buildXlsxBytes(header, rows, sumColumns, sheetName) {
        const XLSX = global.XLSX;
        if (!XLSX) throw new Error('SheetJS (XLSX) nicht geladen – @require im Userscript prüfen');
        const aoa = [header, ...rows];
        const last = rows.length + 1;
        const sumRow = header.map((_, i) => (i === 0 ? 'Summe' : ''));
        const ws = XLSX.utils.aoa_to_sheet([...aoa, sumRow]);
        for (const col of sumColumns) {
            const letter = XLSX.utils.encode_col(col);
            ws[`${letter}${last + 1}`] = { t: 'n', f: `SUM(${letter}2:${letter}${last})` };
        }
        // Datumsformat erst nachträglich setzen: dateNF-Option von aoa_to_sheet scheitert in SheetJS 0.18 an 'dd.mm.yyyy'
        rows.forEach((row, r) => row.forEach((v, col) => {
            if (v instanceof Date) ws[XLSX.utils.encode_cell({ r: r + 1, c: col })].z = 'dd.mm.yyyy';
        }));
        for (let r = 1; r <= last; r++) {
            for (const col of sumColumns) {
                const cell = ws[XLSX.utils.encode_cell({ r, c: col })];
                if (cell) cell.z = '#,##0.00 "€"';
            }
        }
        ws['!cols'] = header.map((h) => ({ wch: Math.max(10, String(h).length + 2) }));
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, sheetName);
        return new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }));
    }

    function deliverFile(bytes, filename, mime) {
        const url = URL.createObjectURL(new File([bytes], filename, { type: mime }));
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
    }

    async function blobToBase64(blob) {
        return (await blobToDataUrl(blob)).split(',')[1] || '';
    }

    function base64ToBlob(base64, mimeType) {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new Blob([bytes], { type: mimeType || 'application/octet-stream' });
    }

    function isSecretKey(key) {
        const normalized = String(key).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_');
        return /(?:^|_)(?:token|password|secret|credential|private_key|access_key|api_key|auth_key|authorization|deepl_key|deep_lkey|deepl_auth_key)$/.test(normalized);
    }

    function stripSecrets(value) {
        if (Array.isArray(value)) return value.map(stripSecrets);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.entries(value).filter(([key]) => !isSecretKey(key)).map(([key, child]) => [key, stripSecrets(child)]));
    }

    function containsSecretKey(value) {
        if (Array.isArray(value)) return value.some(containsSecretKey);
        if (!value || typeof value !== 'object') return false;
        return Object.entries(value).some(([key, child]) => isSecretKey(key) || containsSecretKey(child));
    }

    // cache seit 4.7.1 (gesicherte Anzeigen, Bewertungsbitten, Profile); ältere Sicherungen haben ihn nicht
    const BACKUP_STORES = ['records', 'orders', 'config', 'articles', 'media', 'syncOutbox', 'unmappedFields', 'cache'];
    const BACKUP_KEY_FIELDS = { records: 'key', orders: 'orderId', config: 'key', articles: 'articleId', media: 'mediaId', syncOutbox: 'operationId', unmappedFields: 'id', cache: 'key' };
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    async function validateBackup(backup) {
        if (!backup || backup.format !== 'marketplace-pdf-export-backup' || backup.version !== 1 || !backup.stores || typeof backup.stores !== 'object') {
            throw new Error('Sicherungsformat oder Version wird nicht unterstützt');
        }
        const assertSafeKeys = (value) => {
            if (Array.isArray(value)) {
                value.forEach(assertSafeKeys);
            } else if (value && typeof value === 'object') {
                for (const [key, child] of Object.entries(value)) {
                    if (key === '__proto__' || key === 'prototype' || key === 'constructor') throw new Error(`Sicherungsdatei enthält einen unsicheren Feldnamen: ${key}`);
                    assertSafeKeys(child);
                }
            }
        };
        assertSafeKeys(backup);
        if (containsSecretKey(backup)) throw new Error('Sicherung enthält ein verbotenes Geheimnisfeld; es wurden keine Daten geändert');
        if (backup.settings !== undefined && (!backup.settings || typeof backup.settings !== 'object' || Array.isArray(backup.settings))) {
            throw new Error('Sicherung enthält ungültige Einstellungen');
        }
        const stores = { cache: [], ...backup.stores };
        for (const name of BACKUP_STORES) {
            if (!Array.isArray(stores[name])) throw new Error(`Sicherung enthält keine gültige Liste für ${name}`);
        }
        const articleIds = new Set();
        for (const article of stores.articles) {
            if (!article || !UUID_RE.test(article.articleId || '') || !article.data || typeof article.data !== 'object' || Array.isArray(article.data)
                || !Number.isInteger(article.localRevision) || article.localRevision < 1 || !Array.isArray(article.mediaIds)) {
                throw new Error('Sicherung enthält einen ungültigen Artikel');
            }
            articleIds.add(article.articleId);
        }
        const restoredMedia = [];
        for (const media of stores.media) {
            if (!media || typeof media.blobBase64 !== 'string' || !UUID_RE.test(media.mediaId || '') || !UUID_RE.test(media.articleId || '')
                || !articleIds.has(media.articleId) || !Number.isInteger(media.sizeBytes) || media.sizeBytes < 0
                || typeof media.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(media.sha256)
                || typeof media.filename !== 'string' || typeof media.mimeType !== 'string') {
                throw new Error('Sicherung enthält einen ungültigen Medieneintrag');
            }
            if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(media.blobBase64)) throw new Error(`Base64-Daten von ${media.filename} sind ungültig`);
            const blob = base64ToBlob(media.blobBase64, media.mimeType);
            if (blob.size !== media.sizeBytes || await sha256Hex(blob) !== media.sha256) throw new Error(`Prüfsumme oder Byte-Größe von ${media.filename} stimmt nicht`);
            const metadata = { ...media };
            delete metadata.blobBase64;
            restoredMedia.push({ ...metadata, blob });
        }
        stores.media = restoredMedia;
        const keyFields = BACKUP_KEY_FIELDS;
        for (const name of BACKUP_STORES) {
            const seen = new Set();
            for (const row of stores[name]) {
                const key = row && row[keyFields[name]];
                if (key === undefined || key === null || key === '' || seen.has(String(key))) throw new Error(`Sicherung enthält einen fehlenden oder doppelten Schlüssel in ${name}`);
                seen.add(String(key));
                if (['articles', 'media', 'syncOutbox', 'unmappedFields'].includes(name) && !UUID_RE.test(key)) throw new Error(`Sicherung enthält eine ungültige UUID in ${name}`);
            }
        }
        const mediaIds = new Set(stores.media.map((media) => media.mediaId));
        for (const article of stores.articles) {
            if (article.mediaIds.some((id) => !UUID_RE.test(id) || !mediaIds.has(id))) throw new Error(`Sicherung enthält eine ungültige Medienzuordnung für Artikel ${article.articleId}`);
        }
        for (const field of stores.unmappedFields) {
            if (!field || typeof field.label !== 'string' || (field.articleId !== null && field.articleId !== undefined && !articleIds.has(field.articleId))) {
                throw new Error('Sicherung enthält ein ungültiges nicht zugeordnetes Feld');
            }
        }
        return stores;
    }

    /* ==========================================================================
     * EXPORTER (Ablauf-Steuerung)
     * ========================================================================== */

    // group: Abschnitt der Einstellungsseite (Zahnrad in der Kopfzeile bzw. Tampermonkey-Menü, Rückmeldung 18.12.2026)
    const SETTINGS_GROUPS = [['own', '👤 Eigene Angaben'], ['documents', '🧾 Belege & Zahlungsarten'], ['links', '🔗 Links'], ['services', '🔑 Dienste (API-Schlüssel, KI)'], ['export', '📄 Export'], ['filenames', '🏷️ Dateinamen'], ['fields', '🗂️ Felder & Gruppen'], ['colors', '🎨 Farben'], ['rates', '🚚 Versandkosten'], ['backup', '🗄️ Sicherung']];
    // Felder des Prüfen-Dialogs außerhalb von LOCAL_FIELDS (Beleg-Angaben, Chat-Auswahl) – für „Felder & Gruppen“ in den Einstellungen
    const EXTRA_FIELD_DEFS = [
        { key: 'adImagesReplace', label: '🖼️ Bilder im PDF – Anzeigenbilder ersetzen', group: 'article' },
        { key: 'adPageMode', label: 'Anzeige im Chat-PDF', group: 'chat' },
        { key: 'messageCutoff', label: 'Nachrichten nur bis einschließlich (TT.MM.JJJJ, leer = alle)', group: 'chat' },
        { key: 'messageCutoffTime', label: 'Uhrzeit (HH:MM, leer = 23:59)', group: 'chat' },
        { key: 'hiddenMessages', label: 'Nachrichten im Export', group: 'chat' },
        { key: 'shippingProduct', label: 'Versandtarif', group: 'deal' },
        { key: 'shippingActual', label: 'Versandkosten (tatsächlich bezahlt)', group: 'deal' },
        { key: 'receiptPhoto', label: '📷 Versandnachweis: Foto von Paket/Brief', group: 'document' },
        ...ACQUISITION_FIELDS.map((f) => ({ key: f.key, label: f.label, group: 'other' })),
        { key: 'itemImage', label: '🖼️ Eigenes Artikelbild für den Beleg', group: 'other' }
    ];

    /** Baukasten für den Dateinamen: verwendete Bausteine (Reihenfolge per Ziehen bzw. ◀ ▶), freie Bausteine darunter; jeder höchstens einmal. */
    function filenameBuilder(box, initial) {
        let used = (Array.isArray(initial) && initial.length ? initial : DEFAULT_FILENAME_PARTS).filter((k, i, a) => FILENAME_PARTS.some(([p]) => p === k) && a.indexOf(k) === i);
        const labelOf = (k) => (FILENAME_PARTS.find(([p]) => p === k) || [k, k])[1];
        const example = { date: '2026-10-17', platform: 'Kleinanzeigen', id: '3509484726', type: 'Rechnung', title: 'Einmachglas Bügelverschluss', status: 'Verkauft', partner: 'Max' };
        const usedRow = document.createElement('div');
        usedRow.className = `${UI_PREFIX}-chips`;
        usedRow.dataset.chips = 'used';
        const freeRow = document.createElement('div');
        freeRow.className = `${UI_PREFIX}-chips`;
        freeRow.dataset.chips = 'free';
        const preview = document.createElement('p');
        preview.className = `${UI_PREFIX}-hint`;
        let dragged = '';
        const btn = (text, title, fn) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = text;
            b.title = title;
            b.setAttribute('aria-label', title);
            b.style.cssText = 'border:0;background:none;padding:0 2px;cursor:pointer;min-height:0;font-size:11px';
            b.addEventListener('click', (ev) => { ev.stopPropagation(); fn(); render(); });
            return b;
        };
        const chip = (k, index) => {
            const c = document.createElement('span');
            c.className = `${UI_PREFIX}-chip${index >= 0 ? ` ${UI_PREFIX}-chip--used` : ''}`;
            c.draggable = true;
            c.dataset.part = k;
            c.addEventListener('dragstart', (ev) => { dragged = k; if (ev.dataTransfer) ev.dataTransfer.setData('text/plain', k); });
            if (index < 0) {
                c.textContent = `+ ${labelOf(k)}`;
                c.title = 'Klick fügt den Baustein hinten an';
                c.addEventListener('click', () => { used.push(k); render(); });
                return c;
            }
            c.append(
                btn('◀', `${labelOf(k)} nach vorn`, () => { if (index > 0) used.splice(index - 1, 0, used.splice(index, 1)[0]); }),
                document.createTextNode(labelOf(k)),
                btn('▶', `${labelOf(k)} nach hinten`, () => { if (index < used.length - 1) used.splice(index + 1, 0, used.splice(index, 1)[0]); }),
                btn('✕', `${labelOf(k)} entfernen`, () => { used.splice(index, 1); })
            );
            // Ablegen auf einem Baustein: davor einsortieren
            c.addEventListener('dragover', (ev) => ev.preventDefault());
            c.addEventListener('drop', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                if (!dragged || dragged === k) return;
                used = used.filter((x) => x !== dragged);
                used.splice(used.indexOf(k), 0, dragged);
                render();
            });
            return c;
        };
        const render = () => {
            usedRow.replaceChildren(...used.map((k, i) => chip(k, i)));
            freeRow.replaceChildren(...FILENAME_PARTS.filter(([k]) => !used.includes(k)).map(([k]) => chip(k, -1)));
            preview.textContent = `Beispiel: ${buildFilename(used, example)}`;
        };
        usedRow.addEventListener('dragover', (ev) => ev.preventDefault());
        usedRow.addEventListener('drop', (ev) => { ev.preventDefault(); if (dragged) { used = [...used.filter((x) => x !== dragged), dragged]; render(); } });
        freeRow.addEventListener('dragover', (ev) => ev.preventDefault());
        freeRow.addEventListener('drop', (ev) => { ev.preventDefault(); if (dragged) { used = used.filter((x) => x !== dragged); render(); } });
        const freeLabel = document.createElement('span');
        freeLabel.className = `${UI_PREFIX}-hint`;
        freeLabel.textContent = 'Freie Bausteine (schon verwendete fehlen hier):';
        box.append(usedRow, freeLabel, freeRow, preview);
        render();
        return { get: () => (used.length ? [...used] : [...DEFAULT_FILENAME_PARTS]) };
    }
    const COMMON_GLOBAL_FIELDS = [
        { key: 'ownFullName', label: 'Eigener Klarname', group: 'own' },
        { key: 'ownAddress', label: 'Eigene Anschrift für Rechnungen/Belege (ohne Name)', type: 'textarea', rows: 3, group: 'own' },
        { key: 'privateSaleNote', label: 'Hinweis auf der Rechnung (z. B. Privatverkauf, leer = kein Hinweis)', type: 'textarea', rows: 3, group: 'documents' },
        { key: 'adUrlPrefix', label: 'Anzeigen-Link: Text vor der ID', group: 'links' },
        { key: 'adUrlSuffix', label: 'Anzeigen-Link: Text nach der ID (meist leer)', group: 'links' },
        { key: 'deeplKey', label: 'DeepL-API-Key', type: 'password', group: 'services' },
        { key: 'ollamaUrl', label: 'Ollama-Endpunkt', group: 'services' },
        { key: 'ollamaModel', label: 'Ollama-Modell', group: 'services' },
        { key: 'ollamaVisionModel', label: 'Ollama-Bildmodell für Sendungsnummern in Chatbildern und Absender auf Paketfotos (leer = nur Tesseract.js)', group: 'services' },
        { key: 'useLlm', label: 'Lokales LLM (Ollama) als Fallback/Analyse nutzen', type: 'checkbox', group: 'services' },
        { key: 'deliveryMode', label: 'Nach dem Erstellen', type: 'select', options: [['download', 'Nur herunterladen'], ['open', 'Nur im Tab öffnen'], ['both', 'Herunterladen und öffnen']], group: 'export' },
        { key: 'invoiceSaveAs', label: 'Rechnungen/Kaufbelege: „Speichern unter“ fragen (nur diese Dateien; Tampermonkey: Download-Modus „Browser-API“, .pdf in der Whitelist)', type: 'checkbox', group: 'export' },
        { key: 'attachOriginals', label: 'Originalbilder als PDF-Anhang einbetten', type: 'checkbox', group: 'export' },
        { key: 'combineChatAndAd', label: 'Chat und Anzeige in einem PDF (sonst nur Chat; je Konversation im Dialog „📝 Prüfen“ → 3. Chat änderbar)', type: 'checkbox', group: 'export' },
        { key: 'reviewBeforeExport', label: 'Vor jedem Export das Feld-Popup zeigen', type: 'checkbox', group: 'export' },
        { key: 'backupFolder', label: 'Ordner im Download-Ordner für Sicherungen (leer = direkt in Downloads; Tampermonkey: Download-Modus „Browser-API“, .json in der Whitelist)', group: 'backup' },
        { key: 'autoBackupDaily', label: 'Täglich automatisch sichern (beim ersten Seitenaufruf des Tages; zusätzlich nach jedem Update)', type: 'checkbox', group: 'backup' }
    ];

    const COMMON_DEFAULTS = {
        ownFullName: '',
        deeplKey: '',
        ollamaUrl: 'http://127.0.0.1:11434/api/generate',
        ollamaModel: 'qwen2.5:7b',
        ollamaVisionModel: 'qwen3-vl:8b',
        deliveryMode: 'download',
        invoiceSaveAs: false,
        useLlm: true,
        attachOriginals: true,
        reviewBeforeExport: false,
        combineChatAndAd: true,
        backupFolder: 'ek-exporter',
        autoBackupDaily: true,
        filenameParts: DEFAULT_FILENAME_PARTS
    };

    /**
     * config: {
     *   platform, platformLabel, scriptName, scriptVersion, settingsKey, defaults, globalFields,
     *   capabilities: { orderId, paymentMethod, buyerProtection, translation },
     *   colors: { primary, primaryText, primaryBorder },
     *   adapter: { getRecordKey(), collect(ctx) -> Promise<extraction>, finalizeMeta?(meta, settings) }
     * }
     * extraction = { key, meta, messages, chatImages, adImages, attributes, description, securityNotice, partnerAvatar, warnings[] }
     */
    function createExporter(config) {
        const store = createSettingsStore(config.settingsKey, { ...COMMON_DEFAULTS, ...(config.defaults || {}) });
        const caps = config.capabilities || {};
        const scriptLabel = `${config.scriptName} v${config.scriptVersion} (Tampermonkey, Bibliotheken v${VERSION})`;
        const localFieldDefs = LOCAL_FIELDS.filter((f) => !f.cap || caps[f.cap]).map((f) => ({ ...f, ...((config.fieldOverrides || {})[f.key] || {}) }));
        const disabledFields = (values) => new Set(config.fieldRules ? config.fieldRules(values) : []);
        // Angaben, deren Fehlen gemeldet wird (Warnung nach dem Export, oranger „📝 Prüfen“-Knopf)
        const missingFieldLabels = (meta) => {
            const off = disabledFields(meta);
            return localFieldDefs.filter((f) => ['adType', 'category', 'createdAt', 'sellerType', 'sellerActiveSince', 'listedPrice'].includes(f.key) && !off.has(f.key) && isNa(meta[f.key])).map((f) => f.label);
        };
        const globalFieldDefs = [...(config.globalFields || []), ...COMMON_GLOBAL_FIELDS];
        let busy = false;

        injectStyles(config.colors);
        void Theme.prepareFonts(); // PDF-Schrift früh zum Messen laden (Rechnung/Bericht nutzen sie dann ebenfalls)
        // eigene PDF-Beschriftungen und -Farben aus den Einstellungen (Rückmeldung 20.12.2026); vor jedem PDF neu, falls ein anderer Tab sie geändert hat
        const pdfLabels = () => ({ ...(config.labels || {}), ...Object.fromEntries(Object.entries(store.get().pdfLabels || {}).filter(([, v]) => cleanText(v))) });
        const applyColors = () => { if (Theme.applyColors) Theme.applyColors(config.platform, store.get().pdfColors || {}); };

        function finalizeMeta(meta) {
            const m = { ...meta };
            const s = store.get();
            // Anzeigen-Link immer aus der ID (Präfix/Suffix in den Einstellungen), nicht je Artikel editierbar
            if (/^\d+$/.test(String(m.adId || '')) && s.adUrlPrefix) m.adUrl = `${s.adUrlPrefix}${m.adId}${s.adUrlSuffix || ''}`;
            m.trackingCarrier = normalizeCarrier(m.trackingCarrier) || (isNa(m.trackingId) ? '' : detectCarrier(m.trackingId));
            if (!isNa(m.trackingId) && CARRIER_TRACKING_URLS[m.trackingCarrier]) m.trackingUrl = CARRIER_TRACKING_URLS[m.trackingCarrier](m.trackingId);
            else m.trackingUrl = '';
            m.returnTrackingId = String(m.returnTrackingId || '').trim();
            m.returnTrackingCarrier = m.returnTrackingId && !isNa(m.returnTrackingId) ? detectCarrier(m.returnTrackingId) : '';
            m.returnTrackingUrl = CARRIER_TRACKING_URLS[m.returnTrackingCarrier] ? CARRIER_TRACKING_URLS[m.returnTrackingCarrier](m.returnTrackingId) : '';
            // Anzeige im PDF: „Nutzername (Name)“
            for (const side of ['buyer', 'seller']) {
                const user = m[`${side}Name`];
                const real = cleanText(m[`${side}RealName`] || '');
                if (real && !isNa(real) && !String(user || '').toLowerCase().includes(real.toLowerCase())) m[`${side}Name`] = isNa(user) || !user ? real : `${user} (${real})`;
            }
            return config.adapter.finalizeMeta ? config.adapter.finalizeMeta(m, s) : m;
        }

        function mergeRecord(extraction, record) {
            const overrides = (record && record.overrides) || {};
            const meta = { ...extraction.meta };
            for (const [k, v] of Object.entries(overrides)) {
                if (k !== 'attributesText' && k !== 'description') meta[k] = v;
            }
            const attributes = overrides.attributesText !== undefined ? textToAttributes(overrides.attributesText) : extraction.attributes || [];
            const description = overrides.description !== undefined ? overrides.description : extraction.description || '';
            return { meta: finalizeMeta(meta), raw: meta, attributes, description, overrides };
        }

        /**
         * Einstellungsseite (Zahnrad in der Kopfzeile bzw. Tampermonkey-Menü): Seitennavigation links („Alle“ + je Gruppe), u. a.
         * Dateinamen-Baukasten, Feldnamen/Gruppen, PDF-Farben und Versandkosten-Tabelle (Rückmeldung 20.12.2026).
         */
        async function openGlobalSettings() {
            const settings = store.get();
            const carriers = await getShippingRates();
            const carriersBefore = JSON.stringify(carriers);
            const custom = {
                filenames: [{ key: 'filenameParts', type: 'custom', label: 'Bausteine des Dateinamens (ziehen oder ◀ ▶ zum Anordnen, ✕ entfernt, Klick auf einen freien Baustein fügt ihn an)', render: (box) => filenameBuilder(box, settings.filenameParts) }],
                fields: [{ key: '__layout', type: 'custom', label: 'Namen und Gruppen der Felder (leer = Standard)', render: (box) => fieldLayoutEditor(box, settings) }],
                colors: [{ key: '__colors', type: 'custom', label: `PDF-Farben ${config.platformLabel} (Chat-PDF, Artikeldetails, Belege, Berichte)`, render: (box) => colorEditor(box, settings.pdfColors) }],
                rates: [{ key: '__rates', type: 'custom', label: '', render: (box) => { const inner = document.createElement('div'); box.appendChild(inner); return renderRatesEditor(inner, carriers); } }]
            };
            const sections = SETTINGS_GROUPS.map(([group, title]) => ({
                title,
                fields: [...globalFieldDefs.filter((f) => (f.group || 'export') === group).map((f) => ({ ...f, value: settings[f.key] })), ...(custom[group] || [])]
            })).filter((s) => s.fields.length);
            const answer = await openForm({
                title: `⚙️ Einstellungen – ${config.scriptName}`,
                hint: 'Gilt für alle Konversationen und Belege dieses Skripts. Felder einzelner Konversationen stehen im Dialog „📝 Prüfen“.',
                sections,
                wide: true,
                nav: true,
                footerNote: `v${config.scriptVersion} · Bibliotheken v${VERSION}`,
                buttons: [{ label: 'Abbrechen', value: null }, { label: 'Speichern', value: 'save', primary: true }]
            });
            if (!answer) return null;
            const v = answer.values;
            const next = { ...settings };
            for (const f of globalFieldDefs) if (v[f.key] !== undefined) next[f.key] = v[f.key];
            next.filenameParts = v.filenameParts;
            Object.assign(next, v.__layout);
            next.pdfColors = v.__colors;
            store.set(next);
            const rates = v.__rates;
            if (JSON.stringify(rates) !== carriersBefore) await saveShippingRates(rates);
            applyColors();
            toast('💾 Einstellungen gespeichert.', { type: 'success', timeoutMs: 3000 });
            // Eingestellte KI-Modelle installiert? Sonst konkreter Hinweis (z. B. „ollama pull qwen3-vl:8b“)
            void checkOllamaModels(next).then((errors) => {
                if (errors.length) toast('⚠️ Lokale KI (Ollama) nicht vollständig nutzbar', { type: 'warn', sticky: true, list: errors });
            });
            return next;
        }

        /** Tabelle „Felder & Gruppen“: Name im Prüfen-Dialog, Name im PDF und Gruppe je Feld, Gruppennamen. Liefert { get } -> Einstellungswerte. */
        function fieldLayoutEditor(box, settings) {
            const pdfDefaults = { ...Theme._.META_LABELS, ...(config.labels || {}) };
            const groupInputs = new Map();
            const titles = document.createElement('div');
            titles.className = `${UI_PREFIX}-grid`;
            for (const [g, t] of FIELD_GROUPS) {
                const lab = document.createElement('label');
                lab.className = `${UI_PREFIX}-field`;
                const input = document.createElement('input');
                input.value = (settings.groupTitles || {})[g] || '';
                input.placeholder = t;
                input.setAttribute('aria-label', `Gruppenname ${t}`);
                lab.append(document.createTextNode(`Gruppe „${t}“`), input);
                titles.appendChild(lab);
                groupInputs.set(g, input);
            }
            const table = document.createElement('table');
            table.className = `${UI_PREFIX}-rates-table`;
            table.innerHTML = '<thead><tr><th>Feld</th><th>Name im Prüfen-Dialog</th><th>Name im PDF</th><th>Gruppe</th></tr></thead>';
            const body = document.createElement('tbody');
            const rows = [];
            const input = (value, placeholder, aria) => {
                const el = document.createElement('input');
                el.value = value || '';
                el.placeholder = placeholder;
                el.setAttribute('aria-label', aria);
                return el;
            };
            for (const f of [...localFieldDefs, ...EXTRA_FIELD_DEFS]) {
                const tr = document.createElement('tr');
                const pdfKey = PDF_LABEL_KEYS[f.key];
                const name = input((settings.fieldLabels || {})[f.key], f.label, `Name im Prüfen-Dialog: ${f.label}`);
                const pdf = pdfKey ? input((settings.pdfLabels || {})[pdfKey], pdfDefaults[pdfKey], `Name im PDF: ${pdfDefaults[pdfKey]}`) : null;
                const group = document.createElement('select');
                group.setAttribute('aria-label', `Gruppe: ${f.label}`);
                for (const [g, t] of FIELD_GROUPS) group.add(new Option(t, g));
                group.value = layoutField(f, settings).group;
                const cells = [document.createTextNode(f.label), name, pdf || document.createTextNode('–'), group];
                cells.forEach((c) => { const td = document.createElement('td'); td.appendChild(c); tr.appendChild(td); });
                body.appendChild(tr);
                rows.push({ f, name, pdf, pdfKey, group });
            }
            for (const key of PDF_ONLY_LABELS) {
                const tr = document.createElement('tr');
                const pdf = input((settings.pdfLabels || {})[key], pdfDefaults[key], `Name im PDF: ${pdfDefaults[key]}`);
                [document.createTextNode(`${pdfDefaults[key]} (nur PDF)`), document.createTextNode('–'), pdf, document.createTextNode('')].forEach((c) => { const td = document.createElement('td'); td.appendChild(c); tr.appendChild(td); });
                body.appendChild(tr);
                rows.push({ pdf, pdfKey: key });
            }
            table.appendChild(body);
            box.append(titles, table);
            return {
                get: () => {
                    const fieldLabels = {};
                    const fieldGroups = {};
                    const pdfLabels = {};
                    for (const r of rows) {
                        if (r.name && cleanText(r.name.value)) fieldLabels[r.f.key] = cleanText(r.name.value);
                        if (r.group && r.group.value !== (LEGACY_GROUPS[r.f.group] || r.f.group)) fieldGroups[r.f.key] = r.group.value;
                        if (r.pdf && cleanText(r.pdf.value)) pdfLabels[r.pdfKey] = cleanText(r.pdf.value);
                    }
                    const groupTitles = Object.fromEntries([...groupInputs].map(([g, el]) => [g, cleanText(el.value)]).filter(([, t]) => t));
                    return { fieldLabels, fieldGroups, groupTitles, pdfLabels };
                }
            };
        }

        /** Farbwähler je Bereich des PDFs; gespeichert werden nur Abweichungen vom Standard. */
        function colorEditor(box, saved = {}) {
            const defaults = Theme.colorDefaults ? Theme.colorDefaults(config.platform) : {};
            const grid = document.createElement('div');
            grid.className = `${UI_PREFIX}-grid`;
            const pickers = new Map();
            for (const [key, label] of Theme.COLOR_FIELDS || []) {
                const lab = document.createElement('label');
                lab.className = `${UI_PREFIX}-field`;
                const input = document.createElement('input');
                input.type = 'color';
                input.value = (saved || {})[key] || defaults[key] || '#ffffff';
                input.setAttribute('aria-label', label);
                // ohne Standardfarbe (z. B. kein Blasenrahmen) zählt nur eine echte Auswahl
                if ((saved || {})[key]) input.dataset.touched = '1';
                input.addEventListener('input', () => { input.dataset.touched = '1'; });
                lab.append(document.createTextNode(label), input);
                grid.appendChild(lab);
                pickers.set(key, input);
            }
            const reset = document.createElement('button');
            reset.type = 'button';
            reset.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
            reset.textContent = '↩️ Standardfarben';
            reset.addEventListener('click', () => pickers.forEach((input, key) => { input.value = defaults[key] || '#ffffff'; delete input.dataset.touched; }));
            box.append(grid, reset);
            return { get: () => Object.fromEntries([...pickers].filter(([, el]) => el.dataset.touched).map(([k, el]) => [k, el.value.toLowerCase()]).filter(([k, v]) => v !== String(defaults[k] || '').toLowerCase())) };
        }

        /** „Konversation zurücksetzen“: Auswahl, welche manuellen Werte bleiben (Rückmeldung 18.12.2026). null = Abbruch. */
        async function chooseKeptOverrides(record) {
            const overrides = (record && record.overrides) || {};
            const fields = localFieldDefs.filter((f) => overrides[f.key] !== undefined).map((f) => ({ key: f.key, label: `${f.label}: ${String(overrides[f.key]).replace(/\s+/g, ' ').slice(0, 60) || 'leer'}`, type: 'checkbox', value: false }));
            if ((record && record.hiddenMessages && record.hiddenMessages.length) || (record && record.messageCutoff)) fields.push({ key: '__messages', label: 'Ausgeblendete Nachrichten und Stichtag', type: 'checkbox', value: false });
            if (!fields.length) return { overrides: {}, keepMessages: false };
            const answer = await openForm({
                title: '↩️ Konversation zurücksetzen',
                hint: 'Angehakte Werte bleiben erhalten, alle anderen manuellen Änderungen werden verworfen (die ausgelesenen Werte gelten wieder).',
                sections: [{ title: 'Behalten', fields }],
                buttons: [{ label: 'Abbrechen', value: null }, { label: 'Zurücksetzen', value: 'reset', primary: true }]
            });
            if (!answer) return null;
            return {
                overrides: Object.fromEntries(Object.entries(overrides).filter(([k]) => answer.values[k])),
                keepMessages: Boolean(answer.values.__messages)
            };
        }

        /** Beleg-Angaben (Kleinanzeigen) aus dem Prüfen-Dialog in die Bestellung schreiben; Beträge kommen aus den Konversationsfeldern. */
        async function saveConversationOrder(meta, record, orderValues) {
            const fresh = await config.adapter.orderFromMeta(meta, record, store.get());
            const { order } = await saveOrder(fresh);
            // früher im Dialog „Beträge & Erwerb“ überschriebene Beträge stehen jetzt in den Konversationsfeldern
            const clean = { ...order, overrides: { ...(order.overrides || {}) } };
            for (const k of LEGACY_AMOUNT_KEYS) delete clean.overrides[k];
            // ohne Dialog (Beleg direkt): nur aus den Konversationsfeldern aktualisieren, Beleg-Angaben der Bestellung bleiben
            const next = orderValues ? applyOrderEdits(clean, orderValues) : clean;
            if (orderValues && orderValues.shippingProduct) next.shippingActual = { ...JSON.parse(orderValues.shippingProduct), source: 'manual' };
            await dbPut('orders', next);
            return next;
        }

        /** Werte einer Konversation wie im Prüfen-Dialog: ausgelesen, manuell geändert und Beleg-Angaben der gespeicherten Bestellung. */
        async function editorState(extraction, record) {
            const settings = store.get();
            const merged = mergeRecord(extraction, record);
            const money = (key, value) => (config.platform === 'kleinanzeigen' && MONEY_FIELDS.has(key) ? moneyFieldValue(value) : value ?? '');
            const extractedVals = { ...extraction.meta, attributesText: attributesToText(extraction.attributes), description: extraction.description || '' };
            const current = { ...merged.raw, adUrl: merged.meta.adUrl, attributesText: attributesToText(merged.attributes), description: merged.description };
            // leere Stückzahl = 1 (Rückmeldung 20.12.2026)
            for (const vals of [current, extractedVals]) if (!String(vals.quantity ?? '').trim() || isNa(vals.quantity)) vals.quantity = '1';
            const orderCapable = Boolean(config.adapter.orderFromMeta) && /^\d+$/.test(String(merged.meta.adId || ''));
            let order = orderCapable ? await dbGet('orders', String(merged.meta.adId)) : null;
            if (orderCapable && !order) order = await Promise.resolve(config.adapter.orderFromMeta(merged.meta, record, settings)).catch(() => null);
            if (order) {
                // beim Beleg eingetragene Daten und frühere Beträge aus „Beträge & Erwerb“ hier sichtbar (Rückmeldung 18.12.2026)
                const d = effectiveDates(order);
                if (!isKnown(current.deliveredDate) && d.deliveredDate) current.deliveredDate = dateDe(d.deliveredDate);
                if (!isKnown(current.shippedDate) && d.shippedDate) current.shippedDate = dateDe(d.shippedDate);
                const ov = order.overrides || {};
                const buyerOrder = order.role === 'BUYER';
                const legacy = buyerOrder ? { itemsTotal: 'price', shipping: 'shipping', refund: 'refund' } : { itemsTotal: 'price', shippingCharged: 'shipping', refund: 'refund', adFee: 'adFee' };
                for (const [from, to] of Object.entries(legacy)) if (ov[from] !== undefined && ov[from] !== null && !(merged.overrides || {})[to]) current[to] = eurInput(ov[from]);
                const feeKey = buyerOrder ? 'fees' : 'transactionFee';
                const autoFee = buyerOrder ? computePurchaseAmounts({ ...order, overrides: {} }).fees : (order.fees && order.fees.transactionFee) || 0;
                if (ov[feeKey] !== undefined && ov[feeKey] !== null && !(merged.overrides || {}).transactionFee) current.transactionFee = eurInput(Math.max(0, ov[feeKey] - (autoFee || 0)));
            }
            const shippingActual = order && order.role !== 'BUYER' ? eurInput(computeOrderAmounts(order).shippingActual) : '';
            return { settings, merged, money, extractedVals, current, orderCapable, order, invoiceValues: { ...current, shippingActual } };
        }

        /**
         * Prüfen-Dialog: alle Felder dieser Konversation in Gruppen (1. Artikel … 6. Sonstiges, Gruppe/Name je Feld einstellbar);
         * bei Kleinanzeigen zusätzlich Beleg-Angaben (Versandkosten, Erwerb, Fotos). mode: 'save' | 'export' | 'invoice'.
         * Rückgabe { action: 'save'|'reset'|'reload'|'export'|'invoice'|'both'|'article', record, orderError } bzw. null.
         */
        async function openEditor({ extraction, record, mode, allowReload = false }) {
            if (!extraction) {
                await openGlobalSettings();
                return null;
            }
            const { settings, merged, money, extractedVals, current, orderCapable, order } = await editorState(extraction, record);
            const categories = config.adapter.loadCategories ? await config.adapter.loadCategories().catch(() => []) : [];
            const adId = /^\d+$/.test(String(merged.meta.adId || '')) ? String(merged.meta.adId) : '';
            // Bilder, die ins PDF bzw. auf den Beleg kommen (gesicherte Anzeigenbilder); das erste ist das Piktogramm des Belegs
            const storedImages = config.adapter.storedAdImages && adId ? await config.adapter.storedAdImages(adId).catch(() => []) : extraction.adImages || [];
            const extra = [];
            const orderExtra = [];
            if (order) {
                const purchase = order.role === 'BUYER';
                const cur = orderEditValues(order);
                const date = order.soldDate || formatDateIso();
                const carriers = await getShippingRates();
                const options = [['', '– Tarif wählen –']];
                for (const c of RATE_CARRIERS) {
                    for (const p of carriers[c]) {
                        const pa = priceAt(p, date);
                        if (pa) options.push([JSON.stringify({ carrier: c, product: p.product, cents: pa.cents, validFrom: pa.validFrom }), `${c} – ${p.product} – ${eur(pa.cents)}`]);
                    }
                }
                const reasons = [...new Set((await dbGetAll('orders')).map((o) => cleanText(o.acquisition && o.acquisition.reason)).filter(Boolean))].sort((x, y) => x.localeCompare(y, 'de'));
                orderExtra.push(
                    { key: 'shippingProduct', group: 'deal', label: `Versandtarif zum ${dateDe(date)} (setzt „Versandkosten“ und „Versandunternehmen“)`, type: 'select', options, value: '', wide: true },
                    { key: 'shippingActual', group: 'deal', label: 'Versandkosten (tatsächlich bezahlt)', value: purchase ? '' : cur.shippingActual, original: purchase ? '' : eurInput(computeOrderAmounts({ ...order, overrides: {} }).shippingActual) }
                );
                const acq = purchase ? orderEditValues({ ...order, role: 'SELLER' }) : cur;
                orderExtra.push(
                    ...ACQUISITION_FIELDS.map((f) => ({ ...f, group: 'other', value: acq[f.key], ...(f.key === 'saleReason' ? { suggestions: reasons } : {}) })),
                    {
                        key: 'receiptPhoto',
                        group: 'document',
                        label: '📷 Versandnachweis: Foto von Paket/Brief (Absender wird ausgelesen)',
                        type: 'image',
                        value: order.receiptPhoto || null,
                        onPick: async (photo, ui) => {
                            ui.status('🔎 Absender wird ausgelesen …');
                            const r = await readSenderFromPhoto(store.get(), photo.dataUrl);
                            const note = r.warning ? ` ⚠️ ${r.warning}` : '';
                            if (r.name || (r.address && r.address.length)) {
                                if (r.name) ui.set('sellerRealName', r.name);
                                if (r.address && r.address.length) ui.set('sellerAddress', [r.name, ...r.address].filter(Boolean).join('\n'));
                                ui.status(`✅ Absender übernommen (${r.engine}) – bitte prüfen.${note}`);
                            } else {
                                ui.status(r.error || `Kein Absender sicher erkannt (${r.engine}) – bitte abtippen.${note}`);
                            }
                        }
                    },
                    { key: 'itemImage', group: 'other', label: '🖼️ Eigenes Artikelbild für den Beleg (statt des Hauptbilds der Anzeige)', type: 'image', value: order.itemImage || null }
                );
            }
            if (config.adapter.replaceAdImages && adId) {
                extra.push({ key: 'adImagesReplace', group: 'article', label: '🖼️ Bilder im PDF – Anzeigenbilder ersetzen (z. B. wenn die gesicherten Bilder schwarz sind)', type: 'images', value: [], current: storedImages, hint: extraction.adImageNote || 'Leer lassen = gesicherte bzw. abrufbare Anzeigenbilder verwenden.' });
            }
            const chatRecord = !/:article:/.test(String(extraction.key || ''));
            if (chatRecord) {
                // Chat und Anzeige in einem PDF: global (Einstellungen) oder je Konversation (wird immer gespeichert; Rückmeldung 20.12.2026)
                extra.push({ key: 'adPageMode', group: 'chat', label: 'Anzeige im Chat-PDF', type: 'select', value: (record && record.adPageMode) || '', options: [['', `wie in den Einstellungen (${settings.combineChatAndAd === false ? 'nur Chat' : 'Chat + Anzeige'})`], ['combined', 'Chat + Anzeige in einem PDF'], ['separate', 'nur Chat (Artikeldetails per eigenem Knopf)']] });
            }
            // Nachrichtenliste: frisch eingelesen oder (schnelles „📝 Prüfen“) die mit dem letzten Export gespeicherte Kurzliste
            const msgItems = Array.isArray(extraction.messages) ? messageIndexOf(extraction.messages) : extraction.messageIndex || [];
            if (msgItems.length) {
                const cut = String((record && record.messageCutoff) || '');
                extra.push(
                    { key: 'messageCutoff', group: 'chat', label: 'Nachrichten nur bis einschließlich (TT.MM.JJJJ, leer = alle)', type: 'date', value: dateDe(cut.slice(0, 10)) },
                    { key: 'messageCutoffTime', group: 'chat', label: 'Uhrzeit (HH:MM, leer = 23:59)', value: cut.slice(11, 16), placeholder: 'HH:MM' },
                    {
                        key: 'hiddenMessages',
                        group: 'chat',
                        label: 'Nachrichten im Export (Haken entfernen = ausblenden; Zeitpunkt der letzten Nachricht gilt dann als „Erstellt am“)',
                        type: 'messages',
                        value: (record && record.hiddenMessages) || [],
                        messages: msgItems
                    }
                );
            }
            const orderKeys = new Set(orderExtra.map((f) => f.key));
            const fields = [
                ...localFieldDefs.map((f) => ({
                    ...f,
                    ...(f.type === 'category' ? { categories } : {}),
                    // Zahlungsarten aus den Einstellungen (Rückmeldung 18.12.2026)
                    ...(f.key === 'paymentMethod' && Array.isArray(settings.paymentMethods) && settings.paymentMethods.length ? { options: [['n/a', 'n/a'], ...settings.paymentMethods.map((p) => [p.name, p.name])] } : {}),
                    value: money(f.key, current[f.key]),
                    original: f.type === 'readonly' ? undefined : money(f.key, extractedVals[f.key]),
                    missing: f.type !== 'readonly' && isNa(current[f.key])
                })),
                ...extra,
                ...orderExtra
            ].map((f) => layoutField(f, settings));
            const sections = groupTitlesOf(settings).map(([group, title]) => ({ title, fields: fields.filter((f) => f.group === group) })).filter((s) => s.fields.length);
            const ctx = {
                settings,
                roleAuto: isKnown(extraction.meta.role) && (merged.overrides || {}).role === undefined,
                locationFromOwn: extraction.meta.locationSource === 'own' && (merged.overrides || {}).location === undefined
            };
            const buttons = [{ label: 'Abbrechen', value: null }, { label: 'Konversation zurücksetzen …', value: 'reset' }];
            // schnelles „📝 Prüfen“ zeigt gespeicherte Werte; „↻ Neu einlesen“ speichert und liest die Seite neu ein (4.9.1)
            if (allowReload) buttons.push({ label: '↻ Neu einlesen', value: 'reload' });
            buttons.push({ label: 'Speichern', value: 'save', primary: mode === 'save' });
            // Chat-PDF, Beleg, beides oder Artikeldetails direkt aus dem Dialog (Rückmeldung 20.12.2026)
            buttons.push({ label: 'Speichern & PDF erstellen', value: 'export', primary: mode === 'export' });
            if (orderCapable && chatRecord) buttons.push({ label: 'Speichern & Beleg erstellen', value: 'invoice', primary: mode === 'invoice' }, { label: 'Speichern & PDF + Beleg', value: 'both' });
            if (chatRecord && caps.articleFromChat) buttons.push({ label: 'Speichern & Artikeldetails', value: 'article' });
            const status = cleanText(merged.meta.adStatus || '');
            const answer = await openForm({
                title: `📝 Felder prüfen – ${config.platformLabel}`,
                hint: 'Orange = manuell geändert (gilt auch für künftige Exporte), rot = fehlt bzw. für den Beleg nötig, grau = automatisch bzw. nicht nötig – Klick schaltet frei.',
                stickyTitle: `${status && !isNa(status) ? `${status} - ` : ''}${merged.meta.adTitle || ''}`,
                footerNote: `v${config.scriptVersion} · Bibliotheken v${VERSION}`,
                sections,
                buttons,
                rules: (values) => {
                    const list = config.fieldRules ? config.fieldRules(values, ctx) : [];
                    // eigene Angaben (Käufer- bzw. Verkäuferseite) kommen aus den Einstellungen und werden nicht doppelt abgefragt
                    const own = values.role === 'SELLER' ? 'SELLER' : 'BUYER';
                    const hidden = new Set([...(list.hidden || []), ...localFieldDefs.filter((f) => f.side === own).map((f) => f.key)]);
                    // Rücksendedaten erst mit Rücksende-Sendungsnummer (Rückmeldung 20.12.2026)
                    if (!String(values.returnTrackingId || '').trim()) hidden.add('returnShippedDate').add('returnDeliveredDate');
                    const result = [...list];
                    result.reasons = { ...(list.reasons || {}) };
                    // eigenes Artikelbild nur ohne Anzeigenbilder nötig: sonst grau, Klick schaltet frei
                    if (storedImages.length && !values.itemImage) {
                        result.push('itemImage');
                        result.reasons.itemImage = 'Anzeigenbilder vorhanden – das Hauptbild (1. Artikel) steht auf dem Beleg';
                    }
                    result.hidden = hidden;
                    result.labels = list.labels || {};
                    result.missing = orderCapable ? invoiceMissing(values, { settings }) : [];
                    return result;
                },
                compute: (values, source, isAuto) => {
                    const out = config.formCompute ? config.formCompute(values, source, { ...store.get(), ...values }, isAuto) || {} : {};
                    if (Object.prototype.hasOwnProperty.call(values, 'messageCutoff')) out['hiddenMessages:cutoff'] = cutoffFrom(values) || '';
                    // Versandtarif gewählt -> Versandunternehmen übernehmen, solange es leer ist oder selbst übernommen wurde
                    if (source === 'shippingProduct' && values.shippingProduct && (!String(values.trackingCarrier || '').trim() || isAuto('trackingCarrier'))) {
                        try { out.trackingCarrier = JSON.parse(values.shippingProduct).carrier || ''; } catch { /* kein Tarif */ }
                    }
                    return out;
                },
                validate: (button, values) => {
                    if (button === null || button === 'reset') return;
                    if (cutoffFrom(values) === null) throw fieldError('messageCutoff', 'Stichtag ungültig: Datum TT.MM.JJJJ, Uhrzeit HH:MM (Uhrzeit nur mit Datum).');
                    if (!order) return;
                    applyOrderEdits(order, Object.fromEntries([...orderKeys].filter((k) => k in values).map((k) => [k, values[k]])));
                }
            });
            if (!answer) return null;

            let overrides = {};
            let keepMessages = true;
            if (answer.button === 'reset') {
                const kept = await chooseKeptOverrides(record);
                if (!kept) return null;
                overrides = kept.overrides;
                keepMessages = kept.keepMessages;
            } else {
                for (const f of localFieldDefs) {
                    if (f.type === 'readonly') continue;
                    const v = answer.values[f.key];
                    const orig = String(money(f.key, extractedVals[f.key]) ?? '');
                    if (v !== undefined && v !== orig) overrides[f.key] = v;
                }
            }
            const nextRecord = {
                ...(record || {}),
                key: extraction.key,
                platform: config.platform,
                overrides,
                hiddenMessages: answer.button === 'reset' ? (keepMessages ? (record && record.hiddenMessages) || [] : []) : answer.values.hiddenMessages || (record && record.hiddenMessages) || [],
                messageCutoff: answer.button === 'reset' ? (keepMessages ? (record && record.messageCutoff) || '' : '') : answer.values.messageCutoff !== undefined ? cutoffFrom(answer.values) || '' : (record && record.messageCutoff) || '',
                adPageMode: answer.values.adPageMode !== undefined && answer.button !== 'reset' ? answer.values.adPageMode : (record && record.adPageMode) || '',
                // frisch eingelesen: Stand merken, damit „📝 Prüfen“ beim nächsten Mal sofort öffnet
                ...(Array.isArray(extraction.messages) ? {
                    extracted: extraction.meta,
                    extractedAttributes: extraction.attributes || [],
                    extractedDescription: extraction.description || '',
                    messageIndex: msgItems
                } : {}),
                updatedAt: new Date().toISOString()
            };
            await dbPut('records', nextRecord);
            let orderError = '';
            if (answer.button !== 'reset') {
                const metaNext = mergeRecord(extraction, nextRecord).meta;
                if (answer.values.adImagesReplace && answer.values.adImagesReplace.length) await config.adapter.replaceAdImages(String(metaNext.adId), answer.values.adImagesReplace);
                if (order || (['invoice', 'both'].includes(answer.button) && orderCapable)) {
                    const orderValues = Object.fromEntries([...orderKeys].filter((k) => k in answer.values).map((k) => [k, answer.values[k]]));
                    try {
                        await saveConversationOrder(metaNext, nextRecord, orderValues);
                    } catch (err) {
                        orderError = err.message || String(err);
                        if (['invoice', 'both'].includes(answer.button) || Object.values(orderValues).some((v) => v && (typeof v !== 'string' || v.trim()))) toast(`⚠️ Beleg-Angaben nicht gespeichert: ${orderError}`, { type: 'warn', sticky: true });
                    }
                }
            }
            toast(answer.button === 'reset' ? '↩️ Konversation zurückgesetzt.' : '💾 Felder gespeichert.', { type: 'success', timeoutMs: 3000 });
            return { action: answer.button, record: nextRecord, orderError };
        }

        async function translateMessages(messages, settings, warnings) {
            if (!caps.translation) return;
            const candidates = messages.filter((m) => (m.kind === 'text' || !m.kind) && m.text && !m.translation && (m.forceTranslation || !looksGerman(m.text)));
            if (!candidates.length) return;
            const { results, warnings: tw } = await translateTexts(candidates.map((m) => m.text), { settings, saveSettings: (s) => store.set({ ...store.get(), ...s }) });
            warnings.push(...tw);
            candidates.forEach((m, i) => {
                const r = results[i];
                if (r && r.text && r.detected !== 'DE' && r.text.trim() !== m.text.trim()) {
                    m.translation = { text: r.text, label: `Übersetzung (${r.provider}${r.detected ? `, aus ${r.detected}` : ''})` };
                }
            });
        }

        /** Gespeicherter Stand einer Konversation/eines Artikels als „Extraktion“ (ohne neues Einlesen der Seite). */
        const storedExtraction = (key, record) => ({
            key,
            meta: record.extracted,
            attributes: record.extractedAttributes || [],
            description: record.extractedDescription || '',
            messageIndex: record.messageIndex || []
        });

        /** Aktion aus dem Prüfen-Dialog ausführen (Chat-PDF, Beleg, beides, Artikeldetails); 'save'/'reset' tun nichts weiter. */
        async function afterEdit(action, { articleKey = false } = {}) {
            if (action === 'export') return run({ articleOnly: articleKey, skipReview: true });
            if (action === 'article') return run({ articleOnly: true, skipReview: true });
            if (action === 'invoice') return createConversationInvoice({ direct: true });
            if (action === 'both') {
                await run({ skipReview: true });
                return createConversationInvoice({ direct: true });
            }
            return undefined;
        }
        const editThenAct = (args) => openEditor(args).then((edited) => (edited ? afterEdit(edited.action, { articleKey: /:article:/.test(String(args.extraction && args.extraction.key)) }) : undefined));

        async function run({ review = false, articleOnly = false, reload = false, skipReview = false } = {}) {
            if (busy) return;
            busy = true;
            let progress = null;
            // Folgeaktion aus dem Dialog (Beleg, Artikeldetails) erst nach diesem Lauf starten
            let followUp = null;
            try {
                const settings = store.get();
                // 📝 Prüfen öffnet sofort die gespeicherten Werte; „↻ Neu einlesen“ bzw. fehlender Stand -> Seite einlesen (4.9.1)
                let reviewed = skipReview;
                if (review && !reload && config.adapter.getRecordKey) {
                    const key = config.adapter.getRecordKey();
                    const stored = key && (!articleOnly || /:article:/.test(key)) ? await dbGet('records', key) : null;
                    if (stored && stored.extracted) {
                        const edited = await openEditor({ extraction: storedExtraction(key, stored), record: stored, mode: 'export', allowReload: true });
                        if (!edited) return;
                        if (edited.action === 'export' || edited.action === 'both') reviewed = true;
                        else if (edited.action !== 'reload') {
                            if (edited.action === 'invoice' || edited.action === 'article') followUp = () => afterEdit(edited.action);
                            return;
                        }
                        if (edited.action === 'both') followUp = () => createConversationInvoice({ direct: true });
                    }
                }
                progress = toast(`⏳ ${config.platformLabel}: lese Nachrichtenverlauf, Anzeige & Bilder …`, { sticky: true, id: `${UI_PREFIX}-progress` });
                // Artikeldetails: eigene Erfassung der Artikelseite, sonst (Kleinanzeigen-Chat) der Chat ohne Nachrichtenteil im PDF
                const ownArticle = articleOnly && typeof config.adapter.collectArticle === 'function' && (!config.adapter.canCollectArticle || config.adapter.canCollectArticle());
                const collect = ownArticle ? config.adapter.collectArticle : config.adapter.collect;
                if (typeof collect !== 'function') throw new Error('Artikeldetails-Export ist auf dieser Seite nicht verfügbar');
                const extraction = await collect({ settings, core: api, toast });
                const warnings = [...(extraction.warnings || [])];
                let record = await dbGet('records', extraction.key);

                // Früher erkannte Werte bleiben: „n/a“/leer dieses Laufs überschreibt keinen bekannten Wert des letzten Exports
                if (record && record.extracted) {
                    const kept = Object.keys(record.extracted).filter((k) => isKnown(record.extracted[k]) && !isKnown(extraction.meta[k]));
                    extraction.meta = mergeKnown(record.extracted, extraction.meta);
                    if (!isKnown(extraction.attributes) && isKnown(record.extractedAttributes)) extraction.attributes = record.extractedAttributes;
                    if (!isKnown(extraction.description) && isKnown(record.extractedDescription)) extraction.description = record.extractedDescription;
                    const labels = localFieldDefs.filter((f) => kept.includes(f.key)).map((f) => f.label);
                    if (labels.length) warnings.push(`Aus früherem Export übernommen (diesmal nicht ermittelbar): ${labels.join(', ')}`);
                }

                if (!reviewed && (review || settings.reviewBeforeExport)) {
                    progress.close();
                    const edited = await openEditor({ extraction, record, mode: 'export' });
                    if (!edited) return;
                    if (edited.action === 'both') followUp = () => createConversationInvoice({ direct: true });
                    else if (edited.action !== 'export') {
                        if (edited.action === 'invoice' || edited.action === 'article') followUp = () => afterEdit(edited.action);
                        return;
                    }
                    record = edited.record;
                }

                const merged = mergeRecord(extraction, record);
                await translateMessages(extraction.messages, store.get(), warnings);
                // einzelne Nachrichten ausgeblendet bzw. nur bis zu einem Stichtag (Prüfen-Dialog, Rückmeldung 18.12.2026)
                const cutoff = (record && record.messageCutoff) || '';
                const shown = filterMessages(extraction.messages, extraction.chatImages, { hidden: (record && record.hiddenMessages) || [], cutoff });
                if (shown.messages.length !== extraction.messages.length) warnings.push(`${extraction.messages.length - shown.messages.length} Nachricht(en) ausgeblendet (📝 Prüfen → 3. Chat)`);
                // Ist nach der letzten exportierten Nachricht etwas weggelassen, gilt ein Zeitpunkt zwischen beiden als „Erstellt am …“ (Rückmeldung 22.12.2026)
                const lastMoment = articleOnly ? null : exportMomentFor(extraction.messages, shown.messages);
                const exportedDate = lastMoment || new Date();
                // Chat und Anzeige in einem PDF: je Konversation festgelegt, sonst Einstellung (Standard: kombiniert)
                const adMode = (record && record.adPageMode) || '';
                const combined = articleOnly || (adMode ? adMode === 'combined' : settings.combineChatAndAd !== false);
                // kurze, fortlaufende Bildnamen „Chat-1.jpg“, „Anzeige-1.jpg“ (Bildunterschrift; Anhang mit PDF-Namen davor)
                const renumber = (list, prefix) => list.forEach((img, i) => { img.filename = `${prefix}-${i + 1}${/png/i.test(img.mimeType || '') ? '.png' : '.jpg'}`; });
                renumber(shown.chatImages, 'Chat');
                renumber(extraction.adImages || [], 'Anzeige');

                toast('📄 Erzeuge PDF …', { sticky: true, id: `${UI_PREFIX}-progress` });
                applyColors();
                const model = {
                    platform: config.platform,
                    platformLabel: config.platformLabel,
                    scriptLabel,
                    capabilities: caps,
                    meta: merged.meta,
                    attributes: merged.attributes,
                    description: merged.description,
                    messages: articleOnly ? [] : shown.messages,
                    chatImages: articleOnly ? [] : shown.chatImages,
                    adImages: combined ? extraction.adImages || [] : [],
                    securityNotice: extraction.securityNotice,
                    partnerAvatar: extraction.partnerAvatar,
                    exportedAt: Theme.formatExportTimestamp(exportedDate),
                    includeAdPage: extraction.includeAdPage !== false && combined,
                    labels: pdfLabels()
                };
                model.articleOnly = articleOnly;

                const txIso = toIsoDate(merged.meta.transactionDate);
                const meta = merged.meta;
                const filename = buildFilename(settings.filenameParts, {
                    date: articleOnly ? formatDateIso() : txIso || formatDateIso(),
                    platform: config.platformLabel.replace(/\.de$/i, ''),
                    // eBay: Bestellnummer, sonst (und bei Artikeldetails) Anzeigen-ID bzw. Artikelnummer
                    id: !articleOnly && isKnown(meta.orderId) ? meta.orderId : meta.adId,
                    type: articleOnly ? 'Artikeldetails' : 'Chat',
                    title: meta.adTitle || 'Unbekannt',
                    status: meta.adStatus,
                    partner: String((meta.role === 'BUYER' ? meta.sellerName : meta.buyerName) || '').replace(/\s*\(.*\)\s*$/, '')
                });

                await Theme.prepareFonts();
                let bytes = await renderPdfBytes(Theme.buildExportDocument(model));
                if (settings.attachOriginals) {
                    const attachments = [
                        ...model.chatImages.map((i) => ({ bytes: i.bytes, filename: i.filename, mimeType: i.mimeType, description: 'Originalbild aus dem Chat' })),
                        ...model.adImages.map((i) => ({ bytes: i.bytes, filename: i.filename, mimeType: i.mimeType, description: 'Originalbild der Anzeige' }))
                    ].filter((a) => a.bytes);
                    bytes = await attachFiles(bytes, attachments, filename.replace(/\.pdf$/i, ''));
                }

                const url = deliverPdf(bytes, filename, settings.deliveryMode);

                // Artikeldetails aus einem Chat zählen nicht als Chat-Export (Pille „PDF“ in der Chatliste)
                const asChat = !articleOnly || /:article:/.test(String(extraction.key));
                await dbPut('records', {
                    ...(record || {}),
                    key: extraction.key,
                    platform: config.platform,
                    overrides: merged.overrides,
                    extracted: extraction.meta,
                    extractedAttributes: extraction.attributes || [],
                    extractedDescription: extraction.description || '',
                    ...(asChat ? {
                        lastFilename: filename,
                        lastExportAt: new Date().toISOString(),
                        messageCount: extraction.messages.length,
                        messageIndex: messageIndexOf(extraction.messages)
                    } : { lastArticleFilename: filename, lastArticleExportAt: new Date().toISOString() })
                });

                progress.close();
                document.getElementById(`${UI_PREFIX}-progress`)?.remove();
                if (lastMoment) warnings.push(`Letzte exportierte Nachricht ${Theme.formatExportTimestamp(exportedDate).slice(0, 16)} – gilt als „Erstellt am“`);
                if (!txIso && !articleOnly) warnings.push('„Bezahlt am“ unbekannt – Dateiname nutzt das heutige Datum');
                const missing = missingFieldLabels(merged.meta);
                if (missing.length) warnings.push(`Fehlende Felder (n/a): ${missing.join(', ')}`);
                const editAction = { label: '✏️ Felder bearbeiten', onClick: () => editThenAct({ extraction, record: { ...(record || {}), overrides: merged.overrides }, mode: 'save' }) };
                toast(`✅ ${articleOnly ? 'Artikeldetails exportiert' : 'Chat exportiert'}: ${filename}`, {
                    type: 'success',
                    sticky: true,
                    actions: [
                        { label: '📂 Im Tab öffnen', href: url },
                        { label: '💾 Erneut herunterladen', href: url, download: filename },
                        editAction
                    ]
                });
                if (warnings.length) {
                    const hintActions = (extraction.hints || []).map((h) => (h.settings ? { label: h.label, onClick: () => openGlobalSettings() } : { label: h.label, href: h.href }));
                    toast('⚠️ Hinweise zum Export (Werte im Dialog „📝 Prüfen“ korrigierbar):', {
                        type: 'warn',
                        sticky: true,
                        list: warnings,
                        actions: [...hintActions, editAction]
                    });
                }
            } catch (err) {
                console.error(`[${config.scriptName}]`, err);
                document.getElementById(`${UI_PREFIX}-progress`)?.remove();
                toast(`❌ Export fehlgeschlagen: ${err.message || err}`, { type: 'error', sticky: true });
            } finally {
                busy = false;
                if (followUp) await followUp();
            }
        }

        async function openSettings() {
            const key = config.adapter.getRecordKey ? config.adapter.getRecordKey() : null;
            const record = key ? await dbGet('records', key) : null;
            const extraction = record && record.extracted ? storedExtraction(key, record) : null;
            if (!extraction) {
                await openGlobalSettings();
                return;
            }
            await editThenAct({ extraction, record, mode: 'save' });
        }

        async function saveCurrentArticle() {
            if (typeof config.adapter.captureArticle !== 'function') throw new Error('Artikelerfassung ist für diese Seite nicht verfügbar');
            const captured = await config.adapter.captureArticle();
            if (!captured) throw new Error('Kein Angebotsformular gefunden');
            const draftKey = `mpe:article-draft:${hashText(`${location.pathname}${location.search}`)}`;
            let articleId = captured.articleId || (document.documentElement.dataset.mpeArticleId || '');
            if (!articleId && typeof GM_getValue === 'function') articleId = GM_getValue(draftKey, '');
            if (!articleId && captured.ebayItemId) {
                const match = (await dbGetAllStrict('articles')).filter((item) => item.ebayItemId === captured.ebayItemId);
                if (match.length > 1) throw new Error(`Mehrere gespeicherte Artikel passen zur eBay-Artikelnummer ${captured.ebayItemId}; es wurde nichts verändert`);
                if (match.length === 1) articleId = match[0].articleId;
            }
            const result = await saveArticleData({ ...captured, articleId });
            if (result.cancelled) return result;
            document.documentElement.dataset.mpeArticleId = result.article.articleId;
            if (typeof GM_setValue === 'function') GM_setValue(draftKey, result.article.articleId);
            const message = `Artikel lokal gespeichert (${result.mediaCount} neue Bilddatei(en)); Synchronisierung ausstehend.`;
            toast(result.unsupportedMediaCount
                ? `${message} ${result.unsupportedMediaCount} nicht unterstützte Datei(en) wurden nicht übernommen.`
                : message, { type: result.unsupportedMediaCount ? 'warn' : 'success', timeoutMs: 6000 });
            return result;
        }

        async function openUnmappedFields() {
            const rows = (await dbGetAllStrict('unmappedFields')).filter((x) => x.status === 'open');
            const overlay = document.createElement('div');
            overlay.className = `${UI_PREFIX}-overlay`;
            const modal = document.createElement('div');
            modal.className = `${UI_PREFIX}-modal ${UI_PREFIX}-modal--wide`;
            const title = document.createElement('h3');
            title.textContent = 'Diese Daten konnten nicht zugeordnet werden';
            const hint = document.createElement('p');
            hint.className = `${UI_PREFIX}-hint`;
            hint.textContent = rows.length ? 'Kopiere benötigte Werte oder markiere einzelne Einträge als erledigt.' : 'Keine offenen Felder.';
            const table = document.createElement('table');
            table.className = `${UI_PREFIX}-rates-table`;
            const head = document.createElement('tr');
            for (const text of ['Feld', 'Wert', 'Quelle', 'Aktion']) {
                const th = document.createElement('th');
                th.textContent = text;
                head.appendChild(th);
            }
            table.appendChild(head);
            for (const rowData of rows) {
                const tr = document.createElement('tr');
                for (const value of [rowData.label, typeof rowData.value === 'string' ? rowData.value : JSON.stringify(rowData.value), rowData.source]) {
                    const td = document.createElement('td');
                    td.textContent = value || '';
                    tr.appendChild(td);
                }
                const actions = document.createElement('td');
                const copy = document.createElement('button');
                copy.type = 'button';
                copy.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
                copy.textContent = 'Kopieren';
                copy.addEventListener('click', async () => {
                    try {
                        await navigator.clipboard.writeText(String(rowData.value));
                        toast('Wert in die Zwischenablage kopiert.', { type: 'success', timeoutMs: 2500 });
                    } catch (err) {
                        toast(`Kopieren fehlgeschlagen: ${err.message || err}`, { type: 'error', sticky: true });
                    }
                });
                const done = document.createElement('button');
                done.type = 'button';
                done.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
                done.textContent = 'Erledigt';
                done.addEventListener('click', async () => {
                    try {
                        await dbPutMany([['unmappedFields', { ...rowData, status: 'resolved' }]]);
                        tr.remove();
                        toast('Eintrag als erledigt markiert.', { type: 'success', timeoutMs: 2500 });
                    } catch (err) {
                        toast(`Eintrag konnte nicht gespeichert werden: ${err.message || err}`, { type: 'error', sticky: true });
                    }
                });
                actions.append(copy, done);
                tr.appendChild(actions);
                table.appendChild(tr);
            }
            const closeButton = document.createElement('button');
            closeButton.type = 'button';
            closeButton.className = `${UI_PREFIX}-btn`;
            closeButton.textContent = 'Schließen';
            const close = () => overlay.remove();
            closeButton.addEventListener('click', close);
            const buttons = document.createElement('div');
            buttons.className = `${UI_PREFIX}-buttons`;
            buttons.appendChild(closeButton);
            modal.append(title, hint, table, buttons);
            overlay.appendChild(modal);
            overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
            document.body.appendChild(overlay);
        }

        async function exportBackup({ reason = '' } = {}) {
            const storeNames = BACKUP_STORES;
            const stores = {};
            for (const name of storeNames) {
                stores[name] = await dbGetAllStrict(name);
                if (name !== 'media' && hasGm() && typeof GM_listValues === 'function') {
                    const prefix = `mpe:${name}:`;
                    const known = new Set(stores[name].map((row) => String(row[STORE_KEYS[name]])));
                    for (const key of GM_listValues()) {
                        if (!key.startsWith(prefix) || known.has(key.slice(prefix.length))) continue;
                        const mirrored = gmMirrorGet(name, key.slice(prefix.length));
                        if (mirrored) stores[name].push(mirrored);
                    }
                }
            }
            const exportedMedia = [];
            for (const media of stores.media) {
                const { blob, ...metadata } = media;
                if (!blob || typeof blob.size !== 'number' || typeof blob.arrayBuffer !== 'function') throw new Error(`Originaldatei ${media.filename} fehlt oder ist ungültig`);
                exportedMedia.push({ ...metadata, blobBase64: await blobToBase64(blob) });
            }
            stores.media = exportedMedia;
            const backup = {
                format: 'marketplace-pdf-export-backup',
                version: 1,
                exportedAt: new Date().toISOString(),
                scriptVersion: config.scriptVersion,
                settings: stripSecrets(store.get()),
                stores: stripSecrets(stores)
            };
            const filename = `${formatDateIso()} ${sanitizeFilename(brand)} Sicherung v${config.scriptVersion}.json`;
            // Unterordner im Download-Ordner (Einstellung, Standard „ek-exporter“; Rückmeldung 20.12.2026). Direkt nach C:\ oder OneDrive kann ein Userscript nicht schreiben.
            const folder = String(store.get().backupFolder ?? 'ek-exporter').replace(/[<>:"|?*]/g, '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
            const blob = new Blob([JSON.stringify(backup)], { type: 'application/json' });
            const where = await deliverToFolder(blob, filename, folder);
            toast(`🗄️ Sicherung erstellt${reason ? ` (${reason})` : ''}: ${where}. Zugangsdaten und API-Token wurden ausgelassen.`, { type: 'success', sticky: Boolean(reason), timeoutMs: 5000 });
        }

        /** Datei nach Downloads/<Ordner>/ (Tampermonkey GM_download, Download-Modus „Browser-API“); ohne GM_download bzw. bei Fehler normaler Download. */
        function deliverToFolder(blob, filename, folder) {
            const plain = () => { deliverFile(blob, filename, blob.type); return filename; };
            if (!folder || typeof GM_download !== 'function') return Promise.resolve(plain());
            return new Promise((resolve) => {
                const url = URL.createObjectURL(blob);
                const done = (value) => { setTimeout(() => URL.revokeObjectURL(url), 60000); resolve(value); };
                GM_download({
                    url,
                    name: `${folder}/${filename}`,
                    saveAs: false,
                    onload: () => done(`Downloads/${folder}/${filename}`),
                    onerror: (err) => {
                        toast(`⚠️ Unterordner „${folder}“ nicht möglich (${(err && (err.error || err.details)) || 'unbekannt'}) – normal heruntergeladen. Tampermonkey: Download-Modus „Browser-API“, .json in der Whitelist.`, { type: 'warn', sticky: true });
                        done(plain());
                    }
                });
            });
        }

        /**
         * Automatische Sicherung: einmal je Versionswechsel und (Einstellung, Standard an) einmal täglich beim ersten Seitenaufruf
         * (Rückmeldung 20.12.2026). Tampermonkey-Speicher ist je Skript gemeinsam → nicht je Tab. Ohne Daten keine Datei.
         */
        async function autoBackupOnUpdate() {
            if (!hasGm() || window.top !== window.self) return;
            const key = 'mpe:backup:lastVersion';
            const dayKey = 'mpe:backup:lastDay';
            const last = GM_getValue(key, '');
            const lastDay = GM_getValue(dayKey, '');
            const today = formatDateIso();
            const updated = last !== config.scriptVersion;
            if (!updated && (store.get().autoBackupDaily === false || lastDay === today)) return;
            const hasData = typeof GM_listValues === 'function' && GM_listValues().some((k) => /^mpe:(orders|records|articles):/.test(k));
            GM_setValue(key, config.scriptVersion);
            GM_setValue(dayKey, today);
            if (!hasData) return;
            try {
                await exportBackup({ reason: updated ? (last ? `automatisch nach Update von v${last}` : 'automatisch nach Update') : 'tägliche Sicherung' });
            } catch (err) {
                // beim nächsten Seitenaufruf erneut versuchen
                GM_setValue(key, last);
                GM_setValue(dayKey, lastDay);
                toast(`⚠️ Automatische Sicherung ${updated ? 'nach dem Update' : '(täglich)'} fehlgeschlagen: ${err.message || err} – bitte über 🗄️ manuell sichern.`, { type: 'error', sticky: true });
            }
        }

        async function importBackup(file) {
            let backup;
            try {
                backup = JSON.parse(await file.text());
            } catch (err) {
                throw new Error(`Sicherungsdatei ist kein gültiges JSON: ${err.message || err}`);
            }
            const storeNames = BACKUP_STORES;
            const incomingStores = await validateBackup(backup);
            const keyFields = BACKUP_KEY_FIELDS;
            const staged = [];
            const supersededSyncEntities = new Set();
            const existingOutbox = await dbGetAllStrict('syncOutbox');
            for (const name of storeNames) {
                for (const incoming of incomingStores[name]) {
                    const key = incoming[keyFields[name]];
                    if (name === 'syncOutbox' && supersededSyncEntities.has(`${incoming.entityType}:${incoming.entityId}`)) continue;
                    const existing = await dbGetStrict(name, key);
                    if (!existing) {
                        staged.push([name, incoming]);
                        continue;
                    }
                    if (name === 'syncOutbox') {
                        if (JSON.stringify(existing) !== JSON.stringify(incoming)) throw new Error(`Operationskennung ${key} ist mit unterschiedlichen Daten vorhanden`);
                        continue;
                    }
                    if (name === 'media') {
                        if (existing.articleId !== incoming.articleId) throw new Error(`Medienkennung ${key} ist bereits einem anderen Artikel zugeordnet`);
                        if (existing.sha256 === incoming.sha256 && existing.filename === incoming.filename && existing.mimeType === incoming.mimeType && existing.sizeBytes === incoming.sizeBytes) continue;
                        const choice = await openMediaConflict(existing, incoming);
                        if (!choice) return false;
                        if (choice === 'new') {
                            const media = { ...incoming, syncState: 'pending' };
                            supersededSyncEntities.add(`media:${media.mediaId}`);
                            staged.push([name, media]);
                            staged.push(['syncOutbox', {
                                operationId: createUuid(),
                                entityType: 'media',
                                entityId: media.mediaId,
                                localRevision: 1,
                                baseRemoteRevision: null,
                                payload: { mediaId: media.mediaId, articleId: media.articleId, filename: media.filename, mimeType: media.mimeType, sizeBytes: media.sizeBytes, sha256: media.sha256 },
                                state: 'pending',
                                attempts: 0,
                                createdAt: new Date().toISOString()
                            }]);
                        }
                        continue;
                    }
                    if (JSON.stringify(existing) === JSON.stringify(incoming)) continue;
                    // Zwischenspeicher: ohne Rückfrage den neueren Stand behalten
                    if (name === 'cache') {
                        if (String(incoming.updatedAt || '') > String(existing.updatedAt || '')) staged.push([name, incoming]);
                        continue;
                    }
                    let merged;
                    if (name === 'articles') {
                        const data = await openConflictPreview(existing.data || {}, incoming.data || {});
                        if (!data) return false;
                        supersededSyncEntities.add(`article:${existing.articleId}`);
                        merged = {
                            ...existing,
                            ...incoming,
                            data,
                            mediaIds: [...new Set([...(existing.mediaIds || []), ...(incoming.mediaIds || [])])],
                            localRevision: Math.max(existing.localRevision || 0, incoming.localRevision || 0) + 1,
                            remoteRevision: existing.remoteRevision === undefined ? null : existing.remoteRevision,
                            syncState: 'pending'
                        };
                        staged.push(['syncOutbox', {
                            operationId: createUuid(),
                            entityType: 'article',
                            entityId: merged.articleId,
                            localRevision: merged.localRevision,
                            baseRemoteRevision: merged.remoteRevision,
                            payload: { articleId: merged.articleId, ebayItemId: merged.ebayItemId, data: merged.data, mediaIds: merged.mediaIds },
                            state: 'pending',
                            attempts: 0,
                            createdAt: new Date().toISOString()
                        }]);
                    } else {
                        merged = await openConflictPreview(existing, incoming);
                        if (!merged) return false;
                    }
                    staged.push([name, merged]);
                }
            }
            for (const operation of existingOutbox) {
                if (['pending', 'error'].includes(operation.state) && supersededSyncEntities.has(`${operation.entityType}:${operation.entityId}`)) {
                    staged.push(['syncOutbox', { ...operation, state: 'superseded' }]);
                }
            }
            const oldSettings = store.get();
            const importedSettings = stripSecrets(backup.settings || {});
            const nextSettings = { ...oldSettings, ...importedSettings };
            if (!await confirmBackupImport(staged.length)) return false;
            store.set(nextSettings);
            try {
                if (staged.length) await dbPutMany(staged);
            } catch (err) {
                try {
                    store.set(oldSettings);
                } catch (rollbackError) {
                    throw new Error(`Import fehlgeschlagen und Einstellungen konnten nicht zurückgesetzt werden: ${rollbackError.message || rollbackError}`);
                }
                throw err;
            }
            toast(`Sicherung importiert (${staged.length} Datensätze); Zugangsdaten und API-Token blieben lokal.`, { type: 'success', sticky: true });
            return true;
        }

        function confirmBackupImport(recordCount) {
            return new Promise((resolve) => {
                const overlay = document.createElement('div');
                overlay.className = `${UI_PREFIX}-overlay`;
                const modal = document.createElement('div');
                modal.className = `${UI_PREFIX}-modal`;
                const title = document.createElement('h3');
                title.textContent = 'Sicherung übernehmen?';
                const hint = document.createElement('p');
                hint.className = `${UI_PREFIX}-hint`;
                hint.textContent = `${recordCount} neue oder geänderte Datensätze und die nicht geheimen Einstellungen werden lokal gespeichert. Zugangsdaten und API-Token bleiben unverändert.`;
                const buttons = document.createElement('div');
                buttons.className = `${UI_PREFIX}-buttons`;
                const close = (value) => { overlay.remove(); resolve(value); };
                const cancel = document.createElement('button');
                cancel.type = 'button';
                cancel.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
                cancel.textContent = 'Abbrechen';
                cancel.addEventListener('click', () => close(false));
                const apply = document.createElement('button');
                apply.type = 'button';
                apply.className = `${UI_PREFIX}-btn`;
                apply.textContent = 'Übernehmen';
                apply.addEventListener('click', () => close(true));
                buttons.append(cancel, apply);
                modal.append(title, hint, buttons);
                overlay.appendChild(modal);
                overlay.addEventListener('click', (event) => { if (event.target === overlay) close(false); });
                document.body.appendChild(overlay);
            });
        }

        function openBackupDialog() {
            const overlay = document.createElement('div');
            overlay.className = `${UI_PREFIX}-overlay`;
            const modal = document.createElement('div');
            modal.className = `${UI_PREFIX}-modal`;
            const title = document.createElement('h3');
            title.textContent = 'Sicherung';
            const hint = document.createElement('p');
            hint.className = `${UI_PREFIX}-hint`;
            hint.textContent = `Export enthält Artikeldaten, Originalbilder, Bestellungen (inkl. erstellter Rechnungen und manueller Werte), Chat-Exporte, gesicherte Anzeigen samt Bildern und Einstellungen. Zugangsdaten und API-Token werden ausgelassen. Nach jedem Update und ${store.get().autoBackupDaily === false ? '' : 'einmal täglich '}entsteht automatisch eine Sicherung in Downloads/${store.get().backupFolder ?? 'ek-exporter'} (Einstellungen → Sicherung).`;
            const buttons = document.createElement('div');
            buttons.className = `${UI_PREFIX}-buttons`;
            const close = () => overlay.remove();
            const exportButton = document.createElement('button');
            exportButton.type = 'button';
            exportButton.className = `${UI_PREFIX}-btn`;
            exportButton.textContent = 'Sicherung exportieren';
            exportButton.addEventListener('click', async () => {
                exportButton.disabled = true;
                try {
                    await exportBackup();
                    close();
                } catch (err) {
                    toast(`Sicherung fehlgeschlagen: ${err.message || err}`, { type: 'error', sticky: true });
                } finally {
                    exportButton.disabled = false;
                }
            });
            const importButton = document.createElement('button');
            importButton.type = 'button';
            importButton.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
            importButton.textContent = 'Sicherung importieren';
            const fileInput = document.createElement('input');
            fileInput.type = 'file';
            fileInput.accept = 'application/json,.json';
            fileInput.hidden = true;
            importButton.addEventListener('click', () => fileInput.click());
            fileInput.addEventListener('change', async () => {
                const file = fileInput.files && fileInput.files[0];
                if (!file) return;
                importButton.disabled = true;
                try {
                    if (await importBackup(file)) close();
                } catch (err) {
                    toast(`Sicherung konnte nicht importiert werden: ${err.message || err}`, { type: 'error', sticky: true });
                } finally {
                    importButton.disabled = false;
                    fileInput.value = '';
                }
            });
            const cancel = document.createElement('button');
            cancel.type = 'button';
            cancel.className = `${UI_PREFIX}-btn ${UI_PREFIX}-btn--ghost`;
            cancel.textContent = 'Schließen';
            cancel.addEventListener('click', close);
            buttons.append(exportButton, importButton, cancel);
            modal.append(title, hint, fileInput, buttons);
            overlay.appendChild(modal);
            overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
            document.body.appendChild(overlay);
        }

        const brand = config.brand || config.platformLabel.replace(/\.de$/i, '');
        const docCtx = () => ({ platform: config.platform, brand, scriptLabel, settings: store.get(), itemUrl: config.itemUrl, paymentMethod: config.paymentMethod, idLabel: config.invoiceIdLabel });

        async function loadOrder(orderId) {
            let order = orderId ? await dbGet('orders', orderId) : null;
            if (!order && config.adapter.fetchOrder) {
                order = await config.adapter.fetchOrder(orderId);
                if (order) order = (await saveOrder(order)).order;
            }
            if (!order) {
                toast(`Bestellung ${orderId || ''} ist noch nicht gespeichert. Bitte die Bestellseite öffnen – sie wird dann automatisch ausgelesen.`, {
                    type: 'warn',
                    sticky: true,
                    actions: orderId && config.orderUrl ? [{ label: '🔗 Bestellung öffnen', href: config.orderUrl(orderId) }] : []
                });
            }
            return order;
        }

        /** Weitere Bestellungen mit derselben Sendungsnummer (ein Paket) – sie kommen mit auf denselben Beleg (Rückmeldung 18.12.2026). */
        async function bundledOrders(order) {
            const tracking = cleanText(effectivePurchaseOrder(order).trackingId || '');
            if (!tracking) return [];
            const platformOf = (o) => o.platform || config.platform;
            return (await dbGetAll('orders')).filter((o) => o.orderId !== order.orderId && platformOf(o) === platformOf(order) && o.role === order.role
                && !o.cancelled && cleanText(effectivePurchaseOrder(o).trackingId || '') === tracking);
        }

        /** Rechnung mit einem Klick: Bestellung laden, Versandkosten sicherstellen, PDF ausliefern, Stand speichern. */
        async function createInvoice(orderId) {
            try {
                let order = await loadOrder(orderId);
                if (!order) return;
                if (order.role !== 'BUYER') order = await confirmDelivery(order);
                if (!order) return;
                if (order.role !== 'BUYER') order = await ensureShippingActual(order, { interactive: !(config.adapter.orderFromMeta && order.platform === config.platform) });
                if (!order) return;
                // gleiche Sendungsnummer = ein Paket: Versandkosten nur einmal (bei der ersten Bestellung)
                const others = [];
                for (const other of await bundledOrders(order)) {
                    let o = other;
                    if (o.role !== 'BUYER' && !(o.shippingActual && o.shippingActual.source === 'manual')) {
                        o = { ...o, shippingActual: { cents: 0, carrier: '', product: `im Paket von ${order.orderId}`, source: 'auto' } };
                        await dbPut('orders', o);
                    }
                    others.push(o);
                }
                const all = [order, ...others];
                const models = all.map((o) => buildOrderDocumentModel(o, docCtx()));
                const model = models[0];
                if (others.length) {
                    model.items = models.flatMap((m) => m.items);
                    model.amounts = Object.fromEntries(Object.keys(model.amounts).map((k) => [k, models.reduce((s, m) => (typeof m.amounts[k] === 'number' ? s + m.amounts[k] : s), 0)]));
                    model.order = { ...model.order, orderId: all.map((o) => o.orderId).join(', '), orderCount: all.length };
                }
                const images = await Promise.all(model.items.map((i) => (i.imageUrl ? fetchImage(i.imageUrl, 'artikel.jpg') : null)));
                // kein Bild abrufbar: selbst hochgeladenes Artikelbild, gesichertes Anzeigenbild, sonst Platzhaltersymbol
                for (const [n, it] of model.items.entries()) {
                    const owner = all.find((o) => (o.items || []).some((i) => i.itemId === it.itemId)) || order;
                    const backup = !images[n] && config.adapter.itemImage ? await config.adapter.itemImage(it.itemId) : '';
                    it.imageDataUrl = images[n] ? images[n].dataUrl : owner.itemImage && owner.itemImage.dataUrl ? owner.itemImage.dataUrl : backup || '';
                    it.placeholder = !it.imageDataUrl;
                }
                applyColors();
                let bytes = await renderPdfBytes(Theme.buildInvoiceDocument(model));
                const effective = effectivePurchaseOrder(order);
                const firstTitle = (effective.items && effective.items[0] && effective.items[0].title) || '';
                // Rechnungsdatum = Zahldatum (wie im Dokument)
                const documentLabel = model.documentLabel;
                const settings = store.get();
                const filename = buildFilename(settings.filenameParts, {
                    date: effective.paidDate || effective.soldDate || formatDateIso(),
                    platform: brand,
                    id: order.orderId,
                    type: documentLabel,
                    title: `${firstTitle}${others.length ? ` + ${others.length} weitere` : ''}`,
                    titleMax: 160,
                    partner: effective.role === 'BUYER' ? effective.seller && effective.seller.name : effective.buyer && effective.buyer.name
                });
                if (model.receiptPhoto && order.receiptPhoto) {
                    const ext = /png/i.test(order.receiptPhoto.mimeType || '') ? '.png' : '.jpg';
                    bytes = await attachFiles(bytes, [{ bytes: dataUrlToBytes(order.receiptPhoto.dataUrl), filename: `Versandnachweis${ext}`, mimeType: order.receiptPhoto.mimeType, description: 'Versandnachweis – Foto der Sendung' }], filename.replace(/\.pdf$/i, ''));
                }
                const url = deliverPdf(bytes, filename, settings.deliveryMode, {
                    saveAs: Boolean(settings.invoiceSaveAs),
                    onFallback: (reason) => toast(`⚠️ „Speichern unter“ nicht möglich (${reason}) – normal heruntergeladen. Tampermonkey: @grant GM_download, Download-Modus „Browser-API“, .pdf in der Whitelist.`, { type: 'warn', sticky: true })
                });
                const createdAt = new Date().toISOString();
                for (const [n, o] of all.entries()) await dbPut('orders', { ...o, invoiceCreatedAt: createdAt, invoiceAmounts: models[n].amounts, ...(others.length ? { invoiceBundle: all.map((x) => x.orderId) } : {}) });
                // nur Dateiname und Links (Rückmeldung 18.12.2026); Ablagevorschlag als Tooltip
                const done = toast(`🧾 ${documentLabel} erstellt: ${filename}`, {
                    type: 'success',
                    sticky: true,
                    actions: [
                        { label: '📂 Im Tab öffnen', href: url },
                        { label: '✏️ Werte ändern & neu erstellen', onClick: async () => { if (config.adapter.orderFromMeta) await createConversationInvoice({ review: true }); else if (await openOrderEditor(order, '', { settings: store.get() })) await createInvoice(order.orderId); } }
                    ]
                });
                done.element.title = `Ablagevorschlag: ${invoiceFolderHint(effective, brand)} – klicken zum Schließen`;
            } catch (err) {
                console.error(`[${config.scriptName}]`, err);
                toast(`❌ Rechnung fehlgeschlagen: ${err.message || err}`, { type: 'error', sticky: true });
            }
        }

        /** Andere Konversationen mit derselben Sendungsnummer (ein Paket) als Bestellung speichern, damit sie auf denselben Beleg kommen. */
        async function prepareBundledConversations(meta, key) {
            const tracking = cleanText(isNa(meta.trackingId) ? '' : meta.trackingId || '');
            if (!tracking) return 0;
            let count = 0;
            for (const r of await dbGetAll('records')) {
                if (r.key === key || r.platform !== config.platform || !r.extracted) continue;
                const m = mergeRecord({ meta: r.extracted, attributes: r.extractedAttributes || [], description: r.extractedDescription || '' }, r).meta;
                if (m.role !== meta.role || cleanText(m.trackingId || '') !== tracking || !/^\d+$/.test(String(m.adId || '')) || m.adId === meta.adId) continue;
                try {
                    await saveOrder(await config.adapter.orderFromMeta(m, r, store.get()));
                    count += 1;
                } catch (err) {
                    console.warn('[MPE] Gebündelte Konversation nicht übernommen:', r.key, err);
                }
            }
            return count;
        }

        /**
         * Beleg zur geöffneten Konversation (Kleinanzeigen): sind alle Angaben für den Beleg vorhanden, entsteht er sofort, sonst erst der
         * Prüfen-Dialog mit rot markierten Pflichtfeldern (Rückmeldung 20.12.2026); review = Dialog immer, direct = Dialog wurde gerade gespeichert.
         * Gleiche Sendungsnummer = ein Beleg mit mehreren Artikeln.
         */
        async function createConversationInvoice({ review = false, direct = false } = {}) {
            const key = config.adapter.getRecordKey ? config.adapter.getRecordKey() : null;
            let record = key ? await dbGet('records', key) : null;
            if (!record || !record.extracted) {
                toast('ℹ️ Für den Beleg werden zuerst die Chatdaten erkannt (Chat-Export) …', { timeoutMs: 5000 });
                await run();
                record = key ? await dbGet('records', key) : null;
                if (!record || !record.extracted) return;
            }
            const extraction = storedExtraction(key, record);
            if (!direct) {
                const state = review ? null : await editorState(extraction, record);
                const complete = Boolean(state && state.orderCapable && !invoiceMissing(state.invoiceValues, { settings: state.settings }).length);
                if (complete) {
                    try {
                        await saveConversationOrder(state.merged.meta, record, null);
                    } catch (err) {
                        toast(`❌ Beleg nicht möglich: ${err.message || err}`, { type: 'error', sticky: true });
                        return;
                    }
                } else {
                    const edited = await openEditor({ extraction, record, mode: 'invoice' });
                    if (!edited) return;
                    if (edited.action !== 'invoice') {
                        await afterEdit(edited.action);
                        return;
                    }
                    if (edited.orderError) {
                        toast(`❌ Beleg nicht möglich: ${edited.orderError}`, { type: 'error', sticky: true });
                        return;
                    }
                    record = edited.record;
                }
            }
            const meta = mergeRecord(extraction, record).meta;
            await prepareBundledConversations(meta, key);
            await createInvoice(String(meta.adId));
        }

        async function editOrder(orderId) {
            const order = await loadOrder(orderId);
            if (order && (await openOrderEditor(order, '', { settings: store.get() }))) toast('💾 Beträge gespeichert. Rechnung bei Bedarf neu erstellen.', { type: 'success', timeoutMs: 4000 });
        }

        const itemLines = (o) => (o.items || []).flatMap((i) => [
            { text: i.title || 'n/a', bold: true },
            { label: 'Artikelnummer: ', text: i.itemId, url: config.itemUrl ? config.itemUrl(i.itemId) : '' }
        ]);
        const neg = (c) => (c ? -c : 0);
        const euro = (v) => (v === null || v === undefined ? null : v / 100);
        const xlsxDate = (iso) => (iso ? new Date(`${iso}T12:00:00`) : null);

        /** Excel: je Artikel eine Zeile; Bestellbeträge in der ersten Artikelzeile, Zeilen-Gesamtbeträge ergeben genau den Bestell-Gesamtbetrag. */
        function xlsxItemLines(o, orderTotal) {
            const lines = o.items && o.items.length ? o.items : [{}];
            const otherItems = lines.slice(1).reduce((s, i) => s + (i.total || 0), 0);
            return lines.map((i, n) => ({ i, first: n === 0, lineTotal: n === 0 ? orderTotal - otherItems : i.total || 0 }));
        }

        function salesReport(orders, withAcquisition) {
            const t = { gross: 0, refunds: 0, shippingCharged: 0, shippingActual: 0, transactionFees: 0, adFees: 0, net: 0, acquisition: 0, profit: 0, known: 0, fees: 0 };
            const rows = [];
            const xlsx = [];
            for (const o of orders) {
                const a = computeOrderAmounts(o);
                const acq = o.acquisition || {};
                const price = acq.priceCents ?? null;
                const profit = price === null ? null : a.total - price;
                const fees = -(a.refund + (a.shippingActual || 0) + a.transactionFee + a.adFee);
                t.gross += a.subtotal;
                t.refunds += a.refund;
                t.shippingCharged += a.shippingCharged;
                t.shippingActual += a.shippingActual || 0;
                t.transactionFees += a.transactionFee;
                t.adFees += a.adFee;
                t.fees += fees;
                t.net += a.total;
                if (price !== null) {
                    t.acquisition += price;
                    t.profit += profit;
                    t.known += 1;
                }
                const buyer = [o.buyer && o.buyer.name, o.buyer && o.buyer.username ? `(${o.buyer.username})` : ''].filter(Boolean).join(' ');
                const hold = holdingPeriod(acq.date, o.soldDate);
                rows.push([dateDe(o.soldDate), { text: o.orderId, url: o.orderUrl }, { lines: [...itemLines(o), { label: 'Käufer: ', text: buyer || 'n/a', muted: true }, ...(o.cancelled && !o.paidDate ? [{ label: 'Status: ', text: 'abgebrochen, nicht bezahlt (Erstattung = Artikelpreis + Versand, 0 EUR)', muted: true }] : []), ...(withAcquisition && acq.originalInvoiceNumber ? [{ label: 'Rechnung (Erwerb): ', text: acq.originalInvoiceNumber, muted: true }] : [])] },
                    a.subtotal, fees, a.total, hold || 'unbekannt', acq.reason || '', ...(withAcquisition ? [price ?? 'unbekannt', profit ?? 'n/a'] : [])]);
                const c = (v) => (v || 0) / 100;
                for (const { i, first, lineTotal } of xlsxItemLines(o, a.total)) {
                    xlsx.push([xlsxDate(o.soldDate), o.orderId, i.itemId || '', i.title || '', buyer, i.quantity || 1, c(i.unitPrice), c(i.total),
                        first ? c(a.shippingCharged) : 0, first ? -c(a.refund) : 0, first ? -c(a.shippingActual) : 0, first ? -c(a.transactionFee) : 0, first ? -c(a.adFee) : 0,
                        c(lineTotal), o.shippingService || '', o.trackingId || '',
                        first ? xlsxDate(acq.date) || 'unbekannt' : null, first ? acq.from || '' : '', first ? euro(price) ?? 'unbekannt' : null, first ? acq.originalInvoiceNumber || 'unbekannt' : '', first ? hold || 'unbekannt' : '', first ? acq.reason || '' : '', first ? euro(profit) : null]);
                }
            }
            const partial = t.known < orders.length ? ` (${t.known} von ${orders.length} mit Anschaffungspreis)` : '';
            return {
                sheet: 'Verkäufe',
                summary: `Verkaufserlös ${eur(t.net)}`,
                overview: [
                    { label: 'Bestellungen (Gesamtbetrag)', cents: t.gross, bold: true },
                    { label: 'Rückerstattungen und Gutschriften', cents: neg(t.refunds) },
                    { label: 'davon Versanderlös', cents: t.shippingCharged },
                    { label: 'Versandkosten', cents: neg(t.shippingActual) },
                    { label: 'Transaktionsgebühren', cents: neg(t.transactionFees) },
                    { label: 'Anzeigengebühren', cents: neg(t.adFees) },
                    { label: 'Verkaufserlös', cents: t.net, bold: true },
                    ...(withAcquisition ? [{ label: `Anschaffungspreise${partial}`, cents: neg(t.acquisition) }, { label: `Ertrag${partial}`, cents: t.profit, bold: true }] : [])
                ],
                details: {
                    title: `Transaktionsdetails (${orders.length} Bestellungen)`,
                    columns: [
                        { label: 'Datum', width: 48 }, { label: 'Bestellnummer', width: 70 }, { label: 'Artikel', width: '*' },
                        { label: 'Umsatz', width: 54, align: 'right' }, { label: 'Gebühren', width: 54, align: 'right' }, { label: 'Gesamtbetrag', width: 60, align: 'right' },
                        { label: 'Haltedauer', width: 46 }, { label: 'Verkaufsgrund', width: 74 },
                        ...(withAcquisition ? [{ label: 'Anschaffungspreis', width: 74, align: 'right' }, { label: 'Ertrag', width: 50, align: 'right' }] : [])
                    ],
                    rows,
                    totals: ['Summe', '', '', t.gross, t.fees, t.net, '', '', ...(withAcquisition ? [t.acquisition, t.profit] : [])]
                },
                xlsx: {
                    header: ['Datum', 'Bestellnummer', 'Artikelnummer', 'Artikel', 'Käufer', 'Stückzahl', 'Artikelpreis', 'Artikelpreis gesamt', 'Versanderlös', 'Erstattung/Rabatt', 'Versandkosten', 'Transaktionsgebühren', 'Anzeigengebühren', 'Gesamtbetrag', 'Versandservice', 'Sendungsnummer', 'Erworben am', 'Erworben von', 'Anschaffungspreis', 'Rechnungsnummer (Erwerb)', 'Haltedauer', 'Verkaufsgrund', 'Ertrag'],
                    rows: xlsx,
                    sum: [6, 7, 8, 9, 10, 11, 12, 13, 18, 22]
                }
            };
        }

        function purchaseReport(orders) {
            const t = { items: 0, fees: 0, total: 0 };
            const rows = [];
            const xlsx = [];
            for (const raw of orders) {
                const o = effectivePurchaseOrder(raw);
                const p = computePurchaseAmounts(o);
                const fees = p.total - p.itemsTotal;
                t.items += p.itemsTotal;
                t.fees += fees;
                t.total += p.total;
                const seller = (o.seller && o.seller.username) || 'n/a';
                rows.push([dateDe(o.soldDate), { text: o.orderId, url: o.orderUrl }, { lines: [...itemLines(o), { label: 'Verkäufer: ', text: seller, muted: true }] }, p.itemsTotal, fees, p.total]);
                for (const { i, first, lineTotal } of xlsxItemLines(o, p.total)) xlsx.push([xlsxDate(o.soldDate), o.orderId, i.itemId || '', i.title || '', seller, euro(i.total || 0), first ? euro(fees) : 0, euro(lineTotal)]);
            }
            return {
                sheet: 'Käufe',
                summary: `Gesamtbetrag ${eur(t.total)}`,
                overview: [
                    { label: 'Artikelpreise', cents: t.items },
                    { label: 'Gebühren (Versand, Rückerstattungen)', cents: t.fees },
                    { label: 'Gesamtbetrag', cents: t.total, bold: true }
                ],
                details: {
                    title: `Transaktionsdetails (${orders.length} Bestellungen)`,
                    columns: [
                        { label: 'Datum', width: 50 }, { label: 'Bestellnummer', width: 72 }, { label: 'Artikel', width: '*' },
                        { label: 'Artikelpreis', width: 70, align: 'right' }, { label: 'Gebühren', width: 70, align: 'right' }, { label: 'Gesamtbetrag', width: 74, align: 'right' }
                    ],
                    rows,
                    totals: ['Summe', '', '', t.items, t.fees, t.total]
                },
                xlsx: { header: ['Datum', 'Bestellnummer', 'Artikelnummer', 'Artikel', 'Verkäufer', 'Artikelpreis', 'Gebühren', 'Gesamtbetrag'], rows: xlsx, sum: [5, 6, 7] }
            };
        }

        /** Bericht vor dem Erstellen als Tabelle prüfen/ändern; Änderungen landen in der Datenbank (gelten auch für Rechnungen). */
        async function editReportRows(orders, sales, name) {
            const columns = sales
                ? [...AMOUNT_FIELDS.map(([key, label]) => ({ key, label, num: true })), ...ACQUISITION_FIELDS.map((f) => ({ ...f, label: f.label.replace(/ \(.*\)$/, ''), num: f.key === 'acquisitionPrice' }))]
                : PURCHASE_FIELDS.map(([key, label]) => ({ key, label, num: true }));
            const edited = await openTableEditor({
                title: `✏️ ${name} – Tabelle prüfen`,
                hint: 'Beträge in EUR, Datum TT.MM.JJJJ. Orange = weicht vom Wert der eBay-Seite ab. Änderungen werden gespeichert und gelten auch für Rechnungen.',
                columns,
                rows: orders.map((o) => ({
                    id: o.orderId,
                    info: [(effectivePurchaseOrder(o).items || []).map((i) => i.title).join(', ') || 'n/a', `${dateDe(o.soldDate)} · ${o.orderId}`],
                    values: orderEditValues(o),
                    originals: orderEditValues({ ...o, overrides: {} })
                })),
                confirmLabel: 'PDF + Excel erstellen'
            });
            if (!edited) return null;
            const out = [];
            for (const o of orders) {
                const next = applyOrderEdits(o, edited.get(o.orderId));
                if (JSON.stringify(next) !== JSON.stringify(o)) await dbPut('orders', next);
                out.push(next);
            }
            return out;
        }

        /** Verkaufs- bzw. Kaufbericht (PDF + Excel) über alle gespeicherten Bestellungen eines Zeitraums. */
        async function openReport(kind = 'sales') {
            const sales = kind === 'sales';
            const name = sales ? 'Verkaufsbericht' : 'Kaufbericht';
            try {
                // Unbezahlt abgebrochene Verkäufe sind kein Umsatz und erscheinen nicht im Bericht
                const all = (await dbGetAll('orders')).filter((o) => o.platform === config.platform && (o.role === 'BUYER') !== sales);
                const years = Array.from(new Set(all.map((o) => (o.soldDate || '').slice(0, 4)).filter(Boolean))).sort().reverse();
                const thisYear = String(new Date().getFullYear());
                const answer = await openForm({
                    title: `📊 ${name} (Finanzamt)`,
                    hint: sales
                        ? `${all.length} Verkäufe gespeichert. Es zählen Bestellungen, deren Bestellseite geöffnet oder für die eine Rechnung erstellt wurde.`
                        : `${all.length} Käufe gespeichert (aus der Käufe-Übersicht – für ältere Käufe dort weiterblättern).`,
                    sections: [{ title: 'Zeitraum', fields: [
                        { key: 'year', label: 'Jahr', type: 'select', options: [['', '– alle –'], ...(years.length ? years : [thisYear]).map((y) => [y, y])], value: years[0] || thisYear },
                        { key: 'from', label: 'oder von (TT.MM.JJJJ)' },
                        { key: 'to', label: 'bis (TT.MM.JJJJ)' },
                        ...(sales ? [{ key: 'acquisition', label: 'Erwerbsangaben drucken (Anschaffungspreis, Ertrag)', type: 'checkbox', value: false }] : [])
                    ] }],
                    buttons: [{ label: 'Abbrechen', value: null }, { label: 'Weiter: Tabelle prüfen', value: 'go', primary: true }]
                });
                if (!answer) return;
                const v = answer.values;
                const today = formatDateIso();
                const from = toIsoDate(v.from) || (v.year ? `${v.year}-01-01` : all.map((o) => o.soldDate).filter(Boolean).sort()[0] || today);
                const to = toIsoDate(v.to) || (v.year ? `${v.year}-12-31` : today);
                let orders = all.filter((o) => o.soldDate && o.soldDate >= from && o.soldDate <= to).sort((a, b) => (a.soldDate < b.soldDate ? -1 : 1));
                if (!orders.length) {
                    toast(`Keine gespeicherten ${sales ? 'Verkäufe' : 'Käufe'} im Zeitraum.`, { type: 'warn', timeoutMs: 5000 });
                    return;
                }
                if (sales) {
                    const ready = [];
                    for (const o of orders) ready.push((await ensureShippingActual(o)) || o);
                    orders = ready;
                }
                orders = await editReportRows(orders, sales, name);
                if (!orders) return;
                const periodLabel = v.year && !v.from && !v.to ? v.year : `${dateDe(from)} – ${dateDe(to)}`;
                const rep = sales ? salesReport(orders, Boolean(v.acquisition)) : purchaseReport(orders);
                const s = store.get();
                applyColors();
                const pdf = await renderPdfBytes(Theme.buildReportDocument({
                    platform: config.platform, brand, scriptLabel, exportedAt: Theme.formatExportTimestamp(new Date()),
                    title: `${brand}-${name} \u2022 ${periodLabel}`, issuer: { name: s.ownFullName, username: s.ownUsername },
                    overview: rep.overview, details: rep.details
                }));
                const base = `${formatDateIso()} ${sanitizeFilename(brand)} ${name} ${sanitizeFilename(periodLabel.replace(/[–]/g, '-'))}`;
                deliverPdf(pdf, `${base}.pdf`, 'download');
                deliverFile(buildXlsxBytes(rep.xlsx.header, rep.xlsx.rows, rep.xlsx.sum, rep.sheet), `${base}.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
                toast(`📊 ${name} ${periodLabel}: ${orders.length} Bestellungen, ${rep.summary}`, { type: 'success', sticky: true });
            } catch (err) {
                console.error(`[${config.scriptName}]`, err);
                toast(`❌ ${name} fehlgeschlagen: ${err.message || err}`, { type: 'error', sticky: true });
            }
        }

        /** Button-Leiste. mode 'chat': 📄 PDF-Export, 📝 Prüfen, [🧾 Rechnung], ⚙️ · 'order': 🧾 Rechnung, ✏️ Beträge, 🚚, 📊, ⚙️ · 'sales'/'purchases' (Übersichten): 📊 Bericht, [🚚], ⚙️ */
        function createToolbar({ mode = 'chat', getOrderId } = {}) {
            const bar = document.createElement('div');
            bar.className = `${UI_PREFIX}-bar`;
            bar.dataset.mpe = config.platform;
            const mk = (label, title, cls, onClick) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = `${UI_PREFIX}-btn ${cls}`;
                b.textContent = label;
                b.title = title;
                b.addEventListener('click', async (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    b.disabled = true;
                    try {
                        await onClick();
                    } catch (err) {
                        console.error(`[${config.scriptName}]`, err);
                        toast(`Aktion fehlgeschlagen: ${err.message || err}`, { type: 'error', sticky: true });
                    } finally {
                        b.disabled = false;
                    }
                });
                return b;
            };
            const orderId = () => (getOrderId ? getOrderId() : config.adapter.getOrderId ? config.adapter.getOrderId() : '');
            const ghost = `${UI_PREFIX}-btn--ghost`;
            const icon = `${ghost} ${UI_PREFIX}-btn--icon`;
            const backupButton = () => mk('🗄️', 'Sicherung exportieren oder importieren', icon, () => openBackupDialog());
            if (mode === 'details') {
                bar.append(
                    mk('📄 Artikeldetails', 'Artikeldaten ohne Nachrichtenverlauf als PDF exportieren', '', () => run({ articleOnly: true })),
                    mk('📝 Prüfen', 'Artikeldaten vor dem PDF-Export bearbeiten', ghost, () => run({ articleOnly: true, review: true })),
                    backupButton(),
                    mk('⚙️', 'Einstellungen & gespeicherte Felder', icon, () => openSettings())
                );
                return bar;
            }
            if (mode === 'article') {
                bar.append(
                    mk('💾 Artikel speichern', 'Angebotsdaten und ausgewählte Originalbilder lokal sichern', '', () => saveCurrentArticle()),
                    mk('🧩', 'Nicht zugeordnete Felder anzeigen', icon, () => openUnmappedFields()),
                    backupButton(),
                    mk('⚙️', 'Einstellungen', icon, () => openGlobalSettings())
                );
                return bar;
            }
            if (mode === 'order' || mode === 'purchase-order') {
                const purchase = mode === 'purchase-order';
                const invoiceButton = mk(purchase ? '🧾 Kaufbeleg' : '🧾 Rechnung', 'Beleg dieser Bestellung erstellen', '', () => createInvoice(orderId()));
                bar.append(
                    invoiceButton,
                    mk('✏️ Beträge', 'Preis, Versand, Erstattung, Gebühren und Erwerbsangaben dieser Bestellung korrigieren', ghost, () => editOrder(orderId())),
                    ...(!purchase ? [
                        mk('🚚', 'Versandkosten-Tabelle (gültig ab …)', icon, () => openShippingRatesEditor()),
                        mk('📊', 'Verkaufsbericht (PDF + Excel)', icon, () => openReport('sales'))
                    ] : []),
                    mk('🧩', 'Nicht zugeordnete Felder anzeigen', icon, () => openUnmappedFields()),
                    backupButton(),
                    mk('⚙️', 'Einstellungen', icon, () => openGlobalSettings())
                );
                const steps = document.createElement('span');
                steps.className = `${UI_PREFIX}-steps`;
                steps.style.cssText = 'display:inline-flex;gap:6px;flex-wrap:wrap;font-size:12px;margin-left:6px';
                const inquiry = document.createElement('a');
                inquiry.href = POST_INQUIRY_URL;
                inquiry.target = '_blank';
                inquiry.rel = 'noopener';
                inquiry.className = `${UI_PREFIX}-btn ${ghost}`;
                inquiry.textContent = '📮 Nachforschung Deutsche Post';
                inquiry.title = 'Sendung ist nicht als zugestellt bestätigt – Nachforschungsauftrag bei der Deutschen Post stellen';
                inquiry.style.display = 'none';
                const dbBadge = document.createElement('span');
                dbBadge.className = `${UI_PREFIX}-badge`;
                bar.append(steps, inquiry, dbBadge);
                const refreshInvoice = async () => {
                    try {
                        const order = await dbGet('orders', orderId());
                        const inDb = Boolean(order && order.paid && Object.keys(order.paid).length);
                        dbBadge.textContent = inDb ? `💾 Im ${purchase ? 'Kaufbericht' : 'Verkaufsbericht'}` : '💾 Nicht gespeichert';
                        dbBadge.classList.toggle(`${UI_PREFIX}-badge--saved`, inDb);
                        dbBadge.title = inDb ? `Bestellung mit Beträgen in der lokalen Datenbank (Stand ${new Date(order.updatedAt || Date.now()).toLocaleString('de-DE')})` : 'Bestellung noch nicht in der Datenbank – Seite vollständig laden lassen';
                        if (!order) return;
                        const dates = effectiveDates(order);
                        // text = Beschriftung inkl. Datum; done = grün (erledigt) oder grau (offen)
                        const pill = (text, done, title) => `<span title="${title}" style="padding:2px 8px;border-radius:999px;border:1px solid ${done ? '#16a34a' : '#d1d5db'};background:${done ? '#dcfce7' : '#f9fafb'};color:${done ? '#14532d' : '#6b7280'}">${done ? '✓' : '○'} ${text}</span>`;
                        const stepHtml = [
                            [purchase ? 'Gekauft' : 'Verkauft', order.soldDate, false],
                            ['Bezahlt', order.paidDate, false],
                            ['Versandt', dates.shippedDate, dates.shippedManual],
                            ['Zugestellt', dates.deliveredDate, dates.deliveredManual]
                        ].map(([label, iso, manual]) => pill(`${label}${iso ? ` ${dateDe(iso)}` : ''}${manual ? ' (manuell)' : ''}`, Boolean(iso), iso ? (manual ? 'manuell eingetragen' : 'laut eBay') : 'noch offen')).join('')
                            + (purchase ? '' : order.feedbackReceivedAt
                                ? pill(`Bewertung erhalten (erkannt ${dateDe(order.feedbackReceivedAt)})`, true, 'eBay zeigt kein Bewertungsdatum: Tag, an dem die Bewertung in der Verkäufe-Übersicht erkannt wurde')
                                : pill('Bewertung', false, 'noch keine Bewertung erkannt (Verkäufe-Übersicht öffnen)'));
                        if (steps.dataset.html !== stepHtml) { steps.innerHTML = stepHtml; steps.dataset.html = stepHtml; }
                        inquiry.style.display = purchase || Boolean(order.deliveredDate) || !isPostShipment(order) ? 'none' : '';
                        const amounts = purchase ? computePurchaseAmounts(order) : computeOrderAmounts(order);
                        // orange: Betrag weicht vom letzten Beleg ab bzw. vor dem ersten Beleg manuell überschriebene Beträge (FR-127)
                        const manualAmounts = Object.keys(order.overrides || {}).length > 0 || (order.shippingActual && order.shippingActual.source === 'manual' && order.shippingActual.product === 'manuell');
                        const changed = order.invoiceCreatedAt
                            ? Boolean(order.invoiceAmounts && amounts.total !== order.invoiceAmounts.total)
                            : Boolean(manualAmounts);
                        invoiceButton.classList.toggle(`${UI_PREFIX}-btn--attention`, changed);
                        invoiceButton.title = changed
                            ? (order.invoiceCreatedAt ? 'Orange: Betrag weicht vom zuletzt erstellten Beleg ab – Beleg neu erstellen' : 'Orange: Beträge wurden manuell überschrieben (✏️ Beträge)')
                            : 'Beleg dieser Bestellung erstellen';
                        invoiceButton.style.backgroundColor = changed ? '' : order.invoiceCreatedAt ? '#b5e941' : '';
                        invoiceButton.style.color = !changed && order.invoiceCreatedAt ? '#1d4b00' : '';
                        const text = order.invoiceCreatedAt
                            ? `${purchase ? 'Kaufbeleg' : 'Rechnung'} erstellt am ${new Date(order.invoiceCreatedAt).toLocaleDateString('de-DE')}`
                            : purchase ? '🧾 Kaufbeleg' : '🧾 Rechnung';
                        if (invoiceButton.textContent !== text) invoiceButton.textContent = text;
                    } catch (err) {
                        console.error('[MPE] Belegstatus konnte nicht geladen werden:', err);
                    }
                };
                void refreshInvoice();
                const invoiceTimer = setInterval(() => {
                    if (!bar.isConnected) clearInterval(invoiceTimer);
                    else void refreshInvoice();
                }, 1000);
                return bar;
            }
            if (mode === 'sales' || mode === 'purchases') {
                bar.append(
                    mode === 'sales'
                        ? mk('📊 Verkaufsbericht', 'Verkaufsbericht (PDF + Excel), Tabelle vorher bearbeitbar', '', () => openReport('sales'))
                        : mk('📊 Kaufbericht', 'Kaufbericht (PDF + Excel), Tabelle vorher bearbeitbar', '', () => openReport('purchases')),
                    ...(mode === 'sales' ? [mk('🚚', 'Versandkosten-Tabelle (gültig ab …)', icon, () => openShippingRatesEditor())] : []),
                    mk('🧩', 'Nicht zugeordnete Felder anzeigen', icon, () => openUnmappedFields()),
                    backupButton(),
                    mk('⚙️', 'Einstellungen', icon, () => openGlobalSettings())
                );
                return bar;
            }
            const reviewBtn = mk('📝 Prüfen', 'Felder dieser Konversation sofort (gespeicherter Stand) prüfen/ändern; „↻ Neu einlesen“ im Dialog liest den Chat neu ein', ghost, () => run({ review: true }));
            // ⚙️ entfällt in der Leiste: Einstellungen über das Zahnrad in der Kopfzeile bzw. das Tampermonkey-Menü (Rückmeldung 18.12.2026)
            bar.append(
                mk('📄 PDF-Export', 'PDF mit Nachrichtenverlauf, Anzeige & Bildern erstellen', '', () => run()),
                reviewBtn
            );
            if (caps.articleFromChat) {
                bar.append(mk('📄 Artikeldetails', 'Artikeldaten ohne Nachrichtenverlauf als PDF exportieren', ghost, () => run({ articleOnly: true })));
            }
            if (caps.invoice) {
                bar.append(
                    mk('🧾', 'Rechnung zur Bestellung dieser Konversation', icon, () => (orderId() ? createInvoice(orderId()) : toast('Zu dieser Konversation gibt es keine Bestellnummer.', { type: 'warn', timeoutMs: 4000 }))),
                    mk('🚚', 'Versandkosten-Tabelle (gültig ab …)', icon, () => openShippingRatesEditor()),
                    mk('📊', 'Verkaufsbericht (PDF + Excel)', icon, () => openReport('sales'))
                );
            }
            const convInvoiceBtn = config.adapter.orderFromMeta ? mk('🧾 Beleg', 'Rechnung (Verkauf) bzw. Kaufbeleg (Kauf) im Rechnungslayout erstellen', ghost, () => createConversationInvoice()) : null;
            if (convInvoiceBtn) bar.append(convInvoiceBtn);
            bar.append(mk('🧩', 'Nicht zugeordnete Felder anzeigen', icon, () => openUnmappedFields()), backupButton());
            const badge = document.createElement('span');
            badge.className = `${UI_PREFIX}-badge`;
            bar.append(badge);
            const refreshBadge = async () => {
                const key = config.adapter.getRecordKey ? config.adapter.getRecordKey() : null;
                const rec = key ? await dbGet('records', key) : null;
                const saved = Boolean(rec && (rec.lastExportAt || (rec.overrides && Object.keys(rec.overrides).length)));
                badge.textContent = saved ? '💾 In DB' : '💾 Neu';
                badge.classList.toggle(`${UI_PREFIX}-badge--saved`, saved);
                badge.title = saved
                    ? `Lokal gespeichert${rec.lastExportAt ? `, zuletzt exportiert ${new Date(rec.lastExportAt).toLocaleString('de-DE')}` : ''}${rec.overrides && Object.keys(rec.overrides).length ? `, ${Object.keys(rec.overrides).length} manuelle Änderung(en)` : ''}`
                    : 'Für diese Konversation noch nichts in der lokalen Datenbank';
                // Fehlende Angaben (letzter Export + manuelle Werte) -> „📝 Prüfen“ orange
                const missing = rec && rec.extracted ? missingFieldLabels({ ...rec.extracted, ...(rec.overrides || {}) }) : [];
                reviewBtn.classList.toggle(`${UI_PREFIX}-btn--attention`, missing.length > 0);
                reviewBtn.title = missing.length ? `Es fehlen Angaben: ${missing.join(', ')} – hier ergänzen` : 'Felder dieser Konversation sofort (gespeicherter Stand) prüfen/ändern; „↻ Neu einlesen“ im Dialog liest den Chat neu ein';
                if (convInvoiceBtn) {
                    const meta = rec && rec.extracted ? { ...rec.extracted, ...(rec.overrides || {}) } : {};
                    const order = /^\d+$/.test(String(meta.adId || '')) ? await dbGet('orders', String(meta.adId)) : null;
                    const label = meta.role === 'BUYER' ? 'Kaufbeleg' : 'Rechnung';
                    const created = order && order.invoiceCreatedAt;
                    const changed = created && order.invoiceAmounts && (order.role === 'BUYER' ? computePurchaseAmounts(order) : computeOrderAmounts(order)).total !== order.invoiceAmounts.total;
                    const text = created ? `${label} erstellt am ${new Date(order.invoiceCreatedAt).toLocaleDateString('de-DE')}` : `🧾 ${label}`;
                    if (convInvoiceBtn.textContent !== text) convInvoiceBtn.textContent = text;
                    convInvoiceBtn.classList.toggle(`${UI_PREFIX}-btn--attention`, Boolean(changed));
                    convInvoiceBtn.style.backgroundColor = created && !changed ? '#b5e941' : '';
                    convInvoiceBtn.style.color = created && !changed ? '#1d4b00' : '';
                }
            };
            void refreshBadge();
            const timer = setInterval(() => {
                if (!bar.isConnected) clearInterval(timer);
                else void refreshBadge();
            }, 2500);
            return bar;
        }

        /** Zahnrad neben einem Element der Kopfzeile (z. B. Glocke) – öffnet die Einstellungsseite; idempotent, bei jedem Seitenumbau aufrufbar. */
        function mountSettingsEntry(anchor) {
            if (!anchor || document.getElementById(`${UI_PREFIX}-gear`)) return;
            const gear = document.createElement('button');
            gear.type = 'button';
            gear.id = `${UI_PREFIX}-gear`;
            gear.dataset.mpe = 'gear';
            gear.textContent = '⚙️';
            gear.title = `Einstellungen – ${config.scriptName}`;
            gear.setAttribute('aria-label', gear.title);
            gear.style.cssText = 'background:none;border:0;cursor:pointer;font-size:18px;line-height:1;padding:0 6px;margin-left:8px;min-height:0;min-width:0;vertical-align:middle';
            gear.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); void openGlobalSettings(); });
            anchor.after(gear);
        }
        if (typeof GM_registerMenuCommand === 'function') {
            try { GM_registerMenuCommand(`⚙️ Einstellungen – ${config.scriptName}`, () => { void openGlobalSettings(); }); } catch (err) { console.warn('[MPE] Tampermonkey-Menü:', err); }
        }

        setTimeout(() => { void autoBackupOnUpdate(); }, 4000);

        const api = {
            settings: store,
            run,
            openSettings,
            openGlobalSettings,
            mountSettingsEntry,
            createConversationInvoice,
            saveArticle: saveCurrentArticle,
            openUnmappedFields,
            openBackupDialog,
            exportBackup,
            importBackup,
            createToolbar,
            createInvoice,
            ollamaGenerate: (prompt, opts) => ollamaGenerate(store.get(), prompt, opts),
            findTrackingInImages: (messages) => findTrackingInImages(messages, store.get()),
            detectReturn: (messages, candidates) => detectReturn(store.get(), messages, candidates)
        };
        return api;
    }

    /** Nachname = letztes Wort des Namens (ohne abgekürzte Initialen wie „J.“). */
    function lastNameOf(fullName) {
        const words = cleanText(fullName).split(/\s+/).filter((w) => w && !/^[A-ZÄÖÜ]\.$/.test(w));
        return words.length > 1 ? words[words.length - 1] : '';
    }

    /**
     * Bewertungsbitte an Käufer. lang 'de'|'en', gender 'm'|'f'|'' (unbekannt -> neutrale Anrede mit vollem Namen).
     * Texte vom Nutzer vorgegeben (Liste 18.11.2026).
     */
    function buildFeedbackRequest({ lang = 'de', gender = '', lastName = '', fullName = '', signature = '' }) {
        const name = lastName || fullName;
        if (lang === 'en') {
            const salutation = gender === 'm' && lastName ? `Dear Mr ${lastName},` : gender === 'f' && lastName ? `Dear Ms ${lastName},` : `Dear ${fullName || name || 'Sir or Madam'},`;
            return `${salutation}

I hope the item has arrived safely and you are satisfied. As a small seller, I rely on your feedback – a positive overall rating (5 stars) would be greatly appreciated.

Important: The detailed rating stars (shipping cost, delivery time) are optional and do not need to be filled out. I cannot influence delivery times or shipping costs – only the item description and communication are within my control.

If there are any issues, please contact me directly so we can find a solution. Thank you in advance!

Best regards,
${signature}`;
        }
        const salutation = gender === 'm' && lastName ? `Sehr geehrter Herr ${lastName},` : gender === 'f' && lastName ? `Sehr geehrte Frau ${lastName},` : `Guten Tag ${fullName || name},`.replace(' ,', ',');
        return `${salutation}

ich hoffe, der Artikel ist gut bei Ihnen angekommen und Sie sind zufrieden. Als kleiner Verkäufer bin ich auf Ihre Bewertung angewiesen – eine positive Hauptbewertung (5 Sterne) würde mich sehr freuen.

Wichtig: Die „Details bewerten“-Sterne (Versandkosten, Lieferzeit) sind optional und müssen nicht ausgefüllt werden. Ich kann weder Lieferzeiten noch Versandkosten beeinflussen – maßgeblich nur Artikelbeschreibung und Kommunikation.

Falls es Probleme gibt, melden Sie sich bitte direkt bei mir, damit wir eine Lösung finden können. Vielen Dank im Voraus!

Mit freundlichem Gruß
${signature}`;
    }

    global.MarketplaceExportCore = Object.freeze({
        VERSION,
        sleep,
        isNa,
        cleanText,
        sanitizeFilename,
        toIsoDate,
        normalizeDateInput,
        openForm,
        effectiveDates,
        lastNameOf,
        buildFeedbackRequest,
        extractRuns,
        looksGerman,
        gmRequest,
        gmFetchText,
        fetchImage,
        fetchImages,
        rasterizeSvgUrl,
        dbGet,
        dbPut,
        rememberContact,
        getContacts,
        moneyFieldValue,
        normalizeListedShipping,
        kleinanzeigenFieldRules,
        paymentFeeEnabled,
        DEFAULT_KA_PAYMENT_METHODS,
        filterMessages,
        messageKey,
        messageIndexOf,
        afterCutoff,
        cutoffDate,
        cutoffFrom,
        exportMomentFor,
        chatDealDates,
        buildFilename,
        FILENAME_PARTS,
        invoiceMissing,
        matchCategory,
        layoutField,
        attachmentNames,
        dateAutoDot,
        paypalFee,
        kleinanzeigenPriceCompute,
        hashText,
        normalizeGermanLocation,
        formatKleinanzeigenLocation,
        kleinanzeigenOrderFromMeta,
        kleinanzeigenAdAge,
        expiredDataGroups,
        reviewExpiredKleinanzeigenData,
        dbDelete,
        mergeKnown,
        mergeArticleValues,
        stripSecrets,
        containsSecretKey,
        validateBackup,
        senderFromLlm,
        ollamaModelStatus,
        checkOllamaModels,
        recognizeText,
        toast,
        detectCarrier,
        findTrackingNumber,
        findTrackingNumbers,
        orderTrackingCandidates,
        PAYMENT_METHODS,
        toCents,
        computeOrderAmounts,
        computePurchaseAmounts,
        buildOrderDocumentModel,
        holdingPeriod,
        saveOrder,
        priceAt,
        mergeSeedRates,
        DEFAULT_SHIPPING_RATES,
        carrierFromService,
        suggestShippingActual,
        ensureShippingActual,
        createExporter
    });
})(typeof window !== 'undefined' ? window : globalThis);
