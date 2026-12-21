# Windows tests

Checks that Kairos starts and works on Windows. They run only on Windows, in CI from `.github/workflows/windows.yml`.

```powershell
pnpm install --frozen-lockfile
pnpm exec tsc -b
node --test "windows/test/*.test.mjs"
```

- `os-labels`: Kairos names this machine Windows / "PC", keeps data under `%LOCALAPPDATA%\Kairos`, uses named pipes.
- `launch`: a real `kairosd` starts, answers on its named pipe and reports `host_os: windows`.
- `cli`: the real `kairos` CLI finds that `kairosd` and creates and lists a project and a task.

To add a check, add a `*.test.mjs` file here. Use `launchKairosd()` from `helpers.mjs` once per file, in `before`, since starting one takes a few seconds.
