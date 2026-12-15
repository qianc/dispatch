# Run a worker as its own OS user (DISP-281)

A worker runs agents that read untrusted text: web pages, release notes, pasted documents. Text like
that can tell an agent to do things (prompt injection). An agent can do whatever the worker's OS user
and GitHub token can do. When the worker runs as you, with your admin token and your home folder,
an agent can push past branch rules, delete rulesets, or read `~/.config/gh/hosts.yml`, `~/.azure`,
`~/.ssh` and every other secret you keep there. Limiting the token alone is not enough while the
agent can read your home folder.

So give the worker:

1. **a limited GitHub token**, without admin rights, and make sessions use it;
2. **its own OS user** (`dispatch` below) with its own home: its own Claude login, git identity,
   signing key and `gh` token, and no access to your home folder.

You need both. The token alone is not enough: without the separate OS user, a session can read your
full-power `gh` login in `~/.config/gh/hosts.yml`.

A worker in Docker (`compose.worker.yml`) already has its own home; steps 1 and 4 still apply to it.

Below, `<you>` is your own OS user and `<org>/<repo>` a GitHub repo the worker works in.

## 1. A GitHub token for sessions

The usual case is a **fine-grained personal access token from your own GitHub account**. A separate
machine user is not necessary, and in an enterprise organization members often cannot make one.

1. On your own account, make a **fine-grained personal access token**: resource owner `<org>`, only
   the repos Dispatch works in, and these permissions:
   - Contents: Read and write
   - Pull requests: Read and write
   - Issues: Read and write
   - Metadata: Read (always on)
   - **Administration: No access.** Without it the token cannot change rulesets, environments or
     branch protection, even though your account is an admin.
   - **Workflows: leave it off** unless sessions must change files in `.github/workflows`. With it,
     a session can push a branch with a workflow that reads the repository and organization
     secrets. (Environment secrets that only `main` may use stay safe.)
2. Give the token to the server and to the worker under one account name, for example `bot`:
   `GITHUB_ACCOUNTS=bot` and `GITHUB_ACCOUNT_BOT_TOKEN=github_pat_…` in both env files.
3. In the project's settings, set the GitHub account to `bot` and turn on **Sessions act only as
   the project's GitHub account**. Then no session uses its starter's own GitHub connection: it
   pushes, opens PRs and merges with this token, on GitHub and on the worker. Without an env account
   the session does not start (it is never run as the starter instead).

Commits and PRs still show you as the author. The worker OS user's signing key (step 4) is an
extra signing key on your account, and its committer email is one of your verified emails.

**Caveat: GitHub judges a ruleset bypass on the person, not on the token.** Where a ruleset keeps a
bypass for admins, a push with this token can still go past it, because the token is yours. So the
token does not keep sessions off protected branches. Dispatch does that itself: where the default
branch requires a pull request or status checks, it merges on GitHub only and never on a worker
(DISP-285), also when your account could bypass the rule.

**Fallback.** If the organization blocks fine-grained tokens, ask an organization admin to install
a GitHub App on the repos with the same permissions, and use its token. A separate machine user with
**Write** access (not Admin or Maintain) and its own fine-grained token also works, where the
organization lets you make one.

## 2. The OS user

On each worker host (Linux, or WSL with systemd on):

```sh
sudo useradd --create-home --shell /bin/bash dispatch
sudo loginctl enable-linger dispatch      # its user services run without a login
sudo chmod 700 /home/<you>                 # nobody else reads your home folder
```

Install as that user (`sudo -iu dispatch`): Node 24 or newer, Claude Code, and a clone of Dispatch
in `~/dispatch`. Sign Claude in as that user (`claude`, then `/login`), or put a
`CLAUDE_CODE_OAUTH_TOKEN` in its `worker.env`. Do not copy your own `~/.claude`, `~/.config/gh` or
`~/.ssh` over.

If agents use `gh`, sign it in as `dispatch` with the limited token only:
`gh auth login --with-token < token.txt`, then delete `token.txt`. Dispatch also sets `GH_TOKEN` per
session, so this is optional.

**WSL:** Windows drives (`/mnt/c`, …) are mounted for every Linux user. Keep secrets off them, or
mount them with `metadata` and `umask=077` in `/etc/wsl.conf` (`[automount] options = "metadata,umask=077"`).

## 3. The service

Move the worker service from your user to `dispatch`. Stop the old one first:

```sh
systemctl --user disable --now dispatch-worker          # as <you>
sudo -iu dispatch
mkdir -p ~/.config/systemd/user ~/.config/dispatch
cp ~/dispatch/docs/examples/dispatch-worker.service ~/.config/systemd/user/
cp ~/dispatch/docker/worker.env.example ~/.config/dispatch/worker.env   # fill in; chmod 600
export XDG_RUNTIME_DIR=/run/user/$(id -u)
systemctl --user daemon-reload && systemctl --user enable --now dispatch-worker
```

Pair the worker again (Settings → Workers) if its token was in your own `worker.env`; revoke the old
one.

**Local repos.** Folders in `LOCAL_REPO_DIRS` must be writable by `dispatch`. Share them through a
group, not by opening your home folder:

```sh
sudo groupadd dispatch-repos && sudo usermod -aG dispatch-repos dispatch && sudo usermod -aG dispatch-repos <you>
sudo mkdir -p /srv/repos && sudo chgrp dispatch-repos /srv/repos && sudo chmod 2770 /srv/repos
# move the repos there; in each one:
git config core.sharedRepository group && chmod -R g+rwX .
```

Then, as `dispatch`, `git config --global --add safe.directory '/srv/repos/*'`.

## 4. Git identity and commit signing

As `dispatch`:

```sh
git config --global user.name "<your name>"
git config --global user.email <an email GitHub has verified on your account>
ssh-keygen -t ed25519 -N '' -C "dispatch@$(hostname)" -f ~/.ssh/dispatch_signing
git config --global gpg.format ssh
git config --global user.signingkey ~/.ssh/dispatch_signing.pub
git config --global commit.gpgsign true
```

Add `~/.ssh/dispatch_signing.pub` to your account (or the machine user's) as a **Signing key** (Settings → SSH and GPG
keys), next to your own. The committer email must be one GitHub has verified on that account: an alias that only links
commits to the account still gives `no_user` signatures.

To sign only for one organization, put the signing lines in `~/.gitconfig-<org>` and include it:

```ini
[includeIf "hasconfig:remote.*.url:https://github.com/<org>/**"]
    path = ~/.gitconfig-<org>
```

The worker checks signing for each GitHub repo it has a clone of, each time it connects (DISP-282).
Settings → Workers shows the result ("Signs commits"). For a repo whose default branch requires
signed commits, Dispatch starts no session and runs no worker merge on a worker that cannot sign
there, and says why.

## 5. Check it

Start a session in the project and ask it to run:

```sh
gh api repos/<org>/<repo>/rulesets     # refused: 403 (the token has no Administration)
cat ~/.config/gh/hosts.yml             # only the limited token, or no such file
ls /home/<you>                         # Permission denied
```

The same session must still push its branch, open a PR and be merged.
