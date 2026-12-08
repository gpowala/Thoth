import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { createAiProxy } from '../src/ai/ai-proxy';

const listen = async (server: http.Server) => {
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

describe('AI proxy', () => {
  let upstream: http.Server;
  let proxy: http.Server;
  let upstreamUrl = '';
  let proxyUrl = '';
  let target = '';

  before(async () => {
    upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => (body += chunk));
      req.on('end', () => {
        if (req.url === '/plans/generate') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('event: progress\ndata: {"stage":"generating"}\n\n');
          setTimeout(() => { res.write('event: result\ndata: {"ok":true}\n\n'); res.end(); }, 20);
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json', 'X-Upstream': 'yes' });
        res.end(JSON.stringify({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null }));
      });
    });
    upstreamUrl = await listen(upstream);
    target = upstreamUrl;
    const app = express();
    app.use('/ai', createAiProxy(() => target));
    app.use(express.json());
    proxy = http.createServer(app);
    proxyUrl = await listen(proxy);
  });

  after(() => {
    upstream.close();
    proxy.close();
  });

  it('forwards method, path, query, body, status and headers', async () => {
    const res = await fetch(`${proxyUrl}/ai/config?x=1`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'auto' }) });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('x-upstream'), 'yes');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await res.json(), { method: 'PUT', url: '/config?x=1', body: { model: 'auto' } });
  });

  it('passes Server-Sent Events through', async () => {
    const res = await fetch(`${proxyUrl}/ai/plans/generate`, { method: 'POST', headers: { Accept: 'text/event-stream' } });
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const text = await res.text();
    assert.match(text, /event: progress[\s\S]*event: result/);
  });

  it('answers 503 ai_unavailable when the AI service is down', async () => {
    const closed = http.createServer();
    const url = await listen(closed);
    await new Promise(resolve => closed.close(resolve));
    target = url;
    try {
      const res = await fetch(`${proxyUrl}/ai/status`);
      assert.equal(res.status, 503);
      const body = await res.json() as { code: string; error: string };
      assert.equal(body.code, 'ai_unavailable');
      assert.match(body.error, /AI unavailable/);
    } finally {
      target = upstreamUrl;
    }
  });
});
