import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { asksOrchestrator } from '../../shared/attention.ts';
import { OPEN_ITEM_STATUSES, projectInput, projectPatch, isRepoSubdir, repoInput, repoPatch } from '../../shared/types.ts';
import { HttpError, intParam, notFound, type Ctx } from './ctx.ts';
import { assertWritable, setDisabled } from '../projectLock.ts';
import { principalName } from '../access.ts';
import { addGithubRepo, addHostedRepo, addLocalRepo, assertNameFree, looksLikePath, mergeNote, ownerName, setPlacement } from '../repos.ts';
import { suggestKey } from '../assistant.ts';

export function projectRoutes(app: FastifyInstance, { store, hub, github, workers, users, bus, hosted, sessions }: Ctx) {
  const project = (key: unknown) => {
    const p = store.projectByKey(String(key));
    if (!p) throw notFound('Project');
    return p;
  };

  app.get('/api/projects', async () =>
    store.projects().map((p) => {
      const sessions = store.sessions({ project_id: p.id, statuses: ['queued', 'running', 'waiting_input', 'idle'] });
      const open = store.items(p.id, { status: OPEN_ITEM_STATUSES });
      return {
        ...p,
        muted: store.isMuted(p.id),
        repos: store.repos(p.id),
        counts: {
          backlog: open.filter((i) => i.type === 'backlog').length,
          bugs: open.filter((i) => i.type === 'bug').length,
          active_sessions: sessions.length,
          running: sessions.filter((s) => s.status === 'running').length,
          queued: sessions.filter((s) => s.status === 'queued').length,
          // a question its orchestrator has does not wait on the owner yet (DISP-164)
          waiting: sessions.filter((s) => (s.status === 'waiting_input' && !asksOrchestrator(s)) || s.status === 'idle').length,
        },
      };
    }),
  );

  app.post('/api/projects', async (req) => {
    const body = (req.body ?? {}) as { key?: unknown; name?: unknown };
    // no key: one from the name, as the assistant picks it (DISP-271)
    const key = body.key ?? (typeof body.name === 'string' && body.name.trim() ? suggestKey(body.name, (k) => !!store.projectByKey(k)) : undefined);
    const input = projectInput.parse({ ...body, key });
    if (store.projectByKey(input.key)) throw new HttpError(409, `Key ${input.key} is taken`);
    const created = store.createProject(input);
    bus.emit({ t: 'project', key: created.key });
    return created;
  });

  app.get('/api/projects/:key', async (req) => {
    const p = project((req.params as { key: string }).key);
    return { ...p, muted: store.isMuted(p.id), repos: store.repos(p.id) };
  });

  app.patch('/api/projects/:key', async (req) => {
    const p = project((req.params as { key: string }).key);
    const patch = projectPatch.extend({ muted: z.boolean().optional() }).parse(req.body);
    const { muted, ...rest } = patch;
    // a disabled project can still be muted; nothing else of it changes
    if (Object.values(rest).some((v) => v !== undefined)) assertWritable(store, p);
    if (rest.github_account && !github.accounts.some((a) => a.name === rest.github_account)) {
      throw new HttpError(400, `Unknown GitHub account "${rest.github_account}" (configured: ${github.accounts.map((a) => a.name).join(', ') || 'none'})`);
    }
    const known = hub.claudeAccounts().map((a) => a.name);
    for (const n of [rest.claude_account, ...(rest.claude_allowed ?? [])]) {
      if (n && known.length && !known.includes(n)) throw new HttpError(400, `Unknown Claude account "${n}" (the worker has: ${known.join(', ')})`);
    }
    const allowed = rest.claude_allowed === undefined ? p.claude_allowed : rest.claude_allowed;
    const def = rest.claude_account === undefined ? p.claude_account : rest.claude_account;
    if (def && allowed?.length && !allowed.includes(def)) throw new HttpError(400, `The default Claude account "${def}" must be one of the allowed accounts`);
    if (rest.worker_id != null && (!workers.get(rest.worker_id) || workers.get(rest.worker_id)!.revoked_at)) throw new HttpError(400, `Unknown worker ${rest.worker_id}`);
    const { neighbours, ...fields } = rest;
    // DISP-126: the projects its sessions may file items into
    const neighbourIds = neighbours?.map((k) => {
      const n = store.projectByKey(k.trim());
      if (!n) throw new HttpError(400, `Unknown project "${k}"`);
      if (n.id === p.id) throw new HttpError(400, `${p.key} cannot be its own neighbour`);
      return n.id;
    });
    if (muted !== undefined) store.setMuted(p.id, muted);
    if (neighbourIds) store.setNeighbours(p.id, neighbourIds);
    const updated = store.updateProject(p.id, fields);
    bus.emit({ t: 'project', key: p.key });
    return { ...updated, muted: store.isMuted(p.id), repos: store.repos(p.id) };
  });

  // read-only (DISP-59): one click each way; who and when are kept on the project
  app.post('/api/projects/:key/disable', async (req) => {
    const p = project((req.params as { key: string }).key);
    const updated = p.disabled ? p : setDisabled({ store, bus, sessions }, p, principalName(req.principal));
    return { ...updated, muted: store.isMuted(p.id), repos: store.repos(p.id) };
  });

  app.post('/api/projects/:key/enable', async (req) => {
    const p = project((req.params as { key: string }).key);
    const updated = p.disabled ? setDisabled({ store, bus, sessions }, p, null) : p;
    return { ...updated, muted: store.isMuted(p.id), repos: store.repos(p.id) };
  });

  app.post('/api/projects/:key/repos', async (req) => {
    const p = project((req.params as { key: string }).key);
    const body = (req.body ?? {}) as { local_path?: string; hosted?: unknown; repo?: unknown };
    // a local folder or a GitHub repo in one field, the way the CLI and the assistant name it (DISP-271)
    if (typeof body.repo === 'string' && !looksLikePath(body.repo)) {
      const input = z.object({ repo: z.string().min(1), default_branch: z.string().min(1).optional(), check_command: z.string().nullable().optional() }).parse(req.body);
      const { repo, info, already } = await addGithubRepo(store, github, sessions.identity?.(req.principal!.user, p) ?? null, p, input.repo, input);
      bus.emit({ t: 'project', key: p.key });
      return { ...repo, already, verified: info.verified, note: info.verified ? null : info.note };
    }
    if (typeof body.repo === 'string') body.local_path = body.repo;
    if (body.hosted) {
      const { hosted: input } = z.object({ hosted: z.object({ name: z.string().min(1), default_branch: z.string().min(1).optional(), import: z.string().optional(), upstream: z.string().optional(), check_command: z.string().nullable().optional() }) }).parse(req.body);
      const repo = await addHostedRepo(store, hosted, github, p, input);
      bus.emit({ t: 'project', key: p.key });
      return repo;
    }
    if (body.local_path) {
      const input = z.object({ local_path: z.string().min(1), default_branch: z.string().optional(), check_command: z.string().nullable().optional(), worker_id: z.number().int().nullable().optional() }).parse(req.body);
      const { repo, info, already } = await addLocalRepo(store, hub, p, input.local_path, input);
      bus.emit({ t: 'project', key: p.key });
      return { ...repo, already, note: mergeNote(info) };
    }
    const input = repoInput.parse(req.body);
    assertNameFree(store, p.id, input.github_name);
    const repo = store.addRepo(p.id, input);
    bus.emit({ t: 'project', key: p.key });
    return repo;
  });

  app.patch('/api/repos/:id', async (req) => {
    const id = intParam((req.params as { id: string }).id);
    const repo = store.repo(id);
    if (!repo) throw notFound('Repo');
    const { upstream, ...patch } = repoPatch.extend({ upstream: z.string().nullable().optional() }).parse(req.body) as ReturnType<typeof repoPatch.parse> & { upstream?: string | null };
    // the new name must be free among the project's other repos (DISP-178)
    if (patch.github_name !== undefined && patch.github_name !== repo.github_name) assertNameFree(store, repo.project_id, patch.github_name, repo.id);
    if (upstream !== undefined) {
      if (repo.kind !== 'hosted') throw new HttpError(400, 'Only a repo hosted by Dispatch has an upstream.');
      const up = upstream ? ownerName(upstream) : null;
      Object.assign(patch, { upstream_owner: up?.owner ?? null, upstream_name: up?.name ?? null });
    }
    if (patch.read_dirs?.length) {
      if (!repo.local_path) throw new HttpError(400, 'Extra readable folders are for local repos only: a GitHub repo has no checkout of yours to read.');
      const bad = patch.read_dirs.find((d) => !isRepoSubdir(d));
      if (bad) throw new HttpError(400, `"${bad}" must be a folder inside the repo, e.g. reference-decks/library-work`);
      patch.read_dirs = [...new Set(patch.read_dirs.map((d) => d.replace(/\/+$/, '')))];
    }
    if (patch.generated_paths?.length) {
      const bad = patch.generated_paths.find((d) => !isRepoSubdir(d));
      if (bad) throw new HttpError(400, `"${bad}" must be a file inside the repo, e.g. backlog.md`);
      patch.generated_paths = [...new Set(patch.generated_paths)];
    }
    if (repo.kind === 'hosted' && patch.default_branch &&patch.default_branch !== repo.default_branch) {
      await hosted.setDefaultBranch(repo, patch.default_branch).catch((e: Error) => { throw new HttpError(400, `The repo has no branch ${patch.default_branch}: ${e.message}`); });
    }
    const updated = store.updateRepo(id, patch);
    bus.emit({ t: 'project', key: store.project(repo.project_id)!.key });
    return updated;
  });

  app.delete('/api/repos/:id', async (req) => {
    const repo = store.repo(intParam((req.params as { id: string }).id));
    if (!repo) throw notFound('Repo');
    store.deleteRepo(repo.id);
    if (repo.kind === 'hosted') await hosted.retire(repo); // the data stays on disk, renamed
    bus.emit({ t: 'project', key: store.project(repo.project_id)!.key });
    return { ok: true };
  });

  /** Copies on a worker are set by the install owner, or by the worker's owner (DISP-63). */
  const mayPlace = (req: FastifyRequest, workerId: number) => {
    const user = req.principal!.user;
    if (users.isOwner(user)) return;
    const w = workers.get(workerId);
    if (!w || w.owner !== user) throw new HttpError(403, `Only the install owner (${users.installOwner}) or the worker's owner can change its copies.`);
  };

  // a local repo's copy on a worker (DISP-45): add one, or change its path there
  app.put('/api/repos/:id/placements/:workerId', async (req) => {
    const params = req.params as { id: string; workerId: string };
    const repo = store.repo(intParam(params.id));
    if (!repo) throw notFound('Repo');
    const workerId = intParam(params.workerId);
    if (!workers.get(workerId) || workers.get(workerId)!.revoked_at) throw new HttpError(400, `Unknown worker ${workerId}`);
    mayPlace(req, workerId);
    const { local_path } = z.object({ local_path: z.string().min(1) }).parse(req.body);
    const { repo: updated, info } = await setPlacement(store, hub, repo, workerId, local_path);
    bus.emit({ t: 'project', key: store.project(repo.project_id)!.key });
    return { ...updated, note: mergeNote(info) };
  });

  app.delete('/api/repos/:id/placements/:workerId', async (req) => {
    const params = req.params as { id: string; workerId: string };
    const repo = store.repo(intParam(params.id));
    if (!repo) throw notFound('Repo');
    mayPlace(req, intParam(params.workerId));
    let updated;
    try {
      updated = store.removePlacement(repo.id, intParam(params.workerId));
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    bus.emit({ t: 'project', key: store.project(repo.project_id)!.key });
    return updated;
  });
}
