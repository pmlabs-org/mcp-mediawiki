import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, InMemoryServerEventBus } from '@modelcontextprotocol/server';
import type { McpHttpHandler } from '@modelcontextprotocol/server';
import { createServer, type ChangePublisher } from '../../src/server.ts';
import { fakeContext } from '../helpers/fakeContext.ts';

// Drives the era-routing handler in memory, exactly as buildApp wires it: the
// same per-request createServer factory, the same publisher-over-notify shape.
// The express route composition in front of it is covered by mcpRoute.test.ts.
function buildHandler(ctx = fakeContext()): {
	handler: McpHttpHandler;
	bus: InMemoryServerEventBus;
} {
	const bus = new InMemoryServerEventBus();
	const publisher: ChangePublisher = {
		toolsChanged: () => handler.notify.toolsChanged(),
		resourcesChanged: () => handler.notify.resourcesChanged(),
	};
	const handler = createMcpHandler(() => createServer(ctx, { publisher }), {
		legacy: 'stateless',
		bus,
	});
	return { handler, bus };
}

function clientTransport(handler: McpHttpHandler): StreamableHTTPClientTransport {
	return new StreamableHTTPClientTransport(new URL('http://in-memory.test/mcp'), {
		fetch: (url, init) => handler.fetch(new Request(url, init)),
	});
}

const wikiConfig = {
	sitename: 'Test',
	server: 'https://test.wiki',
	articlepath: '/wiki',
	scriptpath: '/w',
	tags: null,
};

describe('2026-07-28 era over Streamable HTTP (in-memory)', () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) {
			await cleanup();
		}
	});

	it('negotiates the modern era when pinned to 2026-07-28 and round-trips a tool call', async () => {
		const ctx = fakeContext({
			wikiProbe: {
				inspect: (async () => ({
					reachable: true,
					extensions: new Set<string>(),
					server: 'https://test.wiki',
				})) as never,
				invalidate: (() => {}) as never,
			},
		});
		const { handler } = buildHandler(ctx);
		cleanups.push(() => handler.close());

		const client = new Client(
			{ name: 'modern-era-test', version: '0.0.0' },
			{ versionNegotiation: { mode: { pin: '2026-07-28' } } },
		);
		cleanups.push(() => client.close());
		await client.connect(clientTransport(handler));

		expect(client.getProtocolEra()).toBe('modern');
		expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');

		const tools = await client.listTools();
		expect(tools.tools.length).toBeGreaterThan(0);

		const result = await client.callTool({
			name: 'list-wikis',
			arguments: {},
		});
		expect(result.isError ?? false).toBe(false);
	});

	it('stamps the configured cache hints on cacheable modern-era results', async () => {
		const { handler } = buildHandler();
		cleanups.push(() => handler.close());

		const client = new Client(
			{ name: 'cache-hint-test', version: '0.0.0' },
			{ versionNegotiation: { mode: { pin: '2026-07-28' } } },
		);
		cleanups.push(() => client.close());
		await client.connect(clientTransport(handler));

		const tools = await client.listTools();
		expect(tools.ttlMs).toBe(60_000);
		expect(tools.cacheScope).toBe('private');

		const resources = await client.listResources();
		expect(resources.ttlMs).toBe(60_000);
		expect(resources.cacheScope).toBe('private');

		// resources/read is the one operation with a competing precedence path
		// (a per-registration cacheHint would override field by field), so pin
		// that the per-operation hint reaches an actual read result.
		const read = await client.readResource({ uri: 'mcp://wikis/test-wiki' });
		expect(read.ttlMs).toBe(60_000);
		expect(read.cacheScope).toBe('private');
	});

	it('falls back to a legacy handshake through the same handler when negotiation is off', async () => {
		const { handler } = buildHandler();
		cleanups.push(() => handler.close());

		const client = new Client({ name: 'legacy-era-test', version: '0.0.0' });
		cleanups.push(() => client.close());
		await client.connect(clientTransport(handler));

		const tools = await client.listTools();
		expect(tools.tools.length).toBeGreaterThan(0);
		// Cache hints are a 2026-07-28 wire feature; a legacy-era response must
		// not carry them.
		expect(tools.ttlMs).toBeUndefined();
		expect(tools.cacheScope).toBeUndefined();
	});

	it('delivers toolsChanged to a modern listen subscriber when a management tool reconciles', async () => {
		const wikis: Record<string, typeof wikiConfig> = {
			'test-wiki': wikiConfig,
			'fr.wikipedia.org': wikiConfig,
			'de.wikipedia.org': wikiConfig,
		};
		const ctx = fakeContext({
			wikis: {
				getAll: () => wikis as never,
				get: ((key: string) => (Object.hasOwn(wikis, key) ? wikis[key] : undefined)) as never,
				add: vi.fn() as never,
				remove: ((key: string) => {
					delete wikis[key];
				}) as never,
				isManagementAllowed: () => true,
			},
			wikiCache: { invalidate: vi.fn() as never },
		});
		const { handler, bus } = buildHandler(ctx);
		cleanups.push(() => handler.close());

		// Bus-level subscriber: the ground truth that a change event reached the
		// subscriptions/listen seam.
		const seen: string[] = [];
		const unsubscribe = bus.subscribe((event) => {
			seen.push(event.kind);
		});
		cleanups.push(async () => unsubscribe());

		const client = new Client(
			{ name: 'listen-test', version: '0.0.0' },
			{ versionNegotiation: { mode: { pin: '2026-07-28' } } },
		);
		cleanups.push(() => client.close());
		await client.connect(clientTransport(handler));

		const result = await client.callTool({
			name: 'remove-wiki',
			arguments: { uri: 'mcp://wikis/fr.wikipedia.org' },
		});
		expect(result.isError ?? false).toBe(false);

		expect(seen).toContain('tools_list_changed');
		expect(seen).toContain('resources_list_changed');
	});

	// PM-Labs fork: the server advertises listChanged as false (see
	// src/server.ts), so a client that asks for change events opens no
	// subscriptions/listen stream. This replaces upstream's test that the
	// stream opens, delivers and closes gracefully (Trello aEbCa7PC).
	it('opens no subscriptions/listen stream while listChanged is advertised as false', async () => {
		const wikis: Record<string, typeof wikiConfig> = {
			'test-wiki': wikiConfig,
			'fr.wikipedia.org': wikiConfig,
			'de.wikipedia.org': wikiConfig,
		};
		const ctx = fakeContext({
			wikis: {
				getAll: () => wikis as never,
				get: ((key: string) => (Object.hasOwn(wikis, key) ? wikis[key] : undefined)) as never,
				add: vi.fn() as never,
				remove: ((key: string) => {
					delete wikis[key];
				}) as never,
				isManagementAllowed: () => true,
			},
			wikiCache: { invalidate: vi.fn() as never },
		});
		const { handler, bus } = buildHandler(ctx);
		cleanups.push(() => handler.close());

		const changed: Array<{ error: unknown; count: number | null }> = [];
		const client = new Client(
			{ name: 'listen-stream-test', version: '0.0.0' },
			{
				versionNegotiation: { mode: { pin: '2026-07-28' } },
				listChanged: {
					tools: {
						onChanged: (error, tools) => {
							changed.push({ error, count: tools ? tools.length : null });
						},
					},
				},
			},
		);
		cleanups.push(() => client.close());

		expect(bus.listenerCount).toBe(0);
		await client.connect(clientTransport(handler));
		const caps = client.getServerCapabilities();
		expect(caps?.tools?.listChanged).toBe(false);
		expect(caps?.resources?.listChanged).toBe(false);
		// With nothing advertised to listen for, the client opens no stream and
		// the bus (which the mcp_subscription_streams gauge reads) stays empty.
		expect(client.autoOpenedSubscription).toBeUndefined();
		expect(bus.listenerCount).toBe(0);

		// Tool calls that change the lists still work; clients see the change
		// on their next list request instead of through a pushed event.
		const result = await client.callTool({
			name: 'remove-wiki',
			arguments: { uri: 'mcp://wikis/fr.wikipedia.org' },
		});
		expect(result.isError ?? false).toBe(false);
		expect(changed).toEqual([]);
	});
});
