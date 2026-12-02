---
name: trellis-retro
description: When a piece of work closes, proposes in the chat the lesson it leaves and where it goes, or "no change" when there is no lesson. A person applies it.
disable-model-invocation: true
---

# retro

The proposal and any text for the project are in the project's language (`trellis config get project.locale`); a lesson for the framework is in English.

## 1. Is there a lesson?

Something the next session would get wrong without it: a repeated mistake, a missing or confused instruction, an avoidable expensive step. Without one, the answer is "no change".

## 2. The cheapest piece that holds it

The first one that is enough: 1. bounded output of a tool (a flag, a filter); 2. a script; 3. a skill; 4. a hook, only with repeated evidence; 5. short text in an instruction file, at the end, replacing before adding. One change per metric at a time, so its effect can be attributed.

## 3. Local or framework

- **Local**: it holds for this project. Destination: the `CLAUDE.md` or the rule closest to the code it speaks about, at the height of the concept.
- **Framework**: it would happen the same way in another project, said without naming this one (the method, a guard, the hygiene, a template). It is not written in the project: the others would not receive it.

In doubt, local: `/trellis-retro local` looks at it again.

## 4. Propose

In the chat: the lesson in one sentence, the incident that shows it (what happened, where it is recorded), its class and the change with its exact destination. A person decides, not Claude.

A framework lesson goes through `trellis lesson --title <t> --body-file <file> --search '<concept>'`, whose body has `Kind: defect` or `Kind: rule`, **Incident** and **What must stop happening**. It prints the text and its digest, and publishes nothing. `--approved <digest>` is added when a person has read that text; `--issue <n>` when the search found it. The project receives it with `trellis update`.

## 5. The local lessons, again

`/trellis-retro local [<date>]`, run by a person at each `trellis update` or at will. The window starts at `<date>`, or at the change of `.trellis/VERSION` on the integration branch of the copy before the one in force; with neither, ask for a date. Read with `gh api` (paginated, the search `is:pr is:merged base:<branch> merged:>=<date>`) the pull requests merged since then, and judge each `Lesson: local: <what>` line (es: `Lección: local:`) again with the test of step 3. One that passes takes the framework path of step 4, its pull request as the incident. The answer gives how many were read and passed, and writes nothing.
