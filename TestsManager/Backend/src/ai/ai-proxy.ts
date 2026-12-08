import http from 'http';
import { NextFunction, Request, Response } from 'express';

export const DEFAULT_AI_URL = 'http://127.0.0.1:3100';

export const aiServiceUrl = (): string => (process.env.THOTH_AI_URL?.trim() || DEFAULT_AI_URL).replace(/\/+$/, '');

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer', 'host']);

/**
 * Forwards `/ai/*` to the AI service (THOTH_AI_URL) so the frontend only talks to the
 * backend. Streams both directions, so Server-Sent Events pass through unchanged.
 * Mount it before body parsers. Answers 503 `ai_unavailable` when the service is down.
 */
export const createAiProxy = (target: () => string = aiServiceUrl) =>
  (req: Request, res: Response, _next: NextFunction) => {
    let base: URL;
    try {
      base = new URL(target());
    } catch {
      res.status(503).json({ error: 'AI unavailable: THOTH_AI_URL is not a valid URL.', code: 'ai_unavailable' });
      return;
    }
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(name.toLowerCase()) && value !== undefined) {
        headers[name] = value;
      }
    }
    const upstream = http.request({
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port,
      method: req.method,
      path: (base.pathname === '/' ? '' : base.pathname) + req.url,
      headers,
    }, upstreamRes => {
      const responseHeaders: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (!HOP_BY_HOP.has(name.toLowerCase()) && value !== undefined) {
          responseHeaders[name] = value;
        }
      }
      responseHeaders['access-control-allow-origin'] = '*';
      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
      if (String(upstreamRes.headers['content-type'] ?? '').includes('text/event-stream')) {
        res.flushHeaders();
      }
      upstreamRes.pipe(res);
    });
    upstream.on('error', err => {
      if (res.headersSent) {
        res.end();
        return;
      }
      res.status(503).json({
        error: `AI unavailable: the AI service at ${base.origin} is not reachable (${(err as NodeJS.ErrnoException).code ?? err.message}).`,
        code: 'ai_unavailable',
      });
    });
    // Stop the upstream request (e.g. a running generation) when the browser goes away.
    res.on('close', () => {
      if (!res.writableFinished) {
        upstream.destroy();
      }
    });
    req.pipe(upstream);
  };
