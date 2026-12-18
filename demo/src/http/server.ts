import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import type { z } from 'zod';

// A tiny HTTP layer. Routes are keyed "METHOD /path/:param". A handler returns what to send as JSON
// (nothing: 204), a Reply for another status, or writes to `res` itself (a stream).

export type Routes = Record<string, (request: { params: Record<string, string>; body: unknown; headers: IncomingHttpHeaders; res: ServerResponse }) => unknown>;

export class Reply {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    this.status = status;
    this.body = body;
  }
}

export class HttpError extends Error {
  readonly status: number;
  readonly details: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** The value, checked against the schema, or a 400 naming each problem. */
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`);
  throw new HttpError(400, 'invalid request', problems);
}

/** 404 when the thing asked for does not exist. */
export function found<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new HttpError(404, `${what} not found`);
  return value;
}

const MAX_BODY_BYTES = 1_000_000;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/** The routes, then the page's files from `webDir` when there is one. */
export function httpServer(routes: Routes, webDir?: string): Server {
  const table = Object.entries(routes).map(([key, handler]) => {
    const [method, path] = key.split(' ') as [string, string];
    const names: string[] = [];
    const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_, name: string) => (names.push(name), '([^/]+)'))}$`);
    return { method, pattern, names, handler };
  });

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    for (const route of table) {
      const match = route.method === method && route.pattern.exec(url.pathname);
      if (!match) continue;
      const params = Object.fromEntries(route.names.map((name, i) => [name, decodeURIComponent(match[i + 1]!)]));
      const body = method === 'POST' || method === 'PUT' ? await readJson(req) : undefined;
      const result = await route.handler({ params, body, headers: req.headers, res });
      if (res.headersSent) return; // the handler streams
      if (result instanceof Reply) return send(res, result.status, result.body);
      return result === undefined ? send(res, 204) : send(res, 200, result);
    }
    if (webDir && (method === 'GET' || method === 'HEAD') && (await serveFile(webDir, url.pathname, res))) return;
    send(res, 404, { error: 'not found' });
  };

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return void res.end();
      if (error instanceof HttpError) return send(res, error.status, { error: error.message, ...(error.details !== undefined && { details: error.details }) });
      if (error instanceof URIError) return send(res, 400, { error: 'malformed URL' });
      console.error(error);
      send(res, 500, { error: 'internal error' });
    });
  });
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) return void res.writeHead(status).end();
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'body is not JSON');
  }
}

/** Serves a file under `root` (a folder's index.html for the folder). False when there is none. */
async function serveFile(root: string, pathname: string, res: ServerResponse): Promise<boolean> {
  const base = resolve(root);
  let file = resolve(join(base, decodeURIComponent(pathname)));
  if (file !== base && !file.startsWith(base + sep)) return false; // no way out of the folder, however the path is spelled
  if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, 'index.html');
  const type = TYPES[extname(file)];
  const content = type ? await readFile(file).catch(() => null) : null;
  if (!content) return false;
  res.writeHead(200, { 'content-type': type!, 'cache-control': 'no-cache' }).end(content);
  return true;
}
