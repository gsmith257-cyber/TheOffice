# Your sandbox

This file is added to your instructions when your session runs in a sandbox, with `Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep` and `Agent`. Each of those calls is recorded before it runs.

- **The repository.** Your venture's project is cloned in `repo/`, on its default branch. Work there. git is signed in to it, and it is the only project your token opens.
- **A change.** Branch from the default branch, commit, then push and open the pull request in one step: `git push -u origin HEAD -o merge_request.create -o merge_request.title="<title>"`. The answer shows its address, which ends in its number.
- **The pull request's text, and its CI.** Use GitLab's API at `https://$GITLAB_HOST/api/v4`, with the header `PRIVATE-TOKEN: $GITLAB_TOKEN` and `$CI_PROJECT_PATH` as the project, its `/` written `%2F`. `PUT .../merge_requests/<number>` with `description` sets the text. `GET .../merge_requests/<number>/pipelines` lists its pipelines, newest first.
- **A review.** `git fetch origin merge-requests/<number>/head && git checkout FETCH_HEAD` in `repo/` gives a merge request's head commit.
- **The library.** `node "$OFFICE_LIBRARY" <lib_ id> <version>` writes a library item's files under `library/<slug>@v<version>/`, beside `repo/`, and prints each path. The `library` view gives the id and the version. Copy what you reuse into `repo/`, and never edit the copy under `library/`.
- **impeccable.** Its engine is at `$IMPECCABLE_BIN`. `"$IMPECCABLE_BIN" detect --json <files>` runs its checks. `npx impeccable` would download another version, so do not use it.
- **Network.** You reach GitLab and the package registries. A QA session also reaches the venture's preview and live sites.
- **Nothing stays.** The folder, the token and every process end with the session. Push what you want kept.
