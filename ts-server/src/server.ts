import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

import { SERVER_HOST, SERVER_PORT } from './config.js';
import { BotEngine } from './engine.js';
import { spawnAllWorkers } from './workers/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const distDir = resolve(__dirname, '../../web/dist');

async function main(): Promise<void> {
  const engine = new BotEngine();
  const fastify = Fastify({ logger: false });

  await fastify.register(fastifyWebsocket);

  fastify.get('/api/health', async () => ({
    ok: true,
    uptime_seconds: engine.uptimeSeconds,
  }));

  fastify.get('/api/state', async () => engine.snapshot());

  fastify.register(async (instance) => {
    instance.get('/ws', { websocket: true }, (socket /*, req */) => {
      // @fastify/websocket v10: first parameter is the raw WebSocket directly.
      const queue = engine.subscribe();
      try { socket.send(JSON.stringify(engine.snapshot())); }
      catch { /* swallow */ }

      let alive = true;
      (async () => {
        try {
          while (alive) {
            const ev = await queue.take();
            if (ev.type === 'shutdown') {
              try { socket.send(JSON.stringify(ev)); } catch {}
              try { socket.close(); } catch {}
              break;
            }
            try { socket.send(JSON.stringify(ev)); }
            catch { break; }
          }
        } catch {
          // queue closed
        } finally {
          engine.unsubscribe(queue);
        }
      })();

      socket.on('close', () => { alive = false; });
      socket.on('error', () => { alive = false; });
    });
  });

  if (existsSync(distDir)) {
    await fastify.register(fastifyStatic, {
      root: distDir,
      prefix: '/',
    });
  } else {
    process.stdout.write(
      `[server] ${distDir} not found — skipping static mount. ` +
      `Run \`cd web && npm run build\` (or \`npm run dev\` in another terminal).\n`,
    );
  }

  fastify.addHook('onClose', async () => { await engine.stop(); });

  // Spawn workers before listen — matches FastAPI lifespan pattern.
  await engine.start(spawnAllWorkers);

  await fastify.listen({ host: SERVER_HOST, port: SERVER_PORT });
  process.stdout.write(`[server] listening on http://${SERVER_HOST}:${SERVER_PORT}\n`);

  const shutdown = async () => {
    try { await fastify.close(); }
    finally { process.exit(0); }
  };
  process.on('SIGINT',  shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  process.stderr.write(`[server] fatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
  process.exit(1);
});
