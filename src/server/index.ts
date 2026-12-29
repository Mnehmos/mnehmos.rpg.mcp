/**
 * RPG-MCP Server - Dynamic Loader Pattern Implementation
 * 
 * Token reduction: ~50K → ~6-8K (85%+ reduction)
 * 
 * Meta-tools (search_tools, load_tool_schema) enable:
 * - Tool discovery by keyword/category
 * - On-demand schema loading
 */

import { config as loadDotenv } from 'dotenv';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// Load .env BEFORE anything reads process.env (provider keys, agent config, etc.)
//
// IMPORTANT: dotenv's default behavior is to read `.env` relative to
// process.cwd(). MCP hosts almost universally spawn server binaries with
// the host's cwd, not the project root — so a vanilla `loadDotenv()` would
// silently load nothing and the operator gets the misleading
// "Provider 'X' is not configured" error even when their .env is correct.
//
// Anchor the lookup to this file's location instead. dist/server/index.js
// and src/server/index.ts both resolve `../../.env` to the project root.
// We also keep a fallback to the cwd-relative load for non-standard layouts
// (custom builds, alternate config paths).
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const envFromFile = resolve(__dirname, '..', '..', '.env');
const envFromCwd = resolve(process.cwd(), '.env');

// CRITICAL: pass quiet:true. dotenv v17 ships a startup banner like
//   "◇ injected env (1) from .env // tip: ⌘ override existing { override: true }"
// that writes to STDOUT. For an MCP server using stdio transport, anything on
// STDOUT that isn't a JSON-RPC message causes the client's transport to throw
// "Unexpected token '◇'... is not valid JSON" and the connection breaks before
// the first proper message can be exchanged. quiet:true suppresses the banner.
let envLoadedFrom: string | null = null;
if (existsSync(envFromFile)) {
  loadDotenv({ path: envFromFile, quiet: true });
  envLoadedFrom = envFromFile;
} else if (existsSync(envFromCwd)) {
  loadDotenv({ path: envFromCwd, quiet: true });
  envLoadedFrom = envFromCwd;
} else {
  // dotenv is silent if the file is missing — explicit no-op here for clarity.
  envLoadedFrom = null;
}

// Meta-tools and registry
import { MetaTools, handleSearchTools, handleLoadToolSchema } from './meta-tools.js';
import { buildConsolidatedRegistry } from './consolidated-registry.js';
import { atomicHandler, serializedHandler } from './types.js';
// MINIMAL_SCHEMA removed - must pass actual schema for MCP SDK to pass arguments

// PubSub and utilities
import { PubSub } from '../engine/pubsub.js';
import { registerEventInboxBridge, registerEventTools } from './events.js';
import { AuditLogger } from './audit.js';
import { withSession } from './types.js';
import { closeDb, campaignDbPath, assertNoLegacyDatabase, useSingleUserDatabase } from '../storage/index.js';
import { setWorldPubSub } from './tools.js';
import { setCombatPubSub } from './handlers/combat-handlers.js';

// Agent runtime
import { ProviderFactory } from '../agent/provider/factory.js';
import { schemaShape } from './schema-shape.js';
import { restrictedCombat, restrictedDescription, restrictedInput } from './restricted-combat.js';
import { createShutdown } from './shutdown.js';

/**
 * Setup graceful shutdown handlers to ensure database is properly closed.
 */
function setupShutdownHandlers(): void {
  const shutdown = createShutdown({ close: closeDb, exit: (code) => process.exit(code) });

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));

  if (process.platform === 'win32') {
    process.on('SIGBREAK', () => shutdown('SIGBREAK'));
  }

  process.on('uncaughtException', (error) => {
    console.error('[Server] Uncaught exception:', error);
    shutdown('uncaughtException', { crashed: true });
  });

  process.on('unhandledRejection', (reason) => {
    console.error('[Server] Unhandled rejection:', reason);
    shutdown('unhandledRejection', { crashed: true });
  });

  process.on('exit', (code) => {
    if (!shutdown.started()) {
      console.error(`[Server] Process exiting with code ${code}`);
      closeDb();
    }
  });
}

/**
 * Builds a fresh McpServer with every tool registered. Cheap (no I/O) —
 * safe to call once for the long-lived stdio/tcp/unix/websocket transports,
 * or per-request for the stateless HTTP transport, which requires a new
 * McpServer + StreamableHTTPServerTransport pair per request (the SDK
 * throws "Stateless transport cannot be reused across requests" otherwise).
 * `pubsub` and `auditLogger` are app-level singletons shared across calls —
 * only the protocol-level McpServer/tool-registration wrapper is rebuilt.
 */
let registrationLogged = false;

function buildServer(
  pubsub: PubSub,
  auditLogger: AuditLogger,
  options: { liveNotifications?: boolean } = {}
): McpServer {
  const server = new McpServer({
    name: 'rpg-mcp',
    version: '1.0.3'
  });

  const locked = process.env.RPG_LOCKED_ENCOUNTER;
  if (locked === undefined && process.env.RPG_LOCKED_ACTORS !== undefined)
    throw new Error('RPG_LOCKED_ACTORS requires RPG_LOCKED_ENCOUNTER');
  if (locked !== undefined) {
    const play = withSession(restrictedInput, restrictedCombat(locked, process.env.RPG_LOCKED_ACTORS));
    server.tool('combat_play', restrictedDescription, restrictedInput.shape,
      serializedHandler(auditLogger.wrapHandler('combat_play', atomicHandler(play))));
    return server;
  }

  registerEventTools(server, pubsub, { liveNotifications: options.liveNotifications });

  server.tool(
    MetaTools.SEARCH_TOOLS.name,
    MetaTools.SEARCH_TOOLS.description,
    MetaTools.SEARCH_TOOLS.inputSchema.extend({ sessionId: z.string().optional() }).shape,
    auditLogger.wrapHandler(MetaTools.SEARCH_TOOLS.name, withSession(MetaTools.SEARCH_TOOLS.inputSchema, handleSearchTools))
  );

  server.tool(
    MetaTools.LOAD_TOOL_SCHEMA.name,
    MetaTools.LOAD_TOOL_SCHEMA.description,
    MetaTools.LOAD_TOOL_SCHEMA.inputSchema.extend({ sessionId: z.string().optional() }).shape,
    auditLogger.wrapHandler(MetaTools.LOAD_TOOL_SCHEMA.name, withSession(MetaTools.LOAD_TOOL_SCHEMA.inputSchema, handleLoadToolSchema))
  );

  const registry = buildConsolidatedRegistry();
  const toolCount = Object.keys(registry).length;
  const sessionIdSchema = z.object({ sessionId: z.string().optional() });

  for (const [toolName, entry] of Object.entries(registry)) {
    // Handle all Zod schema types (object, omit, pick, etc.)
    // .extend() only works on z.object(), so we use .and() which works universally
    let extendedSchema: any;
    if (typeof entry.schema.extend === 'function') {
      // Standard z.object() - use .extend() for best performance
      extendedSchema = entry.schema.extend({ sessionId: z.string().optional() });
    } else if (typeof entry.schema.and === 'function') {
      // .omit(), .pick(), or other transformed schemas - use .and()
      extendedSchema = entry.schema.and(sessionIdSchema);
    } else {
      // Fallback: wrap in intersection
      extendedSchema = z.intersection(entry.schema, sessionIdSchema);
    }

    server.tool(
      toolName,
      entry.metadata.description,
      schemaShape(extendedSchema),
      // All or nothing: the call runs in one transaction (atomic) and rolls
      // back entirely if it throws or returns isError. The lock (serialized)
      // wraps the audit write too, so the audit row for this call can never
      // land inside some other call's open transaction.
      serializedHandler(
        auditLogger.wrapHandler(
          toolName,
          atomicHandler(withSession(entry.schema, entry.handler as any))
        )
      )
    );
  }

  // The HTTP transport builds a server per request; say this once, not per call.
  if (!registrationLogged) {
    registrationLogged = true;
    console.error(`[Server] Registered ${toolCount} tools with minimal schemas`);
    console.error(`[Server] Meta-tools: search_tools, load_tool_schema`);
  }

  return server;
}

async function main() {
  setupShutdownHandlers();

  // =========================================================================
  // AGENT RUNTIME: wire LLM providers + repos behind getAgentRuntime()
  // =========================================================================
  try {
    // Deliberately no setAgentRuntime() here any more. Runtime deps bind eight
    // repositories to a single database, and under per-campaign databases the
    // right one is not known until a request arrives with a verified tenant.
    // agent_manage and combat_manage already build the runtime lazily from the
    // request's own database, which is now the only correct place to do it.
    // Provider initialization stays at boot: it is genuinely process-wide, and
    // surfacing misconfiguration early is worth keeping.
    const providerFactory = new ProviderFactory();
    const providers = providerFactory.initialize();

    // Diagnostic: print enough to self-diagnose the "Provider not configured"
    // error class without ever printing key values. The MCP-host-spawned-with-
    // wrong-cwd trap is universal; surfacing the resolved .env path makes it
    // obvious in 5 seconds.
    console.error('[Agent] Runtime initialized:');
    console.error(`[Agent]   .env loaded from: ${envLoadedFrom ?? '(none found — relying on ambient env)'}`);
    console.error(`[Agent]   process cwd:      ${process.cwd()}`);
    if (providers.length > 0) {
      console.error(`[Agent]   providers ready:  ${providers.join(', ')}`);
    } else {
      console.error('[Agent]   providers ready:  (none — set OPENAI_API_KEY and/or OPENROUTER_API_KEY)');
      // Show which key names exist in the process env (presence only, never values)
      const visibleKeys = ['OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_ORGANIZATION', 'OPENROUTER_REFERER']
        .filter(k => process.env[k] !== undefined);
      console.error(`[Agent]   env keys visible: ${visibleKeys.length > 0 ? visibleKeys.join(', ') : '(none of the expected keys)'}`);
    }
  } catch (err) {
    console.error(`[Server] Failed to initialize agent runtime: ${(err as Error).message}`);
  }

  // App-level singletons shared across every McpServer instance buildServer() creates.
  const pubsub = new PubSub();
  setWorldPubSub(pubsub);
  setCombatPubSub(pubsub);
  registerEventInboxBridge(pubsub);
  const auditLogger = new AuditLogger();

  // =========================================================================
  // TRANSPORT SETUP
  // =========================================================================
  
  const args = process.argv.slice(2);
  const transportType = args.includes('--tcp') ? 'tcp'
    : (args.includes('--unix') || args.includes('--socket')) ? 'unix'
    : (args.includes('--ws') || args.includes('--websocket')) ? 'websocket'
    : (args.includes('--http') || process.env.PORT) ? 'http'
    : 'stdio';

  const getArgValue = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index !== -1 ? args[index + 1] : undefined;
  };
  // Only the HTTP transport is multi-tenant; it establishes a verified tenant
  // per request. Every other transport serves one local operator, so it opens a
  // single database up front. Without this, getDb() would find no tenant and
  // every storage tool would fail for local users of the npm package, the
  // standalone binaries, and MCP client configs.
  //
  // The legacy-database assertion is likewise HTTP-only: for a hosted server a
  // pre-split file means an incomplete cutover, but in single-user mode that
  // same file is simply the operator's database.
  if (transportType === 'http') {
    assertNoLegacyDatabase();
    console.error(`[Server] Campaign databases: ${campaignDbPath('<campaign-id>')}`);
  } else {
    useSingleUserDatabase(getArgValue('--db-path'));
  }

  const networkHost = getArgValue('--host') || '127.0.0.1';
  const transportToken = getArgValue('--transport-token') || process.env.RPG_MCP_TRANSPORT_TOKEN;
  const maxMessageBytes = parseInt(getArgValue('--max-message-bytes') || '1048576', 10);

  if ((transportType === 'tcp' || transportType === 'websocket') &&
    networkHost !== '127.0.0.1' &&
    networkHost !== 'localhost' &&
    !transportToken) {
    console.error('[Server] WARNING: network transport is not bound to loopback and no transport token is configured.');
  }

  if (transportType === 'tcp') {
    const { TCPServerTransport } = await import('./transport/tcp.js');
    const port = getArgValue('--port') ? parseInt(getArgValue('--port')!, 10) : 3000;

    const server = buildServer(pubsub, auditLogger);
    const transport = new TCPServerTransport(port, {
      host: networkHost,
      authToken: transportToken,
      maxMessageBytes
    });
    await server.connect(transport);
    console.error(`RPG MCP Server running on TCP ${networkHost}:${port}`);
  } else if (transportType === 'unix') {
    const { UnixServerTransport } = await import('./transport/unix.js');
    let socketPath = '';
    const unixIndex = args.indexOf('--unix');
    const socketIndex = args.indexOf('--socket');

    if (unixIndex !== -1 && args[unixIndex + 1]) {
      socketPath = args[unixIndex + 1];
    } else if (socketIndex !== -1 && args[socketIndex + 1]) {
      socketPath = args[socketIndex + 1];
    }

    if (!socketPath) {
      socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\rpg-mcp' : '/tmp/rpg-mcp.sock';
    }

    const server = buildServer(pubsub, auditLogger);
    const transport = new UnixServerTransport(socketPath, { maxMessageBytes });
    await server.connect(transport);
    console.error(`RPG MCP Server running on Unix socket ${socketPath}`);
  } else if (transportType === 'websocket') {
    const { WebSocketServerTransport } = await import('./transport/websocket.js');
    const port = getArgValue('--port') ? parseInt(getArgValue('--port')!, 10) : 3001;

    const server = buildServer(pubsub, auditLogger);
    const transport = new WebSocketServerTransport(port, {
      host: networkHost,
      authToken: transportToken,
      maxMessageBytes
    });
    await server.connect(transport);
    console.error(`RPG MCP Server running on WebSocket ${networkHost}:${port}`);
  } else if (transportType === 'http') {
    const { startHttpServerTransport } = await import('./transport/http.js');
    const port = getArgValue('--port') ? parseInt(getArgValue('--port')!, 10) : parseInt(process.env.PORT || '3000', 10);

    // '::' binds dual-stack (IPv6 + IPv4). Required for Railway private
    // networking, which is IPv6-only — see transport/http.ts.
    const httpHost = getArgValue('--host') || '::';
    // Each request gets its own server and transport, closed when the response
    // ends. Nothing can be pushed to the caller afterwards, so live event
    // subscriptions are off here; poll_events is the durable equivalent.
    await startHttpServerTransport(() => buildServer(pubsub, auditLogger, { liveNotifications: false }), port, {
      host: httpHost,
      authToken: transportToken,
      maxBodyBytes: maxMessageBytes,
    });
    console.error(`RPG MCP Server running on HTTP ${httpHost}:${port} (POST /mcp, GET /health)`);
  } else {
    const server = buildServer(pubsub, auditLogger);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('RPG MCP Server running on stdio');
  }
}

main().catch((error) => {
  console.error('Server error:', error);
  process.exit(1);
});
