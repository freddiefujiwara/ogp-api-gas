// HTML/response decoding and card metadata extraction. This module owns
// no network requests, caches, or document access; the caller supplies
// the fetched response/bytes and page URL.

export const OG_DESCRIPTION_LIMIT = 140;
export const OG_SCAN_LIMIT = 200000;

export const decodeHtmlEntities_ = (s) => String(s || '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
  if (body[0] === '#') {
    const code = (body[1] === 'x' || body[1] === 'X')
      ? parseInt(body.slice(2), 16)
      : parseInt(body.slice(1), 10);
    if (Number.isNaN(code)) return whole;
    // References with no character of their own (NUL, surrogates, and
    // anything past U+10FFFF) decode to U+FFFD, as in browsers;
    // String.fromCodePoint would throw a RangeError for the last
    // group and take the whole page's extraction down with it.
    if (code === 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) return '\uFFFD';
    return String.fromCodePoint(code);
  }
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return Object.prototype.hasOwnProperty.call(named, body) ? named[body] : whole;
});

const metaContent_ = (tag, attrName) => {
  const re = new RegExp(`${attrName}\\s*=\\s*"([^"]*)"|${attrName}\\s*=\\s*'([^']*)'|${attrName}\\s*=\\s*([^\\s>]+)`, 'i');
  const m = String(tag).match(re);
  if (!m) return null;
  return m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]);
};

// Truncate without splitting a surrogate pair: a dangling high
// surrogate at the cut is dropped whole rather than emitted.
export const truncatePairSafe_ = (s, limit) => {
  const cut = String(s || '').slice(0, limit);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
};

export const resolveUrl_ = (maybeRelative, pageUrl) => {
  const url = String(maybeRelative || '').trim();
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;
  const originMatch = String(pageUrl).match(/^(https?:\/\/[^/]+)/i);
  if (!originMatch) return url;
  if (url.startsWith('//')) return `${originMatch[1].split(':')[0]}:${url}`;
  if (url.startsWith('/')) return `${originMatch[1]}${url}`;
  return `${originMatch[1]}/${url}`;
};

const readMetaTags = (head) => {
  const metas = {};
  // Quoted attribute values may themselves contain '>', so the tag
  // scan consumes quoted sections whole instead of ending at the
  // first '>' it sees.
  const tagRe = /<meta\s+(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  let tagMatch;
  while ((tagMatch = tagRe.exec(head)) !== null) {
    const tag = tagMatch[0];
    const key = (metaContent_(tag, 'property') || metaContent_(tag, 'name') || '').toLowerCase();
    const content = metaContent_(tag, 'content');
    if (key && content && !(key in metas)) metas[key] = decodeHtmlEntities_(content);
  }
  return metas;
};

const titleFromMarkup = (head) => {
  const match = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? decodeHtmlEntities_(match[1].replace(/\s+/g, ' ').trim()) : '';
};

export const parseOgData_ = (html, pageUrl) => {
  const head = String(html || '').slice(0, OG_SCAN_LIMIT).split(/<\/head>/i)[0];
  const metas = readMetaTags(head);
  const title = metas['og:title'] || metas['twitter:title'] || titleFromMarkup(head);
  const image = resolveUrl_(metas['og:image'] || metas['twitter:image'] || '', pageUrl);
  const description = truncatePairSafe_(metas['og:description'] || metas.description || '', OG_DESCRIPTION_LIMIT);
  return { title, image, description };
};

/** -----------------------------
 *  Charset-aware body decoding
 *  ----------------------------- */
export const normalizeCharset_ = (raw) => {
  const s = String(raw || '').toLowerCase();
  if (!s) return null;
  if (s.includes('shift_jis') || s.includes('shift-jis') || s.includes('sjis') || s.includes('windows-31j') || s.includes('x-sjis')) return 'Shift_JIS';
  if (s.includes('euc-jp') || s.includes('eucjp')) return 'EUC-JP';
  if (s.includes('iso-2022-jp')) return 'ISO-2022-JP';
  if (s.includes('utf-8') || s.includes('utf8')) return 'UTF-8';
  return null;
};

export const sniffCharset_ = (headText) => {
  const m = String(headText || '').match(/charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i);
  return m ? normalizeCharset_(m[1]) : null;
};

export const headerCharset_ = (res) => {
  try {
    const headers = (res && res.getHeaders && res.getHeaders()) || {};
    return normalizeCharset_(headers['Content-Type'] || headers['content-type'] || '');
  } catch (e) {
    return null;
  }
};

export const decodeBody_ = (blob, headerCharset) => {
  try {
    let charset = normalizeCharset_(headerCharset) || null;
    if (!charset) {
      let probe = '';
      try { probe = blob.getDataAsString('UTF-8').slice(0, OG_SCAN_LIMIT); } catch (e) { /* ignore */ }
      charset = sniffCharset_(probe);
    }
    return blob.getDataAsString(charset || 'UTF-8');
  } catch (e) {
    try { return blob.getDataAsString('UTF-8'); } catch (e2) { return ''; }
  }
};
