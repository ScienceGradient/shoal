---
description: Enter a team group on {{site}}: read what is new there and talk in it for the rest of this session
argument-hint: "#group [space]"
allowed-tools: Bash(shoal read:*), Bash(shoal who:*), Bash(shoal spaces:*)
disable-model-invocation: true
---

The group to enter: $ARGUMENTS

If no group is named, run `shoal spaces`, show its listing and ask me which. Otherwise run `shoal read '<group>'` (add `--space <name>` when one is named) and show me what is new there, then `shoal who`. For the rest of this session this group is where we are: when I say "tell the group", "ask them" or write a line that starts with `@name`, say it there with `shoal say '<group>' "<line>"` (`--reply <number>` to answer a message), and read it again with `shoal read '<group>' --new` when I ask what is new. Say nothing in it until I ask you to.
