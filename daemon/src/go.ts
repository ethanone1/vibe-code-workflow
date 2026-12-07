/**
 * /go?to=/some/path
 *
 * Slack opens links in its own in-app browser, which doesn't share Chrome's
 * Cloudflare Access login. This page hands the link to Chrome:
 *  - iOS: googlechromes:// URL scheme (opens Chrome if installed).
 *  - Android: intent:// URL with Chrome's package name.
 *  - Already in Chrome or on desktop: plain redirect.
 * It only redirects to paths on this same site (no open redirect).
 *
 * In Cloudflare Access this path must be a Bypass rule, because the in-app browser
 * isn't logged in. It shows nothing private: it only forwards.
 */

/** Keep only a same-site path. Anything else becomes "/". */
export function safePath(to: string | null | undefined) {
  if (!to || !to.startsWith('/') || to.startsWith('//') || to.startsWith('/\\')) return '/';
  try {
    const u = new URL(to, 'http://x');
    if (u.host !== 'x') return '/';
    return u.pathname + u.search + u.hash;
  } catch {
    return '/';
  }
}

/** Where to send this browser, given its user agent. */
export function chromeTarget(userAgent: string, origin: string, path: string) {
  const target = new URL(path, origin);
  const isIOS = /iPhone|iPad|iPod/i.test(userAgent);
  const isAndroid = /Android/i.test(userAgent);
  const inChromeIOS = /CriOS/i.test(userAgent);
  // Android WebViews mark themselves with "; wv)". Custom Tabs are real Chrome.
  const inChromeAndroid = isAndroid && /Chrome\//.test(userAgent) && !/; wv\)/.test(userAgent);

  if (isIOS && !inChromeIOS) {
    const scheme = target.protocol === 'https:' ? 'googlechromes' : 'googlechrome';
    return { kind: 'chrome' as const, url: `${scheme}://${target.host}${target.pathname}${target.search}${target.hash}`, fallback: target.href };
  }
  if (isAndroid && !inChromeAndroid) {
    const scheme = target.protocol.replace(':', '');
    const url = `intent://${target.host}${target.pathname}${target.search}#Intent;scheme=${scheme};package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(target.href)};end`;
    return { kind: 'chrome' as const, url, fallback: target.href };
  }
  return { kind: 'direct' as const, url: target.href, fallback: target.href };
}

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export function goPage(userAgent: string, origin: string, to: string | null) {
  const t = chromeTarget(userAgent, origin, safePath(to));
  const js = JSON.stringify(t.url).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Opening in Chrome…</title>
<style>body{font:16px system-ui,sans-serif;margin:3rem 1.5rem;color:#0f172a;background:#f8fafc}a{color:#2563eb}</style>
</head><body>
<p>Opening in Chrome…</p>
<p><a href="${attr(t.url)}">Open in Chrome</a> · <a href="${attr(t.fallback)}">Stay here</a></p>
<script>location.replace(${js});</script>
</body></html>`;
}
