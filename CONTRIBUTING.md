# Contributing to Kairos

Bug reports, ideas and pull requests are welcome. Anyone with a GitHub account can take part; only the maintainer merges.

- **Found a bug?** [Open an issue](https://github.com/haelyra/Kairos-IDE/issues) with your system version, the step that failed and its output. Remove any tokens or private paths first.
- **Found a security vulnerability?** Don't open an issue. Report it privately as described in [SECURITY.md](SECURITY.md).
- **Have a question or an idea?** [Start a discussion](https://github.com/haelyra/Kairos-IDE/discussions).
- **Planning a large change?** Open an issue or a discussion before you write it, so you don't spend time on something that won't fit.

## Send a pull request

1. Fork the repository and create a branch from `main`.
2. Make your change. The [developer guide](docs/developer-guide.md) covers building, testing and the rules for changes.
3. Run `pnpm run ci:fast`. It takes up to two minutes.
4. Sign off every commit with `git commit -s` (see the DCO below).
5. Open the pull request and check the box to accept the CLA.

Checks on the pull request run `ci:fast` on Linux and macOS, and confirm the sign-offs and the CLA box. On your first pull request they start after the maintainer approves the run.

## Sign your commits (DCO)

The [Developer Certificate of Origin](DCO) is a short statement that you wrote the change, or otherwise have the right to submit it. You agree to it by adding this line to each commit message, which `git commit -s` does for you:

```
Signed-off-by: Your Name <you@example.com>
```

The email must match the commit's author or committer. It will be public, so use your [GitHub noreply address](https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-email-preferences/setting-your-commit-email-address) if you want to keep yours private.

Forgot to sign off? Fix every commit on your branch, then push again:

```sh
git rebase --signoff origin/main
git push --force-with-lease
```

Here `origin/main` must be up to date with this repository's `main`. If your fork is `origin`, use the remote that points here instead.

## Accept the license agreement (CLA)

Kairos is licensed under the [AGPL-3.0](LICENSE). The [Contributor License Agreement](CLA.md) covers what the DCO does not: you keep the copyright in your work, and you let the maintainer license it under other terms too, including commercial ones. Please read it before you check the box in the pull request.

If your employer has rights to your work, get their permission first.
