import type { Response } from 'express';

interface PageContext {
  /** Where the browser goes after a successful sign-in. Shown to the user. */
  redirectUri: string;
  clientName?: string;
}

export interface SignInPageOptions extends PageContext {
  /** Sealed authorization request, posted back with the form. */
  request: string;
  /** Shown above the form after a wrong passphrase. */
  error?: string;
}

/** The sign-in page: one passphrase field. */
export function sendSignInPage(res: Response, status: number, options: SignInPageOptions): void {
  // The POST answers with a redirect to the client's callback, and browsers apply form-action to
  // redirects after a form POST.
  setPageHeaders(res, { redirectOrigin: new URL(options.redirectUri).origin });
  res.status(status).type('html').send(renderSignInPage(options));
}

/** Sends a plain message page (expired link, rate limited...). */
export function sendMessagePage(
  res: Response,
  status: number,
  title: string,
  message: string,
  extra = '',
) {
  setPageHeaders(res, {});
  res
    .status(status)
    .type('html')
    .send(page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${extra}`));
}

function setPageHeaders(res: Response, options: { redirectOrigin?: string; nonce?: string }): void {
  // form-action must allow the redirect target too: browsers apply it to the redirect after POST.
  const formAction =
    options.redirectOrigin === undefined ? "'self'" : `'self' ${options.redirectOrigin}`;
  const script =
    options.nonce === undefined ? '' : `script-src 'nonce-${options.nonce}'; connect-src 'self'; `;
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'unsafe-inline'; ${script}form-action ${formAction}; ` +
      "frame-ancestors 'none'; base-uri 'none'",
  );
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function destination(context: PageContext): string {
  const redirect = new URL(context.redirectUri);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname);
  return loopback
    ? `<p class="warn">You're signing in to an app on <strong>this computer</strong> ` +
        `(${escapeHtml(redirect.host)}), such as Claude Code. Only continue if you started this ` +
        `from that app just now.</p>`
    : `<p>After you sign in, you'll go back to <strong>${escapeHtml(redirect.hostname)}</strong>` +
        `${context.clientName === undefined ? '' : ` (${escapeHtml(context.clientName)})`}.</p>`;
}

export function renderSignInPage(options: SignInPageOptions): string {
  const error =
    options.error === undefined ? '' : `<p class="error">${escapeHtml(options.error)}</p>`;
  return page(
    'Connect Highways MCP',
    `<h1>Connect Highways MCP</h1>
<p>Live traffic for England from TomTom and National Highways. Enter this server's passphrase
to connect.</p>
${destination(options)}
${error}
<form method="post" action="login" autocomplete="off">
  <input type="hidden" name="request" value="${escapeHtml(options.request)}">
  <label for="passphrase">Passphrase</label>
  <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus>
  <button type="submit">Connect</button>
</form>
<p class="small">This server only reads public traffic data.</p>
`,
  );
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #f5f5f7; --card: #fff; --fg: #1d1d1f; --muted: #6e6e73;
    --accent: #0071e3; --border: #d2d2d7; --error: #c9252d; --warn-bg: #fff4ce; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #000; --card: #1c1c1e; --fg: #f5f5f7; --muted: #98989d; --accent: #2997ff;
      --border: #38383a; --error: #ff6961; --warn-bg: #3a3000; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px;
    background: var(--bg); color: var(--fg);
    font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  main { width: 100%; max-width: 420px; background: var(--card); border-radius: 16px;
    padding: 28px; box-shadow: 0 2px 16px rgb(0 0 0 / 8%); }
  h1 { font-size: 1.4rem; margin: 0 0 12px; }
  p { margin: 0 0 14px; }
  a { color: var(--accent); }
  label { display: block; font-weight: 600; margin: 14px 0 6px; font-size: 0.95rem; }
  input { width: 100%; padding: 11px 12px; font: inherit; color: inherit; background: transparent;
    border: 1px solid var(--border); border-radius: 10px; }
  input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  button { width: 100%; margin-top: 20px; padding: 12px; font: inherit; font-weight: 600;
    color: #fff; background: var(--accent); border: 0; border-radius: 10px; cursor: pointer; }
  .error { color: var(--error); font-weight: 600; }
  .button { display: block; text-align: center; text-decoration: none; margin: 16px 0;
    padding: 12px; font-weight: 600; color: #fff; background: var(--accent); border-radius: 10px; }
  button.secondary { color: var(--accent); background: transparent;
    border: 1px solid var(--border); }
  .code { font: 600 1.6rem/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.15em; text-align: center; padding: 12px; border-radius: 10px;
    border: 1px dashed var(--border); }
  .warn { background: var(--warn-bg); padding: 10px 12px; border-radius: 10px; }
  .small { color: var(--muted); font-size: 0.85rem; margin: 18px 0 0; }
</style>
</head>
<body><main>
${body}
</main></body>
</html>
`;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
