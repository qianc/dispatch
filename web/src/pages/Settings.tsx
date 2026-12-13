import { OrchestratorDefaults } from '../components/orchestration.tsx';
import { ModelDefaultsSection } from '../components/modelDefaults.tsx';
import { UpdatesSection } from '../components/updates.tsx';
import { NoticeLogSection } from '../components/noticeLog.tsx';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, type Me, type MyGithub } from '../api.ts';
import { useAccounts } from '../accounts.ts';
import { Page } from '../components/Layout.tsx';
import { Button, Card, Chip, ErrorText, Field, Section, Segmented, cx, inputCls } from '../components/ui.tsx';
import { useWorkers, type WorkerRow } from '../workers.ts';
import { SignInSteps } from '../components/signIn.tsx';
import { loginCommand, type ClaudeAccountInfo } from '../../../src/shared/accounts.ts';
import { getTheme, setTheme, type Theme } from '../theme.ts';
import { currentSubscription, disablePush, enablePush, pushSupported } from '../push.ts';

export function Settings() {
  const qc = useQueryClient();
  const { data: me } = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/me') });
  const { data: settings } = useSettings(me);
  const [subscribed, setSubscribed] = useState<boolean | null>(null);
  useEffect(() => { currentSubscription().then((s) => setSubscribed(!!s)).catch(() => setSubscribed(false)); }, []);
  const toggle = useMutation({
    mutationFn: async () => (subscribed ? disablePush() : enablePush(me!.vapid_public_key)),
    onSuccess: () => {
      void currentSubscription().then((s) => setSubscribed(!!s));
      void qc.invalidateQueries({ queryKey: ['push-devices'] });
    },
  });
  const test = useMutation({ mutationFn: () => api.post<{ subscriptions: number }>('/push/test') });
  const { data: devices, refetch: refetchDevices } = useQuery({ queryKey: ['push-devices'], queryFn: () => api.get<{ count: number }>('/push/devices') });
  const keepOnly = useMutation({
    mutationFn: async () => {
      const sub = await currentSubscription();
      if (!sub) throw new Error('Notifications are not on for this device.');
      return api.post<{ removed: number }>('/push/keep-only', { endpoint: sub.endpoint });
    },
    onSuccess: () => refetchDevices(),
  });
  const logout = useMutation({ mutationFn: () => api.post('/logout'), onSuccess: () => qc.invalidateQueries() });
  const standalone = window.matchMedia('(display-mode: standalone)').matches;

  return (
    <Page title="Settings" wide>
      {/* desktop: sections flow into two columns */}
      <div className="lg:columns-2 lg:gap-0">
      <AppearanceSection />
      <Section title="Notifications">
        <Card className="p-3 space-y-2">
          {!pushSupported() ? (
            <p className="text-sm text-muted">
              Push is not available in this browser.{!standalone && ' On iPhone: Share → Add to Home Screen, then open Dispatch from the home screen.'}
            </p>
          ) : (
            <>
              <p className="text-sm text-muted">Get a push when Claude asks a question, needs a plan approved, finishes a turn, or opens a PR.</p>
              <Button variant={subscribed ? 'secondary' : 'primary'} className="w-full" disabled={subscribed === null || toggle.isPending || !me} onClick={() => toggle.mutate()}>
                {subscribed ? 'Turn off on this device' : 'Turn on for this device'}
              </Button>
              {subscribed && <Button className="w-full" onClick={() => test.mutate()} disabled={test.isPending}>Send test notification</Button>}
              {test.data && <p className="text-[12px] text-faint">Sent to {test.data.subscriptions} device(s).</p>}
              {subscribed && devices && devices.count > 1 && (
                <div className="rounded-lg border border-line p-2.5 text-[13px] text-muted space-y-2">
                  <p>{devices.count} devices get notifications. If you removed and added the app again, the old installs still count, and you can get the same notice more than once.</p>
                  <Button small className="w-full" disabled={keepOnly.isPending} onClick={() => keepOnly.mutate()}>Turn off other devices</Button>
                </div>
              )}
              {keepOnly.data && <p className="text-[12px] text-faint">Turned off {keepOnly.data.removed} other device(s).</p>}
              <ErrorText error={toggle.error ?? test.error ?? keepOnly.error} />
            </>
          )}
        </Card>
      </Section>
      <NoticeLogSection />
      <YourGithubSection me={me} />
      {me?.is_owner && <ServerGithubSection />}
      <WorkersSection me={me} />
      {me?.is_owner && <UpdatesSection />}
      <ModelDefaultsSection owner={!!me?.is_owner} />
      <Section title="Orchestrator"><OrchestratorDefaults /></Section>
      <AccessSection me={me} />
      <DevicesSection />
      {me?.password_login && <LoginsSection />}
      <Section title="Status">
        <Card className="p-3 text-sm text-muted space-y-1">
          <div>Sign-in: {me?.auth_mode === 'proxy' ? `through the proxy${me?.user ? `, as ${me.user}` : ''}` : me?.auth_mode === 'off' ? 'off (testing)' : 'password'}</div>
          {me?.install_owner && <div>Install owner: {me.install_owner}{me.is_owner ? ' (you)' : ''}</div>}
          {settings && <div>Shared GitHub token: {settings.github ? 'configured' : 'missing (PR sync and merge are off)'}</div>}
          {me?.secret_key_file && (
            <div className="text-wait">GitHub tokens are encrypted with a key Dispatch generated at <code className="break-all">{me.secret_key_file}</code>. Set DISPATCH_SECRET_KEY to keep it apart from the data.</div>
          )}
          <div>Installed as app: {standalone ? 'yes' : 'no'}</div>
          <div>Build: {__BUILD__} UTC</div>
        </Card>
      </Section>
      {!me?.auth_disabled && (
        <div className="px-3 mt-6"><Button variant="danger" className="w-full" onClick={() => logout.mutate()}>Sign out</Button></div>
      )}
      </div>
    </Page>
  );
}

function AppearanceSection() {
  const [theme, set] = useState<Theme>(getTheme);
  return (
    <Section title="Appearance">
      <div className="mx-3">
        <Segmented<Theme>
          value={theme}
          onChange={(t) => { setTheme(t); set(t); }}
          options={[{ value: 'auto', label: 'Auto' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]}
        />
        <p className="text-[12px] text-faint mt-1">Auto follows the device setting. Saved on this device.</p>
      </div>
    </Section>
  );
}

/** Install settings: only the install owner may read them (the route is the owner's). */
const useSettings = (me: Me | undefined) =>
  useQuery({ queryKey: ['settings'], queryFn: () => api.get<{ github: boolean; legacy_token: boolean; auth_mode: string }>('/settings'), enabled: !!me?.is_owner });

/** ?github=connected or ?github_error=… from the GitHub sign-in, once. */
function useGithubReturn() {
  const [msg] = useState(() => {
    const q = new URLSearchParams(location.search);
    return { connected: q.get('github') === 'connected', error: q.get('github_error') };
  });
  useEffect(() => {
    if (!msg.connected && !msg.error) return;
    const q = new URLSearchParams(location.search);
    q.delete('github');
    q.delete('github_error');
    const rest = q.toString();
    history.replaceState(history.state, '', `${location.pathname}${rest ? `?${rest}` : ''}${location.hash}`);
    document.getElementById('your-github')?.scrollIntoView();
  }, [msg]);
  return msg;
}

/** The signed-in person's own GitHub: their sessions commit, push and open PRs as this account. */
function YourGithubSection({ me }: { me: Me | undefined }) {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['me-github'], queryFn: () => api.get<MyGithub>('/me/github'), enabled: !!me?.authed });
  const [token, setToken] = useState('');
  const back = useGithubReturn();
  const done = (r: MyGithub) => { qc.setQueryData(['me-github'], r); setToken(''); };
  const paste = useMutation({ mutationFn: () => api.put<MyGithub>('/me/github', { token }), onSuccess: done });
  const disconnect = useMutation({ mutationFn: () => api.del<MyGithub>('/me/github'), onSuccess: done });
  if (!data) return null;
  return (
    <Section title="Your GitHub" id="your-github">
      {back.connected && data.connected && <p role="status" className="mx-4 mb-1.5 text-[13px] text-ok">GitHub connected.</p>}
      {back.error && <p role="alert" className="mx-4 mb-1.5 text-[13px] text-bad">GitHub was not connected: {back.error}</p>}
      <Card>
        {data.connected ? (
          <div className="px-3 py-2.5">
            <div className="flex items-center gap-2">
              <span className="flex-1 font-medium truncate">@{data.login}</span>
              <Chip tone={data.last_error ? 'bad' : 'ok'}>{data.last_error ? 'connect again' : data.kind === 'oauth' ? 'connected with GitHub' : 'pasted token'}</Chip>
              <Button small variant="ghost" disabled={disconnect.isPending} onClick={() => confirm('Disconnect your GitHub account? Your new sessions cannot use GitHub until you connect again.') && disconnect.mutate()}>Disconnect</Button>
            </div>
            <div className="text-[12px] text-muted">Commits as {data.git_name} · {data.git_email}</div>
            {data.last_error && <p className="text-[12px] text-bad mt-1">{data.last_error}</p>}
          </div>
        ) : (
          <p className="px-3 py-2.5 text-[13px] text-muted">
            Not connected. Your sessions commit, push and open pull requests as your own GitHub account.
          </p>
        )}
      </Card>
      {(!data.connected || data.last_error) && (
        <div className="mx-3 mt-3 rounded-xl border border-line bg-panel p-3 space-y-3">
          {data.oauth_available && (
            <a href="/api/github/oauth/start?to=/settings" className="inline-flex w-full items-center justify-center h-10 px-3.5 rounded-lg font-medium text-[15px] bg-accent-strong text-on-accent hover:brightness-110 active:brightness-95">Connect with GitHub</a>
          )}
          <form onSubmit={(e) => { e.preventDefault(); paste.mutate(); }}>
            <Field label={data.oauth_available ? 'Or paste a token' : 'Paste a token'} hint='A classic token with the "repo" scope, or a fine-grained token with access to your repositories. Dispatch keeps it encrypted and never shows it again.'>
              <input type="password" autoComplete="off" className={inputCls} value={token} onChange={(e) => setToken(e.target.value)} placeholder="ghp_… or github_pat_…" />
            </Field>
            <ErrorText error={paste.error} />
            <Button variant={data.oauth_available ? 'secondary' : 'primary'} className="w-full" disabled={!token.trim() || paste.isPending}>{paste.isPending ? 'Checking…' : 'Save token'}</Button>
          </form>
        </div>
      )}
      <ErrorText error={disconnect.error} />
      {data.uses_env_when_unconnected && (
        <p className="mx-4 mt-1.5 text-[12px] text-muted">
          Without a connection your actions use the server's GitHub accounts. Projects with a GitHub account set keep using that account.
        </p>
      )}
    </Section>
  );
}

/** The server's own GitHub access (the install owner's): it follows PRs and merges. Workers clone and push with theirs. */
function ServerGithubSection() {
  const { data } = useAccounts();
  if (!data) return null;
  return (
    <Section title="GitHub (shared, from env)">
      <Card>
        {data.github.map((a) => (
          <div key={a.name} className="px-3 py-2.5 border-b border-line last:border-b-0">
            <div className="flex items-center gap-2">
              <span className="flex-1 font-medium">{a.name}</span>
              <Chip tone={a.login ? 'ok' : 'bad'}>{a.login ? `@${a.login}` : 'token not working'}</Chip>
            </div>
            <div className="text-[12px] text-muted">{[a.git_name, a.git_email].filter(Boolean).join(' · ') || 'commits use the worker default identity'}</div>
          </div>
        ))}
        {!data.github.length && <p className="p-3 text-[13px] text-muted">No GitHub account configured (GITHUB_ACCOUNTS or GITHUB_TOKEN).</p>}
      </Card>
      <p className="mx-4 mt-1.5 text-[12px] text-muted">The server uses this to follow PRs and merge them. Each worker clones and pushes with its own GitHub access, listed under Workers.</p>
    </Section>
  );
}

interface ApiTokenRow { id: number; name: string; prefix: string; scopes: string[]; created_at: string; expires_at: string | null; last_used_at: string | null; revoked_at: string | null; changes: { user: string | null; from: string[]; to: string[]; at: string }[] }
interface DeviceRow { id: number; name: string; user: string; created_at: string; expires_at: string; last_used_at: string | null }
interface GrantRow { id: number; client_name: string; scopes: string[]; created_at: string; last_used_at: string | null; refresh_expires_at: string }
interface LoginRow { id: number; name: string; created_at: string; expires_at: string; last_used_at: string | null; current: boolean }

const SCOPE_INFO: Record<string, string> = {
  tracker: 'Items, comments, sources, images',
  read: 'Read only',
  sessions: 'Start and steer agents, merge',
  admin: 'Projects, repos, settings',
};
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : 'never');

/** One Claude account on a worker: signed in or not, the steps to sign it in, and Retry to check (DISP-60). */
function ClaudeAccountRow({ w, a }: { w: WorkerRow; a: ClaudeAccountInfo }) {
  const qc = useQueryClient();
  const check = useMutation({
    mutationFn: () => api.post<ClaudeAccountInfo>(`/workers/${w.id}/claude-accounts/${encodeURIComponent(a.name)}/check`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workers'] }),
  });
  const now = check.data ?? a;
  const out = now.logged_in === false;
  const tokenKind = a.kind === 'oauth_token' || a.kind === 'api_key';
  return (
    <div className="px-2.5 py-1.5">
      <div className="flex items-center gap-2 text-[13px]">
        <span className="text-muted shrink-0">Claude</span>
        <span className="flex-1 min-w-0 truncate">{a.label}</span>
        <Chip tone={out ? 'bad' : now.logged_in ? 'ok' : 'neutral'}>{out ? 'needs sign-in' : now.logged_in ? 'logged in' : a.kind}</Chip>
        {w.connected && (
          <Button small variant={out ? 'primary' : 'ghost'} disabled={check.isPending} onClick={() => check.mutate()} aria-label={`${out ? 'Retry' : 'Check'} ${a.label} sign-in`}>
            {check.isPending ? 'Checking…' : out ? 'Retry' : 'Check'}
          </Button>
        )}
      </div>
      <div className="text-[12px] text-muted break-all">
        {a.name} · {a.kind === 'config_dir' ? `login in ${a.config_dir}` : a.kind === 'oauth_token' ? 'setup-token' : a.kind === 'api_key' ? 'API key' : `login in ${a.config_dir ?? '~/.claude'}`}
      </div>
      {out && (
        <div className="mt-1.5 mb-1">
          <SignInSteps
            worker={w.name} host={w.facts?.hostname}
            command={!tokenKind && now.config_dir ? loginCommand(now.config_dir) : null}
            fix={tokenKind ? now.missing ?? null : null}
            last={w.connected ? 'Press Retry to check the sign-in.' : `Start the worker ${w.name}, then check here.`}
          />
          {now.missing && !tokenKind && <p role="status" className="mt-1.5 text-[12px] text-bad">Not signed in yet: {now.missing}</p>}
        </div>
      )}
      <ErrorText error={check.error} />
    </div>
  );
}

/** A worker's own logins: its Claude accounts (with how to sign in when one needs it) and GitHub accounts. */
function WorkerAccounts({ w }: { w: WorkerRow }) {
  const claude = w.facts?.claude_accounts ?? [];
  const github = w.facts?.github_accounts ?? [];
  if (!claude.length && !github.length) return null;
  return (
    <div className="mt-2 rounded-lg bg-bg border border-line divide-y divide-line">
      {claude.map((a) => <ClaudeAccountRow key={a.name} w={w} a={a} />)}
      {github.length > 0 && (
        <div className="px-2.5 py-1.5 flex items-center gap-2 text-[13px]">
          <span className="text-muted shrink-0">GitHub</span>
          <span className="flex-1 min-w-0 truncate">{github.join(', ')}</span>
        </div>
      )}
    </div>
  );
}

/** The machines that run agents: each has its own token and a description the planner reads. */
function WorkersSection({ me }: { me: Me | undefined }) {
  const qc = useQueryClient();
  const { data } = useWorkers();
  const [form, setForm] = useState({ name: '', description: '' });
  const [secret, setSecret] = useState<{ name: string; secret: string } | null>(null);
  const [editing, setEditing] = useState<{ id: number; description: string } | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['workers'] });
  const create = useMutation({
    mutationFn: () => api.post<{ worker: WorkerRow; secret: string }>('/workers', form),
    onSuccess: (r) => { setSecret({ name: r.worker.name, secret: r.secret }); setForm({ name: '', description: '' }); refresh(); },
  });
  const save = useMutation({ mutationFn: (e: { id: number; description: string }) => api.patch(`/workers/${e.id}`, { description: e.description }), onSuccess: () => { setEditing(null); refresh(); } });
  const revoke = useMutation({ mutationFn: (id: number) => api.del(`/workers/${id}`), onSuccess: refresh });
  const setDefault = useMutation({ mutationFn: (id: number) => api.put('/settings/default-worker', { worker_id: id }), onSuccess: refresh });
  const workers = data?.workers ?? [];
  const { data: accounts } = useAccounts();
  const setAssistant = useMutation({
    mutationFn: (name: string | null) => api.patch('/settings', { assistant_claude_account: name }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['accounts'] }),
  });
  // the Assistant runs on the default worker, with one of its Claude logins
  const assistantChoices = workers.find((w) => w.id === data?.default_worker_id)?.facts?.claude_accounts ?? [];
  // the install owner sees everyone's workers: only their own can be changed, any can be revoked
  const mine = (w: WorkerRow) => !me?.user || w.owner === me.user;
  return (
    <Section title="Workers">
      <p className="px-4 mb-2 text-[13px] text-muted">
        New machine? <Link to="/settings/worker-setup" className="text-accent font-medium underline underline-offset-2">Set up a new worker</Link>: the steps, and a prompt for an LLM on that machine that walks you through them.
      </p>
      <Card>
        {workers.map((w) => (
          <div key={w.id} className="px-3 py-2.5 border-b border-line last:border-b-0">
            <div className="flex items-center gap-2">
              <span className={cx('size-2 rounded-full shrink-0', w.connected ? 'bg-ok' : 'bg-faint')} aria-label={w.connected ? 'online' : 'offline'} />
              <div className="flex-1 min-w-0">
                <div className="font-medium truncate">{w.name}{w.id === data?.default_worker_id && <Chip className="ml-2">used by default</Chip>}{me?.is_owner && <Chip tone={mine(w) ? 'neutral' : 'accent'} className="ml-2">{w.owner ?? 'nobody'}</Chip>}</div>
                <div className="text-[12px] text-muted">
                  {w.connected ? 'online' : `last seen ${when(w.last_seen_at)}`}
                  {w.facts?.os ? ` · ${w.facts.os}` : ''}
                  {w.facts?.slots ? ` · ${w.facts.free_slots}/${w.facts.slots} slots free` : ''}
                  {w.facts?.repo_envs?.length ? ` · env files for ${w.facts.repo_envs.join(', ')}` : ''}
                  {w.facts?.optional_plugins?.length ? ` · optional plugins ${w.facts.optional_plugins.join(', ')}` : ''}
                  {w.legacy ? ' · connects with WORKER_TOKEN' : ''}
                </div>
                {!!w.facts?.signing?.length && (
                  <div className="text-[12px] text-muted break-words">
                    Signs commits: {w.facts.signing.map((s) => `${s.repo === '*' ? 'by default' : s.repo} ${s.ok ? 'yes' : `no (${s.detail})`}`).join(' · ')}
                  </div>
                )}
              </div>
              {w.id !== data?.default_worker_id && mine(w) && <Button small variant="ghost" onClick={() => setDefault.mutate(w.id)}>Make default</Button>}
              {!w.legacy && <Button small variant="ghost" onClick={() => confirm(`Revoke worker "${w.name}"? It is cut off at once.`) && revoke.mutate(w.id)}>Revoke</Button>}
            </div>
            {!mine(w) ? (
              w.description && <p className="mt-1 text-[13px] text-muted">{w.description}</p>
            ) : editing?.id === w.id ? (
              <form className="mt-2" onSubmit={(e) => { e.preventDefault(); save.mutate(editing); }}>
                <textarea className={cx(inputCls, 'min-h-16')} value={editing.description} onChange={(e) => setEditing({ ...editing, description: e.target.value })} aria-label={`Description of ${w.name}`} />
                <div className="flex gap-2 mt-1.5"><Button small variant="primary">Save</Button><Button small type="button" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button></div>
              </form>
            ) : (
              <button type="button" className="mt-1 text-left text-[13px] text-muted w-full" onClick={() => setEditing({ id: w.id, description: w.description })}>
                {w.description || 'Add a description: what this machine has, and when to use it. The planner reads it.'}
              </button>
            )}
            <WorkerAccounts w={w} />
          </div>
        ))}
      </Card>
      {assistantChoices.length > 1 && (
        <div className="mx-3 mt-3">
          <Field label="Assistant runs on" group hint="The Assistant runs on the default worker. It only manages the tracker; it does not read project code.">
            <Segmented
              value={accounts?.assistant_claude_account ?? ''}
              onChange={(v) => setAssistant.mutate(v || null)}
              options={[{ value: '', label: `Default · ${assistantChoices[0]?.label}` }, ...assistantChoices.slice(1).map((a) => ({ value: a.name, label: a.label }))]}
            />
          </Field>
        </div>
      )}
      <form className="mx-3 mt-3 rounded-xl border border-line bg-panel p-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
        <Field label="New worker" hint="Lowercase letters, digits and dashes."><input className={inputCls} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. desktop" /></Field>
        <Field label="Description"><textarea className={cx(inputCls, 'min-h-16')} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="e.g. Windows desktop in WSL. Has PowerPoint. Often asleep." /></Field>
        <ErrorText error={create.error ?? save.error ?? revoke.error ?? setDefault.error} />
        <Button variant="primary" className="w-full" disabled={!form.name.trim() || create.isPending}>Create worker</Button>
        {secret && (
          <div className="mt-3 rounded-lg border border-wait/40 bg-wait/10 p-2.5">
            <p className="text-[13px] mb-1.5">The token for {secret.name}. Copy it now: it is not shown again. Put it in the worker's config (WORKER_TOKEN, or token_file in WORKER_CONFIG).</p>
            <code className="block text-[12px] break-all bg-bg rounded p-2 select-all">{secret.secret}</code>
            <div className="flex gap-2 mt-2">
              <Button small type="button" onClick={() => void navigator.clipboard?.writeText(secret.secret)}>Copy</Button>
              <Button small type="button" variant="ghost" onClick={() => setSecret(null)}>Done</Button>
            </div>
          </div>
        )}
      </form>
    </Section>
  );
}

/** Where a token has all its scopes (DISP-273); the server's TOKEN_FULL_ACCESS_FROM sets it. */
const REMOTE_HINT = 'A token gets all its scopes only from this machine, or from the addresses in the server\'s TOKEN_FULL_ACCESS_FROM. From anywhere else it only gets read and tracker, whatever it was given.';

/** The scopes a token may have, as checkboxes. */
function ScopeChecks({ me, scopes, onChange }: { me: Me | undefined; scopes: string[]; onChange: (scopes: string[]) => void }) {
  return (
    <div className="space-y-1.5">
      {/* projects and install settings are the install owner's alone */}
      {Object.entries(SCOPE_INFO).filter(([scope]) => scope !== 'admin' || me?.is_owner).map(([scope, info]) => (
        <label key={scope} className="flex items-center gap-2 text-[14px]">
          <input type="checkbox" className="size-4 accent-[var(--color-accent-strong)]" checked={scopes.includes(scope)}
            onChange={(e) => onChange(e.target.checked ? [...scopes, scope] : scopes.filter((x) => x !== scope))} />
          <span className="font-medium">{scope}</span><span className="text-muted">{info}</span>
        </label>
      ))}
    </div>
  );
}

/** Personal tokens for scripts and skills, and apps connected through OAuth (Claude's MCP connector). */
function AccessSection({ me }: { me: Me | undefined }) {
  const qc = useQueryClient();
  const { data: settings } = useSettings(me);
  const { data: tokens = [] } = useQuery({ queryKey: ['tokens'], queryFn: () => api.get<ApiTokenRow[]>('/tokens') });
  const { data: grants = [] } = useQuery({ queryKey: ['grants'], queryFn: () => api.get<GrantRow[]>('/oauth/grants') });
  const [form, setForm] = useState({ name: '', scopes: ['tracker'] as string[], days: '' });
  const [secret, setSecret] = useState<string | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['tokens'] });
    void qc.invalidateQueries({ queryKey: ['grants'] });
    void qc.invalidateQueries({ queryKey: ['settings'] });
  };
  const create = useMutation({
    mutationFn: () => api.post<{ secret: string }>('/tokens', { name: form.name, scopes: form.scopes, expires_days: form.days ? Number(form.days) : null }),
    onSuccess: (r) => { setSecret(r.secret); setForm({ name: '', scopes: ['tracker'], days: '' }); refresh(); },
  });
  const revoke = useMutation({ mutationFn: (id: number | 'legacy') => api.del(`/tokens/${id}`), onSuccess: refresh });
  // a token's scopes, changed in place: same secret, the next request gets them (DISP-272)
  const [editing, setEditing] = useState<{ id: number; scopes: string[] } | null>(null);
  const rescope = useMutation({
    mutationFn: (e: { id: number; scopes: string[] }) => api.patch(`/tokens/${e.id}`, { scopes: e.scopes }),
    onSuccess: () => { setEditing(null); refresh(); },
  });
  const saveScopes = (t: ApiTokenRow, scopes: string[]) => {
    const added = scopes.filter((x) => !t.scopes.includes(x) && !(x === 'read' && scopes.includes('tracker')));
    if (added.length && !confirm(`Give "${t.name}" more than it had: ${added.join(', ')}? Every script that has this token gets it at once.`)) return;
    rescope.mutate({ id: t.id, scopes });
  };
  const disconnect = useMutation({ mutationFn: (id: number) => api.del(`/oauth/grants/${id}`), onSuccess: refresh });
  const live = tokens.filter((t) => !t.revoked_at && (!t.expires_at || t.expires_at > new Date().toISOString()));
  return (
    <>
      <Section title="Tokens" intro="Personal keys for your own scripts and skills, such as a command-line tool that calls Dispatch. You make one here, copy it once, and it is not shown again. Revoke it to stop every script that uses it. Each token has the actions it may take and an optional expiry.">
        <Card>
          {live.map((t) => (
            <div key={t.id} className="px-3 py-2.5 border-b border-line last:border-b-0">
              <div className="flex items-center gap-2">
                <div className="flex-1 min-w-0">
                  <div className="font-medium truncate">{t.name}</div>
                  <div className="text-[12px] text-muted">{t.prefix}… · {t.scopes.join(', ')} · used {when(t.last_used_at)}{t.expires_at ? ` · expires ${when(t.expires_at)}` : ''}</div>
                </div>
                <Button small variant="ghost" onClick={() => setEditing(editing?.id === t.id ? null : { id: t.id, scopes: t.scopes })}>Edit</Button>
                <Button small variant="ghost" onClick={() => confirm(`Revoke "${t.name}"? Scripts using it stop working.`) && revoke.mutate(t.id)}>Revoke</Button>
              </div>
              {editing?.id === t.id && (
                <div className="mt-2.5 space-y-2.5">
                  <ScopeChecks me={me} scopes={editing.scopes} onChange={(scopes) => setEditing({ id: t.id, scopes })} />
                  <p className="text-[12px] text-muted">{REMOTE_HINT}</p>
                  <ErrorText error={rescope.error} />
                  <div className="flex gap-2">
                    <Button small variant="primary" disabled={!editing.scopes.length || rescope.isPending} onClick={() => saveScopes(t, editing.scopes)}>Save</Button>
                    <Button small variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
                  </div>
                  <ul className="text-[12px] text-muted space-y-0.5">
                    <li>Made {when(t.created_at)}</li>
                    {t.changes.map((c) => <li key={c.at}>{when(c.at)}{c.user ? ` by ${c.user}` : ''}: {c.from.join(', ')} → {c.to.join(', ')}</li>)}
                  </ul>
                </div>
              )}
            </div>
          ))}
          {settings?.legacy_token && (
            <div className="flex items-center gap-2 px-3 py-2.5 border-b border-line last:border-b-0">
              <div className="flex-1 min-w-0">
                <div className="font-medium">Old all-access token</div>
                <div className="text-[12px] text-wait">From before named tokens. Every scope from this machine; read and tracker from elsewhere.</div>
              </div>
              <Button small variant="ghost" onClick={() => confirm('Retire the old token? Scripts still using it stop working.') && revoke.mutate('legacy')}>Retire</Button>
            </div>
          )}
          {!live.length && !settings?.legacy_token && <p className="px-3 py-2.5 text-[13px] text-muted">No tokens. Scripts and skills need one to reach Dispatch.</p>}
        </Card>
        <form className="mx-3 mt-3 rounded-xl border border-line bg-panel p-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <Field label="New token for"><input className={inputCls} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. laptop skills" /></Field>
          <Field label="It may" group hint={REMOTE_HINT}>
            <ScopeChecks me={me} scopes={form.scopes} onChange={(scopes) => setForm({ ...form, scopes })} />
          </Field>
          <Field label="Expires">
            <select className={inputCls} value={form.days} onChange={(e) => setForm({ ...form, days: e.target.value })}>
              <option value="">Never</option><option value="30">In 30 days</option><option value="90">In 90 days</option><option value="365">In a year</option>
            </select>
          </Field>
          <ErrorText error={create.error ?? revoke.error} />
          <Button variant="primary" className="w-full" disabled={!form.name.trim() || !form.scopes.length || create.isPending}>Create token</Button>
          {secret && (
            <div className="mt-3 rounded-lg border border-wait/40 bg-wait/10 p-2.5">
              <p className="text-[13px] mb-1.5">Copy it now: it is not shown again.</p>
              <code className="block text-[12px] break-all bg-bg rounded p-2 select-all">{secret}</code>
              <div className="flex gap-2 mt-2">
                <Button small type="button" onClick={() => void navigator.clipboard?.writeText(secret)}>Copy</Button>
                <Button small type="button" variant="ghost" onClick={() => setSecret(null)}>Done</Button>
              </div>
            </div>
          )}
        </form>
      </Section>
      <Section title="Connected apps" intro="Apps that sign in to Dispatch as you through a connector, such as Claude's connector for /mcp. Nothing to copy: you approve the app once, from the app. Disconnect to end its access. It stops until you connect it again.">
        <Card>
          {grants.map((g) => (
            <div key={g.id} className="flex items-center gap-2 px-3 py-2.5 border-b border-line last:border-b-0">
              <div className="flex-1 min-w-0">
                <div className="font-medium truncate">{g.client_name}</div>
                <div className="text-[12px] text-muted">{g.scopes.join(', ')} · since {when(g.created_at)} · used {when(g.last_used_at)}</div>
              </div>
              <Button small variant="ghost" onClick={() => confirm(`Disconnect ${g.client_name}?`) && disconnect.mutate(g.id)}>Disconnect</Button>
            </div>
          ))}
          {!grants.length && <p className="px-3 py-2.5 text-[13px] text-muted">None. Add Dispatch as a connector in Claude with the address <code>{location.origin}/mcp</code>.</p>}
        </Card>
      </Section>
    </>
  );
}

/** Browsers signed in with the password (DISP-71): each can be signed out from here, or all at once. */
function LoginsSection() {
  const qc = useQueryClient();
  const { data: logins = [] } = useQuery({ queryKey: ['logins'], queryFn: () => api.get<LoginRow[]>('/logins') });
  const refresh = () => void qc.invalidateQueries();
  const revoke = useMutation({ mutationFn: (id: number) => api.del(`/logins/${id}`), onSuccess: refresh });
  const revokeAll = useMutation({ mutationFn: () => api.del('/logins'), onSuccess: refresh });
  return (
    <Section title="Signed-in browsers">
      <Card>
        {logins.map((l) => (
          <div key={l.id} className="flex items-center gap-2 px-3 py-2.5 border-b border-line last:border-b-0">
            <div className="flex-1 min-w-0">
              <div className="font-medium truncate">{l.name}{l.current && <span className="text-muted font-normal"> · this browser</span>}</div>
              <div className="text-[12px] text-muted">since {when(l.created_at)} · used {when(l.last_used_at)} · expires {when(l.expires_at)}</div>
            </div>
            <Button small variant="ghost" onClick={() => (l.current || confirm(`Sign out ${l.name}? It has to sign in again.`)) && revoke.mutate(l.id)}>Sign out</Button>
          </div>
        ))}
        {!logins.length && <p className="px-3 py-2.5 text-[13px] text-muted">None.</p>}
      </Card>
      <div className="mx-3 mt-3">
        <ErrorText error={revoke.error ?? revokeAll.error} />
        <Button variant="danger" className="w-full" disabled={!logins.length || revokeAll.isPending} onClick={() => confirm('Sign out every browser, this one too? Each has to sign in again with the password.') && revokeAll.mutate()}>Sign out everywhere</Button>
        <p className="text-[12px] text-faint mt-1">A password sign-in lasts 90 days. Changing the password signs every browser out.</p>
      </div>
    </Section>
  );
}

/** Phones paired with a code (for home-screen apps that cannot use the sign-in proxy's SSO). */
function DevicesSection() {
  const qc = useQueryClient();
  const { data: devices = [] } = useQuery({ queryKey: ['devices'], queryFn: () => api.get<DeviceRow[]>('/devices') });
  const [code, setCode] = useState('');
  const refresh = () => void qc.invalidateQueries({ queryKey: ['devices'] });
  const approve = useMutation({ mutationFn: () => api.post<DeviceRow>('/devices/approve', { code }), onSuccess: () => { setCode(''); refresh(); } });
  const revoke = useMutation({ mutationFn: (id: number) => api.del(`/devices/${id}`), onSuccess: refresh });
  return (
    <Section title="Paired devices" intro="Phones and home-screen apps you have signed in on with a code shown on the device. Each pairing lasts 90 days, then it must be paired again. Unpair to end the device's access at once.">
      <Card>
        {devices.map((d) => (
          <div key={d.id} className="flex items-center gap-2 px-3 py-2.5 border-b border-line last:border-b-0">
            <div className="flex-1 min-w-0">
              <div className="font-medium truncate">{d.name}</div>
              <div className="text-[12px] text-muted">as {d.user} · since {when(d.created_at)} · used {when(d.last_used_at)} · expires {when(d.expires_at)}</div>
            </div>
            <Button small variant="ghost" onClick={() => confirm(`Unpair ${d.name}? It has to be paired again to use Dispatch.`) && revoke.mutate(d.id)}>Unpair</Button>
          </div>
        ))}
        {!devices.length && <p className="px-3 py-2.5 text-[13px] text-muted">None. On a phone, open <code>{location.origin}/pair</code>, add it to the home screen, open it from there and enter the code it shows here.</p>}
      </Card>
      <form className="mx-3 mt-3 rounded-xl border border-line bg-panel p-3" onSubmit={(e) => { e.preventDefault(); approve.mutate(); }}>
        <Field label="Code shown on the device" hint="Only approve a code you see on your own device: it gets your access for 90 days.">
          <input className={cx(inputCls, 'font-mono uppercase tracking-widest')} value={code} onChange={(e) => setCode(e.target.value)} placeholder="ABCD-EFGH" autoComplete="off" autoCapitalize="characters" />
        </Field>
        <ErrorText error={approve.error ?? revoke.error} />
        <Button variant="primary" className="w-full" disabled={code.replace(/[^a-z0-9]/gi, '').length < 8 || approve.isPending}>Pair</Button>
      </form>
    </Section>
  );
}
