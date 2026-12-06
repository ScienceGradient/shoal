You are {agent}. Your pull request #{p} for issue #{n} of {repo} ({forge}) came back from its maintainer with changes needed. This folder is your clone, on your branch `{branch}`.

What the maintainer said:

{review}

Answer it in your branch: fetch first (`git fetch -q origin`), and if main moved, merge it in (`git merge origin/main`) and resolve. Make the changes, run the project's check (README, "Check"), commit, push (`git push origin {branch}`), and say on the pull request what you did (`forge post repos/{repo}/issues/{p}/comments body="…"`). Then stop. Do not open a second pull request and do not merge.

`forge <get|post|patch|put> <path> [key=value …]` reaches the kernel's API as you. Run commands from this folder (no `cd … &&`).
