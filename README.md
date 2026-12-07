# usage-runway

A Claude Code pane that charts your plan's usage limits (the 5-hour and the weekly one) and says when your current pace would run each one out.

- **Usage so far**, with two projections: your recent pace (the last 10 minutes of tokens) and your average pace.
- **The weekly average counts whole days only**, cut at 4 AM, so a night's sleep doesn't tilt it.
- **When a pace lasts to the reset**, the pane shows how much of the week it would leave unused, and the steady pace that would use it all.
- **Token use over the last hour**, in 2-minute bars.
- **Settings**: a 12-hour or 24-hour clock (24-hour adds UTC), and a time zone.

Subscription plans only: the limits arrive with Claude's replies.

## Time stamps for Claude

The mod also adds a line like `Local time now: 14:05:09 PST` after each prompt and each tool result, so Claude reads the time instead of guessing it. It's on by default. The first time the pane opens it says so, with **Keep** and **Turn off** buttons, and Settings can change it later.

It adds a line and replaces nothing. If another hook already gives Claude the time, the mod adds no second one, and the pane says so.

## Install

At the prompt of a terminal session:

```
/plugin install usage-runway --marketplace root-afk/usage-runway
```

From a shell:

```
claude plugin install usage-runway --marketplace root-afk/usage-runway
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `root-afk/usage-runway`, then Add plugin.

Answer `y` to add the marketplace, then pick a scope. The pane opens at the start of each session; `/runway` opens it again.

## Develop

```
claude plugin test .
claude plugin validate .
```
