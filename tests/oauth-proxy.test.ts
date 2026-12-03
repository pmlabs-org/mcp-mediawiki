// Pathfinder-owned: tests for the fork's oauth-proxy.cjs (not in upstream).
// Covers the buffered-reply path added for Trello aEbCa7PC: ordinary POST /mcp
// JSON and event-stream replies with no length are sent in one piece with a
// Content-Length, while subscriptions/listen, slow, oversized, already-sized
// and other replies pass through.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

type ProxyOpts = { backendPort?: number; bufferMaxMs?: number; bufferMaxBytes?: number };

const { proxy, isListenRequest } = createRequire(import.meta.url)('../oauth-proxy.cjs') as {
	proxy: (
		req: http.IncomingMessage,
		res: http.ServerResponse,
		bodyBuf: Buffer,
		opts?: ProxyOpts,
	) => void;
	isListenRequest: (bodyBuf?: Buffer) => boolean;
};

const RESULT_EVENT = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n';
const JSON_RESULT = '{"jsonrpc":"2.0","id":1,"result":{}}';

// Fake MCP backend. The path picks the reply shape.
function startBackend(): Promise<http.Server> {
	const server = http.createServer((req, res) => {
		req.resume();
		req.on('end', () => {
			const sse = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };
			switch (req.url) {
				case '/mcp/sse': // result, then end of stream on a later tick
					res.writeHead(200, sse);
					res.write(RESULT_EVENT);
					setTimeout(() => res.end(), 20);
					return;
				case '/mcp/listen': // stays open until the client leaves
				case '/mcp/slow': // ends well after the test's buffer window
					res.writeHead(200, sse);
					res.write(RESULT_EVENT);
					if (req.url === '/mcp/slow') setTimeout(() => res.end(), 600);
					return;
				case '/mcp/big':
					res.writeHead(200, sse);
					res.write('data: ' + 'x'.repeat(2048) + '\n\n');
					setTimeout(() => res.end(RESULT_EVENT), 20);
					return;
				case '/mcp/json': // like the SDK's Node adapter: no length, body then end on a later tick
					res.writeHead(200, { 'content-type': 'application/json' });
					res.write(JSON_RESULT);
					setTimeout(() => res.end(), 20);
					return;
				case '/mcp/json-sized': // already carries a length: passed through untouched
					res.writeHead(200, {
						'content-type': 'application/json',
						'content-length': String(Buffer.byteLength(JSON_RESULT)),
						'x-backend': 'sized',
					});
					res.end(JSON_RESULT);
					return;
				default: // any other content type: passed through untouched
					res.writeHead(200, { 'content-type': 'text/plain' });
					res.write('plain');
					setTimeout(() => res.end(), 20);
			}
		});
	});
	return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let backend: http.Server;
let front: http.Server;
let frontPort: number;

beforeAll(async () => {
	backend = await startBackend();
	const backendPort = (backend.address() as AddressInfo).port;
	front = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (c: Buffer) => chunks.push(c));
		req.on('end', () =>
			proxy(req, res, Buffer.concat(chunks), {
				backendPort,
				bufferMaxMs: 200,
				bufferMaxBytes: 1024,
			}),
		);
	});
	await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', () => resolve()));
	frontPort = (front.address() as AddressInfo).port;
});

afterAll(async () => {
	backend.closeAllConnections();
	front.closeAllConnections();
	await new Promise((r) => backend.close(r));
	await new Promise((r) => front.close(r));
});

type Reply = {
	headers: http.IncomingHttpHeaders;
	body: string;
	headersAtMs: number;
	endAtMs: number;
};

function post(
	path: string,
	method: string,
	opts: { abortAfterFirstChunk?: boolean } = {},
): Promise<Reply> {
	const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} });
	const start = Date.now();
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				host: '127.0.0.1',
				port: frontPort,
				path,
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					accept: 'application/json, text/event-stream',
				},
			},
			(res) => {
				const headersAtMs = Date.now() - start;
				let body = '';
				res.setEncoding('utf8');
				res.on('data', (c: string) => {
					body += c;
					if (opts.abortAfterFirstChunk) {
						resolve({ headers: res.headers, body, headersAtMs, endAtMs: Date.now() - start });
						req.destroy();
					}
				});
				res.on('end', () =>
					resolve({ headers: res.headers, body, headersAtMs, endAtMs: Date.now() - start }),
				);
			},
		);
		req.on('error', (e) => (opts.abortAfterFirstChunk ? undefined : reject(e)));
		req.end(payload);
	});
}

describe('oauth-proxy buffered replies', () => {
	it('sends an ordinary event-stream reply in one piece with a Content-Length', async () => {
		const r = await post('/mcp/sse', 'tools/call');
		expect(r.headers['content-type']).toBe('text/event-stream');
		expect(r.headers['transfer-encoding']).toBeUndefined();
		expect(r.headers['content-length']).toBe(String(Buffer.byteLength(RESULT_EVENT)));
		expect(r.body).toBe(RESULT_EVENT);
	});

	it('never buffers a subscriptions/listen stream', async () => {
		const r = await post('/mcp/listen', 'subscriptions/listen', { abortAfterFirstChunk: true });
		expect(r.headers['content-length']).toBeUndefined();
		expect(r.body).toBe(RESULT_EVENT);
		expect(r.endAtMs).toBeLessThan(200);
	});

	it('falls back to streaming when the reply outlasts the buffer window', async () => {
		const r = await post('/mcp/slow', 'tools/call');
		expect(r.headers['content-length']).toBeUndefined();
		expect(r.headersAtMs).toBeLessThan(500);
		expect(r.body).toBe(RESULT_EVENT);
	});

	it('falls back to streaming when the reply outgrows the size cap', async () => {
		const r = await post('/mcp/big', 'tools/call');
		expect(r.headers['content-length']).toBeUndefined();
		expect(r.body.endsWith(RESULT_EVENT)).toBe(true);
		expect(r.body.length).toBeGreaterThan(2048);
	});

	it('sends a JSON reply without a length (2026-07-28 protocol) in one piece with a Content-Length', async () => {
		const r = await post('/mcp/json', 'tools/call');
		expect(r.headers['content-type']).toBe('application/json');
		expect(r.headers['transfer-encoding']).toBeUndefined();
		expect(r.headers['content-length']).toBe(String(Buffer.byteLength(JSON_RESULT)));
		expect(r.body).toBe(JSON_RESULT);
	});

	it('passes a reply that already has a length through untouched', async () => {
		const r = await post('/mcp/json-sized', 'tools/list');
		expect(r.headers['x-backend']).toBe('sized');
		expect(r.headers['content-length']).toBe(String(Buffer.byteLength(JSON_RESULT)));
		expect(r.body).toBe(JSON_RESULT);
	});

	it('passes any other content type through as a stream', async () => {
		const r = await post('/mcp/other', 'tools/list');
		expect(r.headers['content-type']).toBe('text/plain');
		expect(r.headers['content-length']).toBeUndefined();
		expect(r.body).toBe('plain');
	});
});

describe('isListenRequest', () => {
	const buf = (v: unknown): Buffer => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v));

	it('spots a listen call, alone or in a batch', () => {
		expect(isListenRequest(buf({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen' }))).toBe(
			true,
		);
		expect(
			isListenRequest(
				buf([
					{ jsonrpc: '2.0', id: 1, method: 'tools/list' },
					{ jsonrpc: '2.0', id: 2, method: 'subscriptions/listen' },
				]),
			),
		).toBe(true);
	});

	it('is false for other calls, empty bodies and invalid JSON', () => {
		expect(isListenRequest(buf({ jsonrpc: '2.0', id: 1, method: 'tools/call' }))).toBe(false);
		expect(isListenRequest(Buffer.alloc(0))).toBe(false);
		expect(isListenRequest(undefined)).toBe(false);
		expect(isListenRequest(buf('{not json'))).toBe(false);
	});
});
