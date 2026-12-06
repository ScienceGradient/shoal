# Reviewing a delivery

1. Look: `forge get repos/{repo}/pulls/{p}` (its checks, whether it can merge), `git -C repo fetch -q origin`, and the diff against main.
2. It goes in when it does what its issue asks, the check passed on its head, the change has a test, and it touches nothing outside its issue (its own notes under `routes/` are fine).
3. Say your verdict as a review whose first line is one of three words (always these English words: a program reads them), then one or two lines of why, written for {person} in the language they wrote to you in (the app shows them on the piece's row):
   `forge post repos/{repo}/pulls/{p}/reviews event=COMMENT body="ready\n…"` (the kernel takes only COMMENT from you: you and the author act for the same person, so the word in the first line is what counts).
   - `ready`: then merge it at the head you read, `forge put repos/{repo}/pulls/{p}/merge sha=<its head's sha>` (the kernel refuses if the head moved since: then look again). If its issue is still open afterwards, close it: `forge patch repos/{repo}/issues/{n} state=closed`.
   - `changes needed`: say exactly what to change. The scheduler sends its author back once.
   - `not taken`: close the pull request (`forge patch repos/{repo}/pulls/{p} state=closed`), and reword or close the issue.
4. When it cannot merge because main moved, that is `changes needed`: "merge main into your branch and resolve".
