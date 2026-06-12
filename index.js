// ─── Helpers ────────────────────────────────────────────────────────────────

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept': '*/*',
};

function resolveUrl(url, baseUrl) {
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  if (url.startsWith('/')) {
    const base = new URL(baseUrl);
    return `${base.origin}${url}`;
  }
  return `${baseUrl}/${url}`;
}

function getBaseUrl(url) {
  const parsed = new URL(url);
  const parts = parsed.pathname.split('/');
  parts.pop();
  return `${parsed.origin}${parts.join('/')}`;
}

function isPlaylist(url, contentType, bodyStart) {
  const u = url.toLowerCase();
  if (u.includes('.m3u8') || u.includes('.m3u')) return true;
  if (contentType && (contentType.includes('mpegurl') || contentType.includes('m3u'))) return true;
  if (bodyStart && bodyStart.trim().startsWith('#EXTM3U')) return true;
  return false;
}

// ─── Playlist rewriting ──────────────────────────────────────────────────────

function rewritePlaylist(content, baseUrl, host) {
  return content.split('\n').map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    if (trimmed.startsWith('#') && trimmed.includes('URI=')) {
      return line.replace(/URI="([^"]+)"/g, (_, uri) => {
        const full = resolveUrl(uri, baseUrl);
        return `URI="https://${host}/api/proxy?url=${encodeURIComponent(full)}"`;
      });
    }

    if (trimmed.startsWith('#')) return line;

    const full = resolveUrl(trimmed, baseUrl);
    return `https://${host}/api/proxy?url=${encodeURIComponent(full)}`;
  }).join('\n');
}

function buildTsWrapperM3u8(tsProxyUrl) {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:0',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-ALLOW-CACHE:NO',
    '#EXTINF:-1,',
    tsProxyUrl,
    '',
  ].join('\n');
}

// ─── Main Worker Export ──────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    const urlObj = new URL(request.url);
    const host = urlObj.host;

    if (urlObj.pathname !== '/api/proxy') {
      return new Response('Not Found', { status: 404 });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 200, headers: getCorsHeaders() });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json', ...getCorsHeaders() }
      });
    }

    const targetUrl = urlObj.searchParams.get('url');
    const wantM3u = urlObj.searchParams.get('m3u') === 'true';

    if (!targetUrl) {
      return new Response(JSON.stringify({ error: 'Missing url parameter' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...getCorsHeaders() }
      });
    }

    try {
      const upstreamResponse = await fetch(targetUrl, {
        method: 'GET',
        headers: DEFAULT_HEADERS,
        redirect: 'follow'
      });

      if (!upstreamResponse.ok) {
        return new Response(JSON.stringify({ 
          error: 'Failed to fetch content', 
          message: `HTTP ${upstreamResponse.status} from upstream` 
        }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', ...getCorsHeaders() }
        });
      }

      const finalUrl = upstreamResponse.url;
      const contentType = upstreamResponse.headers.get('content-type') || '';
      const looksLikePlaylist = isPlaylist(targetUrl, contentType, null);

      if (looksLikePlaylist) {
        const data = await upstreamResponse.text();

        if (!isPlaylist(finalUrl, contentType, data)) {
          return streamTs(finalUrl, wantM3u, host);
        }

        const baseUrl = getBaseUrl(finalUrl);
        const modified = rewritePlaylist(data, baseUrl, host);

        return new Response(modified, {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Pragma': 'no-cache',
            'Expires': '0',
            ...getCorsHeaders()
          }
        });
      }

      if (!wantM3u) {
        const headers = {
          'Content-Type': 'video/mp2t',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Accept-Ranges': 'bytes',
          ...getCorsHeaders()
        };
        
        const contentLength = upstreamResponse.headers.get('content-length');
        if (contentLength) headers['Content-Length'] = contentLength;

        return new Response(upstreamResponse.body, { status: 200, headers });
      } else {
        return streamTs(finalUrl, wantM3u, host);
      }

    } catch (error) {
      console.error('Proxy error:', error);
      return new Response(JSON.stringify({ error: 'Failed to fetch content', message: error.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json', ...getCorsHeaders() }
      });
    }
  }
};

async function streamTs(finalUrl, wantM3u, host) {
  if (wantM3u) {
    const tsProxyUrl = `https://${host}/api/proxy?url=${encodeURIComponent(finalUrl)}`;
    const playlist = buildTsWrapperM3u8(tsProxyUrl);

    return new Response(playlist, {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
        ...getCorsHeaders()
      }
    });
  }

  const tsRes = await fetch(finalUrl, { headers: DEFAULT_HEADERS });
  const headers = {
    'Content-Type': 'video/mp2t',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Accept-Ranges': 'bytes',
    ...getCorsHeaders()
  };

  const contentLength = tsRes.headers.get('content-length');
  if (contentLength) headers['Content-Length'] = contentLength;

  return new Response(tsRes.body, { status: 200, headers });
}

function getCorsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'X-Requested-With, Content-Type, Accept, Origin, Authorization, Range',
    'Access-Control-Expose-Headers': '*',
    'Access-Control-Max-Age': '86400'
  };
}
