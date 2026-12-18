import { BUDGETS } from '../core/delivery.ts';
import type { Graph } from '../core/graph.ts';
import { keywordClash, maxRunTimeMs, validate, type Issue } from '../core/validate.ts';
import { endRun, graphOf, lockContact, OPEN, runById, runsWhere, transaction, type Context, type Engine } from './engine.ts';
import { breaker } from './sender.ts';

// What the owner does: connect an account, create, publish, pause and resume automations.

export interface AutomationView {
  id: number;
  accountId: number;
  name: string;
  description: string | null;
  status: 'draft' | 'live' | 'paused' | 'stopped';
  version: number | null;
  graph: Graph; // the live version's graph, or the draft's
}

export function accounts(engine: Engine) {
  return {
    /** Creates the account with a full send budget of each kind. */
    connect: (platform: 'instagram' | 'facebook') =>
      transaction(engine, async (ctx) => {
        const { id } = (await ctx.row<{ id: number }>('insert into social_accounts (platform) values ($1) returning id', [platform]))!;
        for (const [kind, budget] of Object.entries(BUDGETS)) {
          await ctx.changed(
            `insert into send_budgets (account_id, kind, per_hour, burst, tokens, refilled_at) values ($1, $2, $3, $4, $4, $5)`,
            [id, kind, budget.perHour, budget.burst, ctx.now],
          );
        }
        return id;
      }),

    /** The customer reconnected: close the account's breaker so held sends go out. */
    reconnect: (accountId: number) =>
      transaction(engine, async (ctx) => {
        const closed = await ctx.changed(
          `update social_accounts set breaker_open_until = null, breaker_reason = null where id = $1 and breaker_open_until is not null`,
          [accountId],
        );
        if (closed) ctx.note({ kind: 'breaker_closed', accountId });
      }),

    breaker: (accountId: number) => breaker(engine.sql, accountId, engine.clock.now()),
  };
}

export function automations(engine: Engine) {
  const setStatus = (ctx: Context, id: number, from: string[], to: string) =>
    ctx.changed(`update automations set status = $3, live_since = case when $3 = 'live' then $4::timestamptz else live_since end
                  where id = $1 and status = any($2)`, [id, from, to, ctx.now]);

  return {
    /** Creates the automation and publishes v1 in one transaction: an automation that fails the checks is not created. */
    create: ({ accountId, name, description = null, graph }: { accountId: number; name: string; description?: string | null; graph: Graph }, by: string) =>
      transaction(engine, async (ctx): Promise<{ id: number; version: number } | { issues: Issue[] }> => {
        const issues = await publishChecks(ctx, accountId, 0, graph);
        if (issues.length > 0) return { issues };
        const { id } = (await ctx.row<{ id: number }>(
          'insert into automations (account_id, name, description, draft_graph, created_at) values ($1, $2, $3, $4, $5) returning id',
          [accountId, name, description, graph, ctx.now],
        ))!;
        return { id, ...(await goLive(ctx, { id, accountId, name, status: 'draft', liveSince: null }, graph, by)) };
      }),

    /** Validate, save an immutable version, make it live. Optionally replaces the draft graph first. */
    publish: (id: number, by: string, graph?: Graph) =>
      transaction(engine, async (ctx): Promise<{ version: number } | { issues: Issue[] }> => {
        const automation = await ctx.row<Live & { draftGraph: Graph }>(
          `select id, account_id as "accountId", name, status, live_since as "liveSince", draft_graph as "draftGraph" from automations where id = $1`,
          [id],
        );
        if (!automation) throw new Error(`automation ${id} does not exist`);
        if (graph) await ctx.changed('update automations set draft_graph = $2 where id = $1', [id, graph]);
        const draft = graph ?? automation.draftGraph;
        const issues = await publishChecks(ctx, automation.accountId, id, draft);
        return issues.length > 0 ? { issues } : goLive(ctx, automation, draft, by);
      }),

    // Pause freezes sending and starting: no new runs, nothing sent. Replies are kept and runs keep their place.
    pause: (id: number) =>
      transaction(engine, async (ctx) => {
        if (await setStatus(ctx, id, ['live'], 'paused')) ctx.note({ kind: 'automation_paused', detail: { automationId: id } });
      }),

    // Comments made during the pause start nothing: live_since moves to now.
    resume: (id: number) =>
      transaction(engine, async (ctx) => {
        if (await setStatus(ctx, id, ['paused'], 'live')) ctx.note({ kind: 'automation_resumed', detail: { automationId: id } });
      }),

    get: (id: number) =>
      engine.sql.row<AutomationView>(
        `select a.id, a.account_id as "accountId", a.name, a.description, a.status, v.version_no as version, coalesce(v.graph, a.draft_graph) as graph
           from automations a left join automation_versions v on v.id = a.published_version_id
          where a.id = $1`,
        [id],
      ),

    /** The account's automations, oldest first, with the keywords of each one's trigger. */
    list: (accountId: number) =>
      engine.sql.rows<{ id: number; name: string; description: string | null; status: AutomationView['status']; keywords: string[] }>(
        `select a.id, a.name, a.description, a.status, coalesce(g.graph->'nodes'->(g.graph->>'start')->'config'->'keywords', '[]') as keywords
           from automations a left join automation_versions v on v.id = a.published_version_id,
                lateral (select coalesce(v.graph, a.draft_graph) as graph) g
          where a.account_id = $1 order by a.id`,
        [accountId],
      ),

    /** One published version, so a run can be shown on the graph it follows after later edits. */
    version: (id: number, version: number) =>
      engine.sql.row<{ automationId: number; version: number; graph: Graph }>(
        `select automation_id as "automationId", version_no as version, graph from automation_versions where automation_id = $1 and version_no = $2`,
        [id, version],
      ),
  };
}

interface Live {
  id: number;
  accountId: number;
  name: string;
  status: string;
  liveSince: Date | null;
}

/** The validator, then keyword clashes, under the account lock: two publishes with overlapping keywords never both pass. */
async function publishChecks(ctx: Context, accountId: number, id: number, graph: Graph): Promise<Issue[]> {
  await ctx.row('select 1 from social_accounts where id = $1 for update', [accountId]);
  const issues = validate(graph, ctx.engine.blocks);
  return issues.length > 0 ? issues : keywordClashes(ctx, id, accountId, graph);
}

/** Saves an immutable version and makes it live. Open runs stay on the version they started with; only new comments use this one. */
async function goLive(ctx: Context, automation: Live, graph: Graph, by: string): Promise<{ version: number }> {
  const version = (await ctx.row<{ id: number; version: number }>(
    `insert into automation_versions (automation_id, version_no, graph, max_run_time, created_by, created_at)
     select $1, coalesce(max(version_no), 0) + 1, $2, make_interval(secs => $3::float8 / 1000), $4, $5
       from automation_versions where automation_id = $1
     returning id, version_no as version`,
    [automation.id, graph, maxRunTimeMs(graph), by, ctx.now],
  ))!;
  const liveSince = automation.status === 'live' ? automation.liveSince : ctx.now;
  await ctx.changed(`update automations set status = 'live', published_version_id = $2, live_since = $3 where id = $1`, [automation.id, version.id, liveSince]);
  ctx.note({ kind: 'automation_published', accountId: automation.accountId, detail: { automationId: automation.id, name: automation.name, version: version.version } });
  return { version: version.version };
}

/** Two live (or paused) automations on one account must never both match a comment. */
async function keywordClashes(ctx: Context, id: number, accountId: number, graph: Graph): Promise<Issue[]> {
  const others = await ctx.rows<{ id: number; name: string; versionId: number }>(
    `select id, name, published_version_id as "versionId" from automations where account_id = $1 and status in ('live', 'paused') and id <> $2 order by id`,
    [accountId, id],
  );
  const issues: Issue[] = [];
  for (const other of others) {
    const keyword = keywordClash(graph, await graphOf(ctx, other.versionId));
    if (keyword) issues.push({ nodeId: graph.start, message: `"${keyword}" is already a keyword of "${other.name}"` });
  }
  return issues;
}
