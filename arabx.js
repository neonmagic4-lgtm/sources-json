/*
 * ArabX (arabx.cam) — KVS CMS + playeriz.com HLS embed.
 *   Feeds: /top-rated/, /most-popular/, /latest-updates/, /categories/<slug>/
 *   Search: /search/<query>/ (page 1) and KVS async block pagination (page 2+ / sort)
 *   Playback: Extract playeriz.com iframe -> pure string unpack (no eval) -> HLS master.m3u8
 */
(function () {
  'use strict';

  const BASE = 'https://www.arabx.cam';
  const EMBED_HOSTS = ['playeriz.com', 'playiri.com'];
  const RESERVED_SLUGS = new Set([
    'top-rated', 'most-popular', 'latest-updates', 'categories', 'models',
    'tags', 'search', 'login', 'signup', 'logout', 'members', 'upload',
    'static', 'contents', 'checker.html', 'favicon.ico', 'robots.txt',
    'sitemap.xml', 'rss', 'albums', 'playlists', 'channels', 'community',
  ]);

  const SORT_OPTIONS = [
    { value: '', label: '默认排序' },
    { value: 'post_date', label: '最新添加' },
    { value: 'video_viewed', label: '最多观看' },
    { value: 'rating', label: '最高评分' },
    { value: 'duration', label: '最长时长' },
    { value: 'most_commented', label: '最多评论' },
    { value: 'most_favourited', label: '最多收藏' },
  ];
  const VALID_SORTS = new Set(SORT_OPTIONS.map((o) => o.value));

  function cleanText(node) {
    return String(node ? Park.html.text(node) : '').replace(/\s+/g, ' ').trim();
  }

  function decodeSlug(raw) {
    let value = String(raw || '').trim();
    if (!value) return '';
    try {
      value = decodeURIComponent(value);
    } catch (_) {
      /* keep raw */
    }
    value = value.replace(/^\/+|\/+$/g, '');
    return value;
  }

  function publicUrl(value, base = BASE) {
    const raw = String(value || '').trim();
    if (!raw || raw.startsWith('data:')) return '';
    try {
      const u = new URL(raw, base);
      const parsed = Park.url.parse(u.href, base, [u.hostname]);
      return parsed ? parsed.href : '';
    } catch (_) {
      return '';
    }
  }

  function siteSlugFromHref(href) {
    if (!href) return '';
    let u;
    try {
      u = new URL(href, BASE);
    } catch (_) {
      return '';
    }
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return '';
    if (u.hostname !== 'www.arabx.cam' && u.hostname !== 'arabx.cam') return '';
    const match = /^\/([^/?#]+)\/?$/.exec(u.pathname);
    if (!match) return '';
    const slug = decodeSlug(match[1]);
    if (!slug || slug.includes('/') || slug.length > 240 || RESERVED_SLUGS.has(slug.toLowerCase())) return '';
    return slug;
  }

  function validId(id) {
    const slug = decodeSlug(id);
    if (!slug || slug.includes('/') || slug.length > 240 || RESERVED_SLUGS.has(slug.toLowerCase())) {
      throw Park.error('NOT_FOUND', '影片编号无效');
    }
    return slug;
  }

  function validCategorySlug(raw) {
    const slug = decodeSlug(raw);
    if (!slug) return '';
    if (slug.includes('/') || slug.length > 160 || /[?#\\]/.test(slug)) {
      throw Park.error('CONFIG', '分类参数无效');
    }
    return slug;
  }

  function pageNumber(value) {
    return Math.max(1, Math.floor(Number(value) || 1));
  }

  function parseRating(text) {
    const m = /(\d+(?:\.\d+)?)\s*%/.exec(String(text || ''));
    if (!m) return null;
    const pct = Number(m[1]);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
    return Math.round((pct / 20) * 10) / 10;
  }

  function parseCards(doc) {
    const items = [];
    const seen = new Set();
    for (const card of doc.querySelectorAll('.item')) {
      const a = card.querySelector('a[href]');
      if (!a) continue;
      const slug = siteSlugFromHref(a.getAttribute('href'));
      if (!slug || seen.has(slug)) continue;

      const title = cleanText(card.querySelector('.title')) || String(a.getAttribute('title') || '').trim();
      if (!title) continue;

      const img = card.querySelector('img');
      const cover = publicUrl(
        img && (img.getAttribute('data-webp') || img.getAttribute('data-original') || img.getAttribute('src'))
      );
      const duration = cleanText(card.querySelector('.duration'));
      const rating = parseRating(cleanText(card.querySelector('.rating')));
      const viewsRaw = cleanText(card.querySelector('.views'));
      const views = viewsRaw ? Park.utils.parseCount(viewsRaw) : undefined;
      const uploaded = cleanText(card.querySelector('.added'));
      const isHd = !!card.querySelector('.is-hd');

      seen.add(slug);
      const item = {
        id: slug,
        title,
        cover,
        coverAspect: 16 / 9,
        ...(duration ? { duration } : {}),
        ...(rating !== null ? { rating } : {}),
        ...(views ? { views } : {}),
        ...(uploaded ? { uploaded } : {}),
        ...(isHd ? { badge: 'HD' } : {}),
      };
      items.push(item);
    }
    return items;
  }

  function parsePagination(doc, currentPage) {
    let totalPages = currentPage;
    for (const el of doc.querySelectorAll('.pagination a[href], .pagination a[data-parameters]')) {
      const params = el.getAttribute('data-parameters') || '';
      const pm = /from(?:_videos(?:\+from_albums)?)?:(\d+)/i.exec(params);
      if (pm) totalPages = Math.max(totalPages, Number(pm[1]));

      const href = el.getAttribute('href') || '';
      const hm = /\/(\d+)\/?$/.exec(href) || /videos_list-(\d+)\.php/i.exec(href);
      if (hm) totalPages = Math.max(totalPages, Number(hm[1]));
    }
    const nextAnchor = doc.querySelector('.pagination li.next a');
    const hasNext = !!nextAnchor || currentPage < totalPages;
    return { totalPages, hasNext };
  }

  // Pure O(N) string unpacker for Dean Edwards p,a,c,k,e,d packer — never uses eval, Function, or backtracking regex.
  function readQuoted(src, startIdx) {
    const quote = src[startIdx];
    if (quote !== "'" && quote !== '"') return null;
    let out = '';
    let i = startIdx + 1;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '\\' && i + 1 < src.length) {
        const next = src[i + 1];
        if (next === quote || next === '\\') out += next;
        else if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else out += ch + next;
        i += 2;
        continue;
      }
      if (ch === quote) return { value: out, end: i + 1 };
      out += ch;
      i++;
    }
    return null;
  }

  function unpackPacker(html) {
    const src = String(html || '');
    let searchFrom = 0;
    while (searchFrom < src.length) {
      const idx = src.indexOf('eval(function(p,a,c,k,e,d)', searchFrom);
      if (idx < 0) return null;
      const argsStart = src.indexOf("}('", idx);
      const argsStartDq = src.indexOf('}("', idx);
      const pos = argsStart >= 0 && (argsStartDq < 0 || argsStart < argsStartDq) ? argsStart + 2 : argsStartDq >= 0 ? argsStartDq + 2 : -1;
      if (pos < 0 || pos - idx > 400) {
        searchFrom = idx + 26;
        continue;
      }
      const pRes = readQuoted(src, pos);
      if (!pRes) {
        searchFrom = idx + 26;
        continue;
      }
      const rest = src.slice(pRes.end, pRes.end + 64);
      const numMatch = /^\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(?=['"])/.exec(rest);
      if (!numMatch) {
        searchFrom = idx + 26;
        continue;
      }
      const radix = Number(numMatch[1]);
      const count = Number(numMatch[2]);
      if (!Number.isFinite(radix) || radix < 2 || radix > 62 || !Number.isFinite(count) || count < 0 || count > 20000) {
        searchFrom = idx + 26;
        continue;
      }
      const kRes = readQuoted(src, pRes.end + numMatch[0].length);
      if (!kRes) {
        searchFrom = idx + 26;
        continue;
      }
      const keywords = kRes.value.split('|');
      const encode = (num) => {
        if (num < radix) {
          if (num < 10) return String(num);
          if (num < 36) return String.fromCharCode(num + 87);
          return String.fromCharCode(num + 29);
        }
        return encode(Math.floor(num / radix)) + encode(num % radix);
      };
      const dict = new Map();
      for (let i = count - 1; i >= 0; i--) {
        if (keywords[i]) dict.set(encode(i), keywords[i]);
      }
      const unpacked = pRes.value.replace(/\b[0-9a-zA-Z]+\b/g, (word) => (dict.has(word) ? dict.get(word) : word));
      if (/\.m3u8|jwplayer|sources/i.test(unpacked)) return unpacked;
      searchFrom = kRes.end;
    }
    return null;
  }

  function isHostIn(hostname, list) {
    const h = String(hostname || '').toLowerCase();
    return list.some((d) => h === d || h.endsWith('.' + d));
  }

  function matchEmbedUrl(src) {
    try {
      const u = new URL(String(src || '').trim(), BASE);
      if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
      if (isHostIn(u.hostname, EMBED_HOSTS)) {
        return { kind: 'hls-embed', url: u.href, origin: u.origin };
      }
      if (isHostIn(u.hostname, ['arabx.cam']) && /^\/embed\/\d+/i.test(u.pathname)) {
        return { kind: 'kvs-embed', url: u.href, origin: u.origin };
      }
    } catch (_) {
      /* ignore invalid iframe URL */
    }
    return null;
  }

  function extractEmbedInfo(doc, rawHtml) {
    if (doc) {
      for (const iframe of doc.querySelectorAll('iframe')) {
        const hit = matchEmbedUrl(iframe.getAttribute('src'));
        if (hit) return hit;
      }
    }
    for (const m of String(rawHtml || '').matchAll(/<iframe\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
      const hit = matchEmbedUrl(m[1]);
      if (hit) return hit;
    }
    return null;
  }

  function extractHlsUrl(embedHtml) {
    const direct = /https:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/i.exec(embedHtml);
    if (direct) return direct[0];
    const unpacked = unpackPacker(embedHtml);
    if (!unpacked) return '';
    const m = /https:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/i.exec(unpacked);
    return m ? m[0] : '';
  }

  function parseQualityNumber(label, fallback = 480) {
    const m = /(\d{3,4})p?/i.exec(String(label || ''));
    return m ? Number(m[1]) : fallback;
  }

  function extractKvsStreams(html, refererUrl, preferredQuality) {
    const text = String(html || '');
    const pairs = [
      ['video_alt_url2', 'video_alt_url2_text', 1080],
      ['video_alt_url', 'video_alt_url_text', 720],
      ['video_url', 'video_url_text', 480],
    ];
    const streams = [];
    const seen = new Set();
    for (const [urlKey, textKey, fallbackQ] of pairs) {
      const um = new RegExp(`\\b${urlKey}\\s*:\\s*['"]([^'"]+)['"]`, 'i').exec(text);
      if (!um) continue;
      const rawUrl = publicUrl(um[1], BASE);
      if (!rawUrl || seen.has(rawUrl)) continue;
      seen.add(rawUrl);
      const tm = new RegExp(`\\b${textKey}\\s*:\\s*['"]([^'"]+)['"]`, 'i').exec(text);
      const rawLabel = tm ? tm[1].trim() : `${fallbackQ}p`;
      const quality = parseQualityNumber(rawLabel, fallbackQ);
      streams.push({
        url: rawUrl,
        quality,
        label: `${quality}P`,
        headers: { Referer: refererUrl },
      });
    }
    if (!streams.length) return [];
    streams.sort((a, b) => b.quality - a.quality);
    const best = streams.find((s) => s.quality <= preferredQuality) || streams[0];
    best.preferred = true;
    return streams;
  }

  Park.register({
    i18n: {
      'zh-Hant': {
        '阿拉伯语成人视频站，支持最高评分、热门、分类筛选、搜索与 HLS 播放': '阿拉伯語成人影片站，支援最高評分、熱門、分類篩選、搜尋與 HLS 播放',
        '最高评分': '最高評分',
        '默认排序': '預設排序',
        '最新添加': '最新新增',
        '最多观看': '最多觀看',
        '最长时长': '最長時長',
        '最多评论': '最多評論',
        '最多收藏': '最多收藏',
        '输入阿拉伯语或英文关键词搜索': '輸入阿拉伯語或英文關鍵詞搜尋',
        '默认清晰度': '預設清晰度',
        '原画': '原畫',
        '分类': '分類',
        '演员': '演員',
        '影片编号无效': '影片編號無效',
        '分类参数无效': '分類參數無效',
        '筛选参数无效': '篩選參數無效',
        '未知视频列表': '未知影片列表',
        '影片不存在': '影片不存在',
        '分类列表解析失败': '分類列表解析失敗',
        '播放线路暂不可用': '播放線路暫不可用',
        '未找到可用的 HLS 播放地址': '未找到可用的 HLS 播放位址',
        '站点返回 HTTP {status}': '站點返回 HTTP {status}',
        '影片页面过大': '影片頁面過大',
      },
      ja: {
        '阿拉伯语成人视频站，支持最高评分、热门、分类筛选、搜索与 HLS 播放': 'アラビア語のアダルト動画サイト。高評価・人気・カテゴリ・検索・HLS再生に対応',
        '最高评分': '高評価',
        '默认排序': 'デフォルト',
        '最新添加': '新着順',
        '最多观看': '再生回数順',
        '最长时长': '長い順',
        '最多评论': 'コメント順',
        '最多收藏': 'お気に入り順',
        '输入阿拉伯语或英文关键词搜索': 'アラビア語または英語のキーワードを入力',
        '默认清晰度': 'デフォルト画質',
        '原画': 'オリジナル',
        '分类': 'カテゴリ',
        '演员': '出演者',
        '影片编号无效': '動画IDが無効です',
        '分类参数无效': 'カテゴリパラメータが無効です',
        '筛选参数无效': 'フィルターパラメータが無効です',
        '未知视频列表': '不明な動画リスト',
        '影片不存在': '動画が見つかりません',
        '分类列表解析失败': 'カテゴリ一覧の解析に失敗しました',
        '播放线路暂不可用': '再生ソースは現在利用できません',
        '未找到可用的 HLS 播放地址': '利用可能なHLS再生URLが見つかりません',
        '站点返回 HTTP {status}': 'サイトが HTTP {status} を返しました',
        '影片页面过大': 'ページサイズが大きすぎます',
      },
      ko: {
        '阿拉伯语成人视频站，支持最高评分、热门、分类筛选、搜索与 HLS 播放': '아랍어 성인 동영상 사이트. 최고 평점, 인기, 카테고리, 검색 및 HLS 재생 지원',
        '最高评分': '최고 평점',
        '默认排序': '기본 정렬',
        '最新添加': '최신순',
        '最多观看': '조회수순',
        '最长时长': '긴 영상순',
        '最多收藏': '즐겨찾기순',
        '最多评论': '댓글순',
        '输入阿拉伯语或英文关键词搜索': '아랍어 또는 영어 키워드로 검색',
        '默认清晰度': '기본 화질',
        '原画': '원본',
        '分类': '카테고리',
        '演员': '배우',
        '影片编号无效': '동영상 ID가 올바르지 않습니다',
        '分类参数无效': '카테고리 매개변수가 올바르지 않습니다',
        '筛选参数无效': '필터 매개변수가 올바르지 않습니다',
        '未知视频列表': '알 수 없는 동영상 목록',
        '影片不存在': '동영상을 찾을 수 없습니다',
        '分类列表解析失败': '카테고리 목록을 파싱하지 못했습니다',
        '播放线路暂不可用': '재생 소스를 일시적으로 사용할 수 없습니다',
        '未找到可用的 HLS 播放地址': '사용 가능한 HLS 재생 주소를 찾을 수 없습니다',
        '站点返回 HTTP {status}': '사이트에서 HTTP {status} 응답을 반환했습니다',
        '影片页面过大': '페이지 크기가 너무 큽니다',
      },
      en: {
        '阿拉伯语成人视频站，支持最高评分、热门、分类筛选、搜索与 HLS 播放': 'Arabic adult video site with top-rated, popular, categories, search and HLS playback',
        '最高评分': 'Top Rated',
        '默认排序': 'Default',
        '最新添加': 'Latest',
        '最多观看': 'Most Viewed',
        '最长时长': 'Longest',
        '最多评论': 'Most Commented',
        '最多收藏': 'Most Favourited',
        '输入阿拉伯语或英文关键词搜索': 'Search with Arabic or English keywords',
        '默认清晰度': 'Default quality',
        '原画': 'Source',
        '分类': 'Categories',
        '演员': 'Performers',
        '影片编号无效': 'Invalid video ID',
        '分类参数无效': 'Invalid category parameter',
        '筛选参数无效': 'Invalid filter parameter',
        '未知视频列表': 'Unknown video feed',
        '影片不存在': 'Video not found',
        '分类列表解析失败': 'Failed to parse categories',
        '播放线路暂不可用': 'Playback source is temporarily unavailable',
        '未找到可用的 HLS 播放地址': 'No playable HLS stream URL found',
        '站点返回 HTTP {status}': 'The site returned HTTP {status}',
        '影片页面过大': 'The page is too large',
      },
      es: {
        '阿拉伯语成人视频站，支持最高评分、热门、分类筛选、搜索与 HLS 播放': 'Sitio de vídeos para adultos en árabe con mejor valorados, populares, categorías, búsqueda y HLS',
        '最高评分': 'Mejor valorados',
        '默认排序': 'Predeterminado',
        '最新添加': 'Más recientes',
        '最多观看': 'Más vistos',
        '最长时长': 'Más largos',
        '最多评论': 'Más comentados',
        '最多收藏': 'Más favoritos',
        '输入阿拉伯语或英文关键词搜索': 'Buscar con palabras clave en árabe o inglés',
        '默认清晰度': 'Calidad predeterminada',
        '原画': 'Original',
        '分类': 'Categorías',
        '演员': 'Actores',
        '影片编号无效': 'ID de vídeo inválido',
        '分类参数无效': 'Parámetro de categoría inválido',
        '筛选参数无效': 'Parámetro de filtro inválido',
        '未知视频列表': 'Lista de vídeos desconocida',
        '影片不存在': 'Vídeo no encontrado',
        '分类列表解析失败': 'Error al analizar categorías',
        '播放线路暂不可用': 'La fuente de reproducción no está disponible temporalmente',
        '未找到可用的 HLS 播放地址': 'No se encontró ninguna URL HLS reproducible',
        '站点返回 HTTP {status}': 'El sitio devolvió HTTP {status}',
        '影片页面过大': 'La página es demasiado grande',
      },
      ru: {
        '阿拉伯语成人视频站，支持最高评分、热门、分类筛选、搜索与 HLS 播放': 'Арабский видеосайт для взрослых: лучшие, популярные, категории, поиск и воспроизведение HLS',
        '最高评分': 'Лучшие',
        '默认排序': 'По умолчанию',
        '最新添加': 'Новые',
        '最多观看': 'По просмотрам',
        '最长时长': 'Самые длинные',
        '最多评论': 'По комментариям',
        '最多收藏': 'По избранному',
        '输入阿拉伯语或英文关键词搜索': 'Поиск по ключевым словам на арабском или английском',
        '默认清晰度': 'Качество по умолчанию',
        '原画': 'Исходное',
        '分类': 'Категории',
        '演员': 'Исполнители',
        '影片编号无效': 'Неверный ID видео',
        '分类参数无效': 'Неверный параметр категории',
        '筛选参数无效': 'Неверный параметр фильтра',
        '未知视频列表': 'Неизвестный список видео',
        '影片不存在': 'Видео не найдено',
        '分类列表解析失败': 'Не удалось разобрать список категорий',
        '播放线路暂不可用': 'Источник воспроизведения временно недоступен',
        '未找到可用的 HLS 播放地址': 'Не найдена ссылка HLS для воспроизведения',
        '站点返回 HTTP {status}': 'Сайт вернул HTTP {status}',
        '影片页面过大': 'Страница слишком большая',
      },
      ar: {
        '阿拉伯语成人视频站，支持最高评分、热门、分类筛选、搜索与 HLS 播放': 'موقع عرب اكس للفيديو مع قوائم الأفضل تقييمًا والأكثر مشاهدة والتصنيفات والبحث وتشغيل HLS',
        '最高评分': 'الأفضل تقييمًا',
        '默认排序': 'الافتراضي',
        '最新添加': 'الأحدث',
        '最多观看': 'الأكثر مشاهدة',
        '最长时长': 'الأطول مدة',
        '最多评论': 'الأكثر تعليقًا',
        '最多收藏': 'الأكثر تفضيلًا',
        '输入阿拉伯语或英文关键词搜索': 'ابحث بكلمات عربية أو إنجليزية',
        '默认清晰度': 'الجودة الافتراضية',
        '原画': 'الأصلية',
        '分类': 'التصنيفات',
        '演员': 'الممثلون',
        '影片编号无效': 'معرّف الفيديو غير صالح',
        '分类参数无效': 'معامل التصنيف غير صالح',
        '筛选参数无效': 'معامل التصفية غير صالح',
        '未知视频列表': 'قائمة فيديو غير معروفة',
        '影片不存在': 'الفيديو غير موجود',
        '分类列表解析失败': 'فشل تحليل قائمة التصنيفات',
        '播放线路暂不可用': 'مصدر التشغيل غير متاح مؤقتًا',
        '未找到可用的 HLS 播放地址': 'لم يتم العثور على رابط HLS قابل للتشغيل',
        '站点返回 HTTP {status}': 'أعاد الموقع رمز HTTP {status}',
        '影片页面过大': 'حجم الصفحة كبير جدًا',
      },
    },

    key: 'arabx',
    name: 'ArabX',
    version: '0.0.6',
    minAppVersion: '0.13.6',
    type: 'video',
    category: 'adult',
    color: '#DA1239',
    icon: 'https://www.arabx.cam/favicon.ico',
    description: '阿拉伯语成人视频站，支持最高评分、热门、分类筛选、搜索与 HLS 播放',
    homepage: BASE,
    domains: ['arabx.cam', 'playeriz.com', 'playiri.com'],
    language: 'ar',
    network: { mode: 'auto', vpnHint: true },
    media: { mode: 'native', scope: 'session', origin: BASE },
    imageNetwork: { mode: 'browser', origin: BASE, domains: ['arabx.cam'] },
    imageHeaders: {
      Referer: BASE + '/',
      Accept: 'image/webp,image/jpeg,image/png,image/*;q=0.8,*/*;q=0.5',
      'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    },
    linkPatterns: ['(?:www\\.)?arabx\\.cam/([^/?#]+)/?(?:[?#]|$)'],

    settings: [
      {
        key: 'quality',
        type: 'select',
        label: '默认清晰度',
        default: '720',
        options: [
          { value: '720', label: '720P' },
          { value: '480', label: '480P' },
          { value: '360', label: '360P' },
        ],
      },
    ],

    // 推荐 > 排行 > 热门 > 最新：原站无独立推荐流，使用最高评分（排行）作为默认标签。
    defaultFeed: 'top-rated',
    feeds: [
      { key: 'top-rated', label: '最高评分' },
      { key: 'most-popular', label: '热门' },
      { key: 'latest-updates', label: '最新' },
      {
        key: 'categories',
        label: '分类',
        options: [
          { key: 'category', label: '分类', type: 'select', default: '', dynamic: true, values: [] },
        ],
      },
    ],

    searchHint: '输入阿拉伯语或英文关键词搜索',
    searchFilters: [
      { key: 'sort', label: '排序', type: 'select', default: '', values: SORT_OPTIONS },
    ],

    async getRaw(url, opts = {}) {
      const r = await this.http.get(url, opts);
      if (r.status === 404) throw Park.error('NOT_FOUND', '影片不存在');
      if (!r.ok) {
        throw Park.error('HTTP', '站点返回 HTTP {status}', { params: { status: r.status }, status: r.status });
      }
      if (String(r.body || '').length > 4 * 1024 * 1024) {
        throw Park.error('PARSE', '影片页面过大');
      }
      return String(r.body || '');
    },

    async getDoc(url, opts = {}) {
      return Park.html.parse(await this.getRaw(url, opts));
    },

    async listing(path, req) {
      const page = pageNumber(req.page);
      const url = page > 1 ? `${BASE}${path}${page}/` : `${BASE}${path}`;
      const doc = await this.getDoc(url);
      const items = parseCards(doc);
      const { totalPages, hasNext } = parsePagination(doc, page);
      return { items, page, totalPages, hasNext };
    },

    async categoryDirectory() {
      if (this.categoriesCache && this.categoriesCache.expires > Date.now()) {
        return this.categoriesCache.options;
      }
      const doc = await this.getDoc(`${BASE}/categories/`);
      const options = [];
      const seen = new Set();
      for (const a of doc.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href') || '';
        let u;
        try {
          u = new URL(href, BASE);
        } catch (_) {
          continue;
        }
        if (u.hostname !== 'www.arabx.cam' && u.hostname !== 'arabx.cam') continue;
        const m = /^\/categories\/([^/?#]+)\/?$/.exec(u.pathname);
        if (!m) continue;
        const slug = decodeSlug(m[1]);
        const rawLabel = cleanText(a).replace(/\s+[\d,]+\s*$/, '').trim();
        if (!slug || !rawLabel || seen.has(slug)) continue;
        seen.add(slug);
        options.push({ value: slug, label: rawLabel });
        if (options.length > 500) break;
      }
      if (!options.length) throw Park.error('PARSE', '分类列表解析失败');
      this.categoriesCache = { options, expires: Date.now() + 120000 };
      return options;
    },

    async filterOptions(req) {
      if (req.scope !== 'feed' || req.feed !== 'categories' || req.filter !== 'category') return [];
      const options = await this.categoryDirectory();
      return [{ value: '', label: '全部' }, ...options];
    },

    async feed(key, req = {}) {
      if (key === 'categories') {
        const cat = validCategorySlug(req.options && req.options.category);
        return this.listing(cat ? `/categories/${encodeURIComponent(cat)}/` : '/latest-updates/', req);
      }
      if (key === 'top-rated') return this.listing('/top-rated/', req);
      if (key === 'most-popular') return this.listing('/most-popular/', req);
      if (key === 'latest-updates') return this.listing('/latest-updates/', req);
      throw Park.error('CONFIG', '未知视频列表');
    },

    async search(req = {}) {
      const f = req.filters || {};
      if (f.category) {
        const cat = validCategorySlug(f.category);
        return this.listing(`/categories/${encodeURIComponent(cat)}/`, req);
      }
      const keyword = String(req.keyword || '').trim();
      if (!keyword) return { items: [], page: 1, totalPages: 1, hasNext: false };

      const sort = String(f.sort || '');
      if (!VALID_SORTS.has(sort)) throw Park.error('CONFIG', '筛选参数无效');

      const page = pageNumber(req.page);
      const encoded = encodeURIComponent(keyword);
      let doc;
      if (page === 1 && !sort) {
        doc = await this.getDoc(`${BASE}/search/${encoded}/`);
      } else {
        const params = {
          mode: 'async',
          function: 'get_block',
          block_id: 'list_videos_videos_list_search_result',
          q: keyword,
          from_videos: page,
        };
        if (sort) params.sort_by = sort;
        doc = await this.getDoc(`${BASE}/search/${encoded}/`, { params });
      }
      const items = parseCards(doc);
      const { totalPages, hasNext } = parsePagination(doc, page);
      return { items, page, totalPages, hasNext };
    },

    async detail(id) {
      const slug = validId(id);
      const url = `${BASE}/${encodeURIComponent(slug)}/`;
      const doc = await this.getDoc(url);
      const title = cleanText(doc.querySelector('h1'));
      if (!title) throw Park.error('NOT_FOUND', '影片不存在');

      // Poster cover from video player info / og:image / first screenshot
      let cover = '';
      const ogImg = doc.querySelector('meta[property="og:image"]');
      if (ogImg) cover = publicUrl(ogImg.getAttribute('content'));
      if (!cover) {
        const firstShot = doc.querySelector('#tab_screenshots img[data-webp], #tab_screenshots img[data-original], #tab_screenshots img[src]');
        if (firstShot) {
          cover = publicUrl(
            firstShot.getAttribute('data-webp') || firstShot.getAttribute('data-original') || firstShot.getAttribute('src')
          );
        }
      }

      const ratingText = cleanText(doc.querySelector('.rating-container .voters, .rating .voters'));
      const rating = parseRating(ratingText);

      // Extract description, categories, tags, and models from #tab_video_info
      let description = '';
      const categories = [];
      const tags = [];
      const authors = [];
      const seenCat = new Set();
      const seenTag = new Set();
      const seenAuthor = new Set();

      const infoRoot = doc.querySelector('#tab_video_info');
      if (infoRoot) {
        const descEm = infoRoot.querySelector('.info .item em');
        if (descEm) description = cleanText(descEm);

        for (const a of infoRoot.querySelectorAll('a[href]')) {
          const href = a.getAttribute('href') || '';
          const label = cleanText(a);
          if (!label) continue;
          let u;
          try {
            u = new URL(href, BASE);
          } catch (_) {
            continue;
          }
          if (u.hostname !== 'www.arabx.cam' && u.hostname !== 'arabx.cam') continue;

          const cm = /^\/categories\/([^/?#]+)\/?$/.exec(u.pathname);
          if (cm) {
            const catSlug = decodeSlug(cm[1]);
            if (catSlug && !seenCat.has(catSlug)) {
              seenCat.add(catSlug);
              categories.push({ name: label, keyword: '', filters: { category: catSlug } });
            }
            continue;
          }
          const mm = /^\/models\/([^/?#]+)\/?$/.exec(u.pathname);
          if (mm) {
            if (!seenAuthor.has(label)) {
              seenAuthor.add(label);
              authors.push(label);
            }
            continue;
          }
          const tm = /^\/tags\/([^/?#]+)\/?$/.exec(u.pathname);
          if (tm && !seenTag.has(label)) {
            seenTag.add(label);
            tags.push({ name: label, keyword: label });
          }
        }
      }

      const tagGroups = [];
      if (categories.length) tagGroups.push({ namespace: 'category', label: '分类', tags: categories });
      if (authors.length) {
        tagGroups.push({
          namespace: 'artist',
          label: '演员',
          tags: authors.map((name) => ({ name, keyword: name })),
        });
      }
      if (tags.length) tagGroups.push({ namespace: 'tag', label: '标签', tags });

      const relatedEl = doc.querySelector('#list_videos_related_videos');
      const related = relatedEl ? parseCards(relatedEl).filter((item) => item.id !== slug) : [];

      return {
        id: slug,
        title,
        cover,
        coverAspect: 16 / 9,
        url,
        authors,
        description,
        ...(rating !== null ? { rating } : {}),
        tags: tagGroups,
        chapters: null,
        singleChapterId: '_',
        related,
      };
    },

    async videos(id) {
      const slug = validId(id);
      const pageUrl = `${BASE}/${encodeURIComponent(slug)}/`;
      const html = await this.getRaw(pageUrl);
      const doc = Park.html.parse(html);
      const preferredQuality = Number(this.config.quality) || 720;

      const embed = extractEmbedInfo(doc, html);
      if (!embed) {
        const directKvs = extractKvsStreams(html, pageUrl, preferredQuality);
        if (directKvs.length) return directKvs;
        throw Park.error('UNSUPPORTED', '播放线路暂不可用');
      }

      const r = await this.http.get(embed.url, {
        headers: { Referer: BASE + '/' },
      });
      if (!r.ok) {
        throw Park.error('HTTP', '站点返回 HTTP {status}', { params: { status: r.status }, status: r.status });
      }
      if (String(r.body || '').length > 2 * 1024 * 1024) {
        throw Park.error('PARSE', '影片页面过大');
      }

      if (embed.kind === 'kvs-embed') {
        const streams = extractKvsStreams(r.body, embed.url, preferredQuality);
        if (!streams.length) throw Park.error('UNSUPPORTED', '播放线路暂不可用');
        return streams;
      }

      const hlsUrl = extractHlsUrl(r.body);
      if (!hlsUrl) throw Park.error('UNSUPPORTED', '未找到可用的 HLS 播放地址');

      return [
        {
          url: hlsUrl,
          quality: preferredQuality,
          label: '原画',
          format: 'hls',
          preferred: true,
          headers: {
            Referer: embed.origin + '/',
            Origin: embed.origin,
          },
        },
      ];
    },
  });
})();
