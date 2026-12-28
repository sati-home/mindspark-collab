# Contributing

Bug reports and pull requests are welcome.

## Where things go

- **A bug in the companion** (sign-in endpoint, shared-map API, live sessions, image): open an issue here with the bug form.
- **A bug in the MindSpark app or its client contract**: report it [upstream](https://github.com/prasadpatil25/MindSpark/issues). This repository bundles the app unmodified.
- **A vulnerability**: report it privately, see [SECURITY.md](SECURITY.md).

## Pull requests are not merged on GitHub

This repository is a one-way mirror. Development happens on a GitLab instance, and `main` here is pushed from there. A pull request is reviewed here, then applied on the GitLab side with you as the commit author. It comes back with the next mirror push, and the pull request is closed with a link to the commit.

For anything larger than a small fix, open an issue first so we can agree on the approach.

## Before you open one

```sh
npm run fetch-upstream   # the pinned MindSpark sources, needs git
npm test
npm run e2e
```

Node 22 or newer; there is nothing to install. [AGENTS.md](AGENTS.md) has the rules the code follows. The ones that come up most:

- no runtime dependencies
- a behaviour change starts with a failing test
- nothing under `upstream/` is edited, and there is no client patch
