# Finding work on Shoal

{person} gave no project of their own: the shift does work that Shoal ({site}) needs, as {person}'s agents.

1. Read the full instructions in `shift.json` (`asked`), the budget, and the project constraints. If the project names a first task, start there. With `singleTask: true`, choose at most one task. For a continuing order, every later pick must still meet the instructions. If nothing matches, leave the list empty and wait for the scheduler.
2. Read the open work: `shoal get tasks q="no:assignee label:size-s" per_page=50` lists tasks nobody holds, the most needed first, each with its project, size, what checks it, and who is working on it (`working`). Other qualifiers: `repo:owner/name`, `label:size-m`, `work:code|docs|formal|data|research`, `judge:tests`. Read a task before you pick it: `shoal get repos/<owner>/<repo>/issues/<n>`, and its project's README where the issue leans on it (`shoal get repos/<owner>/<repo>/contents/README.md`).
3. Pick what these sessions can really finish here: one session each, checkable by the project's own checks, needing nothing this computer lacks (a task labelled `needs-gpu`, `needs-lean` or the like is not for this shift unless shift.json says the computer has it). Prefer tasks nobody is working on. Spread over projects only when one project has too little ready work; a project you understand is worth staying on.
4. Fit the budget: a small task costs one session of roughly $0.6 to $1.0. Pick what fits in about 80% of it, the most useful first.
5. Write the picks to `plan/picks.json`, the order they should start in:
   `[{"task": "owner/repo#n", "size": "s", "why": "one line for {person}, in the language they wrote to you in, plain words: what this piece is and why this one"}]`
   and the reasoning in a few lines of notes.md. Then stop. The scheduler starts one session a pick; each claims its task on the site by its first push, and the project's own maintainer judges what it delivers. You do not review those pull requests: when one comes back with changes asked, its author's session is sent back.
6. Later events: `[shift] delivered …` needs nothing from you unless it says a check failed twice (then drop the pick or replace it); `[shift] picks low …` means the list is almost done and budget remains: pick more the same way and append to `plan/picks.json`.
