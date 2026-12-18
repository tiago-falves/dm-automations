import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { migrate, openDatabase } from './adapters/postgres.ts';
import { Simulation } from './demo/simulation.ts';
import { productRoutes, simRoutes } from './http/routes.ts';
import { httpServer } from './http/server.ts';

// `npm start`: the engine on Postgres, a simulated Instagram, the API and the demo page on one port.

const PORT = Number(process.env.PORT ?? 3000);
const WEB = fileURLToPath(new URL('../web', import.meta.url));

const database = await openDatabase();
await migrate(database.pool);
const sim = new Simulation(database.pool);
await sim.reset();

const server = httpServer({ ...productRoutes(() => sim.world), ...simRoutes(sim) }, existsSync(WEB) ? WEB : undefined);
server.listen(PORT, () => console.log(`Comment-to-DM demo running at http://localhost:${PORT}`));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections(); // the page's event stream would otherwise hold the server open
  await sim.close();
  await database.close();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
