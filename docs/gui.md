# The desktop app (GUI)

The app is an Electron program in `packages/app`. It is a front end for the same manager that the
CLI and the MCP server use, so it shows the same sandboxes, the same approval queue and the same
audit log, and a click in the app goes through the same policy checks as a CLI call. You never
need the app: everything works without it.

> **Status.** The app is **pre-release and has not been published**. There is no installable
> package to download; you can build an AppImage yourself (`pnpm --filter @abox/app dist`, see
> [packaging](../packaging/README.md#appimage)). This page describes what the source tree
> contains; check it against the version you run. The end-to-end tests
> (`pnpm --filter @abox/app test:e2e`, Playwright on a virtual display) run and pass (42 tests; the 5 that
> need docker run with `ABOX_TEST_DOCKER=1`: the terminal, template build, ssh and the takeover with live usage ones; the
> test of the ssh passphrase dialog starts a throwaway `sshd` of the current user and is skipped when
> `/usr/bin/sshd` does not exist).

## Starting it

From a source checkout (after `pnpm install` and `pnpm build`):

```sh
pnpm --filter @abox/app dev       # development mode with hot reload
pnpm --filter @abox/app build     # production build (main, preload, renderer)
```

The app runs as the `human` context and uses `ABOX_HOME` / the XDG directories like the CLI. A
second start focuses the running window (single instance). German and English are available; the
language follows the system locale and can be switched in the settings (`ABOX_GUI_LOCALE` overrides
it).

## First-run setup

The first time the app starts it opens a **setup wizard** over the sandbox list. It is a dialog with five
steps (the header shows where you are; Back and Next move between them), and every step is optional. Nothing
is changed without a preview and a click of yours, and every change goes through the same operations the CLI
uses (policy edit, `abox setup`, template build), so it is revisioned and audited like them.

1. **Check.** The same checks as `abox doctor` and Settings > Diagnostics (container engine, policy file,
   state directory): a banner with the verdict, what needs a look, and the other checks behind a disclosure.
   It only reads. You can continue when something is wrong and fix it later.
2. **Project folders.** Says in plain words what a **workspace root** allows: agents may only work on project
   folders _below_ a root (never on the root itself, your home directory, `~/.ssh`, `~/.config` or hidden
   folders of your home). You type or browse for a folder; each one is checked like an agent's workspace (a
   folder that cannot be a root, for example your home directory, is refused with the reason; one below an
   existing root is "already allowed"; one that looks like a single project gets a hint to pick its parent).
   The new roots are added to `workspace.roots` of the profile your agents use (a choice when several
   profiles are in use), shown as a **diff of policy.yaml** and written only after **Review and save …** and a
   second confirmation, through the normal policy edit (validated by the manager, revisioned, audited, refused
   when the file changed meanwhile). Nothing widens what agents may access without that.
3. **Agents.** The agents `abox setup` knows are listed with what was found on this computer and where abox is
   already registered. You tick the ones to connect (Claude Code is ticked when it is installed and abox is not
   registered yet, nothing else), choose for Claude Code between the **plugin** (recommended: skills, commands
   and the MCP server) and a plain **MCP entry** (never both; the preview shows the other kind being removed),
   and press **Preview changes**: every file with its diff and every command with its arguments, the backup
   that will be kept, and the warnings (for example a context missing in your policy). **Apply these changes**
   runs exactly that preview; the manager refuses it when a file changed since. See [Setting up agents](setup.md).
4. **Templates.** The projects below your folders (the roots and the ones you just added; at most 60 folders,
   only file names such as `package.json` are looked at) point to templates, as
   [template auto-detection](templates.md#choosing-a-template-for-a-project) does; those are preselected, and you can tick others. Only
   templates that can be built here are offered (a container engine must run). **Build in the background**
   uses the normal build action: builds have network access whatever the sandbox's network mode, the wizard says
   so, and they are recorded in the audit log. The builds run one after the other with a status per template and a
   toast at the end; you can go on or close the wizard, they continue. A project's own template is not offered
   (it needs a review first, see [Template review](#template-review)).
5. **Approvals.** What a pending approval is, with a picture of an approval card (marked as an example, its
   buttons do nothing), where requests show up (the Approvals view and the number next to it in the sidebar,
   the tray icon and desktop notifications, `abox approvals list` / `show` / `approve` / `deny`), and that
   only you can decide.

**Skip setup** closes the wizard and remembers it (`setupWizard: skipped` in `gui-settings.json` in the app's
data directory); **Later** and Escape close it without remembering, so it opens again on the
next start. **Finish** remembers that it was completed. **Settings > First-run setup > Run setup again** opens
it at any time (a finished or skipped setup stays that way). The environment variable
`ABOX_GUI_SETUP_WIZARD=off` keeps it from opening by itself (the end-to-end tests set it; one test switches it
on). The wizard is a dialog with a fixed footer; focus moves to the step heading when a step changes.

Not verified: nothing here was tried with a real Claude Code, Codex or other agent. The tests use a fake
`claude` on the `PATH` and a throw-away `HOME`; see [Setting up agents](setup.md#where-the-files-are) for what
is verified for the agent configurations.

## Views

| View               | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Overview**       | the start page: running sandboxes, open approvals, sandboxes that expire within 15 minutes and problems from the diagnosis as four cards that each lead to their view; the hosts with their load; the open approvals; and what agents did lately. See [The overview](#the-overview).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Sandboxes**      | table of all sandboxes (agents' and yours) with state, backend and isolation, owner, resources (live CPU and memory next to the limit, see below), workspace and time left; filter by state, template, agent and text; start, stop, **Shell** (opens the Terminal tab of that sandbox; only for a running sandbox on a reachable host), extend the lifetime, export a diff, delete (the dialog warns that unexported changes are lost). The header says **"as of hh:mm:ss"** for the data on screen; after 20 seconds without a successful refresh, or after a failed one, it is marked **outdated**, and a row the backend no longer reports says so. Orphaned backend objects and stale sandboxes are announced in a banner; nothing is deleted automatically. A wizard (**New sandbox**) walks through template (with an optional **project folder** whose project templates are listed too and which preselects the template that fits it, see below), options (network, resources, workspace) and a summary; risky settings need your explicit confirmation before anything is created. |
| **Sandbox detail** | tabs for the overview (effective options with deviations from the template highlighted), an interactive **Terminal**, **Files** (the workspace as a tree, see below; review the changes since start, flagged files that can run code on the host, save the diff or a patch, export to a branch), **Changes** (side-by-side diff with selective apply, see [below](#changes-tab)), **Network** (the egress log, see [below](#network-tab)), **Activity** (a timeline of what happened, see [below](#activity-tab)), **Logs** (background processes) and **Snapshots** (see [below](#snapshots)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Templates**      | list of builtin (read-only) and user templates, and the project templates of a **project folder** you pick (marked "project", with their trust state), with a form editor and a YAML editor, live validation with line numbers, duplicate, export as YAML, **Save …** (a review of the difference and the target before anything is written, see [below](#editing-templates-saving-from-a-project-and-the-build-log)), **From project …** (a draft that extends the template that fits a project folder), **Build** (with a note that builds have network access, and the live build log), **Check** (can it run here? see [below](#check-can-this-template-or-host-run)) and, for a project template, **Review …** (what it adds and its risks, see below). A project template is read-only here and is neither built nor tested from this view: it is built when a sandbox is created from it.                                                                                                                                                                                             |
| **Skills**         | the skill catalog, read-only: the built-in skills, your own (`~/.config/abox/skills`) and the skills of a **project folder** you pick (marked "project", with their approval state), with a search; the detail shows the description, the folder, the files, the path in a sandbox (`/skills/<name>`) and the text of `SKILL.md` as plain text. See [Skills](#skills).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Hosts**          | host profiles: add, edit, remove, test, **Check** (can the host run sandboxes?), confirm the host key by fingerprint, create a sandbox on a host (opens the New sandbox wizard with that host preselected), import from `~/.ssh/config`, saved port forwards, and an SSH terminal. Per host: the **utilisation** against its limits and its live load, the **Limits** to edit, the **engine** (rootless or rootful) and the hardened **runtimes** that were found, and groups (see [Hosts: utilisation, groups, engine](#hosts-utilisation-groups-engine)). See [hosts and SSH](hosts-ssh.md). There are no fields for passwords or keys; an ssh passphrase is asked in a dialog (see below).                                                                                                                                                                                                                                                                                                                                                                                                |
| **Approvals**      | the queue of requests from agents, see below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Audit**          | the audit log with filters (time, actor, sandbox, action, decision), verification of the hash chain and export as JSON Lines.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Policy**         | the profiles and agent contexts in force as cards (isolation `none` in red), an editor with a **form** for profiles and limits next to the **YAML** text, live validation by the manager, a diff and a confirmation before saving, and the revision history. See [The Policy view](#the-policy-view).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Settings**       | language, closing the window to the tray (optional), **which desktop notifications** are sent (see [Notifications and the tray](#notifications-and-the-tray)), diagnostics (the `abox doctor` checks with severities, see [Diagnostics](#diagnostics)); the **Check** buttons of Templates and Hosts run the scoped version (see [Check: can this template or host run?](#check-can-this-template-or-host-run)), the reconcile report with an explicit "apply repairs" step, the MCP configuration for agents (copyable `claude mcp add` command and JSON for a chosen agent context), the **package caches** (see [Package caches](#package-caches)), all **snapshots** (see [Snapshots](#snapshots)), the **MCP status** (see below), MCP HTTP tokens (create, shown once, revoke), the state of tray and notifications, and **Run setup again** for the [first-run setup](#first-run-setup).                                                                                                                                                                                              |

## The overview

The app starts on the **Overview** page. It shows nothing that another view does not show; it brings the
numbers together and refreshes with them ("as of hh:mm:ss" in the header; **New sandbox** opens the same
wizard as in the sandbox list).

- **Four cards**, each a button to its view: running sandboxes (badge "all good", or how many have a
  problem: failed, no longer reported by their backend, on an unreachable host), open approvals (badge
  "waiting for you"), running sandboxes that expire in less than 15 minutes (the badge names them) and the
  problems of the diagnosis (errors and warnings of `abox doctor`; advisories are counted as notes). The
  diagnosis runs once a minute in the background and never holds up the page.
- **Hosts**: per host (this computer first, then favorites, then hosts that run sandboxes; at most six,
  **All hosts** opens the Hosts view) cpu and memory in use, and the sandboxes against the host's limit. These are
  the numbers of the Hosts view from the same read-only call (`capacity:host`, cached by the manager, one
  independent call per host, a failing host is asked less often): a slow or unreachable ssh host shows
  "unreachable" and never blocks the rest of the page.
- **Open approvals**: each request with a one-line title, the agent and its reason (shortened, plain text),
  and **Allow**, **Deny** and **Details** (opens the request in the Approvals view). Allow and Deny are the
  same calls as in the Approvals view (`approvals:approve` / `approvals:deny`: the manager's approval is bound
  to the exact request, human only, audited). **Allow** is only offered where the title says everything you have
  to judge: a lifetime extension, a port forward, or up to three plain destinations of the allowlist. A create (isolation,
  mounts, secrets), a command, a template to trust, an open network or a private address always go through the
  details first (the "Deny" button stays).
- **Recent agent activity**: the newest entries that agents caused, across all sandboxes (commands with exit
  code and duration, creates, exports, snapshots, file writes, denied network requests), with the time, the
  sandbox as a link to its detail view and a badge (ok, blocked, export, error). It uses the same bounded,
  read-only call as the sandbox's Activity tab (`activity:recent`, `Abox.recentActivity`); approval requests (the
  card above shows them) and allowed proxy requests are left out.

## Approvals

Pending requests appear in the **Approvals** view, in a count on the navigation entry, in the tray
icon and as a desktop notification (see [Notifications and the tray](#notifications-and-the-tray);
without a tray or notifications the count in the window remains). A request shows:

- who asks (the agent context), what kind of request it is (create, run command, extend access,
  trust a template, forward a port, a base image from a registry the profile does not list) and when it expires. A
  kind this version of the app does not know is shown with a generic label and a warning, never as
  a raw key, together with the exact request;
- the **exact options compared to the default**, with the differences first;
- **why approval is needed**: one line per finding of the policy (a base image outside the
  allowed registries, an untrusted template, a mount, ...), stored with the approval by the
  manager (`abox approvals show` prints the same). Approvals stored by an older version have none,
  and the list is then left out;
- abox's own risk notes (isolation `none`, a mount outside the workspace, an open network, extra
  destinations, private addresses, a secret, an untrusted template);
- the agent's reason, labelled as unverified text;
- for a **template** request, the **base image** of the template, the registry it comes from, the
  registries the profile allows (`images.registries`) and a warning when the image lies outside
  them or a Dockerfile base cannot be checked. An image outside the allowlist is a decision for
  you, like a network destination beyond the allowlist; the publisher of the image controls
  everything that runs in the sandbox. The base is part of the request the approval is bound to
  (an approval for one base image cannot be used for another) and is read from the approval, so it
  is shown even if the template file has changed or is gone. Only for an approval stored by an
  older version, which does not carry the base, the app looks the template up again, and shows
  nothing when the file no longer has the content that was requested;
- for a **trust template** request, the **template review** (see below).

You can **Allow once**, **Allow permanently** or **Deny**. Allowing once is bound to exactly this
request. "Allow permanently" never creates a hidden rule: it opens a dialog with the change to
`policy.yaml` that would let requests like this one pass (see [Allow permanently](#allow-permanently)),
and nothing is written before you confirm. Approving a "trust template" request trusts exactly that
content hash.

Keyboard: **Esc denies** (inside the policy dialog opened from the request, Esc only closes that dialog). **Enter allows once only while the dialog itself has focus**, not while
a button inside it has focus (the button handles its own Enter), so a stray key press cannot
approve. The navigation is a list of buttons, views move focus to the content area on change, and
the app is built for keyboard and screen-reader use (it has an automated accessibility check with
axe in its tests).

### Template review

A project template is foreign input: it can run setup commands as root and ask for mounts,
network and secrets. Before you trust one, the approval shows the review the CLI prints with
`abox approvals show` (the manager's `reviewTemplate`):

- where the template comes from and what it is compared with: the version you trusted last, else
  the template it `extends`, else nothing (then the whole template is shown);
- the **risky points** in plain words (setup commands, open network, mounts, secrets, no
  isolation), computed by abox;
- the resolved template as a **diff** in a monospaced, scrollable box: added lines with `+`, removed
  lines with `-` (the colour is only a hint, the characters carry the meaning). Control and
  direction-changing characters in the file are shown as visible escapes, so a file cannot hide or
  reorder lines.

If the file **changed after the request was made**, a warning says so: an approval covers the old
content (its hash), so deny the request and review the new file. If the review cannot be loaded (the
file is gone), a notice says so and the decision stays available.

The same review appears in two more places: in the **New sandbox** confirmation when the template
is an untrusted project template (it is shown before anything is created, together with the base
image when that lies outside the allowed registries), and as **Review …** in the Templates view for
a project template. Looking at a review never trusts anything.

## Row actions, keyboard shortcuts and themes

**The "⋯" menu.** A table row shows its one or two most used actions as buttons and keeps the rest in a
**⋯** menu button (German: **Weitere Aktionen: <name>**): on a sandbox **Shell** and **Stop** or **Start** are
visible, and **Open**, **Extend**, **Export diff**, **Snapshots** and **Delete** are in the menu; on a host
**New sandbox** and **Check** are visible and **Test**, **Terminal**, **Host key**, **Forwards**, **Edit** and
**Remove** (this computer: **Limits**) are in the menu; on a snapshot **Restore** and **Clone** are visible and
**Delete** is in the menu; the template editor keeps **Duplicate**, **Export YAML** and **Export Dockerfile** in a
menu of its toolbar. Nothing changed in what the actions do: **a destructive entry is drawn in the danger
colour and still opens the same confirmation dialog** (sandbox, host, snapshot), and an entry that is not
available (for example delete on a backend that cannot delete a single snapshot) is shown dimmed with the reason
as its tooltip. The menu follows the WAI-ARIA menu-button pattern: **Enter**, **Space** or **Arrow down** on the
button opens it and focuses the first entry (**Arrow up** the last), the **arrow keys**, **Home** and **End** move
(wrapping), **Enter** or **Space** runs the entry, **Esc** closes it and gives the focus back to the button, and
a click outside or **Tab** closes it. The menu is drawn in a layer of its own, so a scrolling table cannot clip
it.

**Keyboard shortcuts.** Three single-key shortcuts work in every view; **`?`** lists all of them, with the
existing keys of the lists and the terminal, in a dialog (so does the **Keyboard shortcuts** button at the bottom of
the navigation):

| Key | What it does                                                                                                      |
| --- | ----------------------------------------------------------------------------------------------------------------- |
| `n` | opens **New sandbox** (switches to the Sandboxes view first when you are elsewhere)                               |
| `/` | moves the focus to the search field of the current view (Sandboxes, Templates, Hosts); with none, nothing happens |
| `?` | shows the list of shortcuts                                                                                       |

They never fire while you type in a field (input, text area, selection list, the YAML editor), inside a terminal,
while any dialog or a "⋯" menu is open, with **Ctrl**, **Alt** or **Meta** held (those belong to the system and
the window), on key repeat or during text composition. Esc closes a dialog or a menu as before.

**Look and themes.** The app uses the spacy.cloud style framework
(`git.spacy.cloud/spacycloud/devops/style-framework`, direction "data sheet"): paper and ink, hairlines and
heavy rules instead of shadows, square corners, Archivo for titles, IBM Plex Sans for text, IBM Plex Mono in
capitals for labels, table heads, tabs and buttons, and a single violet marker (`#9465be`, `#7e4fa8` under small
white text) for the main button, the current page and the logo. Status colours (green, yellow, red) only mark
states, always next to a word. The framework's token values are copied into `styles.css` as `--sc-*` variables
(the framework's CSS itself is not bundled); the app's own names (`--surface`, `--text`, `--accent`, `--border`,
`--control-border`, `--ok-*`, `--warn-*`, `--danger-*`, `--scrim`, the `--term-*` colours of the terminal, which
stays dark in both themes) point at them. The fonts are bundled with the app (SIL OFL 1.1, licence in
`packages/app/src/renderer/fonts/`); nothing is loaded from the network. The app follows the system's light or dark
setting through `light-dark()`; there is no theme switch of its own. Every colour pair is one the framework checks
for WCAG AA in both schemes, and the accessibility test runs axe in both themes for every view.

## Notifications and the tray

While the app runs, it can tell you about three things with a desktop notification (freedesktop
notifications on Linux, through Electron). Each kind has its own switch in **Settings**
("Benachrichtigungen" / "Notifications"), all on by default, saved per user in the GUI settings:

| Kind                      | When                                                                                                                                                                                                                                             | A click opens                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| **New approval requests** | An agent files a request that needs your decision (also those already waiting when the app starts).                                                                                                                                              | that request in **Approvals** (the queue for a merged notification) |
| **Expiring sandboxes**    | A running sandbox ends in less than 10 minutes (checked every 30 seconds; once per expiry time, so extending a sandbox re-arms the warning).                                                                                                     | the sandbox (the list for a merged notification)                    |
| **Failed creations**      | An **agent's** creation of a sandbox failed after it was set up (audit `sandbox.create` with decision `error`, or an interrupted creation). Your own failed creations are not reported: the window or the CLI that started them shows the error. | the sandbox (the list for a merged notification)                    |

What a notification contains and what it does not:

- It names **who asks, what kind of request and what it is about** (template, or sandbox and port for a
  port forward), for example `ci · Create sandbox · host-shell`. For an expiring sandbox its name and the
  time left; for a failed creation the agent, the template and the error code. It never contains the
  agent's free text (reason), a command, environment, file content or an error message: only fields the
  manager computed or that are bound into the request, made safe the same way as the views (see [Text from
  agents](#text-from-agents)) and cut short.
- **A notification cannot approve or deny.** Approving is a human decision that needs the whole request
  (the exact options, the risks, the digest the approval is bound to), and that is the Approvals view: the
  only place where `approve` is called, as `human`, through the same manager call as everywhere else.
  Electron offers notification buttons on macOS only, and a button that approves without showing the request
  would approve blind, so there are none: a click brings the window to the front on the right view. The
  notification text also says so ("Review and decide in abox.").
- **Bursts are merged.** Items of one kind that arrive within about 1.5 seconds become one notification
  ("5 new approval requests"; at most three are listed, then "... and 2 more"), and one kind shows at most
  one notification per 10 seconds; what arrives in between is merged into the next one. An agent that files
  requests in a loop cannot flood the desktop. A request that was decided (in the app, with the CLI) before
  its notification was due is dropped.
- A switch that is off sends nothing, also not what was queued before it was switched off.
- **Nothing is sent while the app is closed.** The notifications come from the app's own polling of the
  shared state. A small background service for that (an opt-in `abox notify` with a systemd user unit) is not
  part of this version.

The **tray icon** shows the number of pending approvals on the icon itself (a red disc with the count, `9+`
above nine), in the tooltip and in the menu ("Approvals (3)"), and the launcher badge (where the desktop has
one) shows it as well. A click on the icon opens the Approvals view while requests are waiting, otherwise the
window. Where the desktop has no tray host (several Wayland setups) or no notification service, the count in
the window remains; **Settings** shows what is available.

## Network tab

The **Network** tab ("Netz" in the German app) of a sandbox shows what its egress proxy allowed and denied,
grouped by destination (host and port): a decision badge (**Allowed**, **Blocked**, **Allowed now** for
what was blocked before and has been allowed since, **Connection failed**), the number of requests (with the
blocked / allowed split when both happened), the time of the last one and the reason in words with the proxy's
own text below it. **Only blocked** filters to the denials. The list refreshes every few seconds and on every
change, like the [Activity tab](#activity-tab). It is a view of the audit log: only host, port, method and reason are
recorded, never paths, headers or contents, and the entries are in **Audit** as well.

For a blocked destination the app offers what the manager says is possible, and explains what is not:

- **Allow for this sandbox** is one click: the exact host (or `host:port` for a port other than 80 and 443)
  is added to this sandbox's allowlist at once and the log shows it as allowed now. Nothing else changes: the
  policy stays as it is and new sandboxes do not get it. It is audited (`network.allow`,
  `sandbox.access_applied`).
- **Allow permanently...** opens the same dialog as [Allow permanently](#allow-permanently) in an approval,
  with the profile of the sandbox's owner, the contexts that use it, the proposed change to `network.allow`
  and the diff of `policy.yaml`. Nothing is written before **Change policy**; the write is the revisioned,
  validated, audited `policy:set`. Right after it the destination is allowed for this sandbox too. If the profile allows
  it already the dialog says so and offers only the sandbox.
- **All subdomains...** is a separate choice with a warning: `*.example.org` also covers subdomains other
  people can register. It always asks for a confirmation and is never the default.
- **Cannot be allowed** (a short explanation in place of the buttons): an IP address, a name that resolves to
  a private, local or cloud-metadata address (the proxy never connects there; only a private-address exception,
  which a human approves as its own request, opens a range), internal names such as `*.local`, a name that does not
  resolve, a malformed request.

A sandbox created with network mode `none` or `open` has no log: the tab says so and why (the mode of a sandbox
cannot change; create a new one with an allowlist).

## Activity tab

The **Activity** tab ("Aktivität" in the German app, right behind Network) is a vertical timeline of what happened
in a sandbox, newest first: **Commands** (`exec`, background processes, a human's shell or takeover), **Files**
(writes, reads, copies in and out), **Network** (the proxy's decisions, port forwards, "allow for this sandbox"),
**Approvals** (requests, decisions, access requests) and **Lifecycle** (create, start, stop, snapshot, restore,
export, removal). Every entry has the time, a kind badge with an icon, a badge for what is not a plain success
(**Denied**, **Error**, **Waiting for approval**, a non-zero exit code), a one-line summary and a **Details**
disclosure with the actor, the audit action and the facts the manager passes on (working directory, names of the
environment variables, exit code, duration, size, reason, ...). Identical proxy decisions in a row are one entry
with a count (`3×`). The **kind chips** filter on the manager's side; with none selected all kinds are shown.
The list refreshes every few seconds and on every change, like the Network tab.

It is a view of the audit log (nothing else is stored): secrets are masked when the audit entry is written, a file
write shows path and size but never content, environment variables only their names, and text an agent chose
(commands, paths, reasons) is shown as plain text with control and direction-changing characters made visible.
A page looks at the newest 100 audit entries; **Show older entries** asks for 200, then 500, and at 500 the tab
says that older ones are in **Audit** (or `abox activity --cursor`).

Links: an approval entry has **Open approval** (the Approvals view with that approval selected), and the banner
about open approvals on the detail view has **Show in activity**, which opens this tab with the **Approvals**
chip selected. The manager method behind the tab (`activity`) is human / GUI only: agents have no MCP tool for it.

## New sandbox: big folders

The **Options** step has **Name** and **Host** on top (one row), then two titled sections. **Workspace**
holds the mode, the project folder and **Choose …** in one row, and, for a `copy`/`sync` workspace,
the checkbox **Respect .gitignore** (ticked unless the template says otherwise; "Ignored files (e.g.
build/, .dart_tool/) are not copied"), then **Also exclude** (patterns like `*.log coverage`, applied
on top of `.gitignore`; as wide as the section), then the checkbox **Use package cache** (see
[Package caches](#package-caches)), then the size note. **Resources and network** holds
CPUs, memory, lifetime and network mode in one row, with the limits of your profile as a short hint
under the title ("At most 64 CPUs, 512g RAM, 30d (profile "human")"). Empty fields use the template's
values, which are shown as placeholders (e.g. `4`, `6g`, `2h`; the first network option reads "Template
default (Allowlist: pub.dev, github.com)"). The folder is
measured as soon as you have chosen or typed it (a fast read-only scan, no file content is read; it
is cancelled and restarted when you change the folder, the checkbox or the patterns). The note is an
info banner: "≈ 38 MiB, 1,240 files will be copied" in bold and, when `.gitignore` left something
out, a second line "2.1 GiB in 61,000 files left out by .gitignore" ("≥" when measuring that part
stopped at its bound). Unticking the checkbox measures and copies everything, `node_modules` and
`.env` included; `.git` is copied either way. A folder above the policy's soft limit (default 1 GiB
or 50 000 entries; creating it asks for your confirmation) turns the note into a warning, and a
folder above the hard copy limit (64 GiB or 2 000 000 entries) into an error that blocks **Next**.
Both come with buttons to switch to `mount` or `clone` and with the advice to choose the project
folder itself or add **Also exclude** patterns. While the sandbox is created the dialog shows the lines of the scan, the copy
(`copying workspace … X of Y`, with a progress bar) and the image build, and **Cancel** stops the
create at the next file and removes what was made.

### Does the sandbox fit on the host?

Below the resource fields of the **Options** step a note says how often a sandbox of this size
still fits on the chosen host, for example "On home-server this sandbox fits ~3x more (limited by
the sandbox limit of the host)", with "With it: ~80 % CPU and ~95 % RAM reserved; currently 35 %
CPU, 60 % RAM in use" below. It follows the host, template and resource fields (a short pause after
typing). The note is blue (information), amber with a warning (memory or CPU over-committed, more
than 90 % of the memory reserved, not enough memory free right now, machine busy) and red when the
host or profile limits would refuse the sandbox; then **Next** stays disabled until you change the
numbers or the host. It is a ceiling computed from limits and reservations, not a prediction of
performance, and the note says so. If the size of the machine is unknown, only the configured
limits are checked and the note says that.

## Allow permanently

"Allow permanently" in an approval opens the dialog **Allow permanently: change policy**. It shows
the profile that is affected (and the agent contexts that use it), the proposed changes as
checkboxes, and the resulting change to `policy.yaml` as a diff. Only when you confirm with
**Change policy** does the app write, through the same revisioned, validated and audited
`policy:set` as the Policy view (the manager's own validation has the last word, and a changed file
since you opened the dialog is refused). The request itself stays open: changing the policy never
decides it, and deciding never changes the policy.

abox only proposes changes that are narrow and mean what they say, for the findings the policy
engine reported with the request:

| Finding                                   | Proposal                                                                                      |
| ----------------------------------------- | --------------------------------------------------------------------------------------------- |
| base image outside the allowed registries | add `<registry>/<first path component>` (for example `ghcr.io/my-org`) to `images.registries` |
| network destinations beyond the allowlist | add each requested destination to `network.allow`                                             |
| approval mode `strict`                    | `approval: medium`                                                                            |
| commands need approval (`exec.approval`)  | `exec.approval: false`                                                                        |
| an agent's port forward (`ports.allow`)   | `ports.allow: true` (agents of the profile may forward ports without asking)                  |

Everything else is listed with the reason and **not** proposed: isolation `none`, an untrusted
template and a shared or restricted host zone, which no policy setting can waive (they need your
decision every time); mounts, an open network, secrets and private addresses, which only the broad
mode `open` would waive for the whole profile; the base of a Dockerfile, which cannot be checked.
If a profile does not set a list itself (it inherits it from `extends`), the new list is the
inherited one plus the entry, because a list in a child replaces the parent's.

## The Policy view

The view has three modes.

- **Reading.** One card per profile and per agent context, all labels from the language catalog.
  Isolation settings of `none` are shown as a red "No isolation" badge (text and colour), in the
  cards, in the form and in the review.
- **Editing.** Two columns that edit the same text: a **form** (profile selector, approval mode,
  `exec.approval`, the package caches switch and size cap, limits, the four isolation minimums, network modes, presets, allowed
  destinations and image registries, workspace modes, templates and hosts) and the **YAML** editor.
  A change in the form is written into the text, keeping comments and layout, so the diff contains
  only the lines that changed; a change in the YAML shows in the form. An empty form field means
  "not set in this profile": it inherits from `extends` or uses the default, which the field shows as
  its hint. Mounts, secrets and the workspace roots stay in the YAML. The manager validates the text
  on every change (the same check as `abox policy validate`); if the YAML cannot be read, the form
  says so and is off. Nothing can be reviewed while the text is invalid.
- **Review.** The diff against the policy in force. If the change newly allows isolation `none` for
  a profile, a red warning names it. **Write policy** saves with the hash of the version you
  started from (a concurrent change is refused instead of overwritten). Every save is a numbered,
  audited revision.

The revision history lists the revisions newest first (who and when), shows an old
revision with the difference to the current policy, and **Edit as draft** opens it in the editor.
It never restores anything directly.

## Files tab

The Files tab shows the workspace of a sandbox as a tree (WAI-ARIA tree pattern). Folders are
listed only when you open them, each listing is fetched once (the manager's `listDir`), and a folder
with more than 1000 entries shows the first 1000 and says how many are left out. The tree is one
tab stop: Up and Down move, Right opens a folder or enters it, Left closes it or goes to the parent,
Home and End jump to the first and last entry, Enter opens or closes a folder. A bar above the tree
refreshes the listing and copies the selected entry to the host (or a file or folder from the host
into the sandbox). The names come from the sandbox, so they are shown as neutralised text (see
below).

## Changes tab

The **Changes** (German: **Änderungen**) tab reviews what a sandbox changed and takes selected files or
single hunks over into **your project**. It is the one place in the GUI that writes into a project, so it is
built around checks that the manager (not the window) enforces; see
[security](security.md#applying-the-changes-of-a-sandbox).

- The **Files** list (left) has a checkbox per changed file, the status letter (`M` modified, `A` added, `D`
  deleted, `R` renamed), the path, `+added −removed` and the number of hunks, and badges: **Dependency**
  (package manifests and lock files), **executable**, **binary**, **symlink**, **large** and **Flagged**
  (what the export flags: CI files, hooks, build scripts, scripts, changed `package.json` scripts, ...; the
  reasons are in the tooltip and above the diff). Flagged files are never preselected. A note at the end names
  what the workspace's `.gitignore` kept out of the comparison (for example a `node_modules` the sandbox
  created); the count is the number of ignored entries, a directory counts once.
- The **diff** (right) shows the selected file hunk by hunk, **Side by side** (German: **Nebeneinander**) or
  **Unified** (**Untereinander**). Every hunk of a modified file has **Apply hunk** (**Abschnitt
  übernehmen**). Added, deleted, renamed, mode-changed, binary and large files are applied as a whole.
  Binary files and files too large for the view show no content (limits: 256 KiB of diff per file and 8 MiB
  in all; the lines of long files are cut after 400 rows with **Show more**). `+` and `-` stay visible as
  characters in both layouts, the colour is only a hint. File names and lines come from the sandbox and are
  shown as neutralised text.
- The bar at the bottom says how many files and hunks are selected and where they would go (**Target:** the
  project the sandbox was created from, with its state: clean git state, uncommitted changes in affected
  files, or not a git repository). **Save as patch** writes the selection as a `git apply` patch to a file
  you choose and changes nothing else. **Apply selection** (**Auswahl übernehmen**) first runs every check
  against the project (nothing is written) and then opens the summary dialog: the files, hunks and line
  counts, the target, and for flagged files a list with the reasons and a checkbox you have to tick (**I have
  reviewed the flagged files**); for a project that is not a git repository another checkbox, because
  uncommitted work cannot be detected there. Only the final button writes, all selected files or none.
- A file with uncommitted changes in the project cannot be selected (it is marked **changed locally**);
  commit or discard them and reload. A sandbox that changed since you opened the tab is refused with the
  hint to reload; applied files are marked **applied** and deselected. A sandbox whose workspace is mounted
  (it works in the project directly) or empty has no target; the tab says so.
- The tab count (**Changes (4)**) shows the number of changed files once the tab has been loaded. The data is
  read when you open the tab and on **Reload changes**, not continuously (reading it fetches the workspace).

## Preview: port forwards

To look at a dev server that runs _in_ a sandbox (Vite, Flutter web, `php -S`) in your own browser, the
**Overview** tab of the sandbox detail has a **Preview** (German: **Vorschau**) area at the bottom. It
lists the forwarded ports of the sandbox: the port in the sandbox, the address on this computer
(`http://127.0.0.1:<port>/`), whether a server answers there, and how many connections it served
(where the backend counts them).

- **Forward port** (German: **Port freigeben**) takes the port in the sandbox and, optionally, a port on
  this computer (1024 to 65535; without it abox picks a free one). It is the same call as
  `abox port add` and the `access_request` of kind `port`, so the policy applies and the audit log has
  `sandbox.port.add`. If your policy needs a confirmation, the button turns into **Confirm** and shows
  why. A refusal (host port taken, port already forwarded, ...) is shown with the manager's hint.
- **No server answering** means that nothing in the sandbox accepts connections on that port. Most
  often the server listens on `127.0.0.1` only; it has to listen on `0.0.0.0` (for example
  `vite --host 0.0.0.0`, `php -S 0.0.0.0:8000`). The state is refreshed every few seconds.
- **Open preview** (German: **Vorschau öffnen**) opens the address in your default browser;
  **Remove** closes the forward. Forwards also end when the sandbox stops, is deleted or expires.
- The area is disabled, with the reason written above the form, when the sandbox is not running, when
  its network mode is `none` (no path from this computer to it: the template needs `allowlist` or
  `open`), when it has no isolation (the process backend: a server there already listens on the host)
  or when it is on a remote host. The manager checks again for every call.

Forwards only ever bind `127.0.0.1`, so other computers cannot reach them, but every program and every
web page open in a browser on this computer can. Treat the server in the sandbox accordingly.

**What the app opens.** The page never passes a URL: it names the sandbox and the port inside it, and
the main process asks the manager for the forwards that sandbox really has, builds
`http://127.0.0.1:<host port>/` itself and hands only that to the system browser. A port that is not
forwarded, a forward of another sandbox, another scheme, host or path, user info, a host port below
1024: refused, nothing is opened (unit tests for the check, an e2e test with forged requests).

**Requests from agents.** An agent asks with the MCP tool `sandbox_port_forward`. The request is shown
in the **Approvals** view as **Port forward (preview)** (German: **Port-Weiterleitung (Vorschau)**),
with the sandbox and the port in a sentence of its own, the risk notes of the policy (everything on
this computer can then talk to that port) and the exact request. **Allow once** opens exactly that
forward. **Allow permanently** proposes the one matching policy change, `ports.allow: true` for the
profile, as a diff you confirm (see below).

## Hosts: utilisation, groups, engine

- **Utilisation.** For every host the table shows the number of sandboxes against the limit of
  the host profile, and the CPU and memory reserved by them against the limit, as meters with text
  (the numbers carry the meaning, not the colour). The limits of a host profile are quotas for all
  sandboxes on the host together; a host with a limit that is used up is marked "full". The figures
  count the sandboxes abox knows about on that host (reserved resources, not live usage). An
  unreachable host says that its figures are incomplete.
- **Live utilisation.** The same column shows what the whole machine uses right now: a thin bar for
  CPU and one for RAM with the numbers next to it ("35 % · 2.8 / 8 CPUs", "9.6 GiB / 15.6 GiB
  (60 %)"), and the line "abox reserves: ..." for the CPUs and memory that the limits of abox's
  sandboxes add up to. Reserved is not used; the line says so. A bar turns amber and says "high"
  above 80 % and red and "critical" above 95 % (the word is there for those who do not see
  colours). The values refresh about every 10 seconds while the view is visible; when a host cannot
  be read, the app waits longer between tries (up to a minute). A host whose size or load cannot be
  determined (for example an ssh-only profile without an engine) shows "Live utilisation unknown"
  instead of a made-up value. On a remote host the numbers come from one fixed read-only command
  over ssh, see [capacity and utilisation](hosts-ssh.md#capacity-and-utilisation).
- **Limits.** The host dialog (Add and Edit) has a **Limits** section: **Max. sandboxes**, **CPUs in
  total** and **Memory in total**, for example 3 for "at most 3 sandboxes on this host". They cap all
  sandboxes of the host together. An empty field means no limit; an invalid value (not a whole
  number from 0 to 10000, not a number from above 0 to 1024, not a size like `16g`) is marked at the
  field and disables **Save**. This computer has a **Limits** button on its row, which opens the
  same fields (nothing else of "local" can be edited); the limits are stored in `hosts.yaml` under
  `local`. Existing sandboxes are not touched by a lower limit.
- **Groups and tags.** A host profile has tags only. A tag of the form `group.<name>` (or
  `gruppe.<name>`; the tag syntax allows letters, digits and `._-`, no colon) puts the host into a
  group: the table has one section per group (hosts without a group first, this computer among
  them), a host with several group tags appears in each, and a filter shows one group. The group
  tags are not repeated as ordinary tags.
- **Engine and runtimes.** A host test shows whether the engine is rootless or **rootful**, and
  which hardened runtimes (for example gVisor's `runsc`) it found. A backend is shown with its
  runtime, for example `docker (runsc)`. The add and edit form has a runtime per container backend
  (docker, podman) and a checkbox **Allow rootful engine**. A rootful engine gives root-equivalent
  rights on the host to everything that breaks out of a container, so the form explains this in a
  warning banner and the host shows a "rootful allowed" badge; leave it off unless you need it.

## Diagnostics

Settings shows the same report as `abox doctor` (see [troubleshooting](troubleshooting.md#abox-doctor)),
run when the page opens and again on "Run diagnostics". Each check has one of four badges, always
with a word and not by colour alone: **OK** (green), **Info** (neutral; "Hinweis" in German),
**Warning** (amber) and **Error** (red). The banner above the report says whether anything failed,
how many warnings there are, or how many notes there are on an otherwise healthy system.

- **Backends** has one row per backend and host with a short one-line summary (version, rootless,
  isolation level). A backend that works is **available**; with real warnings it is
  **available (warning)** in amber. A backend that is not installed or not running and that nothing
  uses (Podman on a Docker machine) is a neutral **not installed (optional)** with a hint how to
  start it, not a red "unavailable"; **unavailable** in red is for a backend that something needs
  (or the only container engine). The advisory notes (rootful daemon, no disk quota, no isolation,
  the VM `open` network mode) are behind a **Notes (n)** disclosure in the row, and for a backend
  that does not work the detail lines are behind **Details (n)**.
- **Checks** lists everything else (state database, policy file, audit chain, leftovers) with its
  badge. Details of a warning or an error are shown directly; for other checks they are behind a
  disclosure. Backends are not repeated here because the table shows them.

The disclosures are native `<details>` elements: focus the summary with Tab and open or close it
with Enter or Space.

### Check: can this template or host run?

The **Templates** view has a **Check** button (German: **Bereitschaft prüfen**) next to **Build** and
**Test** for the open template, and every row of the **Hosts** table has a **Check** (**Prüfen**)
button. They open a dialog with the scoped readiness check, the same as `abox doctor --for
<template>` and `abox doctor --for host:<id>` (see the [CLI reference](cli.md#abox-doctor)), in the
look of the Diagnostics checks: a banner with the verdict ("Ready", "Ready, but 1 warning to look
at" or "Not ready: 2 checks failed") and one entry per check with its badge, hint and details
(shown directly for warnings and errors, behind a disclosure otherwise). The check only looks:
it asks the engine whether the image exists (it builds nothing and downloads nothing), reads the
free disk space, evaluates your policy for a create from the template, for you and for each agent
profile, and reads the size, limits and load of the host. **Check again** repeats it. The button of
a template is disabled while the editor has unsaved changes (the check reads the saved template); a
project template is checked with the project folder you picked.

## Editing templates: saving, from a project, and the build log

**Save …** (German: **Speichern …**) never writes straight away. It opens a review dialog with

- the **target**: the _user template directory_ (for all your projects) or _`.sandbox` in the project folder_
  (the folder picked above the template list; the option is off, with a hint, while none is picked). The
  file that would be written is shown in full (`<project>/.sandbox/<name>.yaml` exactly);
- the **difference** between the file as it is now and the text in the editor, as a line diff with `+` and `-`
  (a new file shows as all added, an unchanged one says so and cannot be saved). A file that exists is marked
  and the button says **Replace file**; a template of that name that is not the one you opened is called out;
- a note when **sandboxes were created from a template of that name**: they keep the template they were
  created from, the change applies to new sandboxes only;
- for a project: that this writes a file into your repository and that **saving does not trust it**. A
  project template stays untrusted for agents until you approve its content (the editor shows
  **Review …** and says "not trusted yet"; changing the file asks again).

Nothing is written before **Save** / **Replace file**. A refusal of the manager (a `.sandbox` that is a
symbolic link, an invalid template, a path outside the project) is shown in the dialog and nothing is
saved. Both targets go through the manager as you (human only, audited as `template.save`; the file is
written atomically). After saving into a project the template opens read-only as a project template.

**From project …** (**Aus Projekt …**) creates a draft for a project folder: pick or type the folder, the
same detection as the New-sandbox suggestion (file names only, nothing is run) chooses the built-in
template, the reason is shown ("Detected: node-dev (found in the folder: package.json)") together with the
other possible bases, and you can pick another base and a name (default: from the folder name). **Create
draft** opens a draft in the editor that `extends` the base (`apiVersion`, `name`, `description`, `backend`,
`extends`, and commented hints for what to add); it is not saved until you save it. A folder without a known
marker gives a small standalone draft. The folder stays selected as the project folder, so _`.sandbox` in the
project folder_ is one click away in the save dialog. The same on the command line:
[`abox template new --from-project`](cli.md#abox-template-new).

**Build …** shows the build output live in a scrollable log (keyboard-focusable, it follows the end until you
scroll up), with the status (running, succeeded, failed), the start time and the duration; a failure says
"Build failed after …". The log is bounded (the last 2000 lines, long lines are cut; the dialog says how many
earlier lines are gone), control characters are made visible, and credentials in the output are masked by the
manager before they get to the window (`NAME=value` with names such as token, secret, password, key,
`Authorization:` headers, the user info of URLs). The **last log of every template** is kept while the window
is open: closing the dialog and opening **Build …** again shows it, **Build again** replaces it, **Copy log**
copies it. Nothing is stored on disk.

## MCP status

Settings shows what is observable about the MCP side: the agent contexts defined in the policy
(profile, number of sandboxes), the HTTP tokens (active and revoked, last use per token) and the time
of the last action of each agent, with a link to its audit entries. The MCP server is a separate
process (stdio per agent, or HTTP with tokens) that does not report to the manager, so the app cannot
tell whether it is running right now; it shows the activity and tokens instead.

## Package caches

A package cache keeps downloaded packages (the pnpm store, the cargo registry, ...) per project in a
Docker or Podman volume, so the next sandbox for that project does not download everything again.
A cache belongs to the project folder, to the owner (you or an agent context) and to the template,
and it is mounted only at the paths the template declares under `caches:`. Sandboxes without a
project folder (workspace mode `empty`) get none. See [templates](templates.md) and the CLI command
`abox cache` for the same operations in a terminal.

**New sandbox.** The checkbox **Use package cache** in the Workspace section is ticked by default; the
line under it says what it does. Untick it for a clean install: the sandbox then gets no cache, and
nothing is shared with it. The checkbox is disabled, with the reason below it, when the workspace mode
is `empty` ("Needs a project folder: the cache belongs to the project.") or when the template declares
no caches. The policy profile can switch caches off (`caches: false`) and cap them
(`cache_max_bytes`); both are fields in the Policy form.

**Settings, Package caches.** The section explains the above in a few sentences and lists every cache
of every reachable host: the project, the template, the cache name, its size, when a sandbox last
used it and whether a sandbox (running or stopped) still uses it. Above the table are the number of
caches and their total size. Hosts that could not be asked are named in a warning with the error, so
a missing cache is never mistaken for "no caches". Sizes are measured by the engine and can take a
moment, so the list is read when the page opens and on **Refresh**, not continuously.

- **Remove** deletes one cache. It is disabled while a sandbox uses the cache (the tooltip says why);
  delete that sandbox first.
- **Remove all** deletes every cache that no sandbox uses. Caches in use are kept.

Both ask first. The confirmation names what goes (project, cache, size) and says that only download
time is lost: the next install downloads the packages again and fills the cache. Afterwards the list
is read again and a banner shows how many caches were removed and how much space that freed, which
caches were skipped (and why) and any errors. Caches are also removed by `abox gc`: unused ones after
`caches.max_age` (default 30 days) and the least recently used ones when a project is above
`cache_max_bytes` (default 10g). **Diagnostics** shows the number and size of the caches as a check.

## Skills

A skill is a folder with a `SKILL.md` (front matter with `name` and `description`, then instructions,
optionally scripts and references) that abox copies read-only into a sandbox, below `/skills/<name>/`,
with an index in `/skills/INDEX.md`. See [skills](skills.md) for the format, where skills live and the
rules.

**The Skills view.** The list on the left shows every skill one name stands for (a project skill wins
over yours, yours over a built-in one; a skill that hides another says so), its source, the number of
files and, for a project skill, whether you approved its current content. Pick a **project folder** to
see its `.sandbox/skills`. Broken skill folders are listed under the list with the problem, so a skill
never disappears silently. The detail shows the description, the source folder, every file (with its
size and an "executable" mark for scripts), where a sandbox gets it, the further front matter keys and
the content hash. The text of `SKILL.md` is shown as plain text in a box: it is foreign input and is
never rendered as Markdown or HTML. The view changes nothing; add your own skills as folders in
`~/.config/abox/skills` (`abox skill validate <folder>` checks one).

**New sandbox.** The Workspace section of the options step has a **Skills** group with a checkbox per
skill (the project skills of the chosen project folder included). The skills of the template are
ticked and cannot be unticked ("from the template"); tick others to add them. A project skill nobody
approved yet is marked "Not approved yet": creating with it asks for your confirmation, like an
unapproved project template. The summary lists all skills the sandbox gets; only the added ones are
sent with the request.

**Sandbox detail.** The overview tab has a **Skills** row with each skill, its folder in the sandbox, a
"project" badge for project skills and "added at creation" for the ones that did not come from the
template, and a note that they are read-only for the sandbox user and that the index is
`/skills/INDEX.md` (`$ABOX_SKILLS_DIR`).

## Snapshots

A snapshot is a copy of a whole sandbox: its files (and the workspace, if that lives inside the sandbox),
but not mounted folders. It is a starting point you can come back to, or start new sandboxes from, for
example a sandbox after `pnpm install`. What a snapshot contains, what a sandbox made from it gets and
what the backends can do is in [backends](backends.md#snapshots). The same operations are on the command
line: `abox snapshot`, `restore`, `snapshot ls`, `snapshot rm` and `create --from-snapshot`.

**The Snapshots tab** of a sandbox takes a snapshot (**Create snapshot**; letters, digits and `. _ -`) and
lists them with name, size (what it adds on disk), age (the exact time on hover) and three actions:

- **Restore** sets this sandbox back to the snapshot and discards everything changed since. It asks first.
- **Clone** creates a new sandbox that starts with the files of the snapshot. The dialog shows the
  template (the one the snapshot was taken with) and asks for an optional name and lifetime; it is
  created like any other sandbox, so the same policy checks, quotas and confirmations apply (a changed
  project template asks for your confirmation again, with the review), the network, limits and secrets
  are those of the template and your policy and **not** those of the snapshot, and the workspace is what
  the snapshot holds. The new sandbox opens when it is done. It is disabled, with the reason in the
  tooltip and next to the table, when the backend cannot create from a snapshot, or when the sandbox had
  `env` / `file` secrets inside it: they are in the snapshot, and a snapshot never brings a secret into
  another sandbox.
- **Delete** removes the snapshot after a confirmation that says what stays: the sandbox, its other
  snapshots and every sandbox already created from the snapshot, which keeps its files. It is disabled
  where the backend cannot delete a single snapshot (the VM backend).

**Settings, Snapshots** lists the snapshots of every backend and host: name, the sandbox it belongs to,
size, age and whether that sandbox still exists. Above the table are the number, the total size and how
many belong to deleted sandboxes. Tick the ones to remove (or **Select those of deleted sandboxes**) and
**Delete selected**; the confirmation names the number and the size, and afterwards a banner lists
anything that could not be deleted with the reason. The list is read when the page opens and on
**Refresh**. Backends that could not be asked are named in a warning. Snapshots of deleted sandboxes
appear when removing the sandbox could not delete their images (an engine that was down, for example);
`abox gc` removes them as well. Deleting is audited (`snapshot.delete`, with the sandbox, the snapshot,
its name and whether the sandbox was gone).

## The SSH passphrase dialog

When an SSH session started by the app (the Hosts terminal) needs input, ssh asks the app instead of
the terminal: a dialog shows the question ("SSH login: user@host") and a masked input with a
"Show input" switch. The app starts ssh with `SSH_ASKPASS` and `SSH_ASKPASS_REQUIRE=force`; the helper
is a small script that runs the app's own Electron binary as plain Node (`ELECTRON_RUN_AS_NODE`) and
talks to the main process over a private unix socket (directory 0700, socket 0600, a random token per
session, compared in constant time). The question is shown as neutralised text, labelled as coming
from ssh (it can contain text from the server).

- A passphrase, PIN or password goes straight to ssh. It is **not** stored, **not** logged and **not**
  written to the audit log or to any file; the field is cleared when you submit. A prompt that nobody
  answers ends after 120 seconds, and closing the window, reloading or leaving the app cancels it.
- Yes/no questions and touch hints (a security key) have their own forms.
- **A server can imitate a key question.** During a keyboard-interactive login the server chooses the
  prompt text, so it can show "Enter passphrase for key ..." too; abox cannot tell that from ssh's own
  question. When a prompt asks for a passphrase or PIN, the dialog says so: answer only when you
  expect that question, otherwise cancel.
- **Host-key questions are never answered here.** abox's ssh is strict about host keys; a new or
  changed key is confirmed in the Hosts view by its fingerprint. If ssh asks anyway, the dialog says so
  and the session ends.
- Limits: it needs OpenSSH 8.4 or newer (`SSH_ASKPASS_REQUIRE`) and a runtime directory that allows
  running the helper (not mounted `noexec`). If the helper cannot be set up, ssh falls back to asking
  in the terminal; the app logs why.

## Text from agents

Reasons, sandbox and template names, process commands, log lines, audit details and file names are
written by agents or by what runs in a sandbox. They are shown as plain text with control,
direction-changing (right-to-left override and isolates), zero-width and other invisible characters
replaced by visible escapes (`\u202e`, `\x07`), so a text cannot hide or reorder what you read. Long
text is capped: a long reason, a command or an audit detail is shown in a box of limited height that
scrolls and can be focused with the keyboard, and one-line values are shortened with an ellipsis. The
buttons of a dialog stay in reach however long the text is. Error messages and the toast
notifications get the same treatment.

## Project templates and the project folder

A project template is a file `.sandbox/*.yaml` inside a project. The app does not guess which
project you mean (it has no working directory like the CLI): you pick a **project folder**, in
two places:

- in the **Templates** view, above the list: type a path and press Enter (or **Show templates**),
  use **Browse …**, or choose one of the recent folders. The list then shows that folder's project
  templates next to the builtin and user ones, marked "project" and "Trusted" or "Not trusted yet"
  (a project template is trusted only for the exact content you approved). **Clear** removes the
  folder again. Opening a project template shows it read-only, with **Review …**;
- in the first step (**Template**) of **New sandbox**: the same field. Picking a folder lists its
  project templates in the wizard, marked "Project template", with a warning badge while they are
  not trusted. A sandbox created from one uses that folder to find the template (the workspace
  you choose in the next step is independent of it). Creating from an untrusted project template
  goes through the normal confirmation: nothing is created before you confirm, and the
  confirmation shows the template review described above.

Picking a project folder in the wizard also **suggests a template** for it, preselects it and says why in
a note under the field ("Suggested: node-dev (found in the folder: package.json)."). The project's own
`.sandbox/*.yaml` templates come first, then the marker files (`package.json`, `Cargo.toml`, `pubspec.yaml`,
`pyproject.toml`/`uv.lock`, `composer.json`, Tauri's `tauri.conf.json`); other matches appear as "Also
possible", and a match whose template does not exist or is not allowed by your profile is named as not
usable and never preselected. You can pick any other template, which then stays chosen; nothing is
selected when nothing matches. The rules and limits of the detection (file names only, bounded, no code
is run, no links followed) are in [templates](templates.md#choosing-a-template-for-a-project).

The folder is checked by the app's main process before anything is read, the way the CLI checks a
human's `--project`: it must be an absolute path (no `~`, no relative path, no control
characters), is canonicalised (symbolic links resolved) and must be an existing directory. Only
`.sandbox/*.yaml` and `.sandbox/*.yml` of that directory are read, regular files only (a symbolic
link inside `.sandbox` is skipped), and a `.sandbox` that is itself a symbolic link is refused.
Nothing is read until you pick a folder. The recent folders (the last eight) are kept per user in
the app's own settings file (`gui-settings.json` in the app's data directory, `gui/` below
`ABOX_HOME` if that is set), never in a project; a folder that no longer exists is not offered.

## The terminal

The sandbox terminal runs a shell _in_ the sandbox (an `attach` through the manager, audited as
`sandbox.attach`), and the Hosts view can open an SSH session with abox's hardened ssh settings.
What you type there is _your_ access, not an agent's. The session ends when the tab closes. The
terminal is not available for backends that cannot allocate a TTY (the process backend).

### Taking over an agent's sandbox

The GUI concept asks that when a human takes over a terminal of a session an agent is using, the
agent's input is paused and the pause is visible. abox does this for sandboxes an **agent owns**:

- While a terminal of the GUI (or `abox shell`) is open in such a sandbox, a marker is kept in the
  shared state database (the GUI and the agent's MCP server are separate processes, the database
  is what both see). The holder refreshes it every 5 seconds; a marker that has not been refreshed
  for 20 seconds (the GUI crashed or was killed) counts as gone, so a crash cannot block the agent
  for good. Closing the terminal, leaving the tab or closing the window removes it at once.
- Every tool of the agent that runs code in that sandbox or changes it, `sandbox_exec`,
  `sandbox_process_start`, `sandbox_process_stop`, `sandbox_write_file`, `sandbox_snapshot`,
  `sandbox_restore`, `sandbox_start`, `sandbox_stop`, `sandbox_delete`, `access_request` and
  `sandbox_port_forward` (a stop or delete would kill your terminal), answer `conflict`: "paused: a human is working in sandbox ...". They are refused, not queued: a
  queued command would run at an arbitrary moment in the middle of your terminal session.
  Reading (files, listing, logs, inspect) keeps working so the agent can see what you did. Your own
  commands are never blocked.
- You see it: a banner **"A person is working in this sandbox"** on the sandbox detail (with the
  name of the paused agent), a **"Human attached"** badge in the Sandboxes table, and a note on the
  Terminal tab before you open it. With several terminals open the sandbox stays paused until the
  last one ends.
- The audit log has `sandbox.takeover` when the marker is set and `sandbox.takeover.end` (duration,
  exit code) when it is removed, in addition to `sandbox.attach` / `sandbox.attach.end`; a refused
  agent call is audited once per ten seconds as a `deny` with the reason `human_attached`.

Not covered: a command the agent started _before_ you opened the terminal keeps running (stop it
with `abox process stop` or from the shell). Sandboxes you own have no marker: there is nobody to pause.

### Live CPU and memory

For running sandboxes of a backend that reports usage (docker and podman; the engine's `stats`),
the Sandboxes table and the sandbox overview show CPU (100% is one core), memory against the limit
and the number of processes, next to the configured limit. The view asks the manager every 5
seconds, only for sandboxes that are on screen and running, and **not while the window is hidden**
(it refreshes once when you come back). A sample takes about a second on the engine. Backends
without usage figures, stopped sandboxes and unreachable hosts keep showing the configured values.
The numbers are not audited (it is a poll) and not available to agents.

## Security of the app itself

- The window runs with Electron's **sandbox** and **context isolation**, no Node integration,
  `webSecurity` on, dialogs and spell checking off, developer tools only in development builds.
- The renderer is served from an own protocol (`abox-app://`), not from `file://`, under a strict
  Content-Security-Policy: scripts and styles only from the bundled files, no inline code, no
  `eval`, `connect-src 'none'`, no frames, no forms.
- Navigation, new windows and webviews are blocked; every permission request (camera,
  notifications from the page, clipboard) is denied; requests to anything but the app's own
  scheme are cancelled.
- The renderer talks to the main process through a small, typed IPC surface; it has no direct
  access to files, the database or the network. All secrets stay in the keyring; the app shows
  references, never values.
- Agent-written text (reasons, names, logs, file names) is rendered as plain text, never as markup, with
  invisible and direction-changing characters made visible and long text capped (see [Text from
  agents](#text-from-agents)).
- The app polls the shared state every two seconds to notice changes made by the CLI or the MCP
  server; it does not open a network port.

## Not covered

Sound, notifications on desktops without a notification service, and a tray on desktops without
a status-notifier host (several Wayland setups) degrade gracefully, but have not been tested on
all desktops. The GUI has been developed and tested on Linux only.
